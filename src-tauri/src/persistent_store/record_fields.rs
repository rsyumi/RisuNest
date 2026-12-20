//! Characters, conversations and presets of the split layout: the compact body and
//! `external_fields` of the parent row, `record_fields`, `record_entries` and
//! `record_entry_pages`. Every reader and writer of a record body goes through this module.
//!
//! A compact body keeps every original member token of the record text and replaces the value
//! of each extracted field with `null`. `external_fields` lists the extracted names in body
//! order. Reconstruction streams the compact body and writes each listed field's stored value
//! in place of its placeholder. A map field's value is rebuilt as `{`, then each entry in
//! position order as its key in `serde_json` string encoding, `:` and its value, separated by
//! `,`, then `}`; a map that this does not reproduce is stored as one JSON value.

use super::stored_json::{self, Depth, Document, MemberSpan, Raw};
use super::{message_pages, value_parts, StoreError, StoreResult};
use risunest_sync_wire::{
    unit::UnitValue,
    value_parts::{self as format, PartList, Run, RunPart, Splice, Visit, MAP_ROW_LIMIT},
};
use rusqlite::types::{ToSqlOutput, ValueRef};
use rusqlite::{params, Connection, OptionalExtension, ToSql, Transaction};
use std::collections::HashSet;
use std::io::{BufReader, Read, Seek, Write};

/// Values above about this many encoded bytes are extracted when a record is written. A tuning
/// input, not a size limit; changing it never converts stored records.
pub(super) const EXTRACTION_BYTES: usize = 16 * 1024;

/// Conversation fields that a normal record always stores as field rows when present.
pub(super) const ALWAYS_EXTRACTED: &[&str] = &["hypaV3Data", "scriptstate"];

/// The conversation field stored as a map whenever its value is an object that reproduces.
pub(super) const MAP_FIELD: &str = "scriptstate";

/// Fields that SQL reads from the compact body and that therefore always stay in it.
pub(super) const COMPACT_ONLY: &[(RecordFamily, &str)] = &[
    (RecordFamily::Character, "name"),
    (RecordFamily::Character, "image"),
    (RecordFamily::Character, "type"),
    (RecordFamily::Character, "creatorNotes"),
    (RecordFamily::Character, "chatPage"),
    (RecordFamily::Conversation, "name"),
    (RecordFamily::Conversation, "folderId"),
    (RecordFamily::Conversation, "bindedPersona"),
    (RecordFamily::Conversation, "fmIndex"),
    (RecordFamily::Conversation, "authorNotePreset"),
    (RecordFamily::Conversation, "note"),
    (RecordFamily::Preset, "name"),
    (RecordFamily::Preset, "image"),
];

/// Bytes of one part in `record_entry_pages.parts`: a SHA-256 digest followed by the part's
/// byte length as an unsigned 64-bit big-endian integer.
pub(super) const PART_RECORD_BYTES: usize = 40;

/// The family of a record, stored as text in `record_fields.family` and used directly as the
/// content change kind.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(super) enum RecordFamily {
    Character,
    Conversation,
    Preset,
}

impl RecordFamily {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Character => "character",
            Self::Conversation => "conversation",
            Self::Preset => "preset",
        }
    }

    /// The parent table and its compact body column.
    pub(super) fn parent(self) -> (&'static str, &'static str) {
        match self {
            Self::Character => ("characters", "compact_detail"),
            Self::Conversation => ("conversations", "compact_detail"),
            Self::Preset => ("bot_presets", "compact_value"),
        }
    }
}

/// A record's logical identity. `key2` is the conversation ID for conversations and empty
/// otherwise.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct RecordOwner<'a> {
    pub(super) family: RecordFamily,
    pub(super) key1: &'a str,
    pub(super) key2: &'a str,
}

/// Encoded `record_fields.kind`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum RecordFieldKind {
    /// `payload` holds the field's encoded JSON value as stored.
    Json = 0,
    /// `payload` is SQL NULL and each member is one `record_entries` row.
    Map = 1,
}

impl RecordFieldKind {
    pub(super) fn from_code(code: i64) -> StoreResult<Self> {
        match code {
            0 => Ok(Self::Json),
            1 => Ok(Self::Map),
            _ => Err(StoreError::Validation {
                message: "The stored record field kind is unknown".to_owned(),
            }),
        }
    }
}

/// A `record_fields.field_id`. Scoped to its generation and allocated under the writer lock.
/// Never part of a plugin result, Sync key, digest or request identity.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(super) struct FieldId(pub(super) i64);

/// One `record_fields` row without its payload.
#[cfg(test)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct RecordField {
    pub(super) id: FieldId,
    pub(super) name: String,
    pub(super) kind: RecordFieldKind,
    /// Byte length of the field's logical value, for a map the rebuilt object text.
    pub(super) byte_size: u64,
    /// Entries of a map; `None` for a JSON field.
    pub(super) entry_count: Option<u64>,
}

/// A top-level field as a typed read returns it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum FieldValue {
    Absent,
    /// Encoded JSON value bytes, from the compact body or a JSON field row.
    Json(Vec<u8>),
    /// A map field. Read entries with `read_entries`.
    Map { id: FieldId, entry_count: u64, byte_size: u64 },
}

/// One `record_entries` row.
#[cfg(test)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Entry {
    pub(super) key: String,
    pub(super) position: i64,
    pub(super) value: Vec<u8>,
}

/// The parent columns that a full record write produces. The caller binds them into its own
/// insert or update of the parent row in the same transaction.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct CompactRecord {
    pub(super) compact: String,
    pub(super) external_fields: String,
}

