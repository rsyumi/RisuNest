//! The library root of the split layout: `library_roots`, `root_fields`, `root_members` and
//! `root_changes`. Every reader and writer of these rows goes through this module.
//!
//! A regular root is reconstructed as `{`, then each field in position order as its name in
//! `serde_json` string encoding, `:` and its value, separated by `,`, then `}`. A map value is
//! rebuilt the same way from its members in list order and a collection value as `[`, its
//! member bodies in list order separated by `,`, then `]`. A root whose text this does not
//! reproduce is kept whole in `library_roots.raw_value` without field rows; a field whose text
//! it does not reproduce is kept as one JSON value.

use super::record_fields::fill_blob;
use super::stored_json::{self, Depth, Document, RAW_VALUE_TOKEN};
use super::{StoreError, StoreResult};
use rusqlite::types::ValueRef;
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::io::{self, BufWriter, Read, Seek, SeekFrom, Write};
use std::ops::Range;

/// Root fields stored as collections, with the property whose string value names a member.
pub(super) const ROOT_COLLECTIONS: &[(&str, &str)] = &[
    ("modules", "id"),
    ("plugins", "name"),
    ("loadouts", "id"),
    ("customModels", "id"),
    ("personas", "id"),
];

/// Root fields stored as maps of independent members.
pub(super) const ROOT_MAPS: &[&str] = &["explicitGlobalChatVariables", "protectedPresetValues"];

/// Values up to this many bytes are bound and read in one step. Larger ones are written as
/// `zeroblob` and filled, and read, through incremental I/O.
const INLINE_BYTES: usize = 64 * 1024;

/// Encoded `root_fields.kind`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum RootFieldKind {
    /// `value` holds the field's encoded JSON value as stored.
    Json = 0,
    /// An object of independent members. `value` is the JSON array of member names in object
    /// order; each member's value is one `root_members` row.
    Map = 1,
    /// An array of records named by their identity property. `value` is the JSON array of
    /// identities in array order; each record body is one `root_members` row.
    Collection = 2,
}

impl RootFieldKind {
    pub(super) fn code(self) -> i64 {
        self as i64
    }

    pub(super) fn from_code(code: i64) -> StoreResult<Self> {
        match code {
            0 => Ok(Self::Json),
            1 => Ok(Self::Map),
            2 => Ok(Self::Collection),
            _ => Err(StoreError::Validation {
                message: "The stored root field kind is unknown".to_owned(),
            }),
        }
    }
}

/// The `library_roots` row of a generation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct RootHeader {
    /// Byte length of the logical root text.
    pub(super) byte_size: u64,
    /// The root is kept whole in `raw_value` and has no field or member rows.
    pub(super) exceptional: bool,
}

/// One `root_fields` row without its value.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct RootField {
    pub(super) name: String,
    pub(super) position: i64,
    pub(super) kind: RootFieldKind,
    /// Byte length of the row's own value: the encoded value or the member name list.
    pub(super) byte_size: u64,
}

/// A root field as a typed read returns it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum RootFieldValue {
    Absent,
    /// Encoded JSON value bytes.
    Json(Vec<u8>),
    /// A map or collection: its member names in order. Read bodies with `read_members`.
    Members { kind: RootFieldKind, order: Vec<String> },
}

/// A keyed edit of a map or collection.
pub(super) struct MemberEdit<'a> {
    /// Member bodies to store, by name. A collection body must carry its name.
    pub(super) set: &'a [(&'a str, &'a [u8])],
    /// Member names to remove.
    pub(super) delete: &'a [&'a str],
    /// The complete new order. `None` keeps the order, appends new names and drops removed ones.
    pub(super) order: Option<&'a [&'a str]>,
}

/// Whether a write changed stored rows.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum RootWrite {
    Unchanged,
    Changed,
}

/// A UI selector in `root_changes.selector`. The change triggers write it as SQLite
/// `json_array` text; it is parsed, never compared as text this module encodes.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum RootSelector {
    /// `["root"]`: the root row was supplied, removed, or its exceptional raw value changed.
    Root,
    /// `["field",name]`: a field row changed: its value, kind or position, or the member list
    /// of a map or collection.
    Field(String),
    /// `["member",field,name]`: one member body was added, changed or removed.
    Member { field: String, member: String },
}

impl RootSelector {
    pub(super) fn parse(text: &str) -> StoreResult<Self> {
        let parts: Vec<String> =
            serde_json::from_str(text).map_err(|_| invalid("The root change selector is malformed"))?;
        let mut parts = parts.into_iter();
        let selector = match (parts.next().as_deref(), parts.next(), parts.next(), parts.next()) {
            (Some("root"), None, None, None) => Self::Root,
            (Some("field"), Some(field), None, None) => Self::Field(field),
            (Some("member"), Some(field), Some(member), None) => Self::Member { field, member },
            _ => return Err(invalid("The root change selector is malformed")),
        };
        Ok(selector)
    }
}

/// Reads the root row. `None` means the generation has no root yet, as a stage awaiting input.
pub(super) fn read_header(db: &Connection, generation: &str) -> StoreResult<Option<RootHeader>> {
    Ok(db
        .prepare_cached("SELECT byte_size, raw_value IS NOT NULL FROM library_roots WHERE generation=?1")?
        .query_row([generation], |row| Ok(RootHeader { byte_size: length(row, 0)?, exceptional: row.get(1)? }))
        .optional()?)
}

/// Field rows in position order, without values. Empty for an exceptional root.
pub(super) fn read_fields(db: &Connection, generation: &str) -> StoreResult<Vec<RootField>> {
    field_rows(db, generation)?
        .into_iter()
        .map(|(name, row)| {
            Ok(RootField { name, position: row.position, kind: row.kind, byte_size: row.byte_size })
        })
        .collect()
}

/// Reads one field. On an exceptional root the field is read from `raw_value` with the
/// stored-JSON reader and returned as `Json` in its stored spelling, or as the reader writes it
/// when the root holds the raw value token. Fails with `Validation` when the generation has no
/// root row.
pub(super) fn read_field(db: &Connection, generation: &str, field: &str) -> StoreResult<RootFieldValue> {
    let header = read_header(db, generation)?.ok_or_else(no_root)?;
    if header.exceptional {
        let mut selected = read_json_fields(db, generation, &header, &[field], &HashMap::new(), &super::RootSelection::default())?
            .ok_or_else(|| invalid("The stored root is not an object"))?;
        return Ok(selected.values.remove(field).map_or(RootFieldValue::Absent, RootFieldValue::Json));
    }
    Ok(match field_row(db, generation, field)? {
        None => RootFieldValue::Absent,
        Some(row) if row.kind == RootFieldKind::Json => {
            RootFieldValue::Json(read_value(db, Stored::Field, row.rowid)?)
        }
        Some(row) => RootFieldValue::Members { kind: row.kind, order: read_list(db, row.rowid)? },
    })
}

/// A field kept whole can have several members with the same identity. Keep only offsets
/// while scanning, so that the last occurrence of a field replaces all its earlier members.
#[derive(Default)]
struct MemberSpans {
    identity: Option<std::ops::Range<usize>>,
    array: Vec<(Option<std::ops::Range<usize>>, std::ops::Range<usize>)>,
    map: Vec<(String, std::ops::Range<usize>)>,
}

#[derive(Default)]
pub(super) struct JsonFields {
    pub(super) values: HashMap<String, Vec<u8>>,
    pub(super) orders: HashMap<String, Vec<Option<String>>>,
    pub(super) members: HashMap<String, HashMap<String, Vec<u8>>>,
    pub(super) whole: HashSet<String>,
    pub(super) split: HashSet<String>,
}

impl JsonFields {
    /// A raw-value token can replace a collection, a member or its identity.
    fn decoded_field(
        &mut self,
        name: &str,
        value: serde_json::Value,
        fields: &[&str],
        identities: &HashMap<&str, Option<&str>>,
        selection: &super::RootSelection,
    ) -> StoreResult<()> {
        use serde_json::Value;
        if fields.contains(&name) {
            self.values.insert(name.to_owned(), serde_json::to_vec(&value)?);
        }
        let Some(identity) = identities.get(name) else { return Ok(()) };
        self.whole.insert(name.to_owned());
        let ordered = selection.orders.iter().any(|field| field == name);
        let wanted = selection.members.get(name);
        let mut order = Vec::new();
        let mut members = HashMap::new();
        let mut take = |key: Option<&str>, body: &Value| -> StoreResult<()> {
            if ordered {
                order.push(key.map(str::to_owned));
            }
            if let Some(key) = key.filter(|key| wanted.is_some_and(|names| names.iter().any(|name| name == *key))) {
                if !members.contains_key(key) {
                    members.insert(key.to_owned(), serde_json::to_vec(body)?);
                }
            }
            Ok(())
        };
        match (&value, identity) {
            (Value::Null, _) => return Ok(()),
            (Value::Object(map), None) => {
                for (key, body) in map {
                    take(Some(key), body)?;
                }
            }
            (Value::Array(array), Some(id)) => {
                for body in array {
                    take(body.get(*id).and_then(Value::as_str), body)?;
                }
            }
            _ => return Err(invalid("A root field does not hold members")),
        }
        if ordered {
            self.orders.insert(name.to_owned(), order);
        }
        if wanted.is_some() {
            self.members.insert(name.to_owned(), members);
        }
        Ok(())
    }

