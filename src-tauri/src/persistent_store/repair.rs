//! Applies a chosen repair. The change is assembled in a staged generation, re-checked by the
//! same gate that guards a backup, and only then activated in one transaction. Nothing is
//! written to the live generation until that activation, so a refused repair leaves no trace.

use super::lww::{Header, MessageLocator, UnitMutation};
use super::portable::{PortableTable, TABLES};
use super::query::{self, character_owner, conversation_owner, preset_owner};
use super::record_fields::{self, RecordFamily, RecordOwner};
use super::stored_json::{self, Depth};
use super::{
    root_store, snapshot, ConversationMutation, PersistentStore, PluginStorageMutation, RevisionResult,
    RootMutation, StoreError, StoreResult, WorkingSetCommit, GENERATION_STORAGE, LOGICAL_V1_TABLES,
};
use crate::data_health::journal::{Journal, RecordChange};
use crate::data_health::repair::{root_collection, root_entry, RepairAction, RepairCandidate};
use crate::data_health::Owner;
use risunest_sync_wire::stamp::Stamp;
use rusqlite::{types::ValueRef, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, BTreeSet};

/// One step of a JSON path the reference graph emits, such as `$.enabledModules[0]`.
#[derive(Clone, Debug, Eq, Ord, PartialEq, PartialOrd)]
enum Step {
    /// An object member. Removing it removes the key.
    Key(String),
    /// An array element. Removing it removes the element, so several removals in one record are
    /// applied from the last index backwards.
    Index(usize),
}

fn parse_path(path: &str) -> Option<Vec<Step>> {
    let mut steps = Vec::new();
    let mut rest = path.strip_prefix('$')?;
    while !rest.is_empty() {
        if let Some(tail) = rest.strip_prefix('.') {
            let end = tail
                .find(['.', '['])
                .unwrap_or(tail.len());
            if end == 0 {
                return None;
            }
            steps.push(Step::Key(tail[..end].to_owned()));
            rest = &tail[end..];
        } else if let Some(tail) = rest.strip_prefix('[') {
            if tail.starts_with('"') {
                // A key that is not an identifier is written as a JSON string, which may itself
                // hold `]`, quotes or escapes.
                let mut strings = serde_json::Deserializer::from_str(tail).into_iter::<String>();
                let key = strings.next()?.ok()?;
                rest = tail[strings.byte_offset()..].strip_prefix(']')?;
                steps.push(Step::Key(key));
            } else {
                let end = tail.find(']')?;
                steps.push(Step::Index(tail[..end].parse().ok()?));
                rest = &tail[end + 1..];
            }
        } else {
            return None;
        }
    }
    Some(steps)
}

fn value_at<'a>(mut cursor: &'a mut Value, steps: &[Step]) -> Option<&'a mut Value> {
    for step in steps {
        cursor = match step {
            Step::Key(key) => cursor.as_object_mut()?.get_mut(key)?,
            Step::Index(index) => cursor.as_array_mut()?.get_mut(*index)?,
        };
    }
    Some(cursor)
}

/// Removes what one path points at. A missing path is not an error: the record may already have
/// lost the field, and the gate judges the result either way.
fn remove_at(value: &mut Value, steps: &[Step]) {
    let Some((last, parents)) = steps.split_last() else {
        return;
    };
    let Some(cursor) = value_at(value, parents) else {
        return;
    };
    match last {
        Step::Key(key) => {
            if let Some(map) = cursor.as_object_mut() {
                map.remove(key);
            }
        }
        Step::Index(index) => {
            if let Some(items) = cursor.as_array_mut() {
                if *index < items.len() {
                    items.remove(*index);
                }
            }
        }
    }
}

/// Cuts the numbered inlay tokens out of the text at `steps` and keeps the rest of it. Text that
/// is gone or holds fewer tokens is left alone, as a missing path is.
fn cut_tokens(value: &mut Value, steps: &[Step], tokens: &BTreeSet<u64>) {
    let Some(Value::String(text)) = value_at(value, steps) else {
        return;
    };
    let mut kept = String::with_capacity(text.len());
    let mut cursor = 0;
    for (index, (_, span)) in crate::lossless_f0::inlay_token_spans(text).into_iter().enumerate() {
        if tokens.contains(&(index as u64)) {
            kept.push_str(&text[cursor..span.start]);
            cursor = span.end;
        }
    }
    kept.push_str(&text[cursor..]);
    *text = kept;
}

/// Where one record lives: the table that holds it and the identity columns that name it.
struct Located {
    table: &'static str,
    key: Vec<String>,
    column: &'static str,
    /// An owner kept inside the root, found again by its identity when the repair is applied.
    entry: Option<Owner>,
}

/// Maps a finding's owner onto the row that holds it. An owner shape nothing here names cannot
/// be edited, and its candidates are refused rather than applied to the wrong record.
fn locate(owner_kind: &str, owner_id: &str) -> Option<Located> {
    let parts: Vec<String> = owner_id.split('/').map(str::to_owned).collect();
    match owner_kind {
        "root" => Some(Located {
            table: "root",
            key: Vec::new(),
            column: "value",
            entry: None,
        }),
        "persona" | "module" | "loadout" => Some(Located {
            table: "root",
            key: Vec::new(),
            column: "value",
            entry: Some(Owner {
                kind: owner_kind.to_owned(),
                id: owner_id.to_owned(),
            }),
        }),
        "preset" => Some(Located {
            table: "bot_presets",
            key: vec![owner_id.to_owned()],
            column: "value",
            entry: None,
        }),
        "plugin-storage" => Some(Located {
            table: "plugin_storage",
            key: {
                let identity: Value = serde_json::from_str(owner_id).ok()?;
                vec![identity.get("owner")?.as_str()?.to_owned(), identity.get("key")?.as_str()?.to_owned()]
            },
            column: "value",
            entry: None,
        }),
        "character" => Some(Located {
            table: "characters",
            key: vec![owner_id.to_owned()],
            column: "detail",
            entry: None,
        }),
        "conversation" if parts.len() == 2 => Some(Located {
            table: "conversations",
            key: parts,
            column: "detail",
            entry: None,
        }),
        "message" if parts.len() == 3 => Some(Located {
            table: "messages",
            key: parts,
            column: "value",
            entry: None,
        }),
        _ => None,
    }
}

fn identity_columns(table: &str) -> &'static [&'static str] {
    match table {
        "bot_presets" => &["preset_id"],
        "plugin_storage" => &["owner", "storage_key"],
        "characters" => &["character_id"],
        "conversations" => &["character_id", "conversation_id"],
        "messages" => &["character_id", "conversation_id", "message_index"],
        "asset_aliases" => &["kind", "logical_key"],
        "asset_owner_heads" => &["owner_kind", "owner_locator"],
        _ => &[],
    }
}

fn where_identity(table: &str) -> String {
    identity_columns(table)
        .iter()
        .enumerate()
        .map(|(index, column)| format!(" AND \"{column}\"=?{}", index + 2))
        .collect()
}

fn validation(message: impl Into<String>) -> StoreError {
    StoreError::Validation {
        message: message.into(),
    }
}

/// The columns a stored table holds besides `generation`, quoted, in table order.
fn stored_columns(connection: &Connection, table: &str) -> StoreResult<Vec<String>> {
    let mut statement = connection.prepare(&format!("PRAGMA table_info({table})"))?;
    let names = statement
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(names
        .into_iter()
        .filter(|name| name != "generation")
        .map(|name| format!("\"{name}\""))
        .collect())
}