/// Keyed set and delete lists for a map field.
pub(super) struct MapEdit<'a> {
    pub(super) set: &'a [(&'a str, &'a [u8])],
    pub(super) delete: &'a [&'a str],
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum MapEditOutcome {
    /// Every named key already held the given value or was already absent.
    Unchanged,
    Changed { byte_size: u64, entry_count: u64 },
    /// The field is absent or stored as one JSON value. The caller writes the whole value with
    /// `write_field` instead.
    NotAMap,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum FieldWrite {
    Unchanged,
    Changed,
}

/// Streams the logical record body, byte-identical to the released `detail` or `value`, and
/// returns its length. Fails closed with `Validation` on a missing, duplicate, unexpected or
/// dangling field row, a row of another owner, a non-null placeholder, a listed name without a
/// placeholder, or a map whose entries, keys, positions, count or byte size disagree.
pub(super) fn stream_record(
    db: &Connection,
    generation: &str,
    owner: RecordOwner<'_>,
    out: &mut dyn Write,
) -> StoreResult<u64> {
    let (compact, listing) = read_parent(db, generation, owner)?.ok_or_else(missing_record)?;
    let plan = plan_record(db, generation, owner, &compact, &listing)?;
    emit(db, &compact, &plan, out)
}

/// Visit the compact body, then each value behind its null placeholders. Asset scans
/// need the parent key of each value but never the whole reconstructed variable map.
pub(super) fn visit_record_values(
    db: &Connection, generation: &str, owner: RecordOwner<'_>,
    mut visit: impl FnMut(Option<&str>, &[u8]) -> StoreResult<()>,
) -> StoreResult<()> {
    super::query::one_snapshot(db, || {
        let (compact, listing) = read_parent(db, generation, owner)?.ok_or_else(missing_record)?;
        let plan = plan_record(db, generation, owner, &compact, &listing)?;
        visit(None, compact.as_bytes())?;
        let mut bytes = Vec::new();
        for (name, (_, field)) in parse_listing(&listing)?.iter().zip(plan.fields) {
            match field {
                Planned::Json { rowid, byte_size } => {
                    bytes.clear();
                    write_stored(db, Stored::Payload, rowid, byte_size, &mut bytes)?;
                    visit(Some(name), &bytes)?;
                }
                Planned::Map(entries) => for entry in entries {
                    bytes.clear();
                    write_stored(db, Stored::Entry, entry.rowid, entry.byte_size, &mut bytes)?;
                    visit(Some(&entry.key), &bytes)?;
                },
            }
        }
        Ok(())
    })
}

/// Reads top-level fields by name in the requested order, from the compact body or field rows,
/// checking only those dependencies with the rules of `stream_record`. A field that is not
/// present is `Absent`, distinct from a stored JSON null.
pub(super) fn read_fields(
    db: &Connection,
    generation: &str,
    owner: RecordOwner<'_>,
    names: &[&str],
) -> StoreResult<Vec<FieldValue>> {
    let (compact, listing) = read_parent(db, generation, owner)?.ok_or_else(missing_record)?;
    let listed = parse_listing(&listing)?;
    let mut values = Vec::with_capacity(names.len());
    for source in field_sources(db, generation, owner, &compact, &listed, names)? {
        values.push(match source {
            Source::Row(row) => match row.kind {
                RecordFieldKind::Json => {
                    let mut payload = Vec::with_capacity(row.byte_size as usize);
                    write_stored(db, Stored::Payload, row.rowid, row.byte_size, &mut payload)?;
                    FieldValue::Json(payload)
                }
                RecordFieldKind::Map => FieldValue::Map {
                    id: row.id,
                    entry_count: row.entry_count.ok_or_else(damaged)?,
                    byte_size: row.byte_size,
                },
            },
            Source::Body(value) => FieldValue::Json(value.into_bytes()),
            Source::Absent => FieldValue::Absent,
        });
    }
    Ok(values)
}

/// Streams one field's logical value; a map is rebuilt in entry position order. Writes nothing
/// and returns `None` when the field is absent.
pub(super) fn stream_field(
    db: &Connection,
    generation: &str,
    owner: RecordOwner<'_>,
    field: &str,
    out: &mut dyn Write,
) -> StoreResult<Option<u64>> {
    let (compact, listing) = read_parent(db, generation, owner)?.ok_or_else(missing_record)?;
    let listed = parse_listing(&listing)?;
    match field_sources(db, generation, owner, &compact, &listed, &[field])?.pop().ok_or_else(damaged)? {
        Source::Row(row) => {
            write_planned(db, &plan_field(db, generation, &row)?, out)?;
            Ok(Some(row.byte_size))
        }
        Source::Body(value) => {
            out.write_all(value.as_bytes())?;
            Ok(Some(value.len() as u64))
        }
        Source::Absent => Ok(None),
    }
}

/// Field rows of a record without payloads, in `external_fields` order.
#[cfg(test)]
pub(super) fn record_fields(
    db: &Connection,
    generation: &str,
    owner: RecordOwner<'_>,
) -> StoreResult<Vec<RecordField>> {
    let listing = read_listing(db, generation, owner)?.ok_or_else(missing_record)?;
    let names = parse_listing(&listing)?;
    let rows = owner_fields(db, generation, owner)?;
    if rows.len() != names.len() {
        return Err(damaged());
    }
    names
        .iter()
        .map(|name| {
            let row = rows.iter().find(|row| row.name == *name).ok_or_else(damaged)?;
            Ok(RecordField {
                id: row.id,
                name: row.name.clone(),
                kind: row.kind,
                byte_size: row.byte_size,
                entry_count: row.entry_count,
            })
        })
        .collect()
}

/// Replaces a range in key order without changing positions of surviving entries.
/// Even a deletion from the beginning to the end of a large map is batched.
fn replace_map_range(
    tx: &Transaction<'_>, generation: &str, owner: RecordOwner<'_>, id: FieldId,
    after: Option<&str>, before: Option<&str>, set: &[(&str, &[u8])],
) -> StoreResult<()> {
    let keep: HashSet<&str> = set.iter().map(|(key, _)| *key).collect();
    let mut start = after.map(|key| format!("{key}\0")).unwrap_or_default();
    let mut keys = tx.prepare_cached(if before.is_some() {
        "SELECT entry_key FROM record_entries WHERE generation=?1 AND field_id=?2
         AND entry_key>=?3 AND entry_key<?4 ORDER BY entry_key LIMIT 256"
    } else {
        "SELECT entry_key FROM record_entries WHERE generation=?1 AND field_id=?2
         AND entry_key>=?3 ORDER BY entry_key LIMIT 256"
    })?;
    let parameter_count = keys.parameter_count();
    loop {
        let args = params![generation, id.0, start, before];
        let batch = keys.query_map(&args[..parameter_count], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let delete: Vec<_> = batch.iter().map(String::as_str).filter(|key| !keep.contains(key)).collect();
        if !delete.is_empty() {
            edit_map_entries(tx, generation, owner, MAP_FIELD, &MapEdit { set: &[], delete: &delete })?;
        }
        if batch.len() < 256 { break; }
        start = batch.into_iter().last().unwrap();
        start.push('\0');
    }
    if !set.is_empty() {
        edit_map_entries(tx, generation, owner, MAP_FIELD, &MapEdit { set, delete: &[] })?;
    }
    Ok(())
}

/// A winning inline or legacy whole map follows the same local position rule as
/// a parts map. Other fields and exceptional JSON still use the record writer.
pub(super) fn receive_whole_map(
    tx: &Transaction<'_>, generation: &str, owner: RecordOwner<'_>, body: &[u8],
) -> StoreResult<bool> {
    let Some(row) = owner_field(tx, generation, owner, MAP_FIELD)?.filter(|row| row.kind == RecordFieldKind::Map)
        else { return Ok(false); };
    let Some(entries) = map_entries(json_value(body)?) else { return Ok(false); };
    let set: Vec<_> = entries.iter().map(|entry| (entry.name.as_ref(), &body[entry.value.clone()])).collect();
    replace_map_range(tx, generation, owner, row.id, None, None, &set)?;
    delete_pages(tx, generation, row.id)?;
    Ok(true)
}

/// The canonical size of a boundary entry. A single-entry run gives it
/// directly, even if the entry spans thousands of parts.
fn boundary_size(
    db: &Connection, generation: &str, id: FieldId, run: &Run,
    key: &str, last_run: bool,
) -> StoreResult<u64> {
    if run.entry_count == 1 {
        return Ok(run.byte_length() - u64::from(last_run));
    }
    let mut size = None;
    visit_map_entries(db, generation, id, key, &mut |found, len, _| {
        if found == key { size = Some(format::entry_len(key, len)); }
        Ok(false)
    })?;
    size.ok_or_else(damaged)
}

/// Validates a received map and, when projecting the winning unit, updates the
/// changed ranges in that same transaction. Only a changed adjacency needs the
/// last and first entries on either side of a cut.
pub(super) fn receive_map(
    db: &Connection, generation: &str, owner: RecordOwner<'_>,
    list: &PartList, apply: Option<&Transaction<'_>>,
) -> StoreResult<bool> {
    match apply {
        Some(tx) => in_savepoint(tx, || receive_map_runs(tx, generation, owner, list, Some(tx))),
        None => receive_map_runs(db, generation, owner, list, None),
    }
}

fn receive_map_runs(
    db: &Connection, generation: &str, owner: RecordOwner<'_>,
    list: &PartList, apply: Option<&Transaction<'_>>,
) -> StoreResult<bool> {
    let map_id = || -> StoreResult<_> {
        Ok(owner_field(db, generation, owner, MAP_FIELD)?.filter(|row| row.kind == RecordFieldKind::Map)
            .map(|row| row.id))
    };
    let mut id = map_id()?;
    if let Some(tx) = apply {
        if id.is_none() {
            write_field(tx, generation, owner, MAP_FIELD, Some(b"{}"))?;
            id = map_id()?;
            // An exceptional parent that cannot be split needs its whole-field writer.
            if id.is_none() { return Ok(false); }
        }
    }
    let old = if id.is_some() { map_runs(db, generation, owner)? } else { Vec::new() };
    // Two long keys can have the same first part. Match the entire run.
    let by_parts: std::collections::HashMap<_, _> = old.iter().enumerate()
        .map(|(i, run)| (run.parts.iter().map(|p| (&p.hash, p.byte_length)).collect::<Vec<_>>(), i)).collect();
    let ranges = list.runs();
    let reused: Vec<_> = ranges.iter().enumerate().map(|(index, range)| {
        let parts = &list.parts[range.clone()];
        let identity: Vec<_> = parts.iter().map(|p| (&p.hash, p.byte_length.0)).collect();
        let &i = by_parts.get(&identity)?;
        let run = &old[i];
        ((i == 0) == (index == 0) && (i + 1 == old.len()) == (index + 1 == ranges.len())
            && parts[0].entry_count.map(|n| n.0) == Some(run.entry_count)).then_some(i)
    }).collect();
    let invalid = || invalid("invalid-large-unit");
    let mut runs = Vec::with_capacity(ranges.len());
    let mut replaced = Vec::new();
    let (mut old_start, mut new_start) = (0, 0);
    let mut previous: Option<(String, Option<u64>)> = None;
    for (index, range) in ranges.iter().enumerate() {
        let parts = &list.parts[range.clone()];
        let last = index + 1 == ranges.len();
        let border = |first: &str, len: u64| -> StoreResult<()> {
            if let Some((after, room)) = &previous {
                if first <= after.as_str() || room.is_some_and(|room| len <= room) { return Err(invalid()); }
            }
            Ok(())
        };
        let after = previous.as_ref().map(|(key, _)| key.as_str());
        if let Some(i) = reused[index] {
            if i < old_start { return Err(invalid()); }
            let run = &old[i];
            let id = id.ok_or_else(damaged)?;
            if old_start < i || new_start < index {
                replaced.push(Splice { old: old_start..i, new: new_start..index });
                border(&run.first_key, boundary_size(db, generation, id, run, &run.first_key, last)?)?;
                if let Some(tx) = apply {
                    replace_map_range(tx, generation, owner, id, after, Some(&run.first_key), &[])?;
                }
            }
            previous = if !last && reused[index + 1] != Some(i + 1) {
                let key = if run.entry_count == 1 {
                    run.first_key.clone()
                } else {
                    db.prepare_cached("SELECT entry_key FROM record_entries WHERE generation=?1 AND field_id=?2
                        AND entry_key<?3 ORDER BY entry_key DESC LIMIT 1")?
                        .query_row(params![generation, id.0, old[i + 1].first_key], |row| row.get(0))?
                };
                let len = boundary_size(db, generation, id, run, &key, false)?;
                let room = run.room_after(&key, len);
                Some((key, room))
            } else { None };
            runs.push(run.clone());
            (old_start, new_start) = (i + 1, index + 1);
            continue;
        }
        let mut text = Vec::new();
        for part in parts {
            let bytes = message_pages::object_body(db, &part.hash)?.ok_or_else(invalid)?;
            if bytes.len() as u64 != part.byte_length.0 { return Err(invalid()); }
            text.extend_from_slice(&bytes);
        }
        let checked = format::check_run(&text, parts, index == 0, last).map_err(|_| invalid())?;
        let first = &checked.entries[0];
        let end = &checked.entries.last().unwrap().key;
        border(&first.key, first.entry.len() as u64)?;
        if let Some(tx) = apply {
            let set: Vec<_> = checked.entries.iter().map(|e| (e.key.as_str(), &text[e.value.clone()])).collect();
            let before = (!last).then(|| format!("{end}\0"));
            replace_map_range(tx, generation, owner, id.ok_or_else(damaged)?, after, before.as_deref(), &set)?;
        }
        runs.push(Run {
            first_key: first.key.clone(),
            entry_count: checked.entries.len() as u64,
            parts: parts.iter().map(|p| RunPart { hash: p.hash.clone(), byte_length: p.byte_length.0 }).collect(),
        });
        previous = Some((end.clone(), checked.room));
    }
    if let Some(tx) = apply {
        if old_start < old.len() || new_start < runs.len() {
            replaced.push(Splice { old: old_start..old.len(), new: new_start..runs.len() });
        }
        write_map_pages(tx, generation, owner, &old, &runs, &replaced)?;
    }
    Ok(true)
}

/// Reads entries of a map field by key in the requested order; a missing key is `None`.
pub(super) fn read_entries(
    db: &Connection,
    generation: &str,
    field: FieldId,
    keys: &[&str],
) -> StoreResult<Vec<Option<Vec<u8>>>> {
    let mut statement = db.prepare_cached(
        "SELECT value FROM record_entries WHERE generation = ?1 AND field_id = ?2 AND entry_key = ?3",
    )?;
    let mut values = Vec::with_capacity(keys.len());
    for key in keys {
        values.push(statement.query_row(params![generation, field.0, key], |row| row.get(0)).optional()?);
    }
    Ok(values)
}

/// Entries of a map field in key byte order after `after`, at most `limit`, for ordered batch
/// reads and Sync parts. A caller that needs the map order sorts by position.
#[cfg(test)]
pub(super) fn entries_after(
    db: &Connection,
    generation: &str,
    field: FieldId,
    after: Option<&str>,
    limit: usize,
) -> StoreResult<Vec<Entry>> {
    let limit = i64::try_from(limit).unwrap_or(i64::MAX);
    let entry = |row: &rusqlite::Row<'_>| Ok(Entry { key: row.get(0)?, position: row.get(1)?, value: row.get(2)? });
    let entries = match after {
        Some(after) => db
            .prepare_cached(
                "SELECT entry_key, position, value FROM record_entries
                 WHERE generation = ?1 AND field_id = ?2 AND entry_key > ?3 ORDER BY entry_key LIMIT ?4",
            )?
            .query_map(params![generation, field.0, after, limit], entry)?
            .collect::<rusqlite::Result<Vec<_>>>()?,
        None => db
            .prepare_cached(
                "SELECT entry_key, position, value FROM record_entries
                 WHERE generation = ?1 AND field_id = ?2 ORDER BY entry_key LIMIT ?3",
            )?
            .query_map(params![generation, field.0, limit], entry)?
            .collect::<rusqlite::Result<Vec<_>>>()?,
    };
    Ok(entries)
}

/// Splits a complete record body into compact body, listing, field rows
/// and entries, and returns the parent columns. Existing field rows of the owner are compared:
/// a map is compared entry by entry in one ordered pass and only differences are written, and
/// rows of fields no longer extracted are removed. A body that cannot be reproduced from a
/// split (duplicate names, a form the encoder does not reproduce) stays whole with an empty
/// listing. Verifies the reconstruction against the source and fails with `Validation` on a
/// mismatch.
pub(super) fn write_record(
    tx: &Transaction<'_>,
    generation: &str,
    owner: RecordOwner<'_>,
    body: &[u8],
) -> StoreResult<CompactRecord> {
    let text = std::str::from_utf8(body).map_err(|_| invalid("The record body is not UTF-8 text"))?;
    in_savepoint(tx, || split_record(tx, generation, owner, text))
}

/// The released row is still available. Locate its tokens before any writes, then walk the
/// selected ranges in source order. Only the compact text and member metadata are retained.
pub(super) fn upgrade_record(
    tx: &Transaction<'_>,
    generation: &str,
    owner: RecordOwner<'_>,
    body: &mut (impl Read + Seek),
    byte_length: u64,
) -> StoreResult<CompactRecord> {
    let mut fields = Vec::new();
    let mut entries = Vec::new();
    let mut map = false;
    let mut source = (&mut *body).take(byte_length.checked_add(1).ok_or_else(blob_length_mismatch)?);
    let scanned = stored_json::scan_reader(&mut source, &mut |path, lead, value, compact| {
        match path {
            [Some(name)] => {
                if owner.family == RecordFamily::Conversation && *name == MAP_FIELD {
                    map = lead == b'{' && compact;
                }
                fields.push(MemberSpan { name: (*name).to_owned().into(), value });
            }
            [Some(MAP_FIELD), Some(key)] if owner.family == RecordFamily::Conversation => {
                entries.push(MemberSpan { name: (*key).to_owned().into(), value });
            }
            _ => {}
        }
    });
    // Even an invalid document must contribute its entire original body to the upgrade digest.
    std::io::copy(&mut source, &mut std::io::sink())?;
    if source.limit() != 1 {
        return Err(blob_length_mismatch());
    }
    match scanned {
        Ok(false) if distinct(&fields) => {
            fields.retain(|span| extracted(owner.family, &span.name, span.value.len(), false));
        }
        Ok(_) | Err(StoreError::Validation { .. }) => fields.clear(),
        Err(error) => return Err(error),
    }
    map = map && distinct(&entries);
    let length = usize::try_from(byte_length).map_err(|_| blob_length_mismatch())?;
    let retained = length - fields.iter().map(|field| field.value.len()).sum::<usize>();
    let compact_len = retained.checked_add(fields.len() * 4).ok_or_else(blob_length_mismatch)?;
    in_savepoint(tx, || {
        body.rewind()?;
        let mut source = BufReader::with_capacity(STREAM_BYTES, &mut *body);
        let mut compact = Vec::new();
        compact.try_reserve_exact(compact_len).map_err(|_| invalid("The record body is too large to read"))?;
        let mut cursor = 0;
        for field in &fields {
            let start = compact.len();
            compact.resize(start + (field.value.start - cursor), 0);
            source.read_exact(&mut compact[start..])?;
            compact.extend_from_slice(b"null");
            let size = field.value.len();
            if map && field.name == MAP_FIELD {
                let id = insert_map(tx, generation, owner, &field.name, size, entries.len())?;
                cursor = field.value.start;
                for (position, entry) in entries.iter().enumerate() {
                    source.seek_relative((entry.value.start - cursor) as i64)?;
                    insert_range(tx, Stored::Entry, &mut source, entry.value.len(), |payload| {
                        insert_entry_row(tx, generation, id, &entry.name, position as i64, payload)
                    })?;
                    cursor = entry.value.end;
                }
                source.seek_relative((field.value.end - cursor) as i64)?;
            } else {
                insert_range(tx, Stored::Payload, &mut source, size, |payload| {
                    insert_json(tx, generation, owner, &field.name, payload)
                })?;
            }
            cursor = field.value.end;
        }
        let start = compact.len();
        compact.resize(compact_len, 0);
        source.read_exact(&mut compact[start..])?;
        drop(entries);
        let compact = String::from_utf8(compact).map_err(|_| invalid("The record body is not UTF-8 text"))?;
        let external_fields = serde_json::to_string(&fields.iter().map(|span| span.name.as_ref()).collect::<Vec<_>>())?;
        let plan = plan_record(tx, generation, owner, &compact, &external_fields)?;
        stored_json::verify_source(body, |out| emit(tx, &compact, &plan, out).map(drop))?;
        Ok(CompactRecord { compact, external_fields })
    })
}

/// Removes every field, entry and page row of a record, entries and pages first. The caller
/// removes the parent row.
pub(super) fn delete_record(tx: &Transaction<'_>, generation: &str, owner: RecordOwner<'_>) -> StoreResult<()> {
    let owned = "SELECT field_id FROM record_fields
                 WHERE generation = ?1 AND family = ?2 AND key1 = ?3 AND key2 = ?4";
    for sql in [
        format!("DELETE FROM record_entry_pages WHERE generation = ?1 AND field_id IN ({owned})"),
        format!("DELETE FROM record_entries WHERE generation = ?1 AND field_id IN ({owned})"),
        "DELETE FROM record_fields WHERE generation = ?1 AND family = ?2 AND key1 = ?3 AND key2 = ?4".to_owned(),
    ] {
        tx.prepare_cached(&sql)?.execute(params![generation, owner.family.as_str(), owner.key1, owner.key2])?;
    }
    Ok(())
}

/// Removes the field, entry and page rows of every record of `family` whose first key is
/// `key1`, such as all conversations of a character. The caller removes the parent rows.
pub(super) fn delete_records_under(
    tx: &Transaction<'_>,
    generation: &str,
    family: RecordFamily,
    key1: &str,
) -> StoreResult<()> {
    let owned = "SELECT field_id FROM record_fields WHERE generation = ?1 AND family = ?2 AND key1 = ?3";
    for sql in [
        format!("DELETE FROM record_entry_pages WHERE generation = ?1 AND field_id IN ({owned})"),
        format!("DELETE FROM record_entries WHERE generation = ?1 AND field_id IN ({owned})"),
        "DELETE FROM record_fields WHERE generation = ?1 AND family = ?2 AND key1 = ?3".to_owned(),
    ] {
        tx.prepare_cached(&sql)?.execute(params![generation, family.as_str(), key1])?;
    }
    Ok(())
}

/// Moves a record's field rows to a new identity of the same family; entries and pages follow
/// through their field IDs. The caller renames the parent row in the same transaction. Fails
/// with `Validation` when the families differ or the new identity already has field rows.
pub(super) fn rekey_record(
    tx: &Transaction<'_>,
    generation: &str,
    from: RecordOwner<'_>,
    to: RecordOwner<'_>,
) -> StoreResult<()> {
    if from.family != to.family {
        return Err(invalid("A record cannot move to another family"));
    }
    if !owner_fields(tx, generation, to)?.is_empty() {
        return Err(invalid("The new record identity already has stored fields"));
    }
    tx.prepare_cached(
        "UPDATE record_fields SET key1 = ?5, key2 = ?6
         WHERE generation = ?1 AND family = ?2 AND key1 = ?3 AND key2 = ?4",
    )?
    .execute(params![generation, from.family.as_str(), from.key1, from.key2, to.key1, to.key2])?;
    Ok(())
}

/// Copies a record's field, entry and page rows from one generation to another under new
/// field IDs of the destination, as a replacement does when it carries an archived character
/// over. The caller copies the parent row.
pub(super) fn copy_record(
    tx: &Transaction<'_>,
    from_generation: &str,
    to_generation: &str,
    owner: RecordOwner<'_>,
) -> StoreResult<()> {
    if !owner_fields(tx, to_generation, owner)?.is_empty() {
        return Err(invalid("The destination already has stored fields for this record"));
    }
    for row in owner_fields(tx, from_generation, owner)? {
        let id = allocate_field_id(tx, to_generation)?;
        let large = row.kind == RecordFieldKind::Json && row.byte_size > STREAM_BYTES as u64;
        let payload = if large { "zeroblob(byte_size)" } else { "payload" };
        tx.prepare_cached(&format!(
            "INSERT INTO record_fields
                 (generation, field_id, family, key1, key2, field, kind, byte_size, payload, entry_count, next_position)
             SELECT ?1, ?2, family, key1, key2, field, kind, byte_size, {payload}, entry_count, next_position
             FROM record_fields WHERE rowid = ?3",
        ))?
        .execute(params![to_generation, id.0, row.rowid])?;
        if large {
            copy_blob(tx, Stored::Payload, row.rowid, tx.last_insert_rowid(), row.byte_size)?;
        }
        tx.prepare_cached(
            "INSERT INTO record_entries (generation, field_id, entry_key, position, byte_size, value)
             SELECT ?1, ?2, entry_key, position, byte_size, value FROM record_entries
             WHERE generation = ?3 AND field_id = ?4 AND byte_size <= ?5",
        )?
        .execute(params![to_generation, id.0, from_generation, row.id.0, STREAM_BYTES as i64])?;
        let large_entries = tx
            .prepare_cached(
                "SELECT rowid, entry_key, position, byte_size FROM record_entries
                 WHERE generation = ?1 AND field_id = ?2 AND byte_size > ?3",
            )?
            .query_map(params![from_generation, row.id.0, STREAM_BYTES as i64], |entry| {
                Ok((
                    entry.get::<_, i64>(0)?,
                    entry.get::<_, String>(1)?,
                    entry.get::<_, i64>(2)?,
                    entry.get::<_, i64>(3)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for (rowid, key, position, byte_size) in large_entries {
            tx.prepare_cached(
                "INSERT INTO record_entries (generation, field_id, entry_key, position, byte_size, value)
                 VALUES (?1, ?2, ?3, ?4, ?5, zeroblob(?5))",
            )?
            .execute(params![to_generation, id.0, key, position, byte_size])?;
            copy_blob(tx, Stored::Entry, rowid, tx.last_insert_rowid(), byte_size as u64)?;
        }
        tx.prepare_cached(
            "INSERT INTO record_entry_pages (generation, field_id, first_key, entry_count, byte_length, parts)
             SELECT ?1, ?2, first_key, entry_count, byte_length, parts FROM record_entry_pages
             WHERE generation = ?3 AND field_id = ?4",
        )?
        .execute(params![to_generation, id.0, from_generation, row.id.0])?;
    }
    Ok(())
}

/// Replaces one top-level field of an existing record with an encoded value, or removes it for
/// `None`. The parent's compact body and listing change only when the field's storage changes:
/// a first extraction, a removal or a change between JSON and map. A map value is compared
/// entry by entry. Fails with `Validation` when the parent row is missing or the field must
/// stay in the compact body and the caller has to maintain the catalog.
pub(super) fn write_field(
    tx: &Transaction<'_>,
    generation: &str,
    owner: RecordOwner<'_>,
    field: &str,
    value: Option<&[u8]>,
) -> StoreResult<FieldWrite> {
    if compact_only(owner.family, field) {
        return Err(invalid("This field is written with its whole record"));
    }
    write_catalog_fields(tx, generation, owner, [(field, value)])
}

/// Conversation edits maintain the catalog columns separately and may also change an inline field.
pub(super) fn write_conversation_field(
    tx: &Transaction<'_>,
    generation: &str,
    owner: RecordOwner<'_>,
    field: &str,
    value: Option<&[u8]>,
) -> StoreResult<FieldWrite> {
    if owner.family != RecordFamily::Conversation {
        return Err(invalid("Expected a conversation"));
    }
    write_catalog_fields(tx, generation, owner, [(field, value)])
}

/// Edits for callers that maintain the catalog columns in this transaction. A batch
/// changes the compact parent once, even when several fields move into or out of it.
pub(super) fn write_catalog_fields<'a>(
    tx: &Transaction<'_>,
    generation: &str,
    owner: RecordOwner<'_>,
    edits: impl IntoIterator<Item = (&'a str, Option<&'a [u8]>)>,
) -> StoreResult<FieldWrite> {
    in_savepoint(tx, || {
        let parent = || -> StoreResult<CompactRecord> {
            let (compact, external_fields) = read_parent(tx, generation, owner)?.ok_or_else(missing_record)?;
            Ok(CompactRecord { compact, external_fields })
        };
        let mut record = parent()?;
        let mut dirty = false;
        let mut result = FieldWrite::Unchanged;
        for (field, bytes) in edits {
            let value = bytes.map(json_value).transpose()?;
            let token = match value {
                Some(value) => stored_json::holds_raw_value_token(value, Depth::Unlimited).map_err(|_| not_json())?,
                None => false,
            };
            if !token {
                if let Some(written) = write_field_in_place(tx, generation, owner, field, value, &mut record, &mut dirty)? {
                    if written == FieldWrite::Changed { result = written; }
                    continue;
                }
            }
            // An exceptional rewrite reads the current parent and can change its extraction list.
            if dirty {
                update_parent(tx, generation, owner, &record)?;
                dirty = false;
            }
            if rewrite_whole(tx, generation, owner, field, value)? == FieldWrite::Changed {
                result = FieldWrite::Changed;
                record = parent()?;
            }
        }
        if dirty { update_parent(tx, generation, owner, &record)?; }
        Ok(result)
    })
}

/// Drops equal values and updates the index from the ranges containing changed keys.
pub(super) fn edit_map(
    tx: &Transaction<'_>,
    generation: &str,
    owner: RecordOwner<'_>,
    field: &str,
    edit: &MapEdit<'_>,
) -> StoreResult<MapEditOutcome> {
    edit_entries(tx, generation, owner, field, edit, true)
}

/// Incoming map runs supply their own checked index in the same transaction.
pub(super) fn edit_map_entries(
    tx: &Transaction<'_>,
    generation: &str,
    owner: RecordOwner<'_>,
    field: &str,
    edit: &MapEdit<'_>,
) -> StoreResult<MapEditOutcome> {
    edit_entries(tx, generation, owner, field, edit, false)
}

fn edit_entries(
    tx: &Transaction<'_>,
    generation: &str,
    owner: RecordOwner<'_>,
    field: &str,
    edit: &MapEdit<'_>,
    index: bool,
) -> StoreResult<MapEditOutcome> {
    let mut named = HashSet::new();
    for (key, _) in edit.set {
        if !named.insert(*key) {
            return Err(invalid("A map key is set twice"));
        }
    }
    if edit.delete.iter().any(|key| named.contains(key)) {
        return Err(invalid("A map key is both set and deleted"));
    }
    let values = edit
        .set
        .iter()
        .map(|(_, value)| {
            let value = json_value(value)?;
            stored_json::holds_raw_value_token(value, Depth::Unlimited).map_err(|_| not_json())?;
            Ok(value)
        })
        .collect::<StoreResult<Vec<_>>>()?;
    let Some(row) = owner_field(tx, generation, owner, field)? else {
        return Ok(MapEditOutcome::NotAMap);
    };
    if row.kind != RecordFieldKind::Map {
        return Ok(MapEditOutcome::NotAMap);
    }
    in_savepoint(tx, || {
        let mut count = row.entry_count.ok_or_else(damaged)?;
        let mut next = row.next_position.ok_or_else(damaged)?;
        // The members' bytes without the braces and separating commas.
        let mut members = row.byte_size.checked_sub(2 + count.saturating_sub(1)).ok_or_else(damaged)?;
        let mut changed = Vec::new();
        for key in edit.delete {
            if let Some(stored) = entry_meta(tx, generation, row.id, key)? {
                tx.prepare_cached("DELETE FROM record_entries WHERE rowid = ?1")?.execute([stored.rowid])?;
                members = members.checked_sub(encoded_len(key)? + 1 + stored.byte_size).ok_or_else(damaged)?;
                count = count.checked_sub(1).ok_or_else(damaged)?;
                changed.push(*key);
            }
        }
        for ((key, _), value) in edit.set.iter().zip(values) {
            match entry_meta(tx, generation, row.id, key)? {
                Some(stored) => {
                    if stored_equals(tx, Stored::Entry, stored.rowid, stored.byte_size, value.as_bytes())? {
                        continue;
                    }
                    update_entry(tx, stored.rowid, stored.position, value.as_bytes())?;
                    members = (members + value.len() as u64).checked_sub(stored.byte_size).ok_or_else(damaged)?;
                }
                None => {
                    insert_entry(tx, generation, row.id, key, next, value.as_bytes())?;
                    next += 1;
                    count += 1;
                    members += encoded_len(key)? + 1 + value.len() as u64;
                }
            }
            changed.push(*key);
        }
        if changed.is_empty() {
            return Ok(MapEditOutcome::Unchanged);
        }
        let byte_size = 2 + members + count.saturating_sub(1);
        set_map_header(tx, row.rowid, byte_size, count, next)?;
        if index {
            update_map_pages(tx, generation, &row, byte_size, count, &changed)?;
        }
        Ok(MapEditOutcome::Changed { byte_size, entry_count: count })
    })
}

/// An index is usable only as a complete set of runs. A missing row or a collected part
/// makes the next capture rebuild from the entries.
pub(super) fn map_runs(db: &Connection, generation: &str, owner: RecordOwner<'_>) -> StoreResult<Vec<Run>> {
    match owner_field(db, generation, owner, MAP_FIELD)? {
        Some(row) if row.kind == RecordFieldKind::Map => indexed_runs(db, generation, &row),
        _ => Ok(Vec::new()),
    }
}

fn indexed_runs(db: &Connection, generation: &str, row: &FieldRow) -> StoreResult<Vec<Run>> {
    let mut statement = db.prepare_cached(
        "SELECT first_key, entry_count, byte_length, parts FROM record_entry_pages
         WHERE generation = ?1 AND field_id = ?2 ORDER BY first_key",
    )?;
    let mut rows = statement.query(params![generation, row.id.0])?;
    let mut runs = Vec::new();
    let mut count = 0u64;
    while let Some(page) = rows.next()? {
        let mut run = Run { first_key: page.get(0)?, entry_count: page.get::<_, i64>(1)? as u64, parts: Vec::new() };
        for part in blob_bytes(page.get_ref(3)?)?.chunks_exact(PART_RECORD_BYTES) {
            let byte_length = u64::from_be_bytes(part[32..].try_into().unwrap());
            if !(1..=format::MAX_PART_BYTES as u64).contains(&byte_length) {
                return Ok(Vec::new());
            }
            run.parts.push(RunPart { hash: hex::encode(&part[..32]), byte_length });
        }
        if page.get::<_, i64>(2)? as u64 != run.byte_length() {
            return Ok(Vec::new());
        }
        count = count.saturating_add(run.entry_count);
        runs.push(run);
    }
    if runs.is_empty() || Some(count) != row.entry_count {
        return Ok(Vec::new());
    }
    let hashes: Vec<_> = runs.iter().flat_map(|run| run.parts.iter().map(|p| p.hash.as_str())).collect();
    if !message_pages::retained_objects_present(db, &hashes)? {
        return Ok(Vec::new());
    }
    Ok(runs)
}

pub(super) fn write_map_pages(
    db: &Connection,
    generation: &str,
    owner: RecordOwner<'_>,
    old: &[Run],
    runs: &[Run],
    replaced: &[Splice],
) -> StoreResult<()> {
    let row = owner_field(db, generation, owner, MAP_FIELD)?.ok_or_else(damaged)?;
    if row.entry_count != Some(runs.iter().map(|run| run.entry_count).sum()) {
        return Err(damaged());
    }
    splice_pages(db, generation, row.id, old, runs, replaced)
}

/// Rows before and after a changed cut often survive a splice unchanged.
fn splice_pages(
    db: &Connection,
    generation: &str,
    field: FieldId,
    old: &[Run],
    runs: &[Run],
    replaced: &[Splice],
) -> StoreResult<()> {
    if old.is_empty() {
        delete_pages(db, generation, field)?;
    }
    let mut remove = db.prepare_cached(
        "DELETE FROM record_entry_pages WHERE generation = ?1 AND field_id = ?2 AND first_key = ?3",
    )?;
    let mut insert = db.prepare_cached(
        "INSERT INTO record_entry_pages (generation, field_id, first_key, entry_count, byte_length, parts)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
    )?;
    for splice in replaced {
        let before = &old[splice.old.clone()];
        let after = &runs[splice.new.clone()];
        let contains = |items: &[Run], run: &Run| {
            items.binary_search_by(|other| other.first_key.cmp(&run.first_key))
                .is_ok_and(|index| items[index] == *run)
        };
        for run in before.iter().filter(|run| !contains(after, run)) {
            remove.execute(params![generation, field.0, run.first_key])?;
        }
        for run in after.iter().filter(|run| !contains(before, run)) {
            let mut parts = Vec::with_capacity(run.parts.len() * PART_RECORD_BYTES);
            for part in &run.parts {
                parts.extend_from_slice(&hex::decode(&part.hash).map_err(|_| damaged())?);
                parts.extend_from_slice(&part.byte_length.to_be_bytes());
            }
            insert.execute(params![generation, field.0, run.first_key, run.entry_count as i64, run.byte_length() as i64, parts])?;
        }
    }
    Ok(())
}

/// The common large value is a JSON string. Only Unicode and slash escapes can spell
/// a character differently from serde_json. Scan in bounded blocks before streaming it.
fn direct_string(blob: &rusqlite::blob::Blob<'_>, buffer: &mut Vec<u8>) -> StoreResult<bool> {
    let mut edge = [0];
    if blob.len() < 2 {
        return Ok(false);
    }
    for offset in [0, blob.len() - 1] {
        blob.read_at_exact(&mut edge, offset)?;
        if edge != [b'"'] {
            return Ok(false);
        }
    }
    buffer.resize(STREAM_BYTES, 0);
    let mut slash = false;
    for offset in (0..blob.len()).step_by(STREAM_BYTES) {
        let block = &mut buffer[..STREAM_BYTES.min(blob.len() - offset)];
        blob.read_at_exact(block, offset)?;
        for &byte in block.iter() {
            if slash && matches!(byte, b'u' | b'/') {
                return Ok(false);
            }
            slash = !slash && byte == b'\\';
        }
    }
    Ok(true)
}

/// Visit a key range in Sync order. Lengths sent to the cutter are canonical. The returned
/// length counts stored bytes for checking the field header on a full pass.
pub(super) fn visit_map_entries(
    db: &Connection,
    generation: &str,
    field: FieldId,
    from: &str,
    visit: &mut Visit<'_, StoreError>,
) -> StoreResult<u64> {
    let mut statement = db.prepare_cached(
        "SELECT entry_key, rowid, byte_size, CASE WHEN byte_size <= ?4 THEN value END FROM record_entries
         WHERE generation = ?1 AND field_id = ?2 AND entry_key >= ?3 ORDER BY entry_key",
    )?;
    let mut rows = statement.query(params![generation, field.0, from, STREAM_BYTES as i64])?;
    let mut buffer = Vec::new();
    let mut canonical = Vec::new();
    let mut size = 1;
    while let Some(entry) = rows.next()? {
        let key = entry.get_ref(0)?.as_str().map_err(|_| damaged())?;
        let bytes = entry.get::<_, i64>(2)? as u64;
        size += format::entry_len(key, bytes);
        let value = if bytes > STREAM_BYTES as u64 {
            let mut blob = db.blob_open(rusqlite::MAIN_DB, "record_entries", "value", entry.get(1)?, true)?;
            if blob.len() as u64 != bytes {
                return Err(damaged());
            }
            if direct_string(&blob, &mut buffer)? {
                if !visit(key, bytes, &mut blob)? {
                    break;
                }
                continue;
            }
            buffer.resize(blob.len(), 0);
            blob.read_at_exact(&mut buffer, 0)?;
            &buffer[..]
        } else {
            blob_bytes(entry.get_ref(3)?)?
        };
        let text = json_value(value)?;
        canonical.clear();
        Document::parse(text, Depth::Unlimited)?.value().write_canonical(&mut canonical)?;
        if !visit(key, canonical.len() as u64, &mut canonical.as_slice())? {
            break;
        }
    }
    Ok(size)
}

fn update_map_pages(
    db: &Connection,
    generation: &str,
    previous: &FieldRow,
    byte_size: u64,
    count: u64,
    changed: &[&str],
) -> StoreResult<()> {
    if byte_size <= MAP_ROW_LIMIT {
        return delete_pages(db, generation, previous.id);
    }
    let old = indexed_runs(db, generation, previous)?;
    let (runs, _) = encode_map(db, generation, previous.id, byte_size, count, &old, changed)?;
    if runs.is_empty() {
        delete_pages(db, generation, previous.id)?;
    }
    Ok(())
}

/// Keep a possible inline row until the first cuts exceed the limit. A stored number, for
/// example, can have a different byte length from its canonical Sync representation.
fn encode_map(
    db: &Connection,
    generation: &str,
    field: FieldId,
    byte_size: u64,
    count: u64,
    old: &[Run],
    changed: &[&str],
) -> StoreResult<(Vec<Run>, Vec<u8>)> {
    let mut held = Vec::new();
    let mut encoded = 0;
    let update = format::reencode_map(
        old,
        changed,
        |from, visit| {
            let stored = visit_map_entries(db, generation, field, from, visit)?;
            if old.is_empty() && stored != byte_size {
                return Err(damaged());
            }
            Ok(())
        },
        |hash, bytes| {
            #[cfg(test)]
            super::hash_work::observe("native_map_part", bytes.len());
            encoded += bytes.len() as u64;
            if encoded <= MAP_ROW_LIMIT {
                held.push((hash.to_owned(), bytes.to_vec()));
                Ok(())
            } else {
                value_parts::store_part(db, hash, bytes)
            }
        },
    )?;
    if update.runs.iter().map(|run| run.entry_count).sum::<u64>() != count {
        return Err(damaged());
    }
    if update.runs.iter().map(Run::byte_length).sum::<u64>() <= MAP_ROW_LIMIT {
        return Ok((Vec::new(), held.into_iter().flat_map(|(_, bytes)| bytes).collect()));
    }
    for (hash, bytes) in held {
        value_parts::store_part(db, &hash, &bytes)?;
    }
    splice_pages(db, generation, field, old, &update.runs, &update.replaced)?;
    Ok((update.runs, Vec::new()))
}

/// Capture only the local index when it is complete. The first capture after migration or
/// collection rebuilds it in one ordered pass. Other forms follow the ordinary field reader.
pub(super) fn capture_map(
    db: &Connection,
    generation: &str,
    owner: RecordOwner<'_>,
) -> StoreResult<Option<UnitValue>> {
    let Some(row) = owner_field(db, generation, owner, MAP_FIELD)? else {
        return Ok(None);
    };
    if row.kind != RecordFieldKind::Map {
        return Ok(None);
    }
    let count = row.entry_count.ok_or_else(damaged)?;
    if count == 0 {
        if row.byte_size != 2 {
            return Err(damaged());
        }
        return Ok(Some(UnitValue::inline(b"{}")?));
    }
    let mut runs = indexed_runs(db, generation, &row)?;
    if runs.is_empty() {
        let (built, inline) = encode_map(db, generation, row.id, row.byte_size, count, &[], &[""])?;
        if built.is_empty() {
            return Ok(Some(UnitValue::inline(&inline)?));
        }
        runs = built;
    }
    Ok(Some(value_parts::store_list(db, &PartList::map(&runs), &[])?))
}

/// Validates one record with the rules of `stream_record`, reading every field and entry.
#[cfg(test)]
pub(super) fn validate_record(db: &Connection, generation: &str, owner: RecordOwner<'_>) -> StoreResult<()> {
    stream_record(db, generation, owner, &mut std::io::sink()).map(|_| ())
}

/// Validates every record of a generation and also fails on field, entry and page rows whose
/// owner or field is missing.
#[cfg(test)]
pub(super) fn validate_generation(db: &Connection, generation: &str) -> StoreResult<()> {
    let parents = [
        (RecordFamily::Character, "SELECT character_id, '' FROM characters WHERE generation = ?1"),
        (RecordFamily::Conversation, "SELECT character_id, conversation_id FROM conversations WHERE generation = ?1"),
        (RecordFamily::Preset, "SELECT preset_id, '' FROM bot_presets WHERE generation = ?1"),
    ];
    for (family, sql) in parents {
        let keys = db
            .prepare_cached(sql)?
            .query_map([generation], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for (key1, key2) in &keys {
            validate_record(db, generation, RecordOwner { family, key1, key2 })?;
        }
    }
    let orphaned: bool = db.prepare_cached(
        "SELECT EXISTS(SELECT 1 FROM record_fields f WHERE f.generation = ?1 AND CASE f.family
             WHEN 'character' THEN NOT EXISTS(SELECT 1 FROM characters c
                 WHERE c.generation = f.generation AND c.character_id = f.key1)
             WHEN 'conversation' THEN NOT EXISTS(SELECT 1 FROM conversations c
                 WHERE c.generation = f.generation AND c.character_id = f.key1 AND c.conversation_id = f.key2)
             ELSE NOT EXISTS(SELECT 1 FROM bot_presets p
                 WHERE p.generation = f.generation AND p.preset_id = f.key1) END)
         OR EXISTS(SELECT 1 FROM record_entries e WHERE e.generation = ?1 AND NOT EXISTS(
             SELECT 1 FROM record_fields f WHERE f.generation = e.generation AND f.field_id = e.field_id AND f.kind = 1))
         OR EXISTS(SELECT 1 FROM record_entry_pages p WHERE p.generation = ?1 AND NOT EXISTS(
             SELECT 1 FROM record_fields f WHERE f.generation = p.generation AND f.field_id = p.field_id AND f.kind = 1))",
    )?
    .query_row([generation], |row| row.get(0))?;
    if orphaned {
        return Err(damaged());
    }
    Ok(())
}

/// Allocates the next unused field ID of a generation. Call only inside the writer transaction.
pub(super) fn allocate_field_id(tx: &Transaction<'_>, generation: &str) -> StoreResult<FieldId> {
    let id = tx
        .prepare_cached("SELECT COALESCE(MAX(field_id), 0) + 1 FROM record_fields WHERE generation = ?1")?
        .query_row([generation], |row| row.get(0))?;
    Ok(FieldId(id))
}

/// Fills a BLOB column of a row inserted with `zeroblob(byte_length)` from a reader through
/// incremental I/O, so the value is never bound or held whole. Fails with `Validation` when the
/// reader yields fewer or more bytes. The handle is closed before returning.
pub(super) fn fill_blob(
    db: &Connection,
    table: &'static str,
    column: &'static str,
    rowid: i64,
    source: &mut dyn Read,
    byte_length: u64,
) -> StoreResult<()> {
    let mut blob = db.blob_open(rusqlite::MAIN_DB, table, column, rowid, false)?;
    if blob.len() as u64 != byte_length {
        return Err(blob_length_mismatch());
    }
    let mut buffer = vec![0u8; 64 * 1024];
    let mut written = 0u64;
    loop {
        let read = match source.read(&mut buffer) {
            Ok(read) => read,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error.into()),
        };
        if read == 0 {
            break;
        }
        if written + read as u64 > byte_length {
            return Err(blob_length_mismatch());
        }
        blob.write_all(&buffer[..read])?;
        written += read as u64;
    }
    if written != byte_length {
        return Err(blob_length_mismatch());
    }
    blob.close()?;
    Ok(())
}

fn blob_length_mismatch() -> StoreError {
    StoreError::Validation {
        message: "The stored value length does not match its source".to_owned(),
    }
}

/// Values longer than this are written through `zeroblob` and incremental I/O and read in
/// steps of this size, so a large value is never bound or fetched whole.
const STREAM_BYTES: usize = 64 * 1024;

/// The nesting a body may have to be split. A deeper body stays whole and is read as the
/// released writer reads it.
const SPLIT_DEPTH: Depth = Depth::Limited;

fn invalid(message: &str) -> StoreError {
    StoreError::Validation { message: message.to_owned() }
}

fn damaged() -> StoreError {
    invalid("The stored record does not match its field rows")
}

fn missing_record() -> StoreError {
    invalid("The record does not exist")
}

fn not_json() -> StoreError {
    invalid("The value is not one JSON value")
}

fn json_value(value: &[u8]) -> StoreResult<&str> {
    std::str::from_utf8(value).map_err(|_| not_json())
}

/// Whether a record field stays in the compact body.
pub(crate) fn compact_only(family: RecordFamily, field: &str) -> bool {
    COMPACT_ONLY.iter().any(|(listed, name)| *listed == family && *name == field)
}

/// Whether a present field is stored as a field row: always for the conversation fields that
/// are always extracted, for a field that already has a row, so a value never moves back on
/// shrinking, and for a value above the extraction size.
fn extracted(family: RecordFamily, field: &str, value_bytes: usize, stored: bool) -> bool {
    !compact_only(family, field)
        && (stored
            || (family == RecordFamily::Conversation && ALWAYS_EXTRACTED.contains(&field))
            || value_bytes > EXTRACTION_BYTES)
}

fn encoded_len(key: &str) -> StoreResult<u64> {
    Ok(serde_json::to_vec(key)?.len() as u64)
}

fn distinct(spans: &[MemberSpan<'_>]) -> bool {
    let mut names = HashSet::new();
    spans.iter().all(|span| names.insert(span.name.as_ref()))
}

/// Runs a write in a savepoint that is rolled back when it fails, so a failed write leaves the
/// caller's transaction as it was.
fn in_savepoint<T>(tx: &Transaction<'_>, write: impl FnOnce() -> StoreResult<T>) -> StoreResult<T> {
    tx.execute_batch("SAVEPOINT record_fields_write")?;
    match write() {
        Ok(value) => {
            tx.execute_batch("RELEASE record_fields_write")?;
            Ok(value)
        }
        Err(error) => {
            tx.execute_batch("ROLLBACK TO record_fields_write; RELEASE record_fields_write")?;
            Err(error)
        }
    }
}

fn parent_query(family: RecordFamily, columns: &str) -> String {
    let (table, _) = family.parent();
    let key = match family {
        RecordFamily::Character => "character_id = ?2 AND ?3 = ''",
        RecordFamily::Conversation => "character_id = ?2 AND conversation_id = ?3",
        RecordFamily::Preset => "preset_id = ?2 AND ?3 = ''",
    };
    format!("SELECT {columns} FROM {table} WHERE generation = ?1 AND {key}")
}

/// The parent row's compact body and listing.
fn read_parent(db: &Connection, generation: &str, owner: RecordOwner<'_>) -> StoreResult<Option<(String, String)>> {
    let (_, column) = owner.family.parent();
    Ok(db
        .prepare_cached(&parent_query(owner.family, &format!("{column}, external_fields")))?
        .query_row(params![generation, owner.key1, owner.key2], |row| Ok((row.get(0)?, row.get(1)?)))
        .optional()?)
}

#[cfg(test)]
fn read_listing(db: &Connection, generation: &str, owner: RecordOwner<'_>) -> StoreResult<Option<String>> {
    Ok(db
        .prepare_cached(&parent_query(owner.family, "external_fields"))?
        .query_row(params![generation, owner.key1, owner.key2], |row| row.get(0))
        .optional()?)
}

fn update_parent(
    tx: &Transaction<'_>,
    generation: &str,
    owner: RecordOwner<'_>,
    record: &CompactRecord,
) -> StoreResult<()> {
    let (table, column) = owner.family.parent();
    let key = match owner.family {
        RecordFamily::Character => "character_id = ?2 AND ?3 = ''",
        RecordFamily::Conversation => "character_id = ?2 AND conversation_id = ?3",
        RecordFamily::Preset => "preset_id = ?2 AND ?3 = ''",
    };
    let updated = tx
        .prepare_cached(&format!(
            "UPDATE {table} SET {column} = ?4, external_fields = ?5 WHERE generation = ?1 AND {key}"
        ))?
        .execute(params![generation, owner.key1, owner.key2, record.compact, record.external_fields])?;
    if updated != 1 {
        return Err(missing_record());
    }
    Ok(())
}

/// The extracted names of a parent row: a JSON array of distinct strings.
fn parse_listing(listing: &str) -> StoreResult<Vec<String>> {
    let names: Vec<String> = serde_json::from_str(listing).map_err(|_| damaged())?;
    let mut seen = HashSet::new();
    if !names.iter().all(|name| seen.insert(name.as_str())) {
        return Err(damaged());
    }
    Ok(names)
}

/// The members of a split compact body, checked against its listing: distinct names, each
/// listed name in listing order with a `null` placeholder.
fn split_spans<'a>(compact: &'a str, listed: &[String]) -> StoreResult<Vec<MemberSpan<'a>>> {
    let spans = match stored_json::member_spans(compact, SPLIT_DEPTH) {
        Ok(Some(spans)) if distinct(&spans) => spans,
        _ => return Err(damaged()),
    };
    let mut previous = None;
    for name in listed {
        let index = spans.iter().position(|span| span.name == name.as_str()).ok_or_else(damaged)?;
        if previous.is_some_and(|previous| previous >= index) || &compact[spans[index].value.clone()] != "null" {
            return Err(damaged());
        }
        previous = Some(index);
    }
    Ok(spans)
}

/// Where a top-level field's value is stored.
enum Source {
    Row(FieldRow),
    /// The value token in the compact body, or, for a body kept whole, the value a parse reads.
    Body(String),
    Absent,
}

/// Locates the named fields of a record, checking the listing, the placeholders and the field
/// row of each listed name, but no other field.
fn field_sources(
    db: &Connection,
    generation: &str,
    owner: RecordOwner<'_>,
    compact: &str,
    listed: &[String],
    fields: &[&str],
) -> StoreResult<Vec<Source>> {
    if listed.is_empty() {
        let document = Document::parse(compact, Depth::Unlimited)?;
        let object = document.value().object()?;
        return fields
            .iter()
            .map(|field| {
                if owner_field(db, generation, owner, field)?.is_some() {
                    return Err(damaged());
                }
                Ok(match object.as_ref().and_then(|object| object.get(field)) {
                    Some(value) => Source::Body(value.as_text().to_owned()),
                    None => Source::Absent,
                })
            })
            .collect();
    }
    let spans = split_spans(compact, listed)?;
    fields
        .iter()
        .map(|field| {
            if listed.iter().any(|name| name == field) {
                return Ok(Source::Row(owner_field(db, generation, owner, field)?.ok_or_else(damaged)?));
            }
            Ok(match spans.iter().find(|span| span.name == *field) {
                Some(span) => Source::Body(compact[span.value.clone()].to_owned()),
                None => Source::Absent,
            })
        })
        .collect()
}

/// One `record_fields` row without its payload.
struct FieldRow {
    rowid: i64,
    id: FieldId,
    name: String,
    kind: RecordFieldKind,
    byte_size: u64,
    entry_count: Option<u64>,
    next_position: Option<i64>,
}

const FIELD_ROW: &str = "SELECT rowid, field_id, field, kind, byte_size, entry_count, next_position
     FROM record_fields WHERE generation = ?1 AND family = ?2 AND key1 = ?3 AND key2 = ?4";

fn field_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<(i64, i64, String, i64, i64, Option<i64>, Option<i64>)> {
    Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?, row.get(6)?))
}

fn to_field_row(
    (rowid, id, name, kind, byte_size, entry_count, next_position): (
        i64,
        i64,
        String,
        i64,
        i64,
        Option<i64>,
        Option<i64>,
    ),
) -> StoreResult<FieldRow> {
    Ok(FieldRow {
        rowid,
        id: FieldId(id),
        name,
        kind: RecordFieldKind::from_code(kind)?,
        byte_size: byte_size as u64,
        entry_count: entry_count.map(|count| count as u64),
        next_position,
    })
}

fn owner_fields(db: &Connection, generation: &str, owner: RecordOwner<'_>) -> StoreResult<Vec<FieldRow>> {
    db.prepare_cached(FIELD_ROW)?
        .query_map(params![generation, owner.family.as_str(), owner.key1, owner.key2], field_row)?
        .map(|row| to_field_row(row?))
        .collect()
}

fn owner_field(
    db: &Connection,
    generation: &str,
    owner: RecordOwner<'_>,
    field: &str,
) -> StoreResult<Option<FieldRow>> {
    db.prepare_cached(&format!("{FIELD_ROW} AND field = ?5"))?
        .query_row(params![generation, owner.family.as_str(), owner.key1, owner.key2, field], field_row)
        .optional()?
        .map(to_field_row)
        .transpose()
}

/// A stored value column, read and written by rowid.
#[derive(Clone, Copy)]
enum Stored {
    Payload,
    Entry,
}

impl Stored {
    fn table(self) -> &'static str {
        match self {
            Self::Payload => "record_fields",
            Self::Entry => "record_entries",
        }
    }

    fn column(self) -> &'static str {
        match self {
            Self::Payload => "payload",
            Self::Entry => "value",
        }
    }

    fn select(self) -> &'static str {
        match self {
            Self::Payload => "SELECT payload FROM record_fields WHERE rowid = ?1",
            Self::Entry => "SELECT value FROM record_entries WHERE rowid = ?1",
        }
    }
}