    /// Scans one exceptional root or one opaque field. An absent root object is distinct
    /// from an empty object. The order of a map keeps the first position of a repeated key.
    fn scan(
        &mut self,
        mut text: RawText<'_>,
        single: Option<&str>,
        fields: &[&str],
        identities: &HashMap<&str, Option<&str>>,
        selection: &super::RootSelection,
    ) -> StoreResult<bool> {
        let mut found = HashMap::new();
        let mut object = false;
        let mut pending = MemberSpans::default();
        let mut visit = |path: &[Option<&str>], lead: u8, span: std::ops::Range<usize>, _: bool| {
            let (field, tail) = match (single, path) {
                (Some(name), _) => (name, path),
                (None, []) => {
                    object = lead == b'{';
                    return;
                }
                (None, [Some(name), tail @ ..]) => (*name, tail),
                _ => return,
            };
            let identity = identities.get(field);
            match tail {
                [] => {
                    if fields.contains(&field) || identity.is_some() {
                        found.insert(field.to_owned(), (lead, span, std::mem::take(&mut pending)));
                    }
                }
                [Some(name)] if identity == Some(&None) => {
                    if selection.orders.iter().any(|key| key == field)
                        || selection.members.get(field).is_some_and(|keys| keys.iter().any(|key| key == *name))
                    {
                        pending.map.push(((*name).to_owned(), span));
                    }
                }
                [None, Some(key)] if identity == Some(&Some(*key)) => {
                    pending.identity = (lead == b'"').then_some(span);
                }
                [None] if matches!(identity, Some(Some(_))) => pending.array.push((pending.identity.take(), span)),
                _ => {}
            }
        };
        let mut decoded = None;
        let mut token_fields = HashSet::new();
        let raw = stored_json::scan_tokens(&mut text.blob, &mut visit, &mut |path, value| {
            if path.is_empty() {
                decoded = Some(value);
            } else if let Some(field) = single.or(path[0]) {
                let tail = if single.is_some() { path } else { &path[1..] };
                let changes_shape = match (identities.get(field), tail) {
                    (Some(_), []) | (Some(Some(_)), [None]) => true,
                    (Some(Some(identity)), [None, Some(key)]) => identity == key,
                    _ => false,
                };
                if changes_shape {
                    token_fields.insert(field.to_owned());
                }
            }
        })?;
        if let Some(value) = decoded {
            if let Some(name) = single {
                self.decoded_field(name, value, fields, identities, selection)?;
            } else if let serde_json::Value::Object(values) = value {
                for (name, value) in values {
                    self.decoded_field(&name, value, fields, identities, selection)?;
                }
            } else {
                return Ok(false);
            }
            return Ok(true);
        }
        if single.is_none() && !object {
            return Ok(false);
        }
        let bytes = |span: std::ops::Range<usize>| text.slice(span.start as u64, span.len());
        for (field, (lead, range, spans)) in found {
            if token_fields.contains(&field) {
                let value = serde_json::from_slice(&bytes(range)?)?;
                self.decoded_field(&field, value, fields, identities, selection)?;
                continue;
            }
            if fields.contains(&field.as_str()) {
                let mut value = bytes(range)?;
                // A token anywhere makes the stored-JSON reader emit every field as serde writes it.
                if raw {
                    value = serde_json::to_vec(&serde_json::from_slice::<serde_json::Value>(&value)?)?;
                }
                self.values.insert(field.clone(), value);
            }
            let Some(identity) = identities.get(field.as_str()) else { continue };
            self.whole.insert(field.clone());
            if lead == b'n' {
                continue;
            }
            let ordered = selection.orders.contains(&field);
            let wanted = selection.members.get(&field);
            let mut order = Vec::new();
            let mut members = HashMap::new();
            match (lead, identity) {
                (b'{', None) => {
                    let mut seen = HashSet::new();
                    for (name, range) in spans.map {
                        if ordered && seen.insert(name.clone()) {
                            order.push(Some(name.clone()));
                        }
                        if wanted.is_some_and(|names| names.contains(&name)) {
                            members.insert(name, range);
                        }
                    }
                }
                (b'[', Some(_)) => {
                    for (name, range) in spans.array {
                        let name = name.map(|span| -> StoreResult<String> { Ok(serde_json::from_slice(&bytes(span)?)?) }).transpose()?;
                        if ordered {
                            order.push(name.clone());
                        }
                        if let Some(name) = name.filter(|name| wanted.is_some_and(|names| names.contains(name))) {
                            members.entry(name).or_insert(range);
                        }
                    }
                }
                _ => return Err(invalid("A root field does not hold members")),
            }
            if ordered {
                self.orders.insert(field.clone(), order);
            }
            if wanted.is_some() {
                let values = members.into_iter().map(|(name, span)| Ok((name, bytes(span)?))).collect::<StoreResult<_>>()?;
                self.members.insert(field, values);
            }
        }
        Ok(true)
    }
}

/// Reads all requested parts of a root kept as text in a single scan. On a split root only
/// collections and maps stored as opaque JSON need this scan.
pub(super) fn read_json_fields(
    db: &Connection,
    generation: &str,
    header: &RootHeader,
    names: &[&str],
    identities: &HashMap<&str, Option<&str>>,
    selection: &super::RootSelection,
) -> StoreResult<Option<JsonFields>> {
    let mut result = JsonFields::default();
    if header.exceptional {
        let text = RawText::open(db, generation, header.byte_size)?;
        if !result.scan(text, None, names, identities, selection)? {
            return Ok(None);
        }
    } else {
        for field in identities.keys() {
            let Some(row) = field_row(db, generation, field)? else { continue };
            if row.kind != RootFieldKind::Json {
                result.split.insert((*field).to_owned());
                continue;
            }
            let blob = db.blob_open(rusqlite::MAIN_DB, Stored::Field.table(), Stored::Field.column(), row.rowid, true)?;
            if blob.len() as u64 != row.byte_size {
                return Err(invalid("A stored root value does not match its recorded length"));
            }
            let text = RawText { blob, length: row.byte_size };
            result.scan(text, Some(field), names, identities, selection)?;
        }
    }
    Ok(Some(result))
}

/// Reads member bodies of a map or collection in the requested order; a name that is not a
/// member is `None`. Fails with `Validation` when the field is not a map or collection.
pub(super) fn read_members(
    db: &Connection,
    generation: &str,
    field: &str,
    members: &[&str],
) -> StoreResult<Vec<Option<Vec<u8>>>> {
    list_field(db, generation, field)?;
    // Drive the lookup from the requested names and keep their positions without sorting bodies.
    let mut statement = db.prepare_cached(
        "SELECT names.key, m.value FROM json_each(?3) names CROSS JOIN root_members m
         WHERE m.generation=?1 AND m.field=?2 AND m.member=names.value",
    )?;
    let mut rows = statement.query(params![generation, field, serde_json::to_string(members)?])?;
    let mut bodies = vec![None; members.len()];
    while let Some(row) = rows.next()? {
        bodies[row.get::<_, i64>(0)? as usize] = Some(row.get(1)?);
    }
    Ok(bodies)
}

/// The stored byte size of each member of a map or collection kept as member rows, in list order.
/// `None` when the field is absent or kept as one value, as every field of a root kept as one text is.
pub(super) fn member_sizes(db: &Connection, generation: &str, field: &str) -> StoreResult<Option<Vec<u64>>> {
    Ok(field_layout(db, generation, field)?
        .filter(|layout| layout.kind != RootFieldKind::Json)
        .map(|layout| layout.members.into_iter().map(|member| member.byte_size).collect()))
}

/// Streams the logical root text, byte-identical to the released `root.value`, and returns its
/// length. Account filtering stays with the consumer. Fails closed with `Validation` when the
/// header, field positions, member lists or member rows disagree, or the length differs from
/// the header.
pub(super) fn stream_root(db: &Connection, generation: &str, out: &mut dyn Write) -> StoreResult<u64> {
    // Every row is checked before the first byte goes out.
    let (header, fields) = inspect(db, generation)?;
    let mut out = Counted { inner: BufWriter::with_capacity(INLINE_BYTES, out), count: 0 };
    match fields {
        None => copy_value(db, Stored::Raw, root_rowid(db, generation)?, header.byte_size, &mut out)?,
        Some(fields) => emit_object(&mut out, fields.iter().map(|field| (field.name.as_str(), field)), |out, field| {
            emit_field(db, field, out)
        })?,
    }
    out.flush()?;
    if out.count != header.byte_size {
        return Err(invalid("The root length does not match its rows"));
    }
    Ok(out.count)
}

/// The value bytes a root page carries at most, the size a plugin device part read returns.
pub(super) const ROOT_PAGE_BYTES: usize = 1024 * 1024;

/// What one part costs a page besides its name and value bytes.
const PART_OVERHEAD: usize = 24;

/// Where a paged root read resumes: the field's index in position order; for a map or
/// collection, 0 before its start part and then one more than the members already read; and the
/// byte offset reached in the value being read. On a root kept whole, the byte positions in its
/// text of the member's name and of the end of its value, or of the value and its end when the
/// root is not an object, and the offset reached in that value. Its text is `field.member.offset`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct RootCursor {
    pub(super) field: u64,
    pub(super) member: u64,
    pub(super) offset: u64,
}

impl RootCursor {
    pub(super) fn parse(text: &str) -> StoreResult<Self> {
        let mut parts = text.split('.').map(|part| part.parse::<u64>().map_err(|_| out_of_range()));
        let cursor = Self {
            field: parts.next().ok_or_else(out_of_range)??,
            member: parts.next().ok_or_else(out_of_range)??,
            offset: parts.next().ok_or_else(out_of_range)??,
        };
        if parts.next().is_some() {
            return Err(out_of_range());
        }
        Ok(cursor)
    }
}

impl std::fmt::Display for RootCursor {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}.{}.{}", self.field, self.member, self.offset)
    }
}

fn out_of_range() -> StoreError {
    invalid("The root page cursor is out of range")
}

/// The kind of a root page part.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum RootPartKind {
    /// A field's encoded JSON value, or a fragment of it.
    Field = 0,
    /// The start of a map field; its members follow in list order.
    Map = 1,
    /// The start of a collection field; its member bodies follow in list order.
    Collection = 2,
    /// A member's encoded value, or a fragment of it, of the field the last start part named.
    Member = 3,
    /// A root kept whole that is not an object, or a fragment of it.
    Value = 4,
}

/// One part of a root page, written as `[kind, name, length, done]`. A collection member has an
/// empty name, as its body carries its identity. A value larger than the rest of a page comes in
/// fragments cut on UTF-8 character boundaries, and `done` marks the last one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct RootPart {
    pub(super) kind: RootPartKind,
    pub(super) name: String,
    pub(super) length: u64,
    pub(super) done: bool,
}

impl Serialize for RootPart {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        (self.kind as u8, &self.name, self.length, self.done).serialize(serializer)
    }
}

/// A bounded run of root parts with their value bytes in order, and the cursor of the next page.
#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct RootPage {
    pub(super) parts: Vec<RootPart>,
    pub(super) body: Vec<u8>,
    pub(super) next: Option<RootCursor>,
}

impl RootPage {
    /// The page as one binary response: the byte length of a JSON header as a little-endian
    /// `u32`, the header `{"revision","next","parts"}`, then the value bytes of every part.
    pub(super) fn into_frame(self, revision: i64) -> StoreResult<Vec<u8>> {
        #[derive(Serialize)]
        struct Header<'a> {
            revision: i64,
            next: Option<String>,
            parts: &'a [RootPart],
        }
        let header = serde_json::to_vec(&Header {
            revision,
            next: self.next.map(|cursor| cursor.to_string()),
            parts: &self.parts,
        })?;
        let length = u32::try_from(header.len()).map_err(|_| invalid("A root page header is too large"))?;
        let mut frame = Vec::with_capacity(4 + header.len() + self.body.len());
        frame.extend_from_slice(&length.to_le_bytes());
        frame.extend_from_slice(&header);
        frame.extend_from_slice(&self.body);
        Ok(frame)
    }
}