/// Copies the rows that hold the released tables from the active generation into the staging
/// generation. The staging rows are what the repair edits, so the live generation stays
/// untouched until the activation.
fn copy_generation(transaction: &Connection, active: &str, staging: &str) -> StoreResult<()> {
    let released = |table: &str| {
        LOGICAL_V1_TABLES.iter().any(|logical| {
            logical.sources.contains(&table) && TABLES.iter().any(|portable| portable.name == logical.name)
        })
    };
    for &(table, _) in GENERATION_STORAGE.iter().filter(|(table, _)| released(table)) {
        let columns = stored_columns(transaction, table)?.join(", ");
        transaction.execute(
            &format!(
                "INSERT OR REPLACE INTO {table} (generation, {columns}) SELECT ?1, {columns} FROM {table} WHERE generation=?2"
            ),
            rusqlite::params![staging, active],
        )?;
    }
    Ok(())
}

/// Applies the removals and cuts of one record to its value, last path first so an earlier
/// removal never shifts the element a later one names. `lead` comes before every path.
fn remove_references(value: &mut Value, lead: &[Step], edits: Vec<(Vec<Step>, Option<u64>)>) {
    let mut tokens: BTreeMap<Vec<Step>, BTreeSet<u64>> = BTreeMap::new();
    let mut paths = Vec::new();
    for (steps, token) in edits {
        // Removing an empty path leaves a record alone, so it must not remove the entry either.
        if steps.is_empty() && token.is_none() {
            continue;
        }
        let steps: Vec<Step> = lead.iter().cloned().chain(steps).collect();
        match token {
            Some(token) => {
                tokens.entry(steps).or_default().insert(token);
            }
            None => paths.push(steps),
        }
    }
    // A cut keeps its text in place, so every cut runs before a removal can shift an element.
    for (steps, tokens) in &tokens {
        cut_tokens(value, steps, tokens);
    }
    paths.sort();
    paths.dedup();
    for steps in paths.into_iter().rev() {
        remove_at(value, &steps);
    }
}

/// The top-level fields the paths start at.
fn first_keys(edits: &[(Vec<Step>, Option<u64>)]) -> BTreeSet<String> {
    edits
        .iter()
        .filter_map(|(steps, _)| match steps.first() {
            Some(Step::Key(key)) => Some(key.clone()),
            _ => None,
        })
        .collect()
}

/// The record family and released body column of a table whose rows hold a split record.
fn record_table(table: &str) -> Option<(RecordFamily, &'static str)> {
    match table {
        "bot_presets" => Some((RecordFamily::Preset, "value")),
        "characters" => Some((RecordFamily::Character, "detail")),
        "conversations" => Some((RecordFamily::Conversation, "detail")),
        _ => None,
    }
}

fn record_owner(family: RecordFamily, identity: &[String]) -> StoreResult<RecordOwner<'_>> {
    match (family, identity) {
        (RecordFamily::Preset, [id]) => Ok(preset_owner(id)),
        (RecordFamily::Character, [id]) => Ok(character_owner(id)),
        (RecordFamily::Conversation, [character, conversation]) => Ok(conversation_owner(character, conversation)),
        _ => Err(validation("the record identity does not name one record")),
    }
}

/// Applies every reference removal that belongs to one record.
fn drop_references(
    transaction: &Transaction<'_>,
    staging: &str,
    located: &Located,
    edits: Vec<(Vec<Step>, Option<u64>)>,
) -> StoreResult<()> {
    if located.table == "root" {
        return drop_root_references(transaction, staging, located.entry.as_ref(), edits);
    }
    match record_table(located.table) {
        Some((family, _)) => drop_record_references(transaction, staging, record_owner(family, &located.key)?, edits),
        None => drop_row_references(transaction, staging, located, edits),
    }
}

/// Removes references from the root. Only the fields the paths start at are read and written.
fn drop_root_references(
    transaction: &Transaction<'_>,
    staging: &str,
    entry: Option<&Owner>,
    edits: Vec<(Vec<Step>, Option<u64>)>,
) -> StoreResult<()> {
    if root_store::read_header(transaction, staging)?.is_none() || !query::root_is_object(transaction, staging)? {
        return Ok(());
    }
    let fields = match entry {
        Some(owner) => root_collection(&owner.kind).map(|(collection, _)| collection.to_owned()).into_iter().collect(),
        None => first_keys(&edits),
    };
    let names: Vec<&str> = fields.iter().map(String::as_str).collect();
    let mut partial = Value::Object(query::read_root_fields(transaction, staging, &names)?);
    let before = partial.clone();
    // An owner inside the root is found again by its identity, so an entry that moved since the
    // diagnosis is still the one edited, and an identity no single entry carries refuses the
    // repair rather than edit another entry.
    let lead = match entry {
        Some(owner) => {
            let (collection, index) = root_entry(&partial, owner).ok_or_else(|| {
                validation(format!("the {} the diagnosis named is no longer one entry", owner.kind))
            })?;
            vec![Step::Key(collection.to_owned()), Step::Index(index)]
        }
        None => Vec::new(),
    };
    remove_references(&mut partial, &lead, edits);
    for name in names {
        match partial.get(name) {
            value if value == before.get(name) => {}
            Some(value) => {
                root_store::set_field(transaction, staging, name, &serde_json::to_vec(value)?)?;
            }
            None => {
                root_store::delete_field(transaction, staging, name)?;
            }
        }
    }
    Ok(())
}

/// Removes references from one stored record. A field kept in the compact body is written with
/// its whole record, as the released repair wrote it; any other field is read and written alone.
fn drop_record_references(
    transaction: &Transaction<'_>,
    staging: &str,
    owner: RecordOwner<'_>,
    edits: Vec<(Vec<Step>, Option<u64>)>,
) -> StoreResult<()> {
    if !query::record_exists(transaction, staging, owner)? {
        return Ok(());
    }
    let fields = first_keys(&edits);
    if fields.iter().any(|field| record_fields::compact_only(owner.family, field)) {
        let Ok(mut value) = serde_json::from_str::<Value>(&query::record_body(transaction, staging, owner)?) else {
            return Ok(());
        };
        let before = value.clone();
        remove_references(&mut value, &[], edits);
        if value != before {
            write_record_body(transaction, staging, owner, &serde_json::to_string(&value)?, true)?;
        }
        return Ok(());
    }
    let mut partial = Map::new();
    for field in &fields {
        let mut value = Vec::new();
        if record_fields::stream_field(transaction, staging, owner, field, &mut value)?.is_some() {
            partial.insert(field.clone(), serde_json::from_slice(&value)?);
        }
    }
    let mut partial = Value::Object(partial);
    let before = partial.clone();
    remove_references(&mut partial, &[], edits);
    for field in &fields {
        if partial.get(field) != before.get(field) {
            let value = partial.get(field).map(serde_json::to_vec).transpose()?;
            record_fields::write_field(transaction, staging, owner, field, value.as_deref())?;
        }
    }
    Ok(())
}