/// Writes a stored value: a small one from its row, a large one through incremental I/O.
fn write_stored(db: &Connection, stored: Stored, rowid: i64, byte_size: u64, out: &mut dyn Write) -> StoreResult<()> {
    if byte_size <= STREAM_BYTES as u64 {
        let mut statement = db.prepare_cached(stored.select())?;
        let mut rows = statement.query([rowid])?;
        let row = rows.next()?.ok_or_else(damaged)?;
        let bytes = blob_bytes(row.get_ref(0)?)?;
        if bytes.len() as u64 != byte_size {
            return Err(damaged());
        }
        out.write_all(bytes)?;
        return Ok(());
    }
    let mut blob = db.blob_open(rusqlite::MAIN_DB, stored.table(), stored.column(), rowid, true)?;
    if blob.len() as u64 != byte_size {
        return Err(damaged());
    }
    let mut buffer = vec![0u8; STREAM_BYTES];
    loop {
        let read = blob.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        out.write_all(&buffer[..read])?;
    }
    blob.close()?;
    Ok(())
}

/// Whether a stored value equals `expected`, compared without loading a large value whole.
fn stored_equals(db: &Connection, stored: Stored, rowid: i64, byte_size: u64, expected: &[u8]) -> StoreResult<bool> {
    if byte_size != expected.len() as u64 {
        return Ok(false);
    }
    let mut matches = Matches::new(expected);
    match write_stored(db, stored, rowid, byte_size, &mut matches) {
        Ok(()) => Ok(true),
        Err(_) if matches.mismatch => Ok(false),
        Err(error) => Err(error),
    }
}