/// Reads the logical root from `cursor` in parts that together carry at most about `budget`
/// value bytes: each field in position order, a map or collection as its start and then one
/// part per member in list order, never assembling the root text. Fields named in `skip` are
/// left out. A page always takes at least one character, so a read ends. The first page checks
/// every root row as `stream_root` does; later pages rely on the caller reading one snapshot.
pub(super) fn read_root_page(
    db: &Connection,
    generation: &str,
    skip: &[&str],
    cursor: RootCursor,
    budget: usize,
) -> StoreResult<RootPage> {
    let Some(header) = read_header(db, generation)? else {
        // A generation without a root row reads as an empty root, as the whole read does.
        return if cursor == RootCursor::default() { Ok(RootPage::default()) } else { Err(out_of_range()) };
    };
    if cursor == RootCursor::default() {
        inspect(db, generation)?;
    }
    let mut page = PageWriter { page: RootPage::default(), used: 0, budget };
    if header.exceptional {
        return read_raw_page(db, generation, header.byte_size, skip, cursor, page);
    }
    let mut at = cursor;
    let fields = field_rows(db, generation)?;
    if let Some((name, row)) = fields.get(position(at.field)?) {
        let valid = match row.kind {
            _ if skip.contains(&name.as_str()) => at.member == 0 && at.offset == 0,
            RootFieldKind::Json => at.member == 0,
            _ => at.member != 0 || at.offset == 0,
        };
        if !valid {
            return Err(out_of_range());
        }
    }
    'fields: while let Some((name, row)) = fields.get(position(at.field)?) {
        if !skip.contains(&name.as_str()) {
            match row.kind {
                RootFieldKind::Json => {
                    let source = ValueSource::Row(Stored::Field, row.rowid, row.byte_size);
                    match page.value(db, RootPartKind::Field, name, source, at.offset)? {
                        Some(offset) if offset < row.byte_size => {
                            at.offset = offset;
                            break;
                        }
                        Some(_) => {}
                        None => break,
                    }
                }
                kind => {
                    if at.member == 0 {
                        let start = if kind == RootFieldKind::Map { RootPartKind::Map } else { RootPartKind::Collection };
                        if !page.start(start, name) {
                            break;
                        }
                        at.member = 1;
                    }
                    let order = read_list(db, row.rowid)?;
                    let listed = order.len() as u64;
                    if at.member - 1 > listed || (at.member - 1 == listed && at.offset != 0) {
                        return Err(out_of_range());
                    }
                    while let Some(member) = order.get(position(at.member - 1)?) {
                        let (rowid, byte_size) = member_row(db, generation, name, member)?
                            .ok_or_else(|| invalid("The member list of a root field names a missing member"))?;
                        let part_name = if kind == RootFieldKind::Map { member.as_str() } else { "" };
                        let source = ValueSource::Row(Stored::Member, rowid, byte_size);
                        match page.value(db, RootPartKind::Member, part_name, source, at.offset)? {
                            Some(offset) if offset < byte_size => {
                                at.offset = offset;
                                break 'fields;
                            }
                            Some(_) => at = RootCursor { member: at.member + 1, offset: 0, ..at },
                            None => break 'fields,
                        }
                    }
                }
            }
        }
        at = RootCursor { field: at.field + 1, member: 0, offset: 0 };
    }
    page.finish(at, fields.len())
}

/// Reads a page of a root kept whole from its text in bounded slices, so no page reads or
/// decodes the whole text. Each top-level member, a repeated name included, is a field part in
/// text order, and a root that is not an object is one value part. A value is stepped over once,
/// where the read first reaches it, and the cursor carries where it ends.
fn read_raw_page(
    db: &Connection,
    generation: &str,
    byte_size: u64,
    skip: &[&str],
    cursor: RootCursor,
    mut page: PageWriter,
) -> StoreResult<RootPage> {
    let mut text = RawText::open(db, generation, byte_size)?;
    let first = cursor == RootCursor::default();
    let (lead, start) = text.next_byte(0)?.ok_or_else(malformed_root)?;
    if lead != b'{' {
        let end = if first {
            let end = text.step_over(start)?;
            text.end(end)?;
            end
        } else if cursor.field == start && cursor.member > start && cursor.member <= byte_size {
            cursor.member
        } else {
            return Err(out_of_range());
        };
        let length = end - start;
        let source = ValueSource::Raw(&text, start, length);
        let offset = page.value(db, RootPartKind::Value, "", source, cursor.offset)?.ok_or_else(out_of_range)?;
        return Ok(page.close((offset < length).then_some(RootCursor { field: start, member: end, offset })));
    }
    let mut at = if first {
        match text.next_byte(start + 1)?.ok_or_else(malformed_root)? {
            (b'}', close) => return text.end(close + 1).map(|()| page.close(None)),
            (b'"', name) => RootCursor { field: name, member: 0, offset: 0 },
            _ => return Err(malformed_root()),
        }
    } else if cursor.field > start && cursor.member > cursor.field && cursor.member <= byte_size {
        cursor
    } else {
        return Err(out_of_range());
    };
    loop {
        let (name, after) = text.token::<String>(at.field)?;
        let value_start = match text.next_byte(after)?.ok_or_else(malformed_root)? {
            (b':', colon) => text.next_byte(colon + 1)?.ok_or_else(malformed_root)?.1,
            _ => return Err(malformed_root()),
        };
        let end = if at.member == 0 { text.step_over(value_start)? } else { at.member };
        if end <= value_start {
            return Err(out_of_range());
        }
        let length = end - value_start;
        if !skip.contains(&name.as_str()) {
            let source = ValueSource::Raw(&text, value_start, length);
            match page.value(db, RootPartKind::Field, &name, source, at.offset)? {
                Some(offset) if offset == length => {}
                reached => {
                    let offset = reached.unwrap_or(at.offset);
                    return Ok(page.close(Some(RootCursor { member: end, offset, ..at })));
                }
            }
        } else if at.offset != 0 {
            return Err(out_of_range());
        }
        at = match text.next_byte(end)?.ok_or_else(malformed_root)? {
            (b',', comma) => match text.next_byte(comma + 1)?.ok_or_else(malformed_root)? {
                (b'"', name) => RootCursor { field: name, member: 0, offset: 0 },
                _ => return Err(malformed_root()),
            },
            (b'}', close) => return text.end(close + 1).map(|()| page.close(None)),
            _ => return Err(malformed_root()),
        };
    }
}

fn malformed_root() -> StoreError {
    invalid("The stored root is not valid JSON")
}

/// What one step through the text of a root kept whole reads at a time.
const SCAN_BYTES: usize = 1024;

/// The text of a root kept whole, read through incremental I/O.
struct RawText<'c> {
    blob: rusqlite::blob::Blob<'c>,
    length: u64,
}

impl<'c> RawText<'c> {
    fn open(db: &'c Connection, generation: &str, byte_size: u64) -> StoreResult<Self> {
        let rowid = root_rowid(db, generation)?;
        let blob = db.blob_open(rusqlite::MAIN_DB, Stored::Raw.table(), Stored::Raw.column(), rowid, true)?;
        if blob.len() as u64 != byte_size {
            return Err(invalid("A stored root value does not match its recorded length"));
        }
        Ok(Self { blob, length: byte_size })
    }

    fn slice(&self, start: u64, length: usize) -> StoreResult<Vec<u8>> {
        let mut bytes = vec![0; length];
        self.blob.read_at_exact(&mut bytes, position(start)?)?;
        Ok(bytes)
    }

    /// The first byte from `at` on that is not JSON whitespace, and its position.
    fn next_byte(&self, mut at: u64) -> StoreResult<Option<(u8, u64)>> {
        while at < self.length {
            let chunk = self.slice(at, (self.length - at).min(64) as usize)?;
            if let Some(index) = chunk.iter().position(|byte| !matches!(byte, b' ' | b'\t' | b'\n' | b'\r')) {
                return Ok(Some((chunk[index], at + index as u64)));
            }
            at += chunk.len() as u64;
        }
        Ok(None)
    }

    /// Fails unless only whitespace follows `at`.
    fn end(&self, at: u64) -> StoreResult<()> {
        self.next_byte(at)?.map_or(Ok(()), |_| Err(malformed_root()))
    }

    /// Decodes the JSON value at `at` and returns it with the position after it.
    fn token<T: serde::de::DeserializeOwned>(&mut self, at: u64) -> StoreResult<(T, u64)> {
        use std::io::{Seek, SeekFrom};
        self.blob.seek(SeekFrom::Start(at))?;
        let reader = io::BufReader::with_capacity(SCAN_BYTES, &mut self.blob);
        let mut values = serde_json::Deserializer::from_reader(reader).into_iter::<T>();
        let value = values.next().ok_or_else(malformed_root)?.map_err(|_| malformed_root())?;
        Ok((value, at + values.byte_offset() as u64))
    }

    /// Steps over the value at `at` without keeping it, and returns the position after it.
    fn step_over(&mut self, at: u64) -> StoreResult<u64> {
        Ok(self.token::<serde::de::IgnoredAny>(at)?.1)
    }
}

fn position(index: u64) -> StoreResult<usize> {
    usize::try_from(index).map_err(|_| out_of_range())
}

/// Where a value's bytes are read from: a stored row, or `length` bytes of a root kept whole
/// from `start`.
#[derive(Clone, Copy)]
enum ValueSource<'a> {
    Row(Stored, i64, u64),
    Raw(&'a RawText<'a>, u64, u64),
}

impl ValueSource<'_> {
    fn length(self) -> u64 {
        match self {
            Self::Row(_, _, byte_size) => byte_size,
            Self::Raw(_, _, length) => length,
        }
    }

    /// `length` bytes from `start`, a large stored value through incremental I/O.
    fn read(self, db: &Connection, start: u64, length: usize) -> StoreResult<Vec<u8>> {
        match self {
            Self::Raw(text, at, _) => text.slice(at + start, length),
            Self::Row(stored, rowid, byte_size) if byte_size <= INLINE_BYTES as u64 => {
                let value = read_value(db, stored, rowid)?;
                if value.len() as u64 != byte_size {
                    return Err(invalid("A stored root value does not match its recorded length"));
                }
                let start = position(start)?;
                Ok(value[start..start + length].to_vec())
            }
            Self::Row(stored, rowid, byte_size) => {
                let blob = db.blob_open(rusqlite::MAIN_DB, stored.table(), stored.column(), rowid, true)?;
                if blob.len() as u64 != byte_size {
                    return Err(invalid("A stored root value does not match its recorded length"));
                }
                let mut bytes = vec![0; length];
                blob.read_at_exact(&mut bytes, position(start)?)?;
                blob.close()?;
                Ok(bytes)
            }
        }
    }
}

struct PageWriter {
    page: RootPage,
    /// Value bytes plus each part's name and overhead.
    used: usize,
    budget: usize,
}

impl PageWriter {
    fn start(&mut self, kind: RootPartKind, name: &str) -> bool {
        let cost = PART_OVERHEAD + name.len();
        if !self.page.parts.is_empty() && self.used + cost > self.budget {
            return false;
        }
        self.page.parts.push(RootPart { kind, name: name.to_owned(), length: 0, done: true });
        self.used += cost;
        true
    }

