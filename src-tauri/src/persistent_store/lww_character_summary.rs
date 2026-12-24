//! Keeps the summary columns of a character row in step with the fields they come from. What is
//! received for an archived character waits for its restore, so until then only the row can show it.
use super::super::{archive, content_change_index, query::{character_owner, record_text}};
use super::*;

const META_KEY: &str = "characterSummariesRepaired";

/// The shared fields a character row shows without its detail.
const SUMMARY_FIELDS: [&str; 4] = ["name", "image", "creatorNotes", "trashTime"];

/// The character whose row shows the field that `key` names.
pub(super) fn summarized_character(key: &UnitKey) -> Option<String> {
    match key.components().as_slice() {
        [kind, id, field] if kind == "character" && SUMMARY_FIELDS.contains(&field.as_str()) => Some(id.clone()),
        _ => None,
    }
}

#[derive(Clone, PartialEq)]
struct Summary {
    name: String,
    image: Option<String>,
    creator_notes: Option<String>,
    trashed: bool,
    trash_time: Option<i64>,
}

fn stored_summary(tx: &Transaction<'_>, generation: &str, id: &str) -> StoreResult<Summary> {
    Ok(tx.query_row(
        "SELECT name,image,creator_notes,trashed,trash_time FROM characters WHERE generation=?1 AND character_id=?2",
        params![generation, id],
        |row| Ok(Summary { name: row.get(0)?, image: row.get(1)?, creator_notes: row.get(2)?, trashed: row.get(3)?, trash_time: row.get(4)? }),
    )?)
}

/// The newest value of `key` that waits for the restore, with the request that brought it, when
/// it is newer than the applied one.
fn waiting_unit(db: &Connection, key: &UnitKey, applied: Option<&Stamp>) -> StoreResult<Option<(String, Stamp, UnitValue)>> {
    let mut newest: Option<(String, Stamp, UnitValue)> = None;
    let mut statement = db.prepare_cached("SELECT request_id,stamp,value FROM lww_receive_rows WHERE status='held' AND key=?1")?;
    let mut rows = statement.query([key.as_str()])?;
    while let Some(row) = rows.next()? {
        let stamp: Stamp = serde_json::from_str(&row.get::<_, String>(1)?)?;
        if newest.as_ref().map(|(_, newest, _)| newest).or(applied).is_some_and(|newest| stamp <= *newest) {
            continue;
        }
        newest = Some((row.get(0)?, stamp, serde_json::from_str(&row.get::<_, String>(2)?)?));
    }
    Ok(newest)
}

/// The newest value of `key` on this device, applied or waiting for the restore.
pub(in crate::persistent_store) fn newest_unit(db: &Connection, key: &UnitKey) -> StoreResult<Option<(Stamp, UnitValue)>> {
    let applied = read_unit(db, key)?;
    Ok(match waiting_unit(db, key, applied.as_ref().map(|(stamp, _)| stamp))? {
        Some((_, stamp, value)) => Some((stamp, value)),
        None => applied,
    })
}

/// The keys a changed row stands for. The sidebar order leaves out trashed characters.
fn shown_keys(id: &str, trash_changed: bool) -> StoreResult<Vec<UnitKey>> {
    let mut keys = vec![unit_key(&["archive", id])?];
    if trash_changed {
        keys.push(unit_key(&["order", "characters"])?);
    }
    Ok(keys)
}

/// Applies the summary fields that wait for the restore, so the restored character keeps what its
/// row showed and an edit of it is newer than what waited. The next receive settles the waiting rows.
pub(super) fn apply_waiting(tx: &Transaction<'_>, generation: &str, id: &str) -> StoreResult<()> {
    let mut applied = Vec::new();
    for field in SUMMARY_FIELDS {
        let key = unit_key(&["character", id, field])?;
        let current = read_unit(tx, &key)?.map(|(stamp, _)| stamp);
        let Some((request, stamp, value)) = waiting_unit(tx, &key, current.as_ref())? else { continue };
        if !listed_fields::body_stored(tx, &value)? {
            continue;
        }
        projection::apply_received(tx, generation, &key, &value)?;
        put_unit(tx, &key, &stamp, &value, &format!("receive:{request}"), None)?;
        applied.push(key);
    }
    projection::refresh_orders(tx, generation, &applied)
}