fn copy_blob(tx: &Transaction<'_>, stored: Stored, from: i64, to: i64, byte_size: u64) -> StoreResult<()> {
    let mut source = tx.blob_open(rusqlite::MAIN_DB, stored.table(), stored.column(), from, true)?;
    fill_blob(tx, stored.table(), stored.column(), to, &mut source, byte_size)?;
    source.close()?;
    Ok(())
}

fn blob_bytes(value: ValueRef<'_>) -> StoreResult<&[u8]> {
    match value {
        ValueRef::Blob(bytes) => Ok(bytes),
        _ => Err(damaged()),
    }
}

/// A value bound into an insert or update: the bytes of a small value, or `zeroblob` of a
/// large one's length, which `fill` then writes through incremental I/O.
enum Payload<'a> {
    Bound(&'a [u8]),
    Sized(i32),
}

impl<'a> Payload<'a> {
    fn of(value: &'a [u8]) -> StoreResult<Self> {
        if value.len() <= STREAM_BYTES {
            return Ok(Self::Bound(value));
        }
        Self::sized(value.len())
    }

    fn sized(size: usize) -> StoreResult<Self> {
        Ok(Self::Sized(i32::try_from(size).map_err(|_| invalid("The value is too large to store"))?))
    }

    fn len(&self) -> i64 {
        match self {
            Self::Bound(value) => value.len() as i64,
            Self::Sized(length) => i64::from(*length),
        }
    }