    /// Adds the value from `offset`: the rest of it when that fits, nothing when it would fit a
    /// page of its own, and otherwise as much as fits, cut back to a character boundary. Returns
    /// the offset reached, or `None` when the page takes none of it.
    fn value(
        &mut self,
        db: &Connection,
        kind: RootPartKind,
        name: &str,
        source: ValueSource<'_>,
        offset: u64,
    ) -> StoreResult<Option<u64>> {
        let length = source.length();
        if offset >= length {
            return Err(out_of_range());
        }
        let rest = usize::try_from(length - offset).map_err(|_| invalid("A stored root value is too large"))?;
        let cost = PART_OVERHEAD + name.len();
        let free = self.budget.saturating_sub(self.used);
        let empty = self.page.parts.is_empty();
        let take = if cost + rest <= free {
            rest
        } else if !empty && cost + rest <= self.budget {
            return Ok(None);
        } else {
            // A character is at most four bytes, so an empty page always takes one.
            let room = free.saturating_sub(cost).max(if empty { 4 } else { 0 });
            if room < 4 {
                return Ok(None);
            }
            room.min(rest)
        };
        let mut bytes = source.read(db, offset, (take + 1).min(rest))?;
        let mut cut = take;
        while cut > 0 && cut < bytes.len() && bytes[cut] & 0xC0 == 0x80 {
            cut -= 1;
        }
        if cut == 0 && take > 0 {
            return if empty { Err(invalid("A stored root value is not text")) } else { Ok(None) };
        }
        bytes.truncate(cut);
        std::str::from_utf8(&bytes).map_err(|_| invalid("A stored root value is not text"))?;
        let done = cut == rest;
        self.page.parts.push(RootPart { kind, name: name.to_owned(), length: cut as u64, done });
        self.page.body.extend_from_slice(&bytes);
        self.used += cost + cut;
        Ok(Some(offset + cut as u64))
    }

    fn close(self, next: Option<RootCursor>) -> RootPage {
        RootPage { next, ..self.page }
    }

    fn finish(self, at: RootCursor, fields: usize) -> StoreResult<RootPage> {
        let mut page = self.page;
        if at.field > fields as u64 || (at.field == fields as u64 && (at.member != 0 || at.offset != 0)) {
            return Err(out_of_range());
        }
        page.next = (at.field < fields as u64).then_some(at);
        Ok(page)
    }
}

/// Stores a complete root text of `byte_length` bytes. A generation without a root row gets
/// one; an existing root is compared field by field and member by member and only the
/// differences are written. Text the reconstruction does not reproduce becomes an exceptional
/// root, or for one field a `Json` field. Verifies the stored rows against the source before
/// returning and fails with `Validation` on a mismatch or a source of a different length.
pub(super) fn write_root(
    tx: &Transaction<'_>,
    generation: &str,
    root: &mut dyn Read,
    byte_length: u64,
) -> StoreResult<()> {
    let source = read_source(root, byte_length)?;
    atomically(tx, || {
        match plan_root(&source)? {
            None => store_exceptional(tx, generation, &source)?,
            Some(fields) => store_regular(tx, generation, &fields, byte_length)?,
        }
        if !reproduces(&source, |out| stream_root(tx, generation, out).map(drop))? {
            return Err(invalid("The stored root does not match its source"));
        }
        Ok(())
    })
}

/// Split an intact released or staged root. Only the first pass feeds the upgrade digest.
/// A subsequent pass copies individual values, then checks the stored rows against the source.
pub(super) fn write_stream(
    tx: &Transaction<'_>,
    generation: &str,
    root: &mut (impl Read + Seek),
    byte_length: u64,
) -> StoreResult<()> {
    let length = usize::try_from(byte_length).map_err(|_| invalid("Invalid root length"))?;
    let fields = scan_root(root, length)?;
    atomically(tx, || {
        // A staged full import may replace the initial root of its generation.
        if read_header(tx, generation)?.is_some() {
            inspect(tx, generation)?;
            tx.execute("DELETE FROM root_members WHERE generation=?1", [generation])?;
            tx.execute("DELETE FROM root_fields WHERE generation=?1", [generation])?;
            tx.execute("DELETE FROM library_roots WHERE generation=?1", [generation])?;
        }
        match fields {
            None => insert_raw(tx, generation, Input::range(root, 0..length)?)?,
            Some(fields) => {
                insert_header(tx, generation, byte_length)?;
                for (position, field) in fields.into_iter().enumerate() {
                    store_scanned_field(tx, generation, position as i64, root, field)?;
                }
            }
        }
        stored_json::verify_source(root, |out| stream_root(tx, generation, out).map(drop))
    })
}

enum MemberName {
    Key(String),
    Identity(Range<usize>),
}

struct ScannedField {
    name: String,
    value: Range<usize>,
    kind: RootFieldKind,
    members: Vec<(MemberName, Range<usize>)>,
}

fn scan_root(root: &mut impl Read, length: usize) -> StoreResult<Option<Vec<ScannedField>>> {
    let mut fields = Vec::new();
    let mut members = Vec::new();
    let mut identity = None;
    let mut ambiguous = false;
    let mut regular = false;
    let mut source = root.take((length as u64).saturating_add(1));
    let scanned = stored_json::scan_reader(&mut source, &mut |path, lead, value, compact| {
        // A raw token object's string is not visited as a member. The only compact
        // object with no member visits that can be split is the two-byte empty object.
        let object = |empty: bool| lead == b'{' && compact && (!empty || value.len() == 2);
        match path {
            [] => regular = object(fields.is_empty()) && value == (0..length),
            [Some(field)] => {
                let kind = if ROOT_MAPS.contains(field) && object(members.is_empty()) {
                    RootFieldKind::Map
                } else if lead == b'[' && compact && !ambiguous && collection_identity(field).is_some() {
                    RootFieldKind::Collection
                } else {
                    RootFieldKind::Json
                };
                fields.push(ScannedField {
                    name: field.to_string(),
                    value,
                    kind,
                    members: std::mem::take(&mut members),
                });
                ambiguous = false;
            }
            [Some(field), Some(key)] if ROOT_MAPS.contains(field) => {
                members.push((MemberName::Key(key.to_string()), value));
            }
            [Some(field), None, Some(key)] if collection_identity(field) == Some(*key) => {
                if lead != b'"' || identity.replace(value).is_some() {
                    ambiguous = true;
                }
            }
            [Some(field), None] if collection_identity(field).is_some() => {
                match identity.take() {
                    Some(name) if lead == b'{' => members.push((MemberName::Identity(name), value)),
                    _ => ambiguous = true,
                }
            }
            _ => {}
        }
    });
    match scanned {
        Err(StoreError::Validation { .. }) => regular = false,
        Err(error) => return Err(error),
        Ok(_) => {}
    }
    // A malformed root may have stopped the scanner early. Finish the digest before seeking.
    io::copy(&mut source, &mut io::sink())?;
    if source.limit() != 1 {
        return Err(invalid("The root source has a different length than declared"));
    }
    let mut names = HashSet::new();
    Ok((regular && fields.iter().all(|field| names.insert(&field.name))).then_some(fields))
}

fn collection_identity(field: &str) -> Option<&'static str> {
    ROOT_COLLECTIONS.iter().find(|(name, _)| *name == field).map(|(_, identity)| *identity)
}

fn store_scanned_field(
    tx: &Transaction<'_>,
    generation: &str,
    position: i64,
    root: &mut (impl Read + Seek),
    field: ScannedField,
) -> StoreResult<()> {
    let json = |root: &mut _| {
        insert_field_row(tx, generation, &field.name, position, RootFieldKind::Json, Input::range(root, field.value.clone())?)
    };
    if field.kind == RootFieldKind::Json {
        return json(root);
    }
    let mut members = Vec::with_capacity(field.members.len());
    for (member, range) in field.members {
        let key = match member {
            MemberName::Key(key) => key,
            MemberName::Identity(span) => {
                root.seek(SeekFrom::Start(span.start as u64))?;
                let name: String = serde_json::from_reader(io::BufReader::new(root.by_ref().take(span.len() as u64)))?;
                if name.is_empty() {
                    return json(root);
                }
                name
            }
        };
        members.push((key, range));
    }
    let mut distinct = HashSet::with_capacity(members.len());
    if !members.iter().all(|(key, _)| distinct.insert(key)) {
        return json(root);
    }
    let names: Vec<&str> = members.iter().map(|(key, _)| key.as_str()).collect();
    insert_field_row(tx, generation, &field.name, position, field.kind, Input::Bytes(&list_text(&names)?))?;
    for (key, range) in members {
        insert_member(tx, generation, &field.name, &key, Input::range(root, range)?)?;
    }
    Ok(())
}

/// Sets one field from its encoded value. A registered map or collection whose value
/// reproduces is stored as members and compared member by member; anything else is one `Json`
/// value. A new field takes the position after the last one. Keeps the header byte size exact.
/// On an exceptional root the whole root is rewritten through `write_root`.
pub(super) fn set_field(
    tx: &Transaction<'_>,
    generation: &str,
    field: &str,
    value: &[u8],
) -> StoreResult<RootWrite> {
    let value = one_value(value)?;
    let header = read_header(tx, generation)?.ok_or_else(no_root)?;
    if header.exceptional {
        let (_, changed) = rewrite_exceptional(tx, generation, field, Some(value))?;
        return Ok(if changed { RootWrite::Changed } else { RootWrite::Unchanged });
    }
    atomically(tx, || {
        let planned = PlannedField { name: Cow::Borrowed(field), value, form: form_of(field, value)? };
        let changed = match field_layout(tx, generation, field)? {
            Some(old) => {
                let changed = update_field(tx, generation, &old, &planned, old.position)?;
                adjust_length(tx, generation, value.len() as i64 - old.logical_length()? as i64)?;
                changed
            }
            None => {
                let siblings = has_fields(tx, generation)?;
                let position: i64 = tx.query_row(
                    "SELECT coalesce(max(position) + 1, 0) FROM root_fields WHERE generation=?1",
                    [generation],
                    |row| row.get(0),
                )?;
                insert_field(tx, generation, &planned, position)?;
                let added = encoded_length(field)? + 1 + value.len() as u64 + u64::from(siblings);
                adjust_length(tx, generation, added as i64)?;
                true
            }
        };
        let stored = field_layout(tx, generation, field)?.ok_or_else(|| invalid("The stored root field is missing"))?;
        if !reproduces(value.as_bytes(), |out| emit_field(tx, &stored, out))? {
            return Err(invalid("The stored root field does not match its value"));
        }
        keep_raw_token_rule(tx, generation, None)?;
        Ok(if changed { RootWrite::Changed } else { RootWrite::Unchanged })
    })
}

/// Removes a field and its members, members first, and returns whether it existed.
pub(super) fn delete_field(tx: &Transaction<'_>, generation: &str, field: &str) -> StoreResult<bool> {
    let header = read_header(tx, generation)?.ok_or_else(no_root)?;
    if header.exceptional {
        return Ok(rewrite_exceptional(tx, generation, field, None)?.0);
    }
    atomically(tx, || {
        let Some(old) = field_layout(tx, generation, field)? else {
            return Ok(false);
        };
        delete_field_rows(tx, generation, &old)?;
        let removed = encoded_length(field)? + 1 + old.logical_length()? + u64::from(has_fields(tx, generation)?);
        adjust_length(tx, generation, -(removed as i64))?;
        keep_raw_token_rule(tx, generation, None)?;
        Ok(true)
    })
}