/// Shows the newest values of an archived character on its row, and leaves nothing else in its
/// marker. A detail that is not a marker stays as it is. Returns the keys the change stands for,
/// none when the row stayed.
pub(super) fn show_received(tx: &Transaction<'_>, generation: &str, id: &str) -> StoreResult<Vec<UnitKey>> {
    if !archive::is_archived(tx, generation, id)? {
        return Ok(Vec::new());
    }
    let detail = record_text(tx, generation, character_owner(id))?.and_then(|text| serde_json::from_str::<Value>(&text).ok());
    let Some(detail) = detail.filter(archive::is_marker_detail) else { return Ok(Vec::new()) };
    let stored = stored_summary(tx, generation, id)?;
    let mut shown = stored.clone();
    if shown.name.is_empty() {
        // An earlier build could archive a restored character whose row had not taken its name.
        shown.name = detail.get("name").and_then(Value::as_str).unwrap_or_default().to_owned();
    }
    for field in SUMMARY_FIELDS {
        let Some((_, value)) = newest_unit(tx, &unit_key(&["character", id, field])?)? else { continue };
        if !listed_fields::body_stored(tx, &value)? {
            continue;
        }
        let value = json_value_resolved(tx, &value)?;
        let text = value.as_ref().and_then(Value::as_str).map(str::to_owned);
        match field {
            "name" => shown.name = text.unwrap_or(shown.name),
            "image" => shown.image = text,
            "creatorNotes" => shown.creator_notes = text,
            _ => (shown.trashed, shown.trash_time) = (value.is_some(), value.as_ref().and_then(Value::as_i64)),
        }
    }
    let kind: String = tx.query_row(
        "SELECT type FROM characters WHERE generation=?1 AND character_id=?2", params![generation, id], |row| row.get(0))?;
    let marker = archive::marker_detail(id, &shown.name, &kind);
    if shown == stored && detail == marker {
        return Ok(Vec::new());
    }
    let record = commit::write_record_text(tx, generation, character_owner(id), &serde_json::to_vec(&marker)?)?;
    tx.execute(
        "UPDATE characters SET name=?3,image=?4,creator_notes=?5,trashed=?6,trash_time=?7,compact_detail=?8,external_fields=?9
         WHERE generation=?1 AND character_id=?2",
        params![generation, id, shown.name, shown.image, shown.creator_notes, shown.trashed, shown.trash_time, record.compact, record.external_fields],
    )?;
    shown_keys(id, shown.trashed != stored.trashed)
}

/// Gives a character that an earlier build restored the summary of its detail. Returns the keys
/// the change stands for, none when the row stayed.
fn follow_detail(tx: &Transaction<'_>, generation: &str, id: &str) -> StoreResult<Vec<UnitKey>> {
    let detail = commit::catalog_fields(tx, generation, character_owner(id), &SUMMARY_FIELDS)?;
    let text = |field: &str| detail.get(field).and_then(Value::as_str).map(str::to_owned);
    let Some(name) = text("name") else { return Ok(Vec::new()) };
    let derived = Summary {
        name,
        image: text("image"),
        creator_notes: text("creatorNotes"),
        trashed: detail.get("trashTime").is_some(),
        trash_time: detail.get("trashTime").and_then(Value::as_i64),
    };
    let stored = stored_summary(tx, generation, id)?;
    if derived == stored {
        return Ok(Vec::new());
    }
    commit::refresh_character_catalog(tx, generation, id)?;
    shown_keys(id, derived.trashed != stored.trashed)
}

/// Earlier builds left the row of a character that arrived archived without its summary, also
/// after a restore. Such a row began with an empty name. They also wrote a field edit into the
/// marker of an archived character. Returns whether a row changed.
pub(in crate::persistent_store) fn repair_character_summaries(tx: &Transaction<'_>, generation: &str) -> StoreResult<bool> {
    let rows: Vec<(String, bool)> = {
        let mut statement = tx.prepare(
            "SELECT character_id,archived_object IS NOT NULL FROM characters
             WHERE generation=?1 AND (archived_object IS NOT NULL OR name='') ORDER BY character_id",
        )?;
        let rows = statement.query_map([generation], |row| Ok((row.get(0)?, row.get(1)?)))?.collect::<Result<_, _>>()?;
        rows
    };
    let mut changed = Vec::new();
    for (id, archived) in rows {
        changed.extend(if archived { show_received(tx, generation, &id)? } else { follow_detail(tx, generation, &id)? });
    }
    projection::refresh_orders(tx, generation, &changed)?;
    Ok(!changed.is_empty())
}

impl PersistentStore {
    /// Repairs, once and without publishing anything, the summaries that earlier builds left.
    pub(in crate::persistent_store) fn lww_repair_character_summaries(&mut self) -> StoreResult<()> {
        // Most opens find the record, so they take no write lock.
        if self.connection.prepare("SELECT 1 FROM meta WHERE key=?1")?.exists([META_KEY])? {
            return Ok(());
        }
        let tx = self.connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let generation = active_generation(&tx)?;
        let revision = current_revision(&tx)? + 1;
        content_change_index::begin_mutation(&tx, &generation, revision, "server")?;
        let changed = repair_character_summaries(&tx, &generation)?;
        content_change_index::finish_mutation(&tx)?;
        if changed {
            commit::set_active(&tx, revision, &generation)?;
        }
        tx.execute("INSERT OR IGNORE INTO meta(key,value) VALUES(?1,'true')", [META_KEY])?;
        tx.commit()?;
        Ok(())
    }
}