    fn fill(&self, tx: &Transaction<'_>, stored: Stored, rowid: i64, value: &[u8]) -> StoreResult<()> {
        match self {
            Self::Bound(_) => Ok(()),
            Self::Sized(_) => {
                fill_blob(tx, stored.table(), stored.column(), rowid, &mut &value[..], value.len() as u64)
            }
        }
    }
}

impl ToSql for Payload<'_> {
    fn to_sql(&self) -> rusqlite::Result<ToSqlOutput<'_>> {
        Ok(match self {
            Self::Bound(bytes) => ToSqlOutput::Borrowed(ValueRef::Blob(bytes)),
            Self::Sized(length) => ToSqlOutput::ZeroBlob(*length),
        })
    }
}

/// A sink that accepts only the bytes of `expected`, in order.
struct Matches<'a> {
    expected: &'a [u8],
    offset: usize,
    mismatch: bool,
}

impl<'a> Matches<'a> {
    fn new(expected: &'a [u8]) -> Self {
        Self { expected, offset: 0, mismatch: false }
    }
}

impl Write for Matches<'_> {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        let end = self.offset + bytes.len();
        if self.expected.get(self.offset..end) != Some(bytes) {
            self.mismatch = true;
            return Err(std::io::Error::other("the stored bytes differ"));
        }
        self.offset = end;
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// One `record_entries` row without its value.
struct EntryRow {
    rowid: i64,
    key: String,
    position: i64,
    byte_size: u64,
}