/// Applies a keyed edit to a map or collection in one step. A body-only edit leaves the list
/// row unchanged; a membership or order change rewrites only the list. Keeps the header byte
/// size exact. Fails with `Validation` when the field is not a map or collection, a name is
/// both set and deleted, a collection body does not carry its name, or the resulting list and
/// members disagree.
pub(super) fn edit_members(
    tx: &Transaction<'_>,
    generation: &str,
    field: &str,
    edit: &MemberEdit<'_>,
) -> StoreResult<RootWrite> {
    let row = list_field(tx, generation, field)?;
    let identity = collection_identity(field);
    let mut set = HashSet::with_capacity(edit.set.len());
    let mut bodies = Vec::with_capacity(edit.set.len());
    for (name, body) in edit.set {
        if !set.insert(*name) {
            return Err(invalid("A member is set twice"));
        }
        let body = one_value(body)?;
        if row.kind == RootFieldKind::Collection
            && identity.map_or(true, |identity| member_identity(body, identity).ok().flatten().as_deref() != Some(*name))
        {
            return Err(invalid("A collection body does not carry its name"));
        }
        bodies.push((*name, body));
    }
    if edit.delete.iter().any(|name| set.contains(name)) {
        return Err(invalid("A member is both set and deleted"));
    }
    let order = read_list(tx, row.rowid)?;
    check_agreement(&order, &member_names(tx, generation, field)?)?;
    let deleted: HashSet<&str> = edit.delete.iter().copied().collect();
    let mut next: Vec<&str> = order.iter().map(String::as_str).filter(|name| !deleted.contains(name)).collect();
    let kept: HashSet<&str> = next.iter().copied().collect();
    next.extend(bodies.iter().map(|(name, _)| *name).filter(|name| !kept.contains(name)));
    if let Some(wanted) = edit.order {
        let named: HashSet<&str> = wanted.iter().copied().collect();
        if named.len() != wanted.len() || named != next.iter().copied().collect() {
            return Err(invalid("The new order does not name every member once"));
        }
        next = wanted.to_vec();
    }
    atomically(tx, || {
        let member_length = |name: &str, size: u64| -> StoreResult<i64> {
            Ok(match row.kind {
                RootFieldKind::Map => (encoded_length(name)? + 1 + size) as i64,
                _ => size as i64,
            })
        };
        let mut changed = false;
        let mut delta = separators(next.len()) - separators(order.len());
        for name in edit.delete {
            if let Some((rowid, size)) = member_row(tx, generation, field, name)? {
                tx.prepare_cached("DELETE FROM root_members WHERE rowid=?1")?.execute([rowid])?;
                delta -= member_length(*name, size)?;
                changed = true;
            }
        }
        for (name, body) in &bodies {
            match member_row(tx, generation, field, name)? {
                Some((rowid, size)) => {
                    if !stored_equals(tx, Stored::Member, rowid, size, body.as_bytes())? {
                        update_member(tx, rowid, body.as_bytes())?;
                        delta += body.len() as i64 - size as i64;
                        changed = true;
                    }
                }
                None => {
                    insert_member(tx, generation, field, name, Input::Bytes(body.as_bytes()))?;
                    delta += member_length(*name, body.len() as u64)?;
                    changed = true;
                }
            }
        }
        if next != order {
            write_list(tx, row.rowid, row.position, row.kind, &next)?;
            changed = true;
        }
        adjust_length(tx, generation, delta)?;
        for (name, body) in &bodies {
            let (rowid, size) = member_row(tx, generation, field, name)?.ok_or_else(|| invalid("A stored member is missing"))?;
            if !stored_equals(tx, Stored::Member, rowid, size, body.as_bytes())? {
                return Err(invalid("A stored member does not match its body"));
            }
        }
        if row.kind == RootFieldKind::Map {
            keep_raw_token_rule(tx, generation, Some(field))?;
        }
        Ok(if changed { RootWrite::Changed } else { RootWrite::Unchanged })
    })
}

/// Checks that a map or collection list names every member row exactly once and nothing else.
#[allow(dead_code, reason = "unwired")]
pub(super) fn check_members(db: &Connection, generation: &str, field: &str) -> StoreResult<()> {
    match field_row(db, generation, field)? {
        Some(row) if row.kind != RootFieldKind::Json => {
            check_agreement(&read_list(db, row.rowid)?, &member_names(db, generation, field)?)
        }
        _ if member_names(db, generation, field)?.is_empty() => Ok(()),
        _ => Err(invalid("A root member belongs to no map or collection")),
    }
}

/// Validates all root rows of a generation: a header, no field rows on an exceptional root,
/// unique positions, known kinds, member agreement for every map and collection, members only
/// under maps and collections, and a header byte size equal to the reconstructed length.
#[allow(dead_code, reason = "unwired")]
pub(super) fn validate_root(db: &Connection, generation: &str) -> StoreResult<()> {
    inspect(db, generation).map(drop)
}

/// UI changes after `after`, ordered by revision and selector. Returns whole revisions only, at
/// most `limit` rows unless one revision alone has more, which is then returned whole.
pub(super) fn read_changes(
    db: &Connection,
    generation: &str,
    after: i64,
    limit: usize,
) -> StoreResult<Vec<(RootSelector, i64)>> {
    if limit == 0 {
        return Ok(Vec::new());
    }
    let fetch = |sql: &str, bound: i64, limit: i64| -> StoreResult<Vec<(String, i64)>> {
        let mut statement = db.prepare_cached(sql)?;
        let rows = statement.query_map(params![generation, bound, limit], |row| Ok((row.get(0)?, row.get(1)?)))?;
        Ok(rows.collect::<Result<_, _>>()?)
    };
    let after_sql = "SELECT selector, revision FROM root_changes WHERE generation=?1 AND revision>?2
        ORDER BY revision, selector LIMIT ?3";
    let mut rows = fetch(after_sql, after, i64::try_from(limit).unwrap_or(i64::MAX).saturating_add(1))?;
    if rows.len() > limit {
        // The page ends inside a revision: stop before it, or return it whole when it is first.
        let cut = rows[limit].1;
        rows.retain(|(_, revision)| *revision < cut);
        if rows.is_empty() {
            let at_sql = "SELECT selector, revision FROM root_changes WHERE generation=?1 AND revision=?2
                ORDER BY selector LIMIT ?3";
            rows = fetch(at_sql, cut, -1)?;
        }
    }
    rows.into_iter().map(|(selector, revision)| Ok((RootSelector::parse(&selector)?, revision))).collect()
}

/// Drops UI changes at or below `floor`, as the content change floor advances.
pub(super) fn prune_changes(tx: &Transaction<'_>, generation: &str, floor: i64) -> StoreResult<()> {
    tx.execute("DELETE FROM root_changes WHERE generation=?1 AND revision<=?2", params![generation, floor])?;
    Ok(())
}

/// Drops every UI change of a generation, as a full replacement does for content changes.
pub(super) fn clear_changes(tx: &Transaction<'_>, generation: &str) -> StoreResult<()> {
    tx.execute("DELETE FROM root_changes WHERE generation=?1", [generation])?;
    Ok(())
}

/// A stored byte length, which the schema keeps non-negative.
fn length(row: &rusqlite::Row<'_>, index: usize) -> rusqlite::Result<u64> {
    let value: i64 = row.get(index)?;
    u64::try_from(value).map_err(|_| rusqlite::Error::IntegralValueOutOfRange(index, value))
}

fn invalid(message: &str) -> StoreError {
    StoreError::Validation { message: message.to_owned() }
}

fn no_root() -> StoreError {
    invalid("The generation has no root")
}

/// Runs a write so that a failure leaves none of its rows behind.
fn atomically<T>(tx: &Transaction<'_>, write: impl FnOnce() -> StoreResult<T>) -> StoreResult<T> {
    tx.execute_batch("SAVEPOINT root_store")?;
    match write() {
        Ok(value) => {
            tx.execute_batch("RELEASE root_store")?;
            Ok(value)
        }
        Err(error) => {
            tx.execute_batch("ROLLBACK TO root_store; RELEASE root_store")?;
            Err(error)
        }
    }
}

/// A stored value cell.
#[derive(Clone, Copy)]
enum Stored {
    Raw,
    Field,
    Member,
}

impl Stored {
    fn table(self) -> &'static str {
        match self {
            Self::Raw => "library_roots",
            Self::Field => "root_fields",
            Self::Member => "root_members",
        }
    }

    fn column(self) -> &'static str {
        match self {
            Self::Raw => "raw_value",
            Self::Field | Self::Member => "value",
        }
    }

    fn select(self) -> &'static str {
        match self {
            Self::Raw => "SELECT raw_value FROM library_roots WHERE rowid=?1",
            Self::Field => "SELECT value FROM root_fields WHERE rowid=?1",
            Self::Member => "SELECT value FROM root_members WHERE rowid=?1",
        }
    }
}

fn read_value(db: &Connection, stored: Stored, rowid: i64) -> StoreResult<Vec<u8>> {
    Ok(db.prepare_cached(stored.select())?.query_row([rowid], |row| row.get(0))?)
}

fn read_raw(db: &Connection, generation: &str, byte_size: u64) -> StoreResult<Vec<u8>> {
    let mut raw = Vec::new();
    copy_value(db, Stored::Raw, root_rowid(db, generation)?, byte_size, &mut raw)?;
    Ok(raw)
}

fn root_rowid(db: &Connection, generation: &str) -> StoreResult<i64> {
    db.prepare_cached("SELECT rowid FROM library_roots WHERE generation=?1")?
        .query_row([generation], |row| row.get(0))
        .optional()?
        .ok_or_else(no_root)
}