/// Writes a whole body into an existing record. `listed` also rewrites the columns the released
/// repair took from the body.
fn write_record_body(
    transaction: &Transaction<'_>,
    generation: &str,
    owner: RecordOwner<'_>,
    text: &str,
    listed: bool,
) -> StoreResult<()> {
    let record = super::commit::write_record_text(transaction, generation, owner, text.as_bytes())?;
    let (table, column) = owner.family.parent();
    let (key, columns) = match owner.family {
        RecordFamily::Preset => (
            "preset_id=?2",
            ", name=COALESCE(json_extract(?4, '$.name'), ''), image=json_extract(?4, '$.image')",
        ),
        RecordFamily::Character => ("character_id=?2", ", image=json_extract(?4, '$.image')"),
        RecordFamily::Conversation => ("character_id=?2 AND conversation_id=?3", ""),
    };
    let columns = if listed { columns } else { "" };
    transaction.execute(
        &format!("UPDATE {table} SET {column}=?5, external_fields=?6{columns} WHERE generation=?1 AND {key}"),
        rusqlite::params![generation, owner.key1, owner.key2, text, record.compact, record.external_fields],
    )?;
    Ok(())
}

/// Removes references from a row that keeps its JSON in one column: a message or a plugin value.
fn drop_row_references(
    transaction: &Connection,
    staging: &str,
    located: &Located,
    edits: Vec<(Vec<Step>, Option<u64>)>,
) -> StoreResult<()> {
    let sql_where = where_identity(located.table);
    let mut parameters: Vec<&dyn rusqlite::ToSql> = vec![&staging];
    for part in &located.key {
        parameters.push(part);
    }
    let serialized: Option<String> = transaction
        .query_row(
            &format!(
                "SELECT \"{}\" FROM {} WHERE generation=?1{sql_where}",
                located.column, located.table
            ),
            parameters.as_slice(),
            |row| row.get(0),
        )
        .map_err(StoreError::from)
        .map(Some)
        .or_else(|error| match error {
            StoreError::Store { .. } => Ok(None),
            error => Err(error),
        })?;
    let Some(serialized) = serialized else {
        return Ok(());
    };
    let Ok(mut value) = serde_json::from_str::<Value>(&serialized) else {
        return Ok(());
    };
    remove_references(&mut value, &[], edits);
    let updated = serde_json::to_string(&value)?;
    let value_parameter = located.key.len() + 2;
    let derived = match located.table {
        "plugin_storage" => format!(", byte_size=length(CAST(?{value_parameter} AS BLOB))"),
        _ => String::new(),
    };
    transaction.execute(
        &format!(
            "UPDATE {} SET \"{}\"=?{value_parameter}{derived} WHERE generation=?1{sql_where}",
            located.table, located.column,
        ),
        rusqlite::params_from_iter(
            std::iter::once(staging.to_owned())
                .chain(located.key.iter().cloned())
                .chain(std::iter::once(updated)),
        ),
    )?;
    Ok(())
}

/// Drops the owner head of every module in the root and every character whose assets the repair
/// changed, as a save does, so no head describes tuples its owner no longer holds.
fn release_changed_owner_heads(
    transaction: &Connection,
    active: &str,
    staging: &str,
    root_entries: bool,
    characters: &BTreeSet<String>,
) -> StoreResult<()> {
    let release = |kind: &str, locator: &str| -> StoreResult<()> {
        transaction.execute(
            "DELETE FROM asset_owner_heads WHERE generation=?1 AND owner_kind=?2 AND owner_locator=?3",
            rusqlite::params![staging, kind, locator],
        )?;
        Ok(())
    };
    for character_id in characters {
        let assets = |generation: &str| -> StoreResult<Option<Option<Value>>> {
            let owner = character_owner(character_id);
            if !query::record_exists(transaction, generation, owner)? {
                return Ok(None);
            }
            let mut value = Vec::new();
            Ok(Some(
                match record_fields::stream_field(transaction, generation, owner, "additionalAssets", &mut value)? {
                    Some(_) => serde_json::from_slice(&value).ok(),
                    None => None,
                },
            ))
        };
        let (Some(old), Some(new)) = (assets(active)?, assets(staging)?) else {
            continue;
        };
        if old != new {
            release("character-additional-assets", character_id)?;
        }
    }
    if !root_entries {
        return Ok(());
    }
    let parents = |generation: &str| -> StoreResult<Option<Value>> {
        if root_store::read_header(transaction, generation)?.is_none() || !query::root_is_object(transaction, generation)? {
            return Ok(None);
        }
        Ok(Some(Value::Object(query::read_root_fields(transaction, generation, &["modules", "personas"])?)))
    };
    let (Some(before), Some(after)) = (parents(active)?, parents(staging)?) else {
        return Ok(());
    };
    let heads = transaction
        .prepare(
            "SELECT owner_kind, owner_locator FROM asset_owner_heads
             WHERE generation=?1 AND owner_kind IN ('root-module-assets', 'persona-embedded-module-assets')",
        )?
        .query_map([staging], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?
        .collect::<Result<Vec<_>, _>>()?;
    for (kind, locator) in heads {
        let Ok(owner) = super::AssetOwnerLocator::from_storage(&kind, &locator) else {
            continue;
        };
        let (Some(old), Some(new)) = (owner.root_parent(&before), owner.root_parent(&after)) else {
            continue;
        };
        if old.get("assets") != new.get("assets") {
            release(&kind, &locator)?;
        }
    }
    Ok(())
}

/// Recomputes the derived columns, counts and orders of one table. Every value it writes is
/// derived from a record the table already holds, so the change adds nothing and loses nothing.
fn normalize(transaction: &Transaction<'_>, staging: &str, table: &str) -> StoreResult<()> {
    match table {
        "root" => {
            if root_store::read_header(transaction, staging)?.is_some() && query::root_is_object(transaction, staging)? {
                for field in ["characters", "botPresets", "pluginCustomStorage", "pluginStorageMeta"] {
                    root_store::delete_field(transaction, staging, field)?;
                }
            }
        }
        "characters" => {
            transaction.execute(
                "UPDATE characters SET conversation_count=(SELECT count(*) FROM conversations c WHERE c.generation=characters.generation AND c.character_id=characters.character_id) WHERE generation=?1",
                [staging],
            )?;
            renumber(transaction, staging, "characters", "character_id", "configured_index")?;
            derive_json_columns(transaction, staging, "characters")?;
        }
        "conversations" => {
            transaction.execute(
                "UPDATE conversations SET message_count=(SELECT count(*) FROM messages m WHERE m.generation=conversations.generation AND m.character_id=conversations.character_id AND m.conversation_id=conversations.conversation_id) WHERE generation=?1",
                [staging],
            )?;
            renumber(
                transaction,
                staging,
                "conversations",
                "character_id, conversation_id",
                "configured_index",
            )?;
            derive_json_columns(transaction, staging, "conversations")?;
        }
        "messages" => reindex_messages(transaction, staging)?,
        "bot_presets" => {
            renumber(transaction, staging, "bot_presets", "preset_id", "configured_index")?;
            derive_json_columns(transaction, staging, "bot_presets")?;
        }
        "plugin_storage" => {
            renumber(transaction, staging, "plugin_storage", "storage_key", "ordinal")?;
            transaction.execute(
                "UPDATE plugin_storage SET byte_size=length(CAST(value AS BLOB)) WHERE generation=?1",
                [staging],
            )?;
        }
        _ => return Err(validation(format!("{table} has no derived values to recompute"))),
    }
    Ok(())
}

/// Reassigns an ordering column densely, keeping the order the records already have.
fn renumber(
    transaction: &Connection,
    staging: &str,
    table: &str,
    order: &str,
    column: &str,
) -> StoreResult<()> {
    let identity = identity_columns(table)
        .iter()
        .map(|column| format!("\"{column}\""))
        .collect::<Vec<_>>()
        .join(", ");
    transaction.execute(
        &format!(
            "UPDATE {table} SET \"{column}\"=(
                 SELECT position-1 FROM (
                     SELECT {identity}, row_number() OVER ({partition}ORDER BY \"{column}\", {order}) AS position
                     FROM {table} WHERE generation=?1
                 ) ranked WHERE ({identity})=({prefixed})
             ) WHERE generation=?1",
            partition = match table {
                "conversations" => "PARTITION BY character_id ",
                "plugin_storage" => "PARTITION BY owner ",
                _ => "",
            },
            prefixed = identity_columns(table)
                .iter()
                .map(|column| format!("{table}.\"{column}\""))
                .collect::<Vec<_>>()
                .join(", "),
        ),
        [staging],
    )?;
    Ok(())
}

/// Closes the gaps in one conversation's message indexes without changing their order.
fn reindex_messages(transaction: &Connection, staging: &str) -> StoreResult<()> {
    transaction.execute(
        "CREATE TEMP TABLE repair_message_order AS
         SELECT character_id, conversation_id, message_index,
                row_number() OVER (PARTITION BY character_id, conversation_id ORDER BY message_index) - 1 AS position
         FROM messages WHERE generation=?1",
        [staging],
    )?;
    // Moving to a free range first keeps the primary key unique while the indexes shift.
    transaction.execute(
        "UPDATE messages SET message_index=-message_index-1 WHERE generation=?1",
        [staging],
    )?;
    transaction.execute(
        "UPDATE messages SET message_index=(
             SELECT position FROM repair_message_order o
             WHERE o.character_id=messages.character_id AND o.conversation_id=messages.conversation_id
               AND o.message_index=-messages.message_index-1
         ) WHERE generation=?1",
        [staging],
    )?;
    transaction.execute_batch("DROP TABLE repair_message_order")?;
    Ok(())
}