fn entry_meta(db: &Connection, generation: &str, field: FieldId, key: &str) -> StoreResult<Option<EntryRow>> {
    Ok(db
        .prepare_cached(
            "SELECT rowid, position, byte_size FROM record_entries
             WHERE generation = ?1 AND field_id = ?2 AND entry_key = ?3",
        )?
        .query_row(params![generation, field.0, key], |row| {
            Ok(EntryRow {
                rowid: row.get(0)?,
                key: key.to_owned(),
                position: row.get(1)?,
                byte_size: row.get::<_, i64>(2)? as u64,
            })
        })
        .optional()?)
}

/// Entry rows of a map in key byte order, without values.
fn map_rows(db: &Connection, generation: &str, field: FieldId) -> StoreResult<Vec<EntryRow>> {
    Ok(db
        .prepare_cached(
            "SELECT rowid, entry_key, position, byte_size FROM record_entries
             WHERE generation = ?1 AND field_id = ?2 ORDER BY entry_key",
        )?
        .query_map(params![generation, field.0], |row| {
            Ok(EntryRow {
                rowid: row.get(0)?,
                key: row.get(1)?,
                position: row.get(2)?,
                byte_size: row.get::<_, i64>(3)? as u64,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?)
}

/// A field checked for streaming.
enum Planned {
    Json {
        rowid: i64,
        byte_size: u64,
    },
    /// Entries in position order.
    Map(Vec<EntryRow>),
}

/// A record checked for streaming: its compact body's placeholders in body order with the
/// field streamed in place of each, and the logical length.
struct Plan {
    fields: Vec<(std::ops::Range<usize>, Planned)>,
    byte_size: u64,
}

/// Checks every dependency of a record before any byte is written: the listing, the
/// placeholders, a field row for each listed name and no other, and each field's form.
fn plan_record(
    db: &Connection,
    generation: &str,
    owner: RecordOwner<'_>,
    compact: &str,
    listing: &str,
) -> StoreResult<Plan> {
    let listed = parse_listing(listing)?;
    let rows = owner_fields(db, generation, owner)?;
    if rows.len() != listed.len() {
        return Err(damaged());
    }
    if listed.is_empty() {
        return Ok(Plan { fields: Vec::new(), byte_size: compact.len() as u64 });
    }
    let spans = split_spans(compact, &listed)?;
    let mut byte_size = compact.len() as u64;
    let mut fields = Vec::with_capacity(listed.len());
    for name in &listed {
        let row = rows.iter().find(|row| row.name == *name).ok_or_else(damaged)?;
        let span = spans.iter().find(|span| span.name == name.as_str()).ok_or_else(damaged)?;
        byte_size = byte_size - 4 + row.byte_size;
        fields.push((span.value.clone(), plan_field(db, generation, row)?));
    }
    Ok(Plan { fields, byte_size })
}

/// Checks one field row: a JSON field has no entry or page rows; a map's entries have the
/// stored count, distinct positions below the next position and the stored rebuilt length.
fn plan_field(db: &Connection, generation: &str, row: &FieldRow) -> StoreResult<Planned> {
    match row.kind {
        RecordFieldKind::Json => {
            let children: bool = db
                .prepare_cached(
                    "SELECT EXISTS(SELECT 1 FROM record_entries WHERE generation = ?1 AND field_id = ?2)
                         OR EXISTS(SELECT 1 FROM record_entry_pages WHERE generation = ?1 AND field_id = ?2)",
                )?
                .query_row(params![generation, row.id.0], |row| row.get(0))?;
            if children {
                return Err(damaged());
            }
            Ok(Planned::Json { rowid: row.rowid, byte_size: row.byte_size })
        }
        RecordFieldKind::Map => {
            let mut entries = map_rows(db, generation, row.id)?;
            let next = row.next_position.ok_or_else(damaged)?;
            if Some(entries.len() as u64) != row.entry_count {
                return Err(damaged());
            }
            entries.sort_unstable_by_key(|entry| entry.position);
            let mut byte_size = 2 + (entries.len() as u64).saturating_sub(1);
            for (index, entry) in entries.iter().enumerate() {
                if entry.position >= next || index > 0 && entries[index - 1].position == entry.position {
                    return Err(damaged());
                }
                byte_size += encoded_len(&entry.key)? + 1 + entry.byte_size;
            }
            if byte_size != row.byte_size {
                return Err(damaged());
            }
            Ok(Planned::Map(entries))
        }
    }
}

fn emit(db: &Connection, compact: &str, plan: &Plan, out: &mut dyn Write) -> StoreResult<u64> {
    let mut cursor = 0;
    for (placeholder, field) in &plan.fields {
        out.write_all(&compact.as_bytes()[cursor..placeholder.start])?;
        write_planned(db, field, out)?;
        cursor = placeholder.end;
    }
    out.write_all(&compact.as_bytes()[cursor..])?;
    Ok(plan.byte_size)
}

fn write_planned(db: &Connection, field: &Planned, out: &mut dyn Write) -> StoreResult<()> {
    match field {
        Planned::Json { rowid, byte_size } => write_stored(db, Stored::Payload, *rowid, *byte_size, out),
        Planned::Map(entries) => {
            out.write_all(b"{")?;
            for (index, entry) in entries.iter().enumerate() {
                if index > 0 {
                    out.write_all(b",")?;
                }
                serde_json::to_writer(&mut *out, &entry.key)?;
                out.write_all(b":")?;
                write_stored(db, Stored::Entry, entry.rowid, entry.byte_size, out)?;
            }
            out.write_all(b"}")?;
            Ok(())
        }
    }
}

/// Streams the record that `compact` and `listing` describe against `expected` and fails with
/// `Validation` unless it reproduces it.
fn verify(
    db: &Connection,
    generation: &str,
    owner: RecordOwner<'_>,
    compact: &str,
    listing: &str,
    expected: &[u8],
) -> StoreResult<()> {
    let plan = plan_record(db, generation, owner, compact, listing)?;
    let mut matches = Matches::new(expected);
    let written = emit(db, compact, &plan, &mut matches);
    if matches.mismatch || written.is_ok() && matches.offset != expected.len() {
        return Err(invalid("The stored record does not reproduce its source"));
    }
    written.map(|_| ())
}

/// The entries of a map value when rebuilding them reproduces its text byte for byte: `{`,
/// each distinct key in `serde_json` encoding, `:` and its value, separated by `,`, then `}`.
fn map_entries(value: &str) -> Option<Vec<MemberSpan<'_>>> {
    let spans = stored_json::member_spans(value, SPLIT_DEPTH).ok()??;
    if !distinct(&spans) {
        return None;
    }
    let bytes = value.as_bytes();
    let mut cursor = 1;
    for (index, span) in spans.iter().enumerate() {
        if index > 0 {
            if bytes.get(cursor) != Some(&b',') {
                return None;
            }
            cursor += 1;
        }
        // A key in this encoding that ends one byte before its value is followed by `:` alone.
        let key = serde_json::to_vec(span.name.as_ref()).ok()?;
        if bytes.get(cursor..cursor + key.len()) != Some(&key[..]) || cursor + key.len() + 1 != span.value.start {
            return None;
        }
        cursor = span.value.end;
    }
    (bytes.first() == Some(&b'{') && cursor + 1 == bytes.len() && bytes[cursor] == b'}').then_some(spans)
}

fn split_record(
    tx: &Transaction<'_>,
    generation: &str,
    owner: RecordOwner<'_>,
    text: &str,
) -> StoreResult<CompactRecord> {
    let existing = owner_fields(tx, generation, owner)?;
    // Invalid text, text deeper than the split accepts, a value that is not an object, the raw
    // value token and repeated names keep the body whole.
    let spans = match stored_json::member_spans(text, SPLIT_DEPTH) {
        Ok(Some(spans)) if distinct(&spans) => spans,
        _ => Vec::new(),
    };
    let chosen: Vec<&MemberSpan<'_>> = spans
        .iter()
        .filter(|span| {
            let stored = existing.iter().any(|row| row.name == span.name);
            extracted(owner.family, &span.name, span.value.len(), stored)
        })
        .collect();
    for span in &chosen {
        let row = existing.iter().find(|row| row.name == span.name);
        put_field(tx, generation, owner, &span.name, row, &text[span.value.clone()])?;
    }
    for row in &existing {
        if !chosen.iter().any(|span| span.name == row.name.as_str()) {
            drop_field(tx, generation, row)?;
        }
    }
    let mut compact = String::with_capacity(text.len().min(EXTRACTION_BYTES));
    let mut cursor = 0;
    for span in &chosen {
        compact.push_str(&text[cursor..span.value.start]);
        compact.push_str("null");
        cursor = span.value.end;
    }
    compact.push_str(&text[cursor..]);
    let external_fields = serde_json::to_string(&chosen.iter().map(|span| span.name.as_ref()).collect::<Vec<&str>>())?;
    verify(tx, generation, owner, &compact, &external_fields, text.as_bytes())?;
    Ok(CompactRecord { compact, external_fields })
}

/// Bind small ranges directly and fill the sized BLOB of a larger range before advancing.
fn insert_range(
    tx: &Transaction<'_>,
    stored: Stored,
    source: &mut dyn Read,
    size: usize,
    insert: impl FnOnce(&Payload<'_>) -> StoreResult<()>,
) -> StoreResult<()> {
    if size <= STREAM_BYTES {
        let mut bytes = vec![0; size];
        source.read_exact(&mut bytes)?;
        return insert(&Payload::Bound(&bytes));
    }
    insert(&Payload::sized(size)?)?;
    fill_blob(tx, stored.table(), stored.column(), tx.last_insert_rowid(), &mut source.take(size as u64), size as u64)
}

fn insert_json(
    tx: &Transaction<'_>,
    generation: &str,
    owner: RecordOwner<'_>,
    field: &str,
    payload: &Payload<'_>,
) -> StoreResult<()> {
    let id = allocate_field_id(tx, generation)?;
    tx.prepare_cached(
        "INSERT INTO record_fields (generation, field_id, family, key1, key2, field, kind, byte_size, payload)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7, ?8)",
    )?
    .execute(params![generation, id.0, owner.family.as_str(), owner.key1, owner.key2, field, payload.len(), payload])?;
    Ok(())
}

fn insert_map(
    tx: &Transaction<'_>,
    generation: &str,
    owner: RecordOwner<'_>,
    field: &str,
    size: usize,
    count: usize,
) -> StoreResult<FieldId> {
    let id = allocate_field_id(tx, generation)?;
    tx.prepare_cached(
        "INSERT INTO record_fields
             (generation, field_id, family, key1, key2, field, kind, byte_size, payload, entry_count, next_position)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, ?7, NULL, ?8, ?8)",
    )?
    .execute(params![generation, id.0, owner.family.as_str(), owner.key1, owner.key2, field, size as i64, count as i64])?;
    Ok(id)
}

/// Stores an extracted field's value against its existing row and tells whether any row
/// changed. The conversation map field becomes a map when its entries reproduce it.
fn put_field(
    tx: &Transaction<'_>,
    generation: &str,
    owner: RecordOwner<'_>,
    field: &str,
    existing: Option<&FieldRow>,
    value: &str,
) -> StoreResult<bool> {
    let entries =
        if owner.family == RecordFamily::Conversation && field == MAP_FIELD { map_entries(value) } else { None };
    let byte_size = value.len() as u64;
    match (existing, entries) {
        (None, None) => {
            let payload = Payload::of(value.as_bytes())?;
            insert_json(tx, generation, owner, field, &payload)?;
            payload.fill(tx, Stored::Payload, tx.last_insert_rowid(), value.as_bytes())?;
        }
        (None, Some(entries)) => {
            let id = insert_map(tx, generation, owner, field, value.len(), entries.len())?;
            insert_entries(tx, generation, id, value, &entries)?;
        }
        (Some(row), None) => {
            if row.kind == RecordFieldKind::Json
                && stored_equals(tx, Stored::Payload, row.rowid, row.byte_size, value.as_bytes())?
            {
                return Ok(false);
            }
            if row.kind == RecordFieldKind::Map {
                delete_pages(tx, generation, row.id)?;
                delete_entries(tx, generation, row.id)?;
            }
            let payload = Payload::of(value.as_bytes())?;
            tx.prepare_cached(
                "UPDATE record_fields SET kind = 0, byte_size = ?2, payload = ?3, entry_count = NULL, next_position = NULL
                 WHERE rowid = ?1",
            )?
            .execute(params![row.rowid, byte_size as i64, payload])?;
            payload.fill(tx, Stored::Payload, row.rowid, value.as_bytes())?;
        }
        (Some(row), Some(entries)) if row.kind == RecordFieldKind::Json => {
            let count = entries.len() as u64;
            set_map_header(tx, row.rowid, byte_size, count, count as i64)?;
            insert_entries(tx, generation, row.id, value, &entries)?;
        }
        (Some(row), Some(entries)) => return merge_map(tx, generation, row, value, &entries),
    }
    Ok(true)
}

/// Writes the differences between a stored map and a new value of it. Entries are matched by
/// key in one ordered pass. A kept key keeps its position while the new order allows it;
/// other keys take the next free positions, so the rebuilt order is the new one.
fn merge_map(
    tx: &Transaction<'_>,
    generation: &str,
    row: &FieldRow,
    value: &str,
    entries: &[MemberSpan<'_>],
) -> StoreResult<bool> {
    let stored = map_rows(tx, generation, row.id)?;
    let mut by_key: Vec<usize> = (0..entries.len()).collect();
    by_key.sort_unstable_by(|a, b| entries[*a].name.as_bytes().cmp(entries[*b].name.as_bytes()));
    let mut matched: Vec<Option<&EntryRow>> = vec![None; entries.len()];
    let mut removed = Vec::new();
    let mut new = by_key.iter().peekable();
    for entry in &stored {
        while new.next_if(|index| entries[**index].name.as_bytes() < entry.key.as_bytes()).is_some() {}
        match new.next_if(|index| entries[**index].name.as_bytes() == entry.key.as_bytes()) {
            Some(index) => matched[*index] = Some(entry),
            None => removed.push(entry),
        }
    }
    let mut changed = !removed.is_empty();
    let mut keys = Vec::new();
    for entry in removed {
        tx.prepare_cached("DELETE FROM record_entries WHERE rowid = ?1")?.execute([entry.rowid])?;
        keys.push(entry.key.as_str());
    }
    let mut next = row.next_position.ok_or_else(damaged)?;
    let mut last = -1;
    for (entry, matched) in entries.iter().zip(matched) {
        let text = &value[entry.value.clone()];
        let position = match matched {
            Some(stored) if stored.position > last => stored.position,
            _ => {
                next += 1;
                next - 1
            }
        };
        last = position;
        match matched {
            Some(stored) => {
                if stored_equals(tx, Stored::Entry, stored.rowid, stored.byte_size, text.as_bytes())? {
                    if stored.position != position {
                        tx.prepare_cached("UPDATE record_entries SET position = ?2 WHERE rowid = ?1")?
                            .execute(params![stored.rowid, position])?;
                        changed = true;
                    }
                } else {
                    update_entry(tx, stored.rowid, position, text.as_bytes())?;
                    keys.push(entry.name.as_ref());
                    changed = true;
                }
            }
            None => {
                insert_entry(tx, generation, row.id, &entry.name, position, text.as_bytes())?;
                keys.push(entry.name.as_ref());
                changed = true;
            }
        }
    }
    let count = entries.len() as u64;
    let byte_size = value.len() as u64;
    if (row.byte_size, row.entry_count, row.next_position) != (byte_size, Some(count), Some(next)) {
        set_map_header(tx, row.rowid, byte_size, count, next)?;
        changed = true;
    }
    if !keys.is_empty() {
        update_map_pages(tx, generation, row, byte_size, count, &keys)?;
    }
    Ok(changed)
}

fn set_map_header(tx: &Transaction<'_>, rowid: i64, byte_size: u64, count: u64, next: i64) -> StoreResult<()> {
    tx.prepare_cached(
        "UPDATE record_fields SET kind = 1, payload = NULL, byte_size = ?2, entry_count = ?3, next_position = ?4
         WHERE rowid = ?1",
    )?
    .execute(params![rowid, byte_size as i64, count as i64, next])?;
    Ok(())
}

fn insert_entries(
    tx: &Transaction<'_>,
    generation: &str,
    field: FieldId,
    value: &str,
    entries: &[MemberSpan<'_>],
) -> StoreResult<()> {
    for (position, entry) in entries.iter().enumerate() {
        insert_entry(tx, generation, field, &entry.name, position as i64, value[entry.value.clone()].as_bytes())?;
    }
    Ok(())
}

fn insert_entry(
    tx: &Transaction<'_>,
    generation: &str,
    field: FieldId,
    key: &str,
    position: i64,
    value: &[u8],
) -> StoreResult<()> {
    let payload = Payload::of(value)?;
    insert_entry_row(tx, generation, field, key, position, &payload)?;
    payload.fill(tx, Stored::Entry, tx.last_insert_rowid(), value)
}

fn insert_entry_row(
    tx: &Transaction<'_>,
    generation: &str,
    field: FieldId,
    key: &str,
    position: i64,
    payload: &Payload<'_>,
) -> StoreResult<()> {
    tx.prepare_cached(
        "INSERT INTO record_entries (generation, field_id, entry_key, position, byte_size, value)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
    )?
    .execute(params![generation, field.0, key, position, payload.len(), payload])?;
    Ok(())
}

fn update_entry(tx: &Transaction<'_>, rowid: i64, position: i64, value: &[u8]) -> StoreResult<()> {
    let payload = Payload::of(value)?;
    tx.prepare_cached("UPDATE record_entries SET position = ?2, byte_size = ?3, value = ?4 WHERE rowid = ?1")?
        .execute(params![rowid, position, value.len() as i64, payload])?;
    payload.fill(tx, Stored::Entry, rowid, value)
}

fn delete_entries(tx: &Transaction<'_>, generation: &str, field: FieldId) -> StoreResult<()> {
    tx.prepare_cached("DELETE FROM record_entries WHERE generation = ?1 AND field_id = ?2")?
        .execute(params![generation, field.0])?;
    Ok(())
}

fn delete_pages(tx: &Connection, generation: &str, field: FieldId) -> StoreResult<()> {
    tx.prepare_cached("DELETE FROM record_entry_pages WHERE generation = ?1 AND field_id = ?2")?
        .execute(params![generation, field.0])?;
    Ok(())
}

/// Removes a field's pages and entries, then its row.
fn drop_field(tx: &Transaction<'_>, generation: &str, row: &FieldRow) -> StoreResult<()> {
    delete_pages(tx, generation, row.id)?;
    delete_entries(tx, generation, row.id)?;
    tx.prepare_cached("DELETE FROM record_fields WHERE rowid = ?1")?.execute([row.rowid])?;
    Ok(())
}

/// Writes one field by editing the compact body in place: replacing, removing or appending
/// one member and moving the field between the body and its row only as its storage changes.
/// `None` when the body is not split and cannot be edited by position, or the edited body
/// could not be split again; the caller then rewrites the whole record.
fn write_field_in_place(
    tx: &Transaction<'_>,
    generation: &str,
    owner: RecordOwner<'_>,
    field: &str,
    value: Option<&str>,
    record: &mut CompactRecord,
    dirty: &mut bool,
) -> StoreResult<Option<FieldWrite>> {
    let compact = record.compact.as_str();
    let listed = parse_listing(&record.external_fields)?;
    let spans = if listed.is_empty() {
        match stored_json::member_spans(compact, SPLIT_DEPTH) {
            Ok(Some(spans)) if distinct(&spans) => spans,
            _ => return Ok(None),
        }
    } else {
        split_spans(compact, &listed)?
    };
    let rows = owner_fields(tx, generation, owner)?;
    if rows.len() != listed.len() || !rows.iter().all(|row| listed.contains(&row.name)) {
        return Err(damaged());
    }
    let row = rows.into_iter().find(|row| row.name == field);
    if let (Some(row), Some(value)) = (&row, value) {
        let changed = put_field(tx, generation, owner, field, Some(row), value)?;
        return Ok(Some(if changed { FieldWrite::Changed } else { FieldWrite::Unchanged }));
    }
    let index = spans.iter().position(|span| span.name == field);
    let extract = value.is_some_and(|value| extracted(owner.family, field, value.len(), false));
    let edited = match (index, value) {
        (None, None) => return Ok(Some(FieldWrite::Unchanged)),
        (Some(index), None) => remove_member(compact, &spans, index),
        (Some(index), Some(value)) => {
            let span = &spans[index];
            if !extract && &compact[span.value.clone()] == value {
                return Ok(Some(FieldWrite::Unchanged));
            }
            let value = if extract { "null" } else { value };
            [&compact[..span.value.start], value, &compact[span.value.end..]].concat()
        }
        (None, Some(value)) => append_member(compact, &spans, field, if extract { "null" } else { value })?,
    };
    let names: Vec<&str> = spans
        .iter()
        .map(|span| span.name.as_ref())
        .chain(index.is_none().then_some(field))
        .filter(|name| if *name == field { extract } else { listed.iter().any(|listed| listed == name) })
        .collect();
    if !names.is_empty() && !matches!(stored_json::member_spans(&edited, SPLIT_DEPTH), Ok(Some(_))) {
        return Ok(None);
    }
    if let Some(row) = &row {
        drop_field(tx, generation, row)?;
    }
    if let (true, Some(value)) = (extract, value) {
        put_field(tx, generation, owner, field, None, value)?;
    }
    *record = CompactRecord { compact: edited, external_fields: serde_json::to_string(&names)? };
    *dirty = true;
    Ok(Some(FieldWrite::Changed))
}

/// The text with one member removed together with one separating comma.
fn remove_member(text: &str, spans: &[MemberSpan<'_>], index: usize) -> String {
    // Only whitespace and one comma come between a value and the next key.
    let key_start = |index: usize| {
        let from = if index == 0 { text.find('{').unwrap_or(0) + 1 } else { spans[index - 1].value.end };
        from + text[from..].find('"').unwrap_or(0)
    };
    let removed = if index + 1 < spans.len() {
        key_start(index)..key_start(index + 1)
    } else if index > 0 {
        spans[index - 1].value.end..spans[index].value.end
    } else {
        key_start(index)..spans[index].value.end
    };
    [&text[..removed.start], &text[removed.end..]].concat()
}

/// The text with a member appended after the last one.
fn append_member(text: &str, spans: &[MemberSpan<'_>], name: &str, value: &str) -> StoreResult<String> {
    let at = match spans.last() {
        Some(last) => last.value.end,
        None => text.find('{').unwrap_or(0) + 1,
    };
    let separator = if spans.is_empty() { "" } else { "," };
    Ok([&text[..at], separator, &serde_json::to_string(name)?, ":", value, &text[at..]].concat())
}

/// Writes one field by rewriting the whole record the way the released writer does: the
/// decoded members, each written as `serde_json` writes it, with the field replaced, removed or
/// appended. Used for a body that is kept whole because it cannot be split by position.
fn rewrite_whole(
    tx: &Transaction<'_>,
    generation: &str,
    owner: RecordOwner<'_>,
    field: &str,
    value: Option<&str>,
) -> StoreResult<FieldWrite> {
    let mut current = Vec::new();
    stream_record(tx, generation, owner, &mut current)?;
    let current = String::from_utf8(current).map_err(|_| damaged())?;
    let document = Document::parse(&current, Depth::Unlimited)?;
    let object = document.value().object()?.ok_or_else(|| invalid("The record is not an object"))?;
    // `None` stands for the given value.
    let mut members: Vec<(&str, Option<Raw<'_>>)> = object
        .members()
        .filter(|(name, _)| *name != field || value.is_some())
        .map(|(name, member)| (name, (name != field).then_some(member)))
        .collect();
    if object.get(field).is_none() && value.is_some() {
        members.push((field, None));
    }
    let mut body = Vec::new();
    stored_json::write_json_object(members, &mut body, |_, member, out| {
        match member {
            Some(stored) => stored.write_json(out)?,
            None => out.extend_from_slice(value.unwrap_or_default().as_bytes()),
        }
        Ok(())
    })?;
    let body = stored_json::text(body)?;
    if body == current {
        return Ok(FieldWrite::Unchanged);
    }
    let record = split_record(tx, generation, owner, &body)?;
    update_parent(tx, generation, owner, &record)?;
    Ok(FieldWrite::Changed)
}