/// Writes one stored value of `byte_size` bytes, a large one in steps through incremental I/O.
fn copy_value(db: &Connection, stored: Stored, rowid: i64, byte_size: u64, out: &mut dyn Write) -> StoreResult<()> {
    let changed = || invalid("A stored root value does not match its recorded length");
    if byte_size <= INLINE_BYTES as u64 {
        let mut statement = db.prepare_cached(stored.select())?;
        let mut rows = statement.query([rowid])?;
        let row = rows.next()?.ok_or_else(changed)?;
        match row.get_ref(0)? {
            ValueRef::Blob(bytes) if bytes.len() as u64 == byte_size => out.write_all(bytes)?,
            _ => return Err(changed()),
        }
        return Ok(());
    }
    let mut blob = db.blob_open(rusqlite::MAIN_DB, stored.table(), stored.column(), rowid, true)?;
    if blob.len() as u64 != byte_size {
        return Err(changed());
    }
    let mut buffer = vec![0u8; INLINE_BYTES];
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

fn stored_equals(db: &Connection, stored: Stored, rowid: i64, byte_size: u64, bytes: &[u8]) -> StoreResult<bool> {
    if byte_size != bytes.len() as u64 {
        return Ok(false);
    }
    reproduces(bytes, |out| copy_value(db, stored, rowid, byte_size, out))
}

/// Fills a row inserted or updated with `zeroblob(bytes.len())`.
fn fill(tx: &Transaction<'_>, stored: Stored, rowid: i64, bytes: &[u8]) -> StoreResult<()> {
    fill_blob(tx, stored.table(), stored.column(), rowid, &mut &bytes[..], bytes.len() as u64)
}

/// A regular edit already has the bytes. During conversion only the source range is known.
enum Input<'a> {
    Bytes(&'a [u8]),
    Reader(&'a mut dyn Read, usize),
}

impl<'a> Input<'a> {
    fn range(root: &'a mut (impl Read + Seek), range: Range<usize>) -> StoreResult<Self> {
        root.seek(SeekFrom::Start(range.start as u64))?;
        Ok(Self::Reader(root, range.len()))
    }

    fn insert(
        self,
        tx: &Transaction<'_>,
        stored: Stored,
        insert: impl FnOnce(i64, &dyn rusqlite::ToSql) -> rusqlite::Result<usize>,
    ) -> StoreResult<()> {
        let mut slice;
        let (reader, len): (&mut dyn Read, usize) = match self {
            Self::Bytes(bytes) if bytes.len() <= INLINE_BYTES => {
                insert(bytes.len() as i64, &bytes)?;
                return Ok(());
            }
            Self::Bytes(bytes) => {
                slice = bytes;
                (&mut slice, bytes.len())
            }
            Self::Reader(source, len) => (source, len),
        };
        if len <= INLINE_BYTES {
            let mut bytes = vec![0; len];
            reader.read_exact(&mut bytes)?;
            insert(len as i64, &bytes)?;
        } else {
            let size = i32::try_from(len).map_err(|_| invalid("Invalid root value length"))?;
            insert(len as i64, &rusqlite::blob::ZeroBlob(size))?;
            fill_blob(tx, stored.table(), stored.column(), tx.last_insert_rowid(), &mut Read::take(reader, len as u64), len as u64)?;
        }
        Ok(())
    }
}

fn insert_header(tx: &Transaction<'_>, generation: &str, length: u64) -> StoreResult<()> {
    tx.execute(
        "INSERT INTO library_roots(generation,byte_size,raw_value) VALUES(?1,?2,NULL)",
        params![generation, length as i64],
    )?;
    Ok(())
}

fn insert_raw(tx: &Transaction<'_>, generation: &str, source: Input<'_>) -> StoreResult<()> {
    source.insert(tx, Stored::Raw, |length, value| {
        tx.execute(
            "INSERT INTO library_roots(generation,byte_size,raw_value) VALUES(?1,?2,?3)",
            params![generation, length, value],
        )
    })
}

fn insert_member(tx: &Transaction<'_>, generation: &str, field: &str, member: &str, body: Input<'_>) -> StoreResult<()> {
    body.insert(tx, Stored::Member, |length, value| {
        tx.prepare_cached("INSERT INTO root_members(generation,field,member,byte_size,value) VALUES(?1,?2,?3,?4,?5)")?
            .execute(params![generation, field, member, length, value])
    })
}

fn update_member(tx: &Transaction<'_>, rowid: i64, body: &[u8]) -> StoreResult<()> {
    let length = body.len() as i64;
    if body.len() <= INLINE_BYTES {
        tx.prepare_cached("UPDATE root_members SET byte_size=?2, value=?3 WHERE rowid=?1")?
            .execute(params![rowid, length, body])?;
    } else {
        tx.prepare_cached("UPDATE root_members SET byte_size=?2, value=zeroblob(?2) WHERE rowid=?1")?
            .execute(params![rowid, length])?;
        fill(tx, Stored::Member, rowid, body)?;
    }
    Ok(())
}

fn insert_field_row(
    tx: &Transaction<'_>,
    generation: &str,
    field: &str,
    position: i64,
    kind: RootFieldKind,
    source: Input<'_>,
) -> StoreResult<()> {
    source.insert(tx, Stored::Field, |length, value| {
        tx.prepare_cached(
            "INSERT INTO root_fields(generation,field,position,kind,byte_size,value) VALUES(?1,?2,?3,?4,?5,?6)",
        )?
        .execute(params![generation, field, position, kind.code(), length, value])
    })
}

fn update_field_row(tx: &Transaction<'_>, rowid: i64, position: i64, kind: RootFieldKind, value: &[u8]) -> StoreResult<()> {
    let length = value.len() as i64;
    if value.len() <= INLINE_BYTES {
        tx.prepare_cached("UPDATE root_fields SET position=?2, kind=?3, byte_size=?4, value=?5 WHERE rowid=?1")?
            .execute(params![rowid, position, kind.code(), length, value])?;
    } else {
        tx.prepare_cached(
            "UPDATE root_fields SET position=?2, kind=?3, byte_size=?4, value=zeroblob(?4) WHERE rowid=?1",
        )?
        .execute(params![rowid, position, kind.code(), length])?;
        fill(tx, Stored::Field, rowid, value)?;
    }
    Ok(())
}

fn list_text(names: &[&str]) -> StoreResult<Vec<u8>> {
    Ok(serde_json::to_vec(names)?)
}

fn write_list(tx: &Transaction<'_>, rowid: i64, position: i64, kind: RootFieldKind, names: &[&str]) -> StoreResult<()> {
    update_field_row(tx, rowid, position, kind, &list_text(names)?)
}

fn adjust_length(tx: &Transaction<'_>, generation: &str, delta: i64) -> StoreResult<()> {
    if delta != 0 {
        tx.prepare_cached("UPDATE library_roots SET byte_size=byte_size+?2 WHERE generation=?1")?
            .execute(params![generation, delta])?;
    }
    Ok(())
}

fn has_fields(db: &Connection, generation: &str) -> StoreResult<bool> {
    Ok(db.query_row("SELECT EXISTS(SELECT 1 FROM root_fields WHERE generation=?1)", [generation], |row| row.get(0))?)
}

/// One `root_fields` row without its value.
struct FieldRow {
    rowid: i64,
    position: i64,
    kind: RootFieldKind,
    byte_size: u64,
}

fn field_rows(db: &Connection, generation: &str) -> StoreResult<Vec<(String, FieldRow)>> {
    let mut statement = db.prepare_cached(
        "SELECT field, rowid, position, kind, byte_size FROM root_fields WHERE generation=?1 ORDER BY position",
    )?;
    let rows = statement.query_map([generation], |row| {
        Ok((row.get::<_, String>(0)?, row.get(1)?, row.get(2)?, row.get::<_, i64>(3)?, length(row, 4)?))
    })?;
    rows.map(|row| {
        let (name, rowid, position, kind, byte_size) = row?;
        Ok((name, FieldRow { rowid, position, kind: RootFieldKind::from_code(kind)?, byte_size }))
    })
    .collect()
}

fn field_row(db: &Connection, generation: &str, field: &str) -> StoreResult<Option<FieldRow>> {
    let row = db
        .prepare_cached("SELECT rowid, position, kind, byte_size FROM root_fields WHERE generation=?1 AND field=?2")?
        .query_row([generation, field], |row| Ok((row.get(0)?, row.get(1)?, row.get::<_, i64>(2)?, length(row, 3)?)))
        .optional()?;
    row.map(|(rowid, position, kind, byte_size)| {
        Ok(FieldRow { rowid, position, kind: RootFieldKind::from_code(kind)?, byte_size })
    })
    .transpose()
}

/// The field row of a map or collection.
fn list_field(db: &Connection, generation: &str, field: &str) -> StoreResult<FieldRow> {
    field_row(db, generation, field)?
        .filter(|row| row.kind != RootFieldKind::Json)
        .ok_or_else(|| invalid("The root field is not a map or collection"))
}

fn read_list(db: &Connection, rowid: i64) -> StoreResult<Vec<String>> {
    serde_json::from_slice(&read_value(db, Stored::Field, rowid)?)
        .map_err(|_| invalid("The member list of a root field is malformed"))
}

/// Member names of a field, read from the key index without member values.
fn member_names(db: &Connection, generation: &str, field: &str) -> StoreResult<HashSet<String>> {
    let mut statement = db.prepare_cached("SELECT member FROM root_members WHERE generation=?1 AND field=?2")?;
    let names = statement.query_map([generation, field], |row| row.get(0))?;
    Ok(names.collect::<Result<_, _>>()?)
}

fn member_row(db: &Connection, generation: &str, field: &str, member: &str) -> StoreResult<Option<(i64, u64)>> {
    Ok(db
        .prepare_cached("SELECT rowid, byte_size FROM root_members WHERE generation=?1 AND field=?2 AND member=?3")?
        .query_row([generation, field, member], |row| Ok((row.get(0)?, length(row, 1)?)))
        .optional()?)
}

fn check_agreement(order: &[String], stored: &HashSet<String>) -> StoreResult<()> {
    let mut seen = HashSet::with_capacity(order.len());
    if order.len() != stored.len() || !order.iter().all(|name| stored.contains(name) && seen.insert(name.as_str())) {
        return Err(invalid("The member list of a root field does not name each member row once"));
    }
    Ok(())
}

struct MemberLayout {
    name: String,
    rowid: i64,
    byte_size: u64,
}

/// A field row with its members in list order, checked against the member rows.
struct FieldLayout {
    name: String,
    rowid: i64,
    position: i64,
    kind: RootFieldKind,
    byte_size: u64,
    members: Vec<MemberLayout>,
}

impl FieldLayout {
    /// Byte length of the field's logical value.
    fn logical_length(&self) -> StoreResult<u64> {
        let inner = |member: &MemberLayout| -> StoreResult<u64> {
            Ok(match self.kind {
                RootFieldKind::Map => encoded_length(&member.name)? + 1 + member.byte_size,
                _ => member.byte_size,
            })
        };
        Ok(match self.kind {
            RootFieldKind::Json => self.byte_size,
            _ => framed(self.members.iter().map(inner).sum::<StoreResult<u64>>()?, self.members.len()),
        })
    }
}

fn layout_of(db: &Connection, generation: &str, name: String, row: FieldRow) -> StoreResult<FieldLayout> {
    let mut members = Vec::new();
    if row.kind != RootFieldKind::Json {
        let order = read_list(db, row.rowid)?;
        let mut statement =
            db.prepare_cached("SELECT member, rowid, byte_size FROM root_members WHERE generation=?1 AND field=?2")?;
        let mut rows = statement
            .query_map([generation, name.as_str()], |row| Ok((row.get::<_, String>(0)?, (row.get(1)?, length(row, 2)?))))?
            .collect::<Result<HashMap<String, (i64, u64)>, _>>()?;
        members.reserve(order.len());
        for member in order {
            let (rowid, byte_size) = rows
                .remove(&member)
                .ok_or_else(|| invalid("The member list of a root field names a missing or repeated member"))?;
            members.push(MemberLayout { name: member, rowid, byte_size });
        }
        if !rows.is_empty() {
            return Err(invalid("A root field has a member row that its list does not name"));
        }
    }
    Ok(FieldLayout { name, rowid: row.rowid, position: row.position, kind: row.kind, byte_size: row.byte_size, members })
}

fn field_layout(db: &Connection, generation: &str, field: &str) -> StoreResult<Option<FieldLayout>> {
    field_row(db, generation, field)?.map(|row| layout_of(db, generation, field.to_owned(), row)).transpose()
}

/// Checks every root row of a generation without reading values and returns the header and,
/// for a regular root, its fields in position order.
fn inspect(db: &Connection, generation: &str) -> StoreResult<(RootHeader, Option<Vec<FieldLayout>>)> {
    let header = read_header(db, generation)?.ok_or_else(no_root)?;
    let stored_members: i64 =
        db.query_row("SELECT count(*) FROM root_members WHERE generation=?1", [generation], |row| row.get(0))?;
    if header.exceptional {
        if has_fields(db, generation)? || stored_members > 0 {
            return Err(invalid("An exceptional root has field or member rows"));
        }
        return Ok((header, None));
    }
    let mut fields = Vec::new();
    let mut previous = None;
    for (name, row) in field_rows(db, generation)? {
        if previous.is_some_and(|previous| previous >= row.position) {
            return Err(invalid("Two root fields share a position"));
        }
        previous = Some(row.position);
        fields.push(layout_of(db, generation, name, row)?);
    }
    if fields.iter().map(|field| field.members.len() as i64).sum::<i64>() != stored_members {
        return Err(invalid("A root member belongs to no map or collection"));
    }
    let mut inner = 0;
    for field in &fields {
        inner += encoded_length(&field.name)? + 1 + field.logical_length()?;
    }
    if framed(inner, fields.len()) != header.byte_size {
        return Err(invalid("The root length does not match its rows"));
    }
    Ok((header, Some(fields)))
}

fn emit_field(db: &Connection, field: &FieldLayout, out: &mut dyn Write) -> StoreResult<()> {
    let copy = |out: &mut dyn Write, member: &MemberLayout| copy_value(db, Stored::Member, member.rowid, member.byte_size, out);
    match field.kind {
        RootFieldKind::Json => copy_value(db, Stored::Field, field.rowid, field.byte_size, out),
        RootFieldKind::Map => emit_object(out, field.members.iter().map(|member| (member.name.as_str(), member)), copy),
        RootFieldKind::Collection => emit_array(out, field.members.iter(), copy),
    }
}

/// Writes `{`, each member's name as serde_json writes it, `:` and its value, separated by
/// `,`, then `}`.
fn emit_object<N: AsRef<str>, V>(
    out: &mut dyn Write,
    members: impl IntoIterator<Item = (N, V)>,
    mut value: impl FnMut(&mut dyn Write, V) -> StoreResult<()>,
) -> StoreResult<()> {
    out.write_all(b"{")?;
    for (index, (name, member)) in members.into_iter().enumerate() {
        if index > 0 {
            out.write_all(b",")?;
        }
        serde_json::to_writer(&mut *out, name.as_ref())?;
        out.write_all(b":")?;
        value(&mut *out, member)?;
    }
    out.write_all(b"}")?;
    Ok(())
}

/// Writes `[`, each item separated by `,`, then `]`.
fn emit_array<V>(
    out: &mut dyn Write,
    items: impl IntoIterator<Item = V>,
    mut value: impl FnMut(&mut dyn Write, V) -> StoreResult<()>,
) -> StoreResult<()> {
    out.write_all(b"[")?;
    for (index, item) in items.into_iter().enumerate() {
        if index > 0 {
            out.write_all(b",")?;
        }
        value(&mut *out, item)?;
    }
    out.write_all(b"]")?;
    Ok(())
}

fn write_text(out: &mut dyn Write, text: &str) -> StoreResult<()> {
    Ok(out.write_all(text.as_bytes())?)
}

/// Length of `{...}` or `[...]` around `count` entries whose own lengths sum to `inner`.
fn framed(inner: u64, count: usize) -> u64 {
    2 + inner + count.saturating_sub(1) as u64
}

fn separators(count: usize) -> i64 {
    count.saturating_sub(1) as i64
}

fn encoded_length(name: &str) -> StoreResult<u64> {
    let mut counted = Counted { inner: io::sink(), count: 0 };
    serde_json::to_writer(&mut counted, name)?;
    Ok(counted.count)
}

struct Counted<W> {
    inner: W,
    count: u64,
}

impl<W: Write> Write for Counted<W> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        let written = self.inner.write(bytes)?;
        self.count += written as u64;
        Ok(written)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

/// A sink that accepts exactly the bytes of `expected`, in order.
struct Expect<'a> {
    rest: &'a [u8],
    mismatch: bool,
}

impl Write for Expect<'_> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        match self.rest.strip_prefix(bytes) {
            Some(rest) => {
                self.rest = rest;
                Ok(bytes.len())
            }
            None => {
                self.mismatch = true;
                Err(io::Error::other("the rebuilt bytes differ from the source"))
            }
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// Whether `emit` writes exactly `expected`. Errors other than a difference are returned.
fn reproduces(expected: &[u8], emit: impl FnOnce(&mut dyn Write) -> StoreResult<()>) -> StoreResult<bool> {
    let mut sink = Expect { rest: expected, mismatch: false };
    match emit(&mut sink) {
        Ok(()) => Ok(!sink.mismatch && sink.rest.is_empty()),
        Err(_) if sink.mismatch => Ok(false),
        Err(error) => Err(error),
    }
}

fn read_source(root: &mut dyn Read, byte_length: u64) -> StoreResult<Vec<u8>> {
    let other_length = || invalid("The root source has a different length than declared");
    let mut source = Vec::new();
    source
        .try_reserve_exact(usize::try_from(byte_length).map_err(|_| other_length())?)
        .map_err(|_| StoreError::Store { message: "The root does not fit in memory".to_owned() })?;
    Read::take(root, byte_length.saturating_add(1)).read_to_end(&mut source)?;
    if source.len() as u64 != byte_length {
        return Err(other_length());
    }
    Ok(source)
}

/// A value checked as one JSON value without surrounding whitespace.
fn one_value(value: &[u8]) -> StoreResult<&str> {
    let not_one = || invalid("The value is not one JSON value");
    let text = std::str::from_utf8(value).map_err(|_| not_one())?;
    let bare = |byte: Option<&u8>| byte.is_some_and(|byte| !matches!(byte, b' ' | b'\t' | b'\n' | b'\r'));
    if !bare(value.first()) || !bare(value.last()) || Document::parse(text, Depth::Limited).is_err() {
        return Err(not_one());
    }
    Ok(text)
}

/// How a planned field is stored.
enum Form<'a> {
    Json,
    Members(RootFieldKind, Vec<(Cow<'a, str>, &'a str)>),
}