/// Rewrites the columns a record's own JSON determines, so the projection agrees with the record.
/// The fields they come from stay in the compact body, which SQL reads as the record's JSON.
fn derive_json_columns(transaction: &Connection, staging: &str, table: &str) -> StoreResult<()> {
    let fields: &[(&str, &str)] = match table {
        "characters" => &[
            ("name", "$.name"),
            ("image", "$.image"),
            ("type", "$.type"),
            ("creator_notes", "$.creatorNotes"),
        ],
        "conversations" => &[("name", "$.name")],
        "bot_presets" => &[("name", "$.name"), ("image", "$.image")],
        _ => return Ok(()),
    };
    let Some((family, _)) = record_table(table) else {
        return Ok(());
    };
    let (_, column) = family.parent();
    for (target, pointer) in fields {
        transaction.execute(
            &format!(
                "UPDATE {table} SET \"{target}\"=json_extract(\"{column}\", '{pointer}') WHERE generation=?1 AND json_valid(\"{column}\")"
            ),
            [staging],
        )?;
    }
    Ok(())
}

/// Keeps one record of a table that must hold exactly one. A generation keeps its root under its
/// own key, so it never holds a second one.
fn keep_single(table: &str) -> StoreResult<()> {
    match table {
        "root" => Ok(()),
        _ => Err(validation(format!("{table} is not a single-record table"))),
    }
}