struct PlannedField<'a> {
    name: Cow<'a, str>,
    value: &'a str,
    form: Form<'a>,
}

/// The fields of a root text when the reconstruction reproduces it and its decoded object is
/// its own members, or `None` when the root has to stay whole: text that is not one valid
/// object as the released reader parses it, repeated or differently spelled names, other
/// whitespace or punctuation, or the raw value token.
fn plan_root(source: &[u8]) -> StoreResult<Option<Vec<PlannedField<'_>>>> {
    let Ok(text) = std::str::from_utf8(source) else {
        return Ok(None);
    };
    if !text.starts_with('{') || Document::parse(text, Depth::Limited).is_err() {
        return Ok(None);
    }
    let Some(members) = split_object(text)? else {
        return Ok(None);
    };
    members
        .into_iter()
        .map(|(name, value)| Ok(PlannedField { form: form_of(&name, value)?, name, value }))
        .collect::<StoreResult<_>>()
        .map(Some)
}

fn form_of<'a>(field: &str, value: &'a str) -> StoreResult<Form<'a>> {
    let members = match collection_identity(field) {
        Some(identity) => split_collection(value, identity)?.map(|members| (RootFieldKind::Collection, members)),
        None if ROOT_MAPS.contains(&field) && value.starts_with('{') => {
            split_object(value)?.map(|members| (RootFieldKind::Map, members))
        }
        None => None,
    };
    Ok(members.map_or(Form::Json, |(kind, members)| Form::Members(kind, members)))
}

/// The members of a valid object text when they rebuild it with distinct names and its first
/// name is not the raw value token.
fn split_object(text: &str) -> StoreResult<Option<Vec<(Cow<'_, str>, &str)>>> {
    let Some(members) = spans(text)? else {
        return Ok(None);
    };
    let mut names = HashSet::with_capacity(members.len());
    if members.first().is_some_and(|(name, _)| name == RAW_VALUE_TOKEN)
        || !members.iter().all(|(name, _)| names.insert(name.as_ref()))
    {
        return Ok(None);
    }
    drop(names);
    let rebuilt = reproduces(text.as_bytes(), |out| {
        emit_object(out, members.iter().map(|(name, value)| (name.as_ref(), *value)), write_text)
    })?;
    Ok(rebuilt.then_some(members))
}

/// The members of a valid array text, named by `identity`, when every element is an object
/// with one non-empty string under `identity`, the names are distinct and the elements rebuild
/// the text.
fn split_collection<'a>(text: &'a str, identity: &str) -> StoreResult<Option<Vec<(Cow<'a, str>, &'a str)>>> {
    if !text.starts_with('[') {
        return Ok(None);
    }
    let mut decoder = serde_json::Deserializer::from_str(text);
    decoder.disable_recursion_limit();
    let elements = Vec::<&RawValue>::deserialize(&mut decoder)?;
    decoder.end()?;
    let mut members = Vec::with_capacity(elements.len());
    let mut names = HashSet::with_capacity(elements.len());
    for element in &elements {
        let Some(name) = member_identity(element.get(), identity)? else {
            return Ok(None);
        };
        if !names.insert(name.clone()) {
            return Ok(None);
        }
        members.push((name, element.get()));
    }
    let rebuilt = reproduces(text.as_bytes(), |out| emit_array(out, &elements, |out, element| write_text(out, element.get())))?;
    Ok(rebuilt.then_some(members))
}

/// The name a valid collection body carries: the one non-empty string under `identity`. A
/// body whose first name is the raw value token has no other member, since the released
/// reader rejects one that has, so it carries no name.
fn member_identity<'a>(body: &'a str, identity: &str) -> StoreResult<Option<Cow<'a, str>>> {
    let Some(members) = spans(body)? else {
        return Ok(None);
    };
    let mut named = members.into_iter().filter(|(name, _)| name == identity);
    let (Some((_, value)), None) = (named.next(), named.next()) else {
        return Ok(None);
    };
    if !value.starts_with('"') {
        return Ok(None);
    }
    let name: String = serde_json::from_str(value)?;
    Ok((!name.is_empty()).then_some(Cow::Owned(name)))
}

/// Every member occurrence of a valid object text in order, repeated names included: the
/// decoded name and the exact value text. `None` when the text is not an object.
fn spans(text: &str) -> StoreResult<Option<Vec<(Cow<'_, str>, &str)>>> {
    Ok(stored_json::checked_member_spans(text)?
        .map(|spans| spans.into_iter().map(|span| (span.name, &text[span.value])).collect()))
}

/// Stores an exceptional root, replacing the field and member rows of a regular one.
/// Inconsistent existing rows fail instead of being replaced.
fn store_exceptional(tx: &Transaction<'_>, generation: &str, source: &[u8]) -> StoreResult<()> {
    let length = source.len() as i64;
    let inline = source.len() <= INLINE_BYTES;
    match read_header(tx, generation)? {
        None => return insert_raw(tx, generation, Input::Bytes(source)),
        Some(header) if header.exceptional => {
            if stored_equals(tx, Stored::Raw, root_rowid(tx, generation)?, header.byte_size, source)? {
                return Ok(());
            }
        }
        Some(_) => {
            inspect(tx, generation)?;
            tx.execute("DELETE FROM root_members WHERE generation=?1", [generation])?;
            tx.execute("DELETE FROM root_fields WHERE generation=?1", [generation])?;
        }
    }
    if inline {
        tx.execute(
            "UPDATE library_roots SET byte_size=?2, raw_value=?3 WHERE generation=?1",
            params![generation, length, source],
        )?;
    } else {
        tx.execute(
            "UPDATE library_roots SET byte_size=?2, raw_value=zeroblob(?2) WHERE generation=?1",
            params![generation, length],
        )?;
        fill(tx, Stored::Raw, root_rowid(tx, generation)?, source)?;
    }
    Ok(())
}

/// Stores a regular root: all rows for a new or exceptional root, only differences otherwise.
/// Inconsistent existing rows fail instead of being replaced.
fn store_regular(tx: &Transaction<'_>, generation: &str, fields: &[PlannedField<'_>], byte_length: u64) -> StoreResult<()> {
    let length = byte_length as i64;
    let header = match read_header(tx, generation)? {
        Some(header) if !header.exceptional => header,
        header => {
            if header.is_none() {
                insert_header(tx, generation, byte_length)?;
            } else {
                inspect(tx, generation)?;
                tx.execute(
                    "UPDATE library_roots SET byte_size=?2, raw_value=NULL WHERE generation=?1",
                    params![generation, length],
                )?;
            }
            for (position, field) in fields.iter().enumerate() {
                insert_field(tx, generation, field, position as i64)?;
            }
            return Ok(());
        }
    };
    let (_, existing) = inspect(tx, generation)?;
    let existing = existing.unwrap_or_default();
    let planned: HashSet<&str> = fields.iter().map(|field| field.name.as_ref()).collect();
    for old in existing.iter().filter(|old| !planned.contains(old.name.as_str())) {
        delete_field_rows(tx, generation, old)?;
    }
    let by_name: HashMap<&str, &FieldLayout> = existing.iter().map(|old| (old.name.as_str(), old)).collect();
    // Fields keep their positions while they stay in order; a field out of order, and a new
    // one, takes the next position after every stored one.
    let mut next = existing.iter().map(|old| old.position + 1).max().unwrap_or(0);
    let mut last = None;
    for field in fields {
        let old = by_name.get(field.name.as_ref()).copied();
        let position = match old {
            Some(old) if last.map_or(true, |last| old.position > last) => old.position,
            _ => {
                next += 1;
                next - 1
            }
        };
        last = Some(position);
        match old {
            Some(old) => {
                update_field(tx, generation, old, field, position)?;
            }
            None => insert_field(tx, generation, field, position)?,
        }
    }
    if header.byte_size != byte_length {
        tx.execute("UPDATE library_roots SET byte_size=?2 WHERE generation=?1", params![generation, length])?;
    }
    Ok(())
}

fn insert_field(tx: &Transaction<'_>, generation: &str, field: &PlannedField<'_>, position: i64) -> StoreResult<()> {
    match &field.form {
        Form::Json => insert_field_row(tx, generation, &field.name, position, RootFieldKind::Json, Input::Bytes(field.value.as_bytes())),
        Form::Members(kind, members) => {
            let names: Vec<&str> = members.iter().map(|(name, _)| name.as_ref()).collect();
            insert_field_row(tx, generation, &field.name, position, *kind, Input::Bytes(&list_text(&names)?))?;
            for (name, body) in members {
                insert_member(tx, generation, &field.name, name, Input::Bytes(body.as_bytes()))?;
            }
            Ok(())
        }
    }
}

/// Removes a field's members, then its row.
fn delete_field_rows(tx: &Transaction<'_>, generation: &str, field: &FieldLayout) -> StoreResult<()> {
    if field.kind != RootFieldKind::Json {
        tx.prepare_cached("DELETE FROM root_members WHERE generation=?1 AND field=?2")?
            .execute([generation, field.name.as_str()])?;
    }
    tx.prepare_cached("DELETE FROM root_fields WHERE rowid=?1")?.execute([field.rowid])?;
    Ok(())
}

/// Brings a stored field to a planned value and position, writing only rows that differ.
fn update_field(
    tx: &Transaction<'_>,
    generation: &str,
    old: &FieldLayout,
    field: &PlannedField<'_>,
    position: i64,
) -> StoreResult<bool> {
    let members = match &field.form {
        Form::Members(kind, members) if *kind == old.kind => members,
        Form::Json if old.kind == RootFieldKind::Json => {
            if stored_equals(tx, Stored::Field, old.rowid, old.byte_size, field.value.as_bytes())? {
                return set_position(tx, old, position);
            }
            update_field_row(tx, old.rowid, position, RootFieldKind::Json, field.value.as_bytes())?;
            return Ok(true);
        }
        _ => {
            // The field changes between a JSON value and a member list.
            if old.kind != RootFieldKind::Json {
                tx.prepare_cached("DELETE FROM root_members WHERE generation=?1 AND field=?2")?
                    .execute([generation, old.name.as_str()])?;
            }
            match &field.form {
                Form::Json => update_field_row(tx, old.rowid, position, RootFieldKind::Json, field.value.as_bytes())?,
                Form::Members(kind, members) => {
                    let names: Vec<&str> = members.iter().map(|(name, _)| name.as_ref()).collect();
                    update_field_row(tx, old.rowid, position, *kind, &list_text(&names)?)?;
                    for (name, body) in members {
                        insert_member(tx, generation, &old.name, name, Input::Bytes(body.as_bytes()))?;
                    }
                }
            }
            return Ok(true);
        }
    };
    let mut changed = false;
    let planned: HashSet<&str> = members.iter().map(|(name, _)| name.as_ref()).collect();
    for stale in old.members.iter().filter(|member| !planned.contains(member.name.as_str())) {
        tx.prepare_cached("DELETE FROM root_members WHERE rowid=?1")?.execute([stale.rowid])?;
        changed = true;
    }
    let stored: HashMap<&str, &MemberLayout> = old.members.iter().map(|member| (member.name.as_str(), member)).collect();
    for (name, body) in members {
        match stored.get(name.as_ref()) {
            Some(member) => {
                if !stored_equals(tx, Stored::Member, member.rowid, member.byte_size, body.as_bytes())? {
                    update_member(tx, member.rowid, body.as_bytes())?;
                    changed = true;
                }
            }
            None => {
                insert_member(tx, generation, &old.name, name, Input::Bytes(body.as_bytes()))?;
                changed = true;
            }
        }
    }
    let names: Vec<&str> = members.iter().map(|(name, _)| name.as_ref()).collect();
    if names.iter().copied().ne(old.members.iter().map(|member| member.name.as_str())) {
        write_list(tx, old.rowid, position, old.kind, &names)?;
        return Ok(true);
    }
    Ok(set_position(tx, old, position)? || changed)
}

fn set_position(tx: &Transaction<'_>, old: &FieldLayout, position: i64) -> StoreResult<bool> {
    if position == old.position {
        return Ok(false);
    }
    tx.prepare_cached("UPDATE root_fields SET position=?2 WHERE rowid=?1")?.execute([old.rowid, position])?;
    Ok(true)
}

/// Edits one field of an exceptional root the way the released writer did: decodes the root,
/// replaces, adds or removes the field and writes the object again, which stores it in fields
/// when the result is regular. Returns whether the field existed and whether anything changed.
/// Decoding reads an object whose first name is the raw value token as the text of that
/// value, so a narrow edit that puts the token first stores the root whole, or a map as one
/// JSON value, as a complete write of the same text does.
fn keep_raw_token_rule(tx: &Transaction<'_>, generation: &str, map: Option<&str>) -> StoreResult<()> {
    let Some(field) = map else {
        let first: Option<String> = tx
            .query_row(
                "SELECT field FROM root_fields WHERE generation=?1 ORDER BY position LIMIT 1",
                [generation],
                |row| row.get(0),
            )
            .optional()?;
        if first.as_deref() == Some(RAW_VALUE_TOKEN) {
            let mut text = Vec::new();
            let length = stream_root(tx, generation, &mut text)?;
            write_root(tx, generation, &mut text.as_slice(), length)?;
        }
        return Ok(());
    };
    let stored = field_layout(tx, generation, field)?.ok_or_else(|| invalid("The stored root field is missing"))?;
    if stored.members.first().is_some_and(|member| member.name == RAW_VALUE_TOKEN) {
        let mut text = Vec::new();
        emit_field(tx, &stored, &mut text)?;
        let value = std::str::from_utf8(&text).map_err(|_| invalid("The stored root field is not text"))?;
        let planned = PlannedField { name: Cow::Borrowed(field), value, form: Form::Json };
        update_field(tx, generation, &stored, &planned, stored.position)?;
    }
    Ok(())
}

fn rewrite_exceptional(
    tx: &Transaction<'_>,
    generation: &str,
    field: &str,
    value: Option<&str>,
) -> StoreResult<(bool, bool)> {
    let header = read_header(tx, generation)?.ok_or_else(no_root)?;
    let raw = read_raw(tx, generation, header.byte_size)?;
    let text = std::str::from_utf8(&raw).map_err(|_| invalid("The stored root is not text"))?;
    let document = Document::parse(text, Depth::Limited)?;
    let object = document.value().object()?.ok_or_else(|| invalid("The stored root is not an object"))?;
    let replacement = value.map(|value| Document::parse(value, Depth::Limited)).transpose()?;
    let mut members: Vec<(&str, stored_json::Raw<'_>)> = object.members().collect();
    let existing = members.iter().position(|(name, _)| *name == field);
    match (existing, &replacement) {
        (Some(index), Some(value)) => members[index].1 = value.value(),
        (None, Some(value)) => members.push((field, value.value())),
        (Some(index), None) => {
            members.remove(index);
        }
        (None, None) => return Ok((false, false)),
    }
    let mut rewritten = Vec::new();
    stored_json::write_json_object(members, &mut rewritten, |_, value, out| value.write_json(out))?;
    if rewritten == raw {
        return Ok((existing.is_some(), false));
    }
    write_root(tx, generation, &mut rewritten.as_slice(), rewritten.len() as u64)?;
    Ok((existing.is_some(), true))
}