/// Gives orphans an owner again by restoring the missing container as a trashed record, so
/// nothing is deleted and the reader can decide what to do with it in the ordinary screens.
fn recover_orphans(transaction: &Transaction<'_>, staging: &str, table: &str, now_ms: i64) -> StoreResult<()> {
    match table {
        "conversations" => {
            let characters = transaction
                .prepare(
                    "SELECT DISTINCT character_id FROM conversations c WHERE c.generation=?1
                     AND NOT EXISTS(SELECT 1 FROM characters p WHERE p.generation=?1 AND p.character_id=c.character_id)",
                )?
                .query_map([staging], |row| row.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()?;
            for character_id in characters {
                let detail: String = transaction.query_row(
                    "SELECT json_object('chaId', ?1, 'name', ?1, 'type', 'character', 'trashTime', ?2, 'chatPage', 0)",
                    rusqlite::params![character_id, now_ms],
                    |row| row.get(0),
                )?;
                let record = super::commit::write_record_text(transaction, staging, character_owner(&character_id), detail.as_bytes())?;
                transaction.execute(
                    "INSERT INTO characters (generation, character_id, configured_index, recent_at, trashed, name, image, conversation_count, type, creator_notes, trash_time, compact_detail, external_fields)
                     VALUES (?1, ?2, 0, 0, 1, ?2, NULL, 0, 'character', NULL, ?3, ?4, ?5)",
                    rusqlite::params![staging, character_id, now_ms, record.compact, record.external_fields],
                )?;
            }
            normalize(transaction, staging, "characters")?;
        }
        "messages" => {
            let conversations = transaction
                .prepare(
                    "SELECT DISTINCT character_id, conversation_id FROM messages m WHERE m.generation=?1
                     AND NOT EXISTS(SELECT 1 FROM conversations c WHERE c.generation=?1 AND c.character_id=m.character_id AND c.conversation_id=m.conversation_id)",
                )?
                .query_map([staging], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?
                .collect::<Result<Vec<_>, _>>()?;
            for (character_id, conversation_id) in conversations {
                let detail: String = transaction.query_row(
                    "SELECT json_object('id', ?1, 'name', ?1)",
                    [&conversation_id],
                    |row| row.get(0),
                )?;
                let owner = conversation_owner(&character_id, &conversation_id);
                let record = super::commit::write_record_text(transaction, staging, owner, detail.as_bytes())?;
                transaction.execute(
                    "INSERT INTO conversations (generation, character_id, conversation_id, configured_index, recent_at, name, message_count, compact_detail, external_fields)
                     VALUES (?1, ?2, ?3, 0, 0, ?3, 0, ?4, ?5)",
                    rusqlite::params![staging, character_id, conversation_id, record.compact, record.external_fields],
                )?;
            }
            recover_orphans(transaction, staging, "conversations", now_ms)?;
            normalize(transaction, staging, "conversations")?;
        }
        _ => return Err(validation(format!("{table} has no owner to restore"))),
    }
    Ok(())
}

/// Gives the embedded module of the one persona that carries `persona_id` the id activation would
/// give it when it has none the root can name it by.
fn assign_embedded_module_id(transaction: &Transaction<'_>, staging: &str, persona_id: &str) -> StoreResult<()> {
    if root_store::read_header(transaction, staging)?.is_none() || !query::root_is_object(transaction, staging)? {
        return Ok(());
    }
    let mut personas = Value::Object(query::read_root_fields(transaction, staging, &["personas"])?);
    let owner = Owner { kind: "persona".to_owned(), id: persona_id.to_owned() };
    let (collection, index) = root_entry(&personas, &owner)
        .ok_or_else(|| validation("the persona the diagnosis named is no longer one entry"))?;
    let Some(module) = personas[collection][index].get_mut("embeddedModule") else {
        return Ok(());
    };
    if super::record_projection::assign_embedded_module_id(module, Some(persona_id)) {
        root_store::set_field(transaction, staging, collection, &serde_json::to_vec(&personas[collection])?)?;
    }
    Ok(())
}

/// Sets one root field when the root is an object, as the released `json_set` did.
fn set_root_field(transaction: &Transaction<'_>, staging: &str, field: &str, value: &Value) -> StoreResult<()> {
    if root_store::read_header(transaction, staging)?.is_some() && query::root_is_object(transaction, staging)? {
        root_store::set_field(transaction, staging, field, &serde_json::to_vec(value)?)?;
    }
    Ok(())
}

/// The id of the first persona when it is a nonempty string.
fn first_persona_id(transaction: &Connection, staging: &str) -> StoreResult<Option<String>> {
    if root_store::read_header(transaction, staging)?.is_none() || !query::root_is_object(transaction, staging)? {
        return Ok(None);
    }
    let personas = query::read_root_fields(transaction, staging, &["personas"])?;
    Ok(personas
        .get("personas")
        .and_then(|personas| personas.get(0))
        .and_then(|persona| persona.get("id"))
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .map(str::to_owned))
}

/// Selects the first conversation of a character that has one. The field stays in the compact
/// body, so the record is written whole, through `json_set` as the released repair wrote it.
fn select_first_conversation(transaction: &Transaction<'_>, staging: &str, character_id: &str) -> StoreResult<()> {
    let owner = character_owner(character_id);
    let has_conversation: bool = transaction.query_row(
        "SELECT EXISTS(SELECT 1 FROM conversations WHERE generation=?1 AND character_id=?2)",
        rusqlite::params![staging, character_id],
        |row| row.get(0),
    )?;
    if !has_conversation || !query::record_exists(transaction, staging, owner)? {
        return Ok(());
    }
    let selected: String = transaction.query_row(
        "SELECT json_set(?1, '$.chatPage', 0)",
        [query::record_body(transaction, staging, owner)?],
        |row| row.get(0),
    )?;
    write_record_body(transaction, staging, owner, &selected, false)
}

fn drop_alias(transaction: &Connection, staging: &str, kind: &str, key: &str) -> StoreResult<()> {
    transaction.execute(
        "DELETE FROM asset_aliases WHERE generation=?1 AND kind=?2 AND logical_key=?3",
        rusqlite::params![staging, kind, key],
    )?;
    Ok(())
}

/// Rebinds an alias to what its stored payload actually is. The stored bytes decide, which is
/// why the preview says the payload may not be what the owner meant.
fn adopt_stored_payload(
    transaction: &Connection,
    cas: &crate::asset_repository::PayloadCas,
    staging: &str,
    kind: &str,
    key: &str,
) -> StoreResult<()> {
    let (table, filter): (&str, &str) = ("asset_aliases", "kind=?2 AND logical_key=?3");
    let parameters: Vec<String> = vec![staging.to_owned(), kind.to_owned(), key.to_owned()];
    let hash: Option<String> = transaction
        .query_row(
            &format!("SELECT object_hash FROM {table} WHERE generation=?1 AND {filter}"),
            rusqlite::params_from_iter(parameters.iter()),
            |row| row.get(0),
        )
        .map_err(StoreError::from)?;
    let Some(hash) = hash else {
        return Ok(());
    };
    let Some(size) = cas.stat_object(&hash)? else {
        return Err(validation(
            "the stored payload is absent, so there is nothing to adopt",
        ));
    };
    transaction.execute(
        &format!("UPDATE {table} SET size=?{} WHERE generation=?1 AND {filter}", parameters.len() + 1),
        rusqlite::params_from_iter(
            parameters
                .iter()
                .cloned()
                .chain(std::iter::once(size.to_string())),
        ),
    )?;
    Ok(())
}

/// Raw stored columns of one row, in the table's own column order.
type Row = Vec<Option<String>>;

fn read_row(row: &rusqlite::Row<'_>, columns: usize) -> StoreResult<Row> {
    let mut values = Vec::with_capacity(columns);
    for index in 0..columns {
        values.push(match row.get_ref(index)? {
            ValueRef::Null => None,
            ValueRef::Integer(value) => Some(value.to_string()),
            ValueRef::Real(value) => Some(value.to_string()),
            ValueRef::Text(value) => Some(String::from_utf8_lossy(value).into_owned()),
            ValueRef::Blob(value) => Some(hex::encode(value)),
        });
    }
    Ok(values)
}

fn identity_of(table: &super::portable::PortableTable, row: &Row) -> Vec<String> {
    identity_columns(table.name)
        .iter()
        .filter_map(|column| {
            table
                .columns
                .iter()
                .position(|(name, _)| name == column)
                .and_then(|index| row[index].clone())
        })
        .collect()
}

/// Records a repair may have written in ways no parent row shows: the root and record bodies.
type Touched = BTreeSet<(&'static str, Vec<String>)>;

/// Reads what one generation holds and the other does not, for every released table whose rows
/// are stored as they are. Running it both ways gives the before and after image of every such
/// row a repair changed.
fn differing_rows(
    connection: &Connection,
    generation: &str,
    other: &str,
) -> StoreResult<Vec<(&'static PortableTable, Row)>> {
    let mut rows = Vec::new();
    for table in TABLES.iter().filter(|table| table.name != "root" && record_table(table.name).is_none()) {
        let columns = table.column_list();
        let mut statement = connection.prepare(&format!(
            "SELECT {columns} FROM {name} WHERE generation=?1
             EXCEPT SELECT {columns} FROM {name} WHERE generation=?2",
            name = table.name,
        ))?;
        let mut cursor = statement.query(rusqlite::params![generation, other])?;
        while let Some(row) = cursor.next()? {
            rows.push((table, read_row(row, table.columns.len())?));
        }
    }
    Ok(rows)
}

/// The records whose parent row differs between two generations, either way.
fn differing_parents(connection: &Connection, active: &str, staging: &str) -> StoreResult<Touched> {
    let mut records = Touched::new();
    for table in TABLES.iter().filter(|table| record_table(table.name).is_some()) {
        let columns = stored_columns(connection, table.name)?.join(", ");
        let identity = identity_columns(table.name);
        let key = identity.iter().map(|column| format!("\"{column}\"")).collect::<Vec<_>>().join(", ");
        for (generation, other) in [(active, staging), (staging, active)] {
            let mut statement = connection.prepare(&format!(
                "SELECT {key} FROM (SELECT {columns} FROM {name} WHERE generation=?1
                 EXCEPT SELECT {columns} FROM {name} WHERE generation=?2)",
                name = table.name,
            ))?;
            let mut cursor = statement.query(rusqlite::params![generation, other])?;
            while let Some(row) = cursor.next()? {
                records.insert((table.name, read_row(row, identity.len())?.into_iter().flatten().collect()));
            }
        }
    }
    Ok(records)
}

/// Every record the staged generation changed, with both images. This is what an undo replays.
/// The root and the record bodies are compared where `touched` names them; a record whose parent
/// row differs is compared too.
fn record_changes(
    connection: &Connection,
    active: &str,
    staging: &str,
    touched: &Touched,
) -> StoreResult<Vec<RecordChange>> {
    let mut changes: BTreeMap<(String, Vec<String>), RecordChange> = BTreeMap::new();
    for (table, row) in differing_rows(connection, active, staging)? {
        let identity = identity_of(table, &row);
        changes
            .entry((table.name.to_owned(), identity.clone()))
            .or_insert_with(|| RecordChange {
                table: table.name.to_owned(),
                identity,
                before: None,
                after: None,
            })
            .before = Some(row);
    }
    for (table, row) in differing_rows(connection, staging, active)? {
        let identity = identity_of(table, &row);
        changes
            .entry((table.name.to_owned(), identity.clone()))
            .or_insert_with(|| RecordChange {
                table: table.name.to_owned(),
                identity,
                before: None,
                after: None,
            })
            .after = Some(row);
    }
    let mut records = differing_parents(connection, active, staging)?;
    records.extend(touched.iter().cloned());
    for (name, identity) in records {
        let table = TABLES
            .iter()
            .find(|table| table.name == name)
            .ok_or_else(|| validation("unknown repair record table"))?;
        let before = stored_row(connection, table, active, &identity)?;
        let after = stored_row(connection, table, staging, &identity)?;
        if before != after {
            changes.insert(
                (name.to_owned(), identity.clone()),
                RecordChange { table: name.to_owned(), identity, before, after },
            );
        }
    }
    Ok(changes.into_values().collect())
}

/// Objects the staged generation stopped referencing, payloads and owner manifests alike. They
/// are held by the journal, so the unused file cleanup leaves them alone while an undo is still
/// possible.
fn released_objects(
    connection: &Connection,
    active: &str,
    staging: &str,
) -> StoreResult<BTreeSet<String>> {
    let mut released = BTreeSet::new();
    let mut statement = connection.prepare(
        "SELECT object_hash FROM asset_aliases
         WHERE generation=?1 AND object_hash IS NOT NULL
         UNION SELECT manifest_hash FROM asset_owner_heads
         WHERE generation=?1 AND manifest_hash IS NOT NULL
         EXCEPT SELECT object_hash FROM asset_aliases
         WHERE generation=?2 AND object_hash IS NOT NULL
         EXCEPT SELECT manifest_hash FROM asset_owner_heads
         WHERE generation=?2 AND manifest_hash IS NOT NULL",
    )?;
    let mut rows = statement.query(rusqlite::params![active, staging])?;
    while let Some(row) = rows.next()? {
        released.insert(row.get::<_, String>(0)?);
    }
    Ok(released)
}

/// The records a repair changed, named the way a save names them, so the units they hold are
/// captured before and after the repair. Nothing in `targets` is applied.
struct RepairTargets {
    targets: WorkingSetCommit,
    conversation_orders: BTreeSet<String>,
    /// Conversations whose messages the repair rewrote, added or removed. Their stored pages no
    /// longer describe their messages.
    repaged: BTreeSet<(String, String)>,
}

/// The top-level root fields whose text differs between the two images of a root change, or
/// `None` when an image cannot be read member by member and the whole root is captured.
fn changed_root_fields(change: &RecordChange) -> Option<BTreeSet<String>> {
    let mut images = Vec::new();
    for row in [&change.before, &change.after] {
        let text = row.as_ref().and_then(|row| row.first()).and_then(|value| value.as_deref());
        let members: BTreeMap<String, &str> = match text {
            None => BTreeMap::new(),
            Some(text) => match stored_json::member_spans(text, Depth::Limited) {
                Ok(Some(spans)) => spans.into_iter().map(|span| (span.name.into_owned(), &text[span.value])).collect(),
                _ => return None,
            },
        };
        images.push(members);
    }
    let (before, after) = (&images[0], &images[1]);
    Some(before.keys().chain(after.keys()).filter(|key| before.get(*key) != after.get(*key)).cloned().collect())
}

fn repair_targets(records: &[RecordChange]) -> StoreResult<RepairTargets> {
    let mut targets = WorkingSetCommit::default();
    let mut root_fields = BTreeSet::new();
    let mut whole_characters = BTreeSet::new();
    let mut characters = BTreeSet::new();
    let mut conversations = BTreeSet::new();
    let mut repaged = BTreeSet::new();
    let mut plugin_values = BTreeSet::new();
    let mut aliases = BTreeSet::new();
    for change in records {
        let whole = change.before.is_none() || change.after.is_none();
        match (change.table.as_str(), change.identity.as_slice()) {
            ("root", []) => match changed_root_fields(change) {
                Some(fields) => root_fields.extend(fields),
                None => targets.root = Some(json!({})),
            },
            ("bot_presets", [_]) => targets.replace_presets = Some(Vec::new()),
            ("characters", [id]) if whole => {
                whole_characters.insert(id.clone());
            }
            ("characters", [id]) => {
                characters.insert(id.clone());
            }
            ("conversations", [character, conversation]) if whole => {
                repaged.insert((character.clone(), conversation.clone()));
            }
            ("conversations", [character, conversation]) => {
                conversations.insert((character.clone(), conversation.clone()));
            }
            ("messages", [character, conversation, _]) => {
                repaged.insert((character.clone(), conversation.clone()));
            }
            ("plugin_storage", [owner, key]) => {
                plugin_values.insert((owner.clone(), key.clone()));
            }
            ("asset_aliases", [kind, key]) => {
                aliases.insert(super::lww::unit_key(&[kind, key])?);
            }
            ("asset_owner_heads", _) => {}
            (table, _) => return Err(validation(format!("{table} records cannot be repaired"))),
        }
    }
    if !root_fields.is_empty() {
        targets.root_mutations = Some(root_fields.into_iter().map(|key| RootMutation::Delete { key }).collect());
    }
    let conversation_orders = characters
        .iter()
        .chain(conversations.iter().chain(&repaged).map(|(character, _)| character))
        .filter(|character| !whole_characters.contains(*character))
        .cloned()
        .collect();
    targets.character_details = Some(
        characters
            .iter()
            .map(|id| json!({ "chaId": id }))
            .collect(),
    );
    targets.delete_character_ids = Some(whole_characters.into_iter().collect());
    // An empty range names a conversation whose messages the repair left alone, so its stored
    // pages are kept, and its record names the fields to capture.
    targets.conversations = Some(
        conversations
            .difference(&repaged)
            .map(|(character, conversation)| ConversationMutation::ReplaceRange {
                character_id: character.clone(),
                conversation_id: conversation.clone(),
                start: 0,
                delete_count: 0,
                messages: Vec::new(),
                conversation: Some(json!({})),
                patch: None,
                configured_index: None,
            })
            .collect(),
    );
    targets.messages_changed = Some(
        repaged
            .iter()
            .map(|(character, conversation)| MessageLocator {
                character_id: character.clone(),
                conversation_id: conversation.clone(),
                start: None,
            })
            .collect(),
    );
    targets.plugin_storage = Some(
        plugin_values
            .into_iter()
            .map(|(owner, key)| PluginStorageMutation::Delete { owner, key })
            .collect(),
    );
    targets.unit_mutations = Some(
        aliases
            .into_iter()
            .map(|key| UnitMutation::Delete { key })
            .collect(),
    );
    Ok(RepairTargets {
        targets,
        conversation_orders,
        repaged,
    })
}

/// Groups the reference removals by the record that holds them, so one record is rewritten once.
fn reference_edits(
    candidates: &[RepairCandidate],
) -> StoreResult<BTreeMap<(String, String), Vec<(Vec<Step>, Option<u64>)>>> {
    let mut edits: BTreeMap<(String, String), Vec<(Vec<Step>, Option<u64>)>> = BTreeMap::new();
    for candidate in candidates {
        let RepairAction::DropReference {
            owner,
            source_path,
            token,
            ..
        } = &candidate.action
        else {
            continue;
        };
        let steps = parse_path(source_path)
            .ok_or_else(|| validation(format!("{source_path} is not a reference location")))?;
        edits
            .entry((owner.kind.clone(), owner.id.clone()))
            .or_default()
            .push((steps, *token));
    }
    Ok(edits)
}

impl PersistentStore {
    /// Whether each alias's body is on this device or held by the Sync server or a live external
    /// storage connection. An alias the live generation no longer has has no body.
    pub(crate) fn alias_bodies_available(&self, aliases: &[(String, String)]) -> StoreResult<Vec<bool>> {
        let generation = super::active_generation(&self.connection)?;
        let cas = crate::asset_repository::PayloadCas::new(&self.repository_root)?;
        let mut available = vec![false; aliases.len()];
        let mut absent = Vec::new();
        for (index, (kind, key)) in aliases.iter().enumerate() {
            let hash: Option<String> = rusqlite::OptionalExtension::optional(self.connection.query_row(
                "SELECT object_hash FROM asset_aliases WHERE generation=?1 AND kind=?2 AND logical_key=?3",
                rusqlite::params![generation, kind, key],
                |row| row.get(0),
            ))?
            .flatten();
            let Some(hash) = hash else { continue };
            match cas.stat_object(&hash)? {
                Some(_) => available[index] = true,
                None => absent.push((index, hash)),
            }
        }
        if !absent.is_empty() {
            let hashes = absent.iter().map(|(_, hash)| hash.clone()).collect::<Vec<_>>();
            let held = super::asset_residency::RemoteHolders::open(&self.repository_root)
                .and_then(|mut holders| holders.held(&hashes))
                .map_err(|error| StoreError::Store { message: error.code })?;
            for ((index, _), held) in absent.into_iter().zip(held) {
                available[index] = held;
            }
        }
        Ok(available)
    }

    /// Stages the chosen repair, re-checks it with the gate a backup uses, and activates it in
    /// one transaction. The journal it returns is what an undo replays.
    pub(crate) fn apply_repair(
        &mut self,
        expected_revision: i64,
        candidates: &[RepairCandidate],
        now_ms: i64,
    ) -> StoreResult<(RevisionResult, Journal)> {
        if candidates.is_empty() {
            return Err(validation("a repair needs at least one selected change"));
        }
        self.lww_recover_intents()?;
        let staging = self.replace_begin()?.staging_id;
        let outcome = self.stage_and_activate(&staging, expected_revision, candidates, now_ms);
        if outcome.is_err() {
            let _ = self.replace_abort(&staging);
        }
        outcome
    }

    fn stage_and_activate(
        &mut self,
        staging: &str,
        expected_revision: i64,
        candidates: &[RepairCandidate],
        now_ms: i64,
    ) -> StoreResult<(RevisionResult, Journal)> {
        let active = super::active_generation(&self.connection)?;
        let from_revision = self.revision()?;
        if from_revision != expected_revision {
            return Err(StoreError::RevisionConflict {
                expected: expected_revision,
                actual: from_revision,
            });
        }
        let cas = crate::asset_repository::PayloadCas::new(&self.repository_root)?;
        let edits = reference_edits(candidates)?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        copy_generation(&transaction, &active, staging)?;
        let mut root_entries = false;
        let mut characters = BTreeSet::new();
        let mut touched = Touched::new();
        for ((kind, id), paths) in edits {
            let located = locate(&kind, &id)
                .ok_or_else(|| validation(format!("{kind} records cannot be edited by a repair")))?;
            root_entries |= located.entry.is_some();
            drop_references(&transaction, staging, &located, paths)?;
            if located.table == "root" || record_table(located.table).is_some() {
                touched.insert((located.table, located.key.clone()));
            }
            if located.table == "characters" {
                characters.insert(id);
            }
        }
        release_changed_owner_heads(&transaction, &active, staging, root_entries, &characters)?;
        for candidate in candidates {
            match &candidate.action {
                RepairAction::SelectFirstConversation { character_id } => {
                    select_first_conversation(&transaction, staging, character_id)?;
                    touched.insert(("characters", vec![character_id.clone()]));
                }
                RepairAction::SelectFirstPreset => {
                    let first: Option<String> = transaction
                        .query_row(
                            "SELECT preset_id FROM bot_presets WHERE generation=?1 ORDER BY configured_index, preset_id LIMIT 1",
                            [staging],
                            |row| row.get(0),
                        )
                        .optional()?;
                    if let Some(first) = first {
                        set_root_field(&transaction, staging, "botPresetsId", &Value::String(first))?;
                    }
                    touched.insert(("root", Vec::new()));
                }
                RepairAction::SelectFirstPersona => {
                    if let Some(id) = first_persona_id(&transaction, staging)? {
                        set_root_field(&transaction, staging, "selectedPersona", &Value::String(id))?;
                    }
                    touched.insert(("root", Vec::new()));
                }
                RepairAction::AssignEmbeddedModuleId { persona_id } => {
                    assign_embedded_module_id(&transaction, staging, persona_id)?;
                    touched.insert(("root", Vec::new()));
                }
                RepairAction::DropReference { .. } => {}
                RepairAction::DropAlias { kind, key } => {
                    drop_alias(&transaction, staging, kind, key)?
                }
                RepairAction::AdoptStoredPayload { kind, key } => {
                    adopt_stored_payload(&transaction, &cas, staging, kind, key)?
                }
                RepairAction::NormalizeRecords { table } => {
                    normalize(&transaction, staging, table)?;
                    if table == "root" {
                        touched.insert(("root", Vec::new()));
                    }
                }
                RepairAction::KeepSingleRecord { table } => keep_single(table)?,
                RepairAction::RecoverOrphans { table } => {
                    recover_orphans(&transaction, staging, table, now_ms)?
                }
            }
        }
        let records = record_changes(&transaction, &active, staging, &touched)?;
        let released = released_objects(&transaction, &active, staging)?;
        transaction.commit()?;

        // The gate that refuses a damaged backup judges the staged result before it is activated.
        self.validate_staged(staging)?;

        let committed = self.activate_repaired_records(staging, expected_revision, &records)?;
        Ok((
            committed.clone(),
            Journal {
                id: format!("repair-{}", uuid::Uuid::new_v4()),
                created_at: now_ms,
                from_revision,
                to_revision: committed.revision,
                applied: candidates.to_vec(),
                records,
                released_objects: released,
            },
        ))
    }

    /// Runs the fail-fast library gate over a staged generation, through its own connection.
    fn validate_staged(&self, staging: &str) -> StoreResult<()> {
        let view = snapshot::open_generation_reader(&self.database_path, staging)?;
        let cas = crate::asset_repository::PayloadCas::new(&self.repository_root)?;
        crate::portable_backup::validate_live_library(&view, &cas, &crate::local_backup::NeverCancelled)
            .map_err(|error| validation(format!("the repaired library is still refused: {error}")))?;
        Ok(())
    }

    /// Restores what a journal holds. A record the reader changed after the repair is left as
    /// it is and reported, so an undo never discards later work.
    pub(crate) fn undo_repair(
        &mut self,
        journal: &Journal,
        expected_revision: i64,
    ) -> StoreResult<(RevisionResult, Vec<String>)> {
        self.lww_recover_intents()?;
        let staging = self.replace_begin()?.staging_id;
        let outcome = self.stage_undo(&staging, journal, expected_revision);
        if outcome.is_err() {
            let _ = self.replace_abort(&staging);
        }
        outcome
    }

    fn stage_undo(
        &mut self,
        staging: &str,
        journal: &Journal,
        expected_revision: i64,
    ) -> StoreResult<(RevisionResult, Vec<String>)> {
        let active = super::active_generation(&self.connection)?;
        let current = self.revision()?;
        if current != expected_revision {
            return Err(StoreError::RevisionConflict {
                expected: expected_revision,
                actual: current,
            });
        }
        let mut skipped = Vec::new();
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        copy_generation(&transaction, &active, staging)?;
        let mut touched = Touched::new();
        for change in &journal.records {
            let Some(table) = TABLES.iter().find(|table| table.name == change.table) else {
                continue;
            };
            touched.insert((table.name, change.identity.clone()));
            let stored = stored_row(&transaction, table, staging, &change.identity)?;
            if stored != change.after {
                skipped.push(format!("{}:{}", change.table, change.identity.join("/")));
                continue;
            }
            match &change.before {
                Some(before) => write_row(&transaction, table, staging, before)?,
                None => delete_row(&transaction, table, staging, &change.identity)?,
            }
        }
        let records = record_changes(&transaction, &active, staging, &touched)?;
        transaction.commit()?;
        // An undo restores a state the store already held, which the backup gate may well have
        // refused: that is why it was repaired. The activation contract inside the commit is the
        // gate here, so a repair stays reversible, except where the restored messages cannot be
        // paged to be shared, such as indexes with a gap: the activation refuses those.
        let committed = self.activate_repaired_records(staging, expected_revision, &records)?;
        Ok((committed, skipped))
    }

    fn activate_repaired_records(
        &mut self,
        staging: &str,
        expected_revision: i64,
        records: &[RecordChange],
    ) -> StoreResult<RevisionResult> {
        self.prepare_replace_commit(staging, Some(expected_revision))?;
        let RepairTargets {
            targets,
            conversation_orders,
            repaged,
        } = repair_targets(records)?;
        let (header, stamp) = self.reserve_repair_stamp()?;
        super::commit::incremental_commit(
            &mut self.connection,
            expected_revision,
            |transaction, active| {
                super::commit::LocalCapture::begin(transaction, active, &targets, &[], conversation_orders)
            },
            |transaction, active, capture| {
                for change in records {
                    let table = TABLES.iter().find(|table| table.name == change.table)
                        .ok_or_else(|| validation("unknown repair record table"))?;
                    match &change.after {
                        Some(row) => write_row(transaction, table, active, row)?,
                        None => delete_row(transaction, table, active, &change.identity)?,
                    }
                }
                for (character, conversation) in &repaged {
                    super::message_pages::forget_pages(transaction, active, character, conversation)?;
                }
                capture.record(transaction, active, &header, &stamp)?;
                super::commit::delete_generation(transaction, staging)?;
                Ok(())
            },
        )
    }

    /// A repair is a local edit, so the units it changes are queued under a new stamp of this
    /// device, for the binding the device holds.
    fn reserve_repair_stamp(&mut self) -> StoreResult<(Header, Stamp)> {
        let transaction = self.device_store_mut()?.transaction()?;
        let header = Header {
            binding_authority: super::lww::authority(&transaction)?,
            request_id: uuid::Uuid::new_v4().to_string(),
        };
        let stamp = super::lww::reserve_stamp(&transaction)?;
        transaction.commit()?;
        Ok((header, stamp))
    }
}

/// The released row a table holds under one identity, or nothing when it holds none. The root
/// and a record are read back into the row the released tables held.
fn stored_row(
    connection: &Connection,
    table: &PortableTable,
    generation: &str,
    identity: &[String],
) -> StoreResult<Option<Row>> {
    if table.name == "root" {
        return Ok(query::root_text(connection, generation)?.map(|text| vec![Some(text)]));
    }
    let body = record_table(table.name);
    let columns = table
        .columns
        .iter()
        .map(|(name, _)| match body {
            Some((_, column)) if *name == column => "NULL".to_owned(),
            _ => format!("\"{name}\""),
        })
        .collect::<Vec<_>>()
        .join(", ");
    let row = {
        let mut statement = connection.prepare(&format!(
            "SELECT {columns} FROM {} WHERE generation=?1{}",
            table.name,
            where_identity(table.name)
        ))?;
        let mut rows = statement.query(rusqlite::params_from_iter(
            std::iter::once(generation.to_owned()).chain(identity.iter().cloned()),
        ))?;
        match rows.next()? {
            Some(row) => read_row(row, table.columns.len())?,
            None => return Ok(None),
        }
    };
    let mut row = row;
    if let Some((family, column)) = body {
        let index = table
            .columns
            .iter()
            .position(|(name, _)| *name == column)
            .ok_or_else(|| validation("a record table has no body column"))?;
        row[index] = Some(query::record_body(connection, generation, record_owner(family, identity)?)?);
    }
    Ok(Some(row))
}

fn delete_row(
    transaction: &Transaction<'_>,
    table: &PortableTable,
    staging: &str,
    identity: &[String],
) -> StoreResult<()> {
    if table.name == "root" {
        return Err(validation("a repair cannot remove the root"));
    }
    if let Some((family, _)) = record_table(table.name) {
        record_fields::delete_record(transaction, staging, record_owner(family, identity)?)?;
    }
    transaction.execute(
        &format!(
            "DELETE FROM {} WHERE generation=?1{}",
            table.name,
            where_identity(table.name)
        ),
        rusqlite::params_from_iter(
            std::iter::once(staging.to_owned()).chain(identity.iter().cloned()),
        ),
    )?;
    Ok(())
}

/// Writes one released row back, keeping the storage class each column declares. The root and a
/// record's body are stored through their own writers.
fn write_row(
    transaction: &Transaction<'_>,
    table: &PortableTable,
    staging: &str,
    row: &Row,
) -> StoreResult<()> {
    if table.name == "root" {
        let text = row
            .first()
            .and_then(Option::as_deref)
            .ok_or_else(|| validation("a repaired root has no value"))?;
        return root_store::write_root(transaction, staging, &mut text.as_bytes(), text.len() as u64);
    }
    let body = record_table(table.name);
    let mut columns = Vec::new();
    let mut parameters: Vec<rusqlite::types::Value> = vec![staging.to_owned().into()];
    for ((name, declaration), value) in table.columns.iter().zip(row) {
        match body {
            Some((family, column)) if *name == column => {
                let text = value.as_deref().ok_or_else(|| validation("a repaired record has no body"))?;
                let identity = identity_of(table, row);
                let record = super::commit::write_record_text(
                    transaction,
                    staging,
                    record_owner(family, &identity)?,
                    text.as_bytes(),
                )?;
                columns.push(format!("\"{}\"", family.parent().1));
                parameters.push(record.compact.into());
                columns.push("\"external_fields\"".to_owned());
                parameters.push(record.external_fields.into());
            }
            _ => {
                columns.push(format!("\"{name}\""));
                parameters.push(match value {
                    None => rusqlite::types::Value::Null,
                    Some(value) if *declaration == "INTEGER" => value
                        .parse::<i64>()
                        .map(rusqlite::types::Value::Integer)
                        .unwrap_or_else(|_| value.clone().into()),
                    Some(value) => value.clone().into(),
                });
            }
        }
    }
    let placeholders = (0..columns.len())
        .map(|index| format!("?{}", index + 2))
        .collect::<Vec<_>>()
        .join(", ");
    transaction.execute(
        &format!(
            "INSERT OR REPLACE INTO {} (generation, {}) VALUES (?1, {placeholders})",
            table.name,
            columns.join(", "),
        ),
        rusqlite::params_from_iter(parameters),
    )?;
    Ok(())
}

#[cfg(test)]
mod tests;
