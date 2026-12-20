use super::{
    active_generation, compare_plugin_storage_keys, current_revision, AnchorOccurrence,
    ArchivedCharacterSummary, AssetAlias, AuthorNotePresetUsage, AssetAliasListQuery, AssetAliasPage, AssetOwnerHead,
    AssetOwnerLocator, CharacterPage, CharacterQuery,
    CharacterSummary, ConversationPage, ConversationQuery, ConversationSummary,
    ConversationMessageMetadata, ConversationMessageMetadataWindow, ConversationWindow,
    ConversationWindowQuery, PluginStorageCatalog, PluginStorageListItem, PluginStorageSummary,
    PluginStorageValue, PluginStorageValueCursor, PluginStorageValueQuery, PluginStorageValuePage,
    PresetCatalog, PresetSummary, QueryOrder, ReadTarget, RootSelection, RootSelectionResult, StoreError, StoreResult,
    StoredConversation, StoredJson, Versioned, CONVERSATION_RANGE_MAX_LIMIT,
    JAVASCRIPT_MAX_SAFE_INTEGER,
};
use super::record_fields::{self, RecordFamily, RecordOwner};
use super::root_store::{self, RootFieldKind, RootFieldValue};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{value::RawValue, Map, Value};
use std::collections::HashSet;

/// Runs a read of several statements against one state of the database. A connection outside
/// a transaction, such as a native job's own store, would otherwise see a commit land between
/// two of them; a connection inside one keeps its own.
fn one_snapshot<T>(connection: &Connection, read: impl FnOnce() -> StoreResult<T>) -> StoreResult<T> {
    if !connection.is_autocommit() {
        return read();
    }
    let snapshot = connection.unchecked_transaction()?;
    let value = read()?;
    snapshot.commit()?;
    Ok(value)
}

/// The logical root text of a generation, or `None` when it has no root.
pub(super) fn root_text(connection: &Connection, generation: &str) -> StoreResult<Option<String>> {
    one_snapshot(connection, || {
        let Some(header) = root_store::read_header(connection, generation)? else {
            return Ok(None);
        };
        let mut text = Vec::with_capacity(usize::try_from(header.byte_size).unwrap_or_default());
        root_store::stream_root(connection, generation, &mut text)?;
        Ok(Some(String::from_utf8(text).map_err(|_| stored_text_error())?))
    })
}

/// The named root fields as a partial root, in the order named. A field the root lacks is left
/// out; a map or collection is rebuilt from its members.
pub(super) fn read_root_fields(
    connection: &Connection,
    generation: &str,
    names: &[&str],
) -> StoreResult<Map<String, Value>> {
    one_snapshot(connection, || root_fields(connection, generation, names))
}

fn root_fields(connection: &Connection, generation: &str, names: &[&str]) -> StoreResult<Map<String, Value>> {
    let mut fields = Map::new();
    for name in names {
        let value = match root_store::read_field(connection, generation, name)? {
            RootFieldValue::Absent => continue,
            RootFieldValue::Json(bytes) => serde_json::from_slice(&bytes)?,
            RootFieldValue::Members { kind, order } => {
                let names: Vec<&str> = order.iter().map(String::as_str).collect();
                let bodies = root_store::read_members(connection, generation, name, &names)?;
                let members = names.into_iter().zip(bodies).map(|(member, body)| {
                    let body = body.ok_or_else(|| StoreError::Store { message: "A root member is missing".to_owned() })?;
                    Ok((member.to_owned(), serde_json::from_slice::<Value>(&body)?))
                });
                match kind {
                    RootFieldKind::Map => Value::Object(members.collect::<StoreResult<_>>()?),
                    _ => Value::Array(members.map(|member| member.map(|(_, body)| body)).collect::<StoreResult<_>>()?),
                }
            }
        };
        fields.insert((*name).to_owned(), value);
    }
    Ok(fields)
}

/// The fields, member orders, member sizes and members a selection names, from one state of the target
/// generation. Reads only the named rows: no other field, no other member, and never the whole
/// root. `account` is left out as `read_root` leaves it out.
pub(super) fn read_root_selection(
    connection: &Connection,
    target: &ReadTarget,
    selection: &RootSelection,
) -> StoreResult<RootSelectionResult> {
    let identities = selection_identities(selection)?;
    one_snapshot(connection, || {
        let generation = target.generation.as_str();
        let mut result = RootSelectionResult {
            revision: target.revision,
            fields: Map::new(),
            orders: Map::new(),
            whole_fields: Vec::new(),
            sizes: Map::new(),
            members: selection.members.keys().map(|field| (field.clone(), Value::Object(Map::new()))).collect(),
        };
        if root_store::read_header(connection, generation)?.is_none() {
            return Ok(result);
        }
        let names: Vec<&str> = selection.fields.iter().map(String::as_str).filter(|name| *name != "account").collect();
        result.fields = root_fields(connection, generation, &names)?;
        for field in &selection.orders {
            let identity = identities[field.as_str()];
            let order = match root_store::read_field(connection, generation, field)? {
                RootFieldValue::Absent => continue,
                RootFieldValue::Members { order, .. } => order.into_iter().map(Value::String).collect(),
                RootFieldValue::Json(bytes) => {
                    // A whole field can change a member without publishing a member selector.
                    result.whole_fields.push(field.clone());
                    let Some(members) = whole_members(&bytes, identity)? else { continue };
                    members.into_iter().map(|(name, _)| name.map_or(Value::Null, Value::String)).collect()
                }
            };
            result.orders.insert(field.clone(), Value::Array(order));
        }
        for field in &selection.sizes {
            if let Some(sizes) = root_store::member_sizes(connection, generation, field)? {
                result.sizes.insert(field.clone(), Value::Array(sizes.into_iter().map(Value::from).collect()));
            }
        }
        for (field, names) in &selection.members {
            let identity = identities[field.as_str()];
            let mut found = Map::new();
            match root_store::read_field(connection, generation, field)? {
                RootFieldValue::Absent => {}
                RootFieldValue::Members { .. } => {
                    let wanted: Vec<&str> = names.iter().map(String::as_str).collect();
                    let bodies = root_store::read_members(connection, generation, field, &wanted)?;
                    for (name, body) in names.iter().zip(bodies) {
                        if let Some(body) = body {
                            found.insert(name.clone(), serde_json::from_slice(&body)?);
                        }
                    }
                }
                RootFieldValue::Json(bytes) => {
                    let members = whole_members(&bytes, identity)?.unwrap_or_default();
                    for name in names {
                        // The first member with the name, as a search of the stored list finds it.
                        if let Some((_, value)) = members.iter().find(|(member, _)| member.as_deref() == Some(name.as_str())) {
                            found.insert(name.clone(), value.clone());
                        }
                    }
                }
            }
            result.members.insert(field.clone(), Value::Object(found));
        }
        Ok(result)
    })
}

/// The identity property of each collection or map a selection names (`None` for a map),
/// after checking that nothing is named twice.
fn selection_identities(selection: &RootSelection) -> StoreResult<std::collections::HashMap<&str, Option<&'static str>>> {
    let invalid = |message: &str| StoreError::Validation { message: message.to_owned() };
    let distinct = |names: &[String]| names.iter().collect::<HashSet<_>>().len() == names.len();
    if !distinct(&selection.fields)
        || !distinct(&selection.orders)
        || !distinct(&selection.sizes)
        || selection.members.values().any(|names| !distinct(names))
    {
        return Err(invalid("A root selection names an entry twice"));
    }
    if selection.sizes.iter().any(|field| !selection.orders.contains(field)) {
        return Err(invalid("A root selection sizes a field it does not order"));
    }
    let mut identities = std::collections::HashMap::new();
    for field in selection.orders.iter().chain(selection.members.keys()) {
        let identity = if let Some((_, identity)) = root_store::ROOT_COLLECTIONS.iter().find(|(name, _)| name == field) {
            Some(*identity)
        } else if root_store::ROOT_MAPS.contains(&field.as_str()) {
            None
        } else {
            return Err(invalid("A root selection names members of a field that has none"));
        };
        identities.insert(field.as_str(), identity);
    }
    Ok(identities)
}

/// The members of a collection or map kept as one value, each with its name: a collection
/// member's string identity, or `None` when it has none. `None` for a `null` field.
fn whole_members(bytes: &[u8], identity: Option<&str>) -> StoreResult<Option<Vec<(Option<String>, Value)>>> {
    let invalid = || StoreError::Validation { message: "A root field does not hold members".to_owned() };
    Ok(match (serde_json::from_slice::<Value>(bytes)?, identity) {
        (Value::Null, _) => None,
        (Value::Array(members), Some(identity)) => Some(
            members
                .into_iter()
                .map(|member| (member.get(identity).and_then(Value::as_str).map(str::to_owned), member))
                .collect(),
        ),
        (Value::Object(members), None) => Some(members.into_iter().map(|(name, value)| (Some(name), value)).collect()),
        _ => return Err(invalid()),
    })
}

pub(super) fn character_owner(id: &str) -> RecordOwner<'_> {
    RecordOwner { family: RecordFamily::Character, key1: id, key2: "" }
}

pub(super) fn conversation_owner<'a>(character_id: &'a str, conversation_id: &'a str) -> RecordOwner<'a> {
    RecordOwner { family: RecordFamily::Conversation, key1: character_id, key2: conversation_id }
}

pub(super) fn preset_owner(id: &str) -> RecordOwner<'_> {
    RecordOwner { family: RecordFamily::Preset, key1: id, key2: "" }
}

/// Whether the stored root is an object. Only an exceptional root, kept as one text, can be
/// anything else.
pub(super) fn root_is_object(connection: &Connection, generation: &str) -> StoreResult<bool> {
    if root_store::read_header(connection, generation)?.is_none_or(|header| !header.exceptional) {
        return Ok(true);
    }
    let text = root_text(connection, generation)?.unwrap_or_default();
    Ok(super::stored_json::Document::parse(&text, super::stored_json::Depth::Limited)?.value().object()?.is_some())
}

/// The logical body of a record, or `None` when the record does not exist.
pub(super) fn record_text(connection: &Connection, generation: &str, owner: RecordOwner<'_>) -> StoreResult<Option<String>> {
    one_snapshot(connection, || {
        if !record_exists(connection, generation, owner)? {
            return Ok(None);
        }
        record_body(connection, generation, owner).map(Some)
    })
}

pub(super) fn record_exists(connection: &Connection, generation: &str, owner: RecordOwner<'_>) -> StoreResult<bool> {
    Ok(match owner.family {
        RecordFamily::Character => connection
            .prepare_cached("SELECT EXISTS(SELECT 1 FROM characters WHERE generation = ?1 AND character_id = ?2)")?
            .query_row(params![generation, owner.key1], |row| row.get(0))?,
        RecordFamily::Conversation => connection
            .prepare_cached(
                "SELECT EXISTS(SELECT 1 FROM conversations
                 WHERE generation = ?1 AND character_id = ?2 AND conversation_id = ?3)",
            )?
            .query_row(params![generation, owner.key1, owner.key2], |row| row.get(0))?,
        RecordFamily::Preset => connection
            .prepare_cached("SELECT EXISTS(SELECT 1 FROM bot_presets WHERE generation = ?1 AND preset_id = ?2)")?
            .query_row(params![generation, owner.key1], |row| row.get(0))?,
    })
}

/// The byte length of a record's logical body, from the lengths its rows store: the compact
/// body with each listed field's `null` placeholder replaced by the field's value. Zero when
/// the record does not exist.
pub(super) fn record_bytes(connection: &Connection, generation: &str, owner: RecordOwner<'_>) -> StoreResult<i64> {
    let (table, column) = owner.family.parent();
    let key = match owner.family {
        RecordFamily::Character => "p.character_id = ?3 AND ?4 = ''",
        RecordFamily::Conversation => "p.character_id = ?3 AND p.conversation_id = ?4",
        RecordFamily::Preset => "p.preset_id = ?3 AND ?4 = ''",
    };
    let bytes = connection
        .prepare_cached(&format!(
            "SELECT length(CAST(p.{column} AS BLOB)) + COALESCE((SELECT SUM(f.byte_size - 4) FROM record_fields f
                 WHERE f.generation = p.generation AND f.family = ?2 AND f.key1 = ?3 AND f.key2 = ?4), 0)
             FROM {table} p WHERE p.generation = ?1 AND {key}"
        ))?
        .query_row(params![generation, owner.family.as_str(), owner.key1, owner.key2], |row| row.get(0))
        .optional()?;
    Ok(bytes.unwrap_or(0))
}

/// The count, total and largest logical body length of a generation's characters, measured as
/// `record_bytes` measures one, optionally only those in or out of the trash. No value is read.
pub(super) fn character_bytes(
    connection: &Connection,
    generation: &str,
    trashed: Option<bool>,
) -> StoreResult<(i64, i64, i64)> {
    Ok(connection
        .prepare_cached(
            "SELECT COUNT(*), COALESCE(SUM(bytes), 0), COALESCE(MAX(bytes), 0) FROM (
                 SELECT octet_length(p.compact_detail) + COALESCE((SELECT SUM(f.byte_size - 4) FROM record_fields f
                     WHERE f.generation = p.generation AND f.family = 'character'
                     AND f.key1 = p.character_id AND f.key2 = ''), 0) AS bytes
                 FROM characters p WHERE p.generation = ?1 AND (?2 IS NULL OR p.trashed = ?2))",
        )?
        .query_row(params![generation, trashed.map(i64::from)], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?)
}

fn stored_text_error() -> StoreError {
    StoreError::Store { message: "A stored document is not text".to_owned() }
}

pub(super) fn read_root(
    connection: &Connection,
    target: &ReadTarget,
) -> StoreResult<Versioned<Value>> {
    let value = root_text(connection, &target.generation)?;
    let mut value = value.map_or(Ok(Value::Object(Map::new())), |value| {
        serde_json::from_str(&value).map_err(StoreError::from)
    })?;
    if let Some(root) = value.as_object_mut() { root.shift_remove("account"); }
    Ok(Versioned {
        revision: target.revision,
        value,
    })
}

pub(super) fn query_presets(
    connection: &Connection,
    target: &ReadTarget,
) -> StoreResult<PresetCatalog> {
    let mut statement = connection.prepare(
        "SELECT preset_id, name, image, configured_index FROM bot_presets
         WHERE generation = ?1 ORDER BY configured_index ASC",
    )?;
    let items = statement
        .query_map([&target.generation], |row| {
            Ok(PresetSummary {
                id: row.get(0)?,
                name: row.get(1)?,
                image: row.get(2)?,
                configured_index: row.get(3)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(PresetCatalog {
        revision: target.revision,
        items,
    })
}

pub(super) fn read_preset(
    connection: &Connection,
    id: &str,
    target: &ReadTarget,
) -> StoreResult<Option<Versioned<Value>>> {
    let value = record_text(connection, &target.generation, preset_owner(id))?;
    value
        .map(|value| {
            Ok(Versioned {
                revision: target.revision,
                value: serde_json::from_str(&value)?,
            })
        })
        .transpose()
}

pub(super) fn query_plugin_storage(
    connection: &Connection,
    target: &ReadTarget,
    owner: Option<&str>,
) -> StoreResult<PluginStorageCatalog> {
    let sql = if owner.is_some() {
        "SELECT owner, storage_key, byte_size, ordinal FROM plugin_storage WHERE generation=?1 AND owner=?2"
    } else {
        "SELECT owner, storage_key, byte_size, ordinal FROM plugin_storage WHERE generation=?1 AND ?2 IS NULL"
    };
    let mut statement = connection.prepare(sql)?;
    let mut items = statement
        .query_map(params![target.generation, owner], |row| {
            Ok((
                PluginStorageSummary {
                    owner: row.get(0)?,
                    key: row.get(1)?,
                    byte_size: row.get(2)?,
                },
                row.get::<_, i64>(3)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    items.sort_by(|(left, left_ordinal), (right, right_ordinal)| {
        compare_plugin_storage_keys(&left.key, *left_ordinal, &right.key, *right_ordinal)
            .then_with(|| left.owner.cmp(&right.owner))
    });
    Ok(PluginStorageCatalog {
        revision: target.revision,
        items: items.into_iter().map(|(item, _)| item).collect(),
    })
}

/// Ordered by owner then legacy key order. No value body crosses the boundary.
pub(super) fn list_plugin_storage(
    connection: &Connection,
    target: &ReadTarget,
) -> StoreResult<Vec<PluginStorageListItem>> {
    let mut statement = connection.prepare(
        "SELECT owner, storage_key, byte_size, ordinal,
                CASE WHEN substr(value, 1, 1) = '\"' THEN 'string' ELSE 'json' END,
                claimed_from, import_batch_id, assigned_at
         FROM plugin_storage WHERE generation = ?1",
    )?;
    let mut items = statement
        .query_map([&target.generation], |row| {
            Ok((
                PluginStorageListItem {
                    owner: row.get(0)?,
                    key: row.get(1)?,
                    space: None,
                    value_type: row.get(4)?,
                    byte_size: row.get(2)?,
                    claimed_from: row.get(5)?,
                    import_batch_id: row.get(6)?,
                    assigned_at: row.get(7)?,
                },
                row.get::<_, i64>(3)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    items.sort_by(|(left, left_ordinal), (right, right_ordinal)| {
        left.owner.cmp(&right.owner).then_with(|| {
            compare_plugin_storage_keys(&left.key, *left_ordinal, &right.key, *right_ordinal)
        })
    });
    Ok(items.into_iter().map(|(item, _)| item).collect())
}

pub(super) fn read_plugin_storage_page(
    connection: &Connection,
    target: &ReadTarget,
    input: &PluginStorageValueQuery,
) -> StoreResult<PluginStorageValuePage> {
    let limit = input.limit.unwrap_or(256);
    if !(1..=256).contains(&limit) || input.after_key.as_ref().is_some_and(|cursor| {
        cursor.ordinal < 0 || cursor.ordinal > JAVASCRIPT_MAX_SAFE_INTEGER
            || input.owner.as_ref().is_some_and(|owner| owner != &cursor.owner)
    }) {
        return Err(StoreError::Validation { message: "Invalid plugin value page query".to_owned() });
    }
    let after = input.after_key.as_ref();
    let owner_filter = if input.owner.is_some() { " AND owner = ?2" } else { "" };
    let cursor_filter = match (input.owner.is_some(), after.is_some()) {
        (true, true) => " AND (ordinal, storage_key) > (?4, ?5)",
        (false, true) => " AND (owner, ordinal, storage_key) > (?3, ?4, ?5)",
        (_, false) => "",
    };
    let sql = format!(
        "SELECT owner, storage_key, ordinal, byte_size, value FROM plugin_storage
         WHERE generation = ?1{owner_filter}{cursor_filter}
         ORDER BY owner, ordinal, storage_key LIMIT ?6",
    );
    let mut statement = connection.prepare(&sql)?;
    let mut rows = statement.query(params![target.generation, input.owner,
        after.map(|cursor| &cursor.owner), after.map(|cursor| cursor.ordinal),
        after.map(|cursor| &cursor.key), limit + 1])?;
    let mut items = Vec::new();
    let mut bytes = 0_i64;
    let mut last = None;
    let mut next_cursor = None;
    while let Some(row) = rows.next()? {
        let byte_size: i64 = row.get(3)?;
        if items.len() >= limit as usize || (!items.is_empty() && bytes.saturating_add(byte_size) > 1024 * 1024) {
            next_cursor = last;
            break;
        }
        let owner: String = row.get(0)?;
        let key: String = row.get(1)?;
        last = Some(PluginStorageValueCursor { owner: owner.clone(), key: key.clone(), ordinal: row.get(2)? });
        let value: String = row.get(4)?;
        items.push(PluginStorageValue { owner, key, value: serde_json::from_str(&value)? });
        bytes = bytes.saturating_add(byte_size);
    }
    Ok(PluginStorageValuePage { items, next_cursor, revision: target.revision })
}

pub(super) fn read_plugin_storage(
    connection: &Connection,
    owner: &str,
    key: &str,
    target: &ReadTarget,
) -> StoreResult<Option<Versioned<Value>>> {
    let value: Option<String> = connection
        .query_row(
            "SELECT value FROM plugin_storage
             WHERE generation = ?1 AND owner = ?2 AND storage_key = ?3",
            params![target.generation, owner, key],
            |row| row.get(0),
        )
        .optional()?;
    value
        .map(|value| {
            Ok(Versioned {
                revision: target.revision,
                value: serde_json::from_str(&value)?,
            })
        })
        .transpose()
}

pub(super) fn read_asset_alias(
    connection: &Connection,
    kind: &str,
    key: &str,
    target: &ReadTarget,
) -> StoreResult<Option<Versioned<AssetAlias>>> {
    validate_asset_kind(kind)?;
    let value = connection
        .query_row(
            "SELECT logical_key, object_hash, kind, size, mime, name, ext, inlay_type, width, height, metadata
             FROM asset_aliases
             WHERE generation = ?1 AND kind = ?2 AND logical_key = ?3",
            params![target.generation, kind, key],
            asset_alias_from_row,
        )
        .optional()?;
    value
        .map(|value| {
            value.validate()?;
            Ok(Versioned {
                revision: target.revision,
                value,
            })
        })
        .transpose()
}

pub(super) fn read_asset_aliases_by_keys(
    connection: &Connection,
    kind: &str,
    keys: &[String],
    target: &ReadTarget,
) -> StoreResult<Versioned<Vec<AssetAlias>>> {
    validate_asset_kind(kind)?;
    if !(1..=512).contains(&keys.len()) {
        return Err(StoreError::Validation {
            message: "Asset alias key batch size must be between 1 and 512".to_owned(),
        });
    }
    let mut unique_keys = HashSet::with_capacity(keys.len());
    for key in keys {
        if !unique_keys.insert(key.as_str()) {
            return Err(StoreError::Validation {
                message: "Asset alias key batch must contain unique keys".to_owned(),
            });
        }
    }
    let placeholders = (0..keys.len()).map(|_| "?").collect::<Vec<_>>().join(", ");
    let sql = format!(
        "SELECT logical_key, object_hash, kind, size, mime, name, ext, inlay_type, width, height, metadata
         FROM asset_aliases
         WHERE generation = ? AND kind = ? AND logical_key IN ({placeholders})"
    );
    let parameters = std::iter::once(target.generation.as_str())
        .chain(std::iter::once(kind))
        .chain(keys.iter().map(String::as_str));
    let mut statement = connection.prepare(&sql)?;
    let values = statement
        .query_map(rusqlite::params_from_iter(parameters), asset_alias_from_row)?
        .collect::<Result<Vec<_>, _>>()?;
    for value in &values {
        value.validate()?;
    }
    Ok(Versioned {
        revision: target.revision,
        value: values,
    })
}

pub(super) fn list_asset_alias_page(
    connection: &Connection,
    query: &AssetAliasListQuery,
    target: &ReadTarget,
) -> StoreResult<AssetAliasPage> {
    if !(1..=512).contains(&query.limit) {
        return Err(StoreError::Validation {
            message: "Asset alias page limit must be between 1 and 512".to_owned(),
        });
    }
    if let Some(kind) = &query.kind {
        validate_asset_kind(kind)?;
    }
    let cursor = query
        .cursor
        .as_deref()
        .map(|cursor| {
            serde_json::from_str::<(String, String)>(cursor).map_err(|_| StoreError::Validation {
                message: "Asset alias cursor is invalid".to_owned(),
            })
        })
        .transpose()?;
    if let Some((kind, _)) = &cursor {
        validate_asset_kind(kind)?;
        if query
            .kind
            .as_ref()
            .is_some_and(|query_kind| query_kind != kind)
        {
            return Err(StoreError::Validation {
                message: "Asset alias cursor kind does not match the query".to_owned(),
            });
        }
    }
    // An empty pair sorts before every alias, so the first page seeks the index the same way.
    let (cursor_kind, cursor_key) = cursor
        .as_ref()
        .map_or(("", ""), |(kind, key)| (kind.as_str(), key.as_str()));
    let mut statement = connection.prepare(
        "SELECT logical_key, object_hash, kind, size, mime, name, ext, inlay_type, width, height, metadata
         FROM asset_aliases
         WHERE generation = ?1
           AND (?2 IS NULL OR kind = ?2)
           AND (kind, logical_key) > (?3, ?4)
         ORDER BY kind ASC, logical_key ASC
         LIMIT ?5",
    )?;
    let mut items = statement
        .query_map(
            params![
                target.generation,
                query.kind,
                cursor_kind,
                cursor_key,
                query.limit + 1,
            ],
            asset_alias_from_row,
        )?
        .collect::<Result<Vec<_>, _>>()?;
    for item in &items {
        item.validate()?;
    }
    let next_cursor = if items.len() > query.limit as usize {
        items.truncate(query.limit as usize);
        let last = items.last().expect("positive page limit");
        Some(serde_json::to_string(&(
            last.kind.as_str(),
            last.key.as_str(),
        ))?)
    } else {
        None
    };
    Ok(AssetAliasPage {
        revision: target.revision,
        items,
        next_cursor,
    })
}

pub(super) fn read_asset_owner_head(
    connection: &Connection,
    owner: &AssetOwnerLocator,
    target: &ReadTarget,
) -> StoreResult<Option<Versioned<AssetOwnerHead>>> {
    owner.validate()?;
    let (owner_kind, owner_locator) = owner.storage_identity();
    let value = connection
        .query_row(
            "SELECT present, manifest_hash, entry_count
             FROM asset_owner_heads
             WHERE generation = ?1 AND owner_kind = ?2 AND owner_locator = ?3",
            params![target.generation, owner_kind, owner_locator],
            |row| {
                Ok(AssetOwnerHead {
                    owner: owner.clone(),
                    present: row.get(0)?,
                    manifest_hash: row.get(1)?,
                    entry_count: row.get(2)?,
                })
            },
        )
        .optional()?;
    value
        .map(|value| {
            value.validate()?;
            Ok(Versioned {
                revision: target.revision,
                value,
            })
        })
        .transpose()
}

pub(super) fn list_asset_aliases(
    connection: &Connection,
    target: &ReadTarget,
) -> StoreResult<Versioned<Vec<AssetAlias>>> {
    let mut statement = connection.prepare(
        "SELECT logical_key, object_hash, kind, size, mime, name, ext, inlay_type, width, height, metadata
         FROM asset_aliases WHERE generation = ?1 ORDER BY kind ASC, logical_key ASC",
    )?;
    let values = statement
        .query_map([&target.generation], asset_alias_from_row)?
        .collect::<Result<Vec<_>, _>>()?;
    for value in &values {
        value.validate()?;
    }
    Ok(Versioned {
        revision: target.revision,
        value: values,
    })
}

pub(super) fn list_asset_owner_heads(
    connection: &Connection,
    target: &ReadTarget,
) -> StoreResult<Versioned<Vec<AssetOwnerHead>>> {
    let rows = {
        let mut statement = connection.prepare(
            "SELECT owner_kind, owner_locator, present, manifest_hash, entry_count
             FROM asset_owner_heads WHERE generation = ?1
             ORDER BY owner_kind ASC, owner_locator ASC",
        )?;
        let rows = statement
            .query_map([&target.generation], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, bool>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, i64>(4)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    };
    let values = rows
        .into_iter()
        .map(
            |(owner_kind, owner_locator, present, manifest_hash, entry_count)| {
                let owner = AssetOwnerLocator::from_storage(&owner_kind,&owner_locator)?;
                let value = AssetOwnerHead {
                    owner,
                    present,
                    manifest_hash,
                    entry_count,
                };
                value.validate()?;
                Ok(value)
            },
        )
        .collect::<StoreResult<Vec<_>>>()?;
    Ok(Versioned {
        revision: target.revision,
        value: values,
    })
}

fn asset_alias_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<AssetAlias> {
    Ok(AssetAlias {
        key: row.get(0)?,
        object_hash: row.get(1)?,
        kind: row.get(2)?,
        size: row.get(3)?,
        mime: row.get(4)?,
        name: row.get(5)?,
        ext: row.get(6)?,
        inlay_type: row.get(7)?,
        width: row.get(8)?,
        height: row.get(9)?,
        metadata: serde_json::from_str(&row.get::<_, String>(10)?).map_err(|error| {
            rusqlite::Error::FromSqlConversionFailure(
                10,
                rusqlite::types::Type::Text,
                Box::new(error),
            )
        })?,
    })
}

pub(super) fn validate_asset_kind(kind: &str) -> StoreResult<()> {
    if matches!(kind, "asset" | "inlay") {
        Ok(())
    } else {
        Err(StoreError::Validation {
            message: "Asset alias kind must be asset or inlay".to_owned(),
        })
    }
}

const CHARACTER_SUMMARY_COLUMNS: &str =
    "character_id, name, image, configured_index, recent_at, trashed, conversation_count,
     type, creator_notes, trash_time, archived_object";

fn character_summary_from_row(connection: &Connection, row: &rusqlite::Row<'_>) -> StoreResult<CharacterSummary> {
    let id: String = row.get(0)?;
    let key = risunest_sync_wire::unit::UnitKey::new(&["character", &id, "trashTime"])
        .map_err(|e| StoreError::Validation {message:e.to_string()})?;
    let stamp: Option<String> = if row.get::<_, i64>(5)? != 0 {
        connection.query_row("SELECT stamp FROM lww_units WHERE key=?1 AND json_extract(value,'$.kind')!='deleted'",[key.as_str()],|r|r.get(0)).optional()?
    } else { None };
    let trash_stamp_ms = stamp.map(|stamp| serde_json::from_str::<risunest_sync_wire::stamp::Stamp>(&stamp).map(|stamp| stamp.physical_ms.0.to_string())).transpose()?;
    let archived = row
        .get::<_, Option<String>>(10)?
        .map(|stored| {
            serde_json::from_str::<super::archive::ArchivedObject>(&stored).map(|archived| {
                ArchivedCharacterSummary {
                    archived_at: archived.archived_at,
                    conversation_count: archived.conversation_count,
                    message_count: archived.message_count,
                }
            })
        })
        .transpose()?;
    Ok(CharacterSummary {
        id: row.get(0)?,
        name: row.get(1)?,
        image: row.get(2)?,
        configured_index: row.get(3)?,
        recent_at: row.get(4)?,
        trashed: row.get::<_, i64>(5)? != 0,
        conversation_count: row.get(6)?,
        r#type: row.get(7)?,
        creator_notes: row.get(8)?,
        trash_time: row.get(9)?,
        trash_stamp_ms,
        archived,
    })
}

pub(super) fn query_characters(
    connection: &Connection,
    query: &CharacterQuery,
    target: &ReadTarget,
) -> StoreResult<CharacterPage> {
    let search = query
        .search
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_lowercase);
    if search.is_none() && matches!(query.order, QueryOrder::Configured) {
        return query_configured_characters(connection, query, target);
    }
    let (limit, _) = page_input(query.limit, None)?;
    let recent = matches!(query.order, QueryOrder::Recent);
    let after: (i64, i64, String) = match query.cursor.as_deref() {
        Some(cursor) if recent => serde_json::from_str(cursor).map_err(|_| StoreError::Validation {
            message: "Invalid recent character cursor".to_owned(),
        })?,
        Some(cursor) => {
            let (configured, id): (i64, String) = serde_json::from_str(cursor).map_err(|_| StoreError::Validation {
                message: "Invalid configured character cursor".to_owned(),
            })?;
            (0, configured, id)
        },
        None => (i64::MAX, i64::MIN, String::new()),
    };
    let predicate = if recent {
        "(recent_at<?3 OR (recent_at=?3 AND (configured_index,character_id)>(?4,?5)))"
    } else {
        "(configured_index,character_id)>(?4,?5)"
    };
    let order = if recent { "recent_at DESC, configured_index ASC, character_id ASC" }
        else { "configured_index ASC, character_id ASC" };
    let mut statement = connection.prepare(&format!(
        "SELECT {CHARACTER_SUMMARY_COLUMNS} FROM characters
         WHERE generation=?1 AND trashed=?2 AND {predicate} ORDER BY {order}"
    ))?;
    let mut rows = statement.query(params![target.generation, query.trash as i64,
        after.0, after.1, after.2])?;
    let mut items = Vec::new();
    let mut has_more = false;
    while let Some(row) = rows.next()? {
        if let Some(search) = &search {
            let name: String = row.get(1)?;
            if !name.to_lowercase().contains(search) { continue; }
        }
        if items.len() as i64 == limit { has_more = true; break; }
        items.push(character_summary_from_row(connection, row)?);
    }
    let next_cursor = if has_more {
        let last = items.last().expect("positive page limit");
        Some(if recent {
            serde_json::to_string(&(last.recent_at, last.configured_index, &last.id))?
        } else {
            serde_json::to_string(&(last.configured_index, &last.id))?
        })
    } else { None };
    Ok(CharacterPage { revision: target.revision, next_cursor, items })
}
fn query_configured_characters(
    connection: &Connection,
    query: &CharacterQuery,
    target: &ReadTarget,
) -> StoreResult<CharacterPage> {
    let (limit, _) = page_input(query.limit, None)?;
    let after: (i64, String) = match query.cursor.as_deref() {
        Some(cursor) => serde_json::from_str(cursor).map_err(|_| StoreError::Validation {
            message: "Invalid configured character cursor".to_owned(),
        })?,
        None => (i64::MIN, String::new()),
    };
    let mut statement = connection.prepare(&format!(
        "SELECT {CHARACTER_SUMMARY_COLUMNS} FROM characters
         WHERE generation = ?1 AND trashed = ?2
           AND (configured_index, character_id) > (?3, ?4)
         ORDER BY configured_index ASC, character_id ASC LIMIT ?5"
    ))?;
    let mut rows = statement.query(params![target.generation, query.trash as i64,
        after.0, after.1, limit.saturating_add(1)])?;
    let mut items = Vec::new();
    let mut has_more = false;
    while let Some(row) = rows.next()? {
        if items.len() as i64 == limit {
            has_more = true;
            break;
        }
        items.push(character_summary_from_row(connection, row)?);
    }
    let next_cursor = if has_more {
        let last = items.last().expect("positive page limit");
        Some(serde_json::to_string(&(last.configured_index, &last.id))?)
    } else {
        None
    };
    Ok(CharacterPage { revision: target.revision, next_cursor, items })
}

/// One summary by identity. Targeted invalidation reprojects a single changed
/// character without walking the catalog.
pub(super) fn read_character_summary(
    connection: &Connection,
    id: &str,
    target: &ReadTarget,
) -> StoreResult<Option<CharacterSummary>> {
    let mut statement = connection.prepare(&format!(
        "SELECT {CHARACTER_SUMMARY_COLUMNS} FROM characters
         WHERE generation = ?1 AND character_id = ?2"
    ))?;
    let mut rows = statement.query(params![target.generation, id])?;
    match rows.next()? {
        Some(row) => Ok(Some(character_summary_from_row(connection, row)?)),
        None => Ok(None),
    }
}

pub(super) fn read_character(
    connection: &Connection,
    id: &str,
    target: &ReadTarget,
) -> StoreResult<Option<Versioned<Value>>> {
    let archived_object: Option<Option<String>> = connection
        .query_row(
            "SELECT archived_object FROM characters
             WHERE generation = ?1 AND character_id = ?2",
            params![target.generation, id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(archived_object) = archived_object else {
        return Ok(None);
    };
    // Failing is safer than handing back the marker that stands in for the
    // archived detail.
    if archived_object.is_some() {
        return Err(super::archive::archived_error(id));
    }
    let detail = record_text(connection, &target.generation, character_owner(id))?
        .ok_or_else(|| StoreError::Store { message: "The character record is missing".to_owned() })?;
    Ok(Some(Versioned {
        revision: target.revision,
        value: serde_json::from_str(&detail)?,
    }))
}

pub(super) fn query_author_note_preset_usage(
    connection: &Connection,
    preset_id: &str,
    target: &ReadTarget,
) -> StoreResult<Vec<AuthorNotePresetUsage>> {
    let mut statement = connection.prepare(
        "SELECT c.character_id, k.name, c.conversation_id, c.name,
             json_extract(c.compact_detail, '$.note'), json_extract(c.compact_detail, '$.authorNotePreset.fingerprint')
         FROM conversations c JOIN characters k
             ON k.generation = c.generation AND k.character_id = c.character_id
         WHERE c.generation = ?1 AND json_extract(c.compact_detail, '$.authorNotePreset.id') = ?2
         ORDER BY k.configured_index, c.configured_index",
    )?;
    let mut rows = statement.query(params![target.generation, preset_id])?;
    let mut items = Vec::new();
    while let Some(row) = rows.next()? {
        let note: Option<String> = row.get(4).ok().flatten();
        let fingerprint: Option<String> = row.get(5).ok().flatten();
        if fingerprint.as_deref() != Some(&super::author_note::fingerprint(note.as_deref().unwrap_or(""))) {
            continue;
        }
        items.push(AuthorNotePresetUsage {
            character_id: row.get(0)?,
            character_name: row.get(1)?,
            conversation_id: row.get(2)?,
            conversation_name: row.get(3)?,
        });
    }
    Ok(items)
}

pub(super) fn query_conversations(
    connection: &Connection,
    query: &ConversationQuery,
    target: &ReadTarget,
) -> StoreResult<ConversationPage> {
    let (limit, offset) = page_input(query.limit, query.cursor.as_deref())?;
    let order = order_sql(query.order);
    let mut statement = connection.prepare(&format!(
        "SELECT conversation_id, character_id, name, configured_index, recent_at, message_count,
             CASE WHEN json_type(compact_detail, '$.folderId') = 'text'
                 THEN json_extract(compact_detail, '$.folderId') END,
             CASE WHEN json_type(compact_detail, '$.bindedPersona') = 'text'
                 THEN json_extract(compact_detail, '$.bindedPersona') END,
             CASE WHEN json_type(compact_detail, '$.fmIndex') = 'integer'
                       AND typeof(json_extract(compact_detail, '$.fmIndex')) = 'integer'
                 THEN json_extract(compact_detail, '$.fmIndex') END
         FROM conversations WHERE generation = ?1 AND character_id = ?2
         ORDER BY {order} LIMIT ?3 OFFSET ?4"
    ))?;
    let mut rows = statement.query(params![
        target.generation,
        query.character_id,
        limit + 1,
        offset
    ])?;
    let mut items = Vec::new();
    while let Some(row) = rows.next()? {
        items.push(ConversationSummary {
            id: row.get(0)?,
            character_id: row.get(1)?,
            name: row.get(2)?,
            folder_id: row.get(6)?,
            binded_persona: row.get(7)?,
            configured_index: row.get(3)?,
            recent_at: row.get(4)?,
            message_count: row.get(5)?,
            fm_index: row.get(8)?,
        });
    }
    let has_more = items.len() as i64 > limit;
    if has_more {
        items.pop();
    }
    Ok(ConversationPage {
        revision: target.revision,
        next_cursor: has_more.then(|| (offset + items.len() as i64).to_string()),
        items,
    })
}

pub(super) fn read_conversation(
    connection: &Connection,
    character_id: &str,
    conversation_id: &str,
    target: &ReadTarget,
) -> StoreResult<Option<Versioned<Value>>> {
    let detail = record_text(connection, &target.generation, conversation_owner(character_id, conversation_id))?;
    let Some(detail) = detail else {
        return Ok(None);
    };
    Ok(Some(Versioned {
        revision: target.revision,
        value: conversation_value(
            connection,
            &target.generation,
            character_id,
            conversation_id,
            detail,
        )?,
    }))
}

pub(super) fn read_stored_conversation(
    connection: &Connection,
    character_id: &str,
    conversation_id: &str,
    target: &ReadTarget,
) -> StoreResult<Option<Versioned<StoredConversation>>> {
    let detail = record_text(connection, &target.generation, conversation_owner(character_id, conversation_id))?;
    let Some(detail) = detail else {
        return Ok(None);
    };
    let detail = into_object(
        serde_json::from_str(&detail)?,
        "Conversation detail must be an object",
    )?;
    let messages = read_message_rows(
        connection,
        &target.generation,
        character_id,
        conversation_id,
        0,
        i64::MAX,
        stored_message,
    )?;
    Ok(Some(Versioned {
        revision: target.revision,
        value: StoredConversation { detail, messages },
    }))
}

/// Reads the fields and variable keys needed to rebase a pending save on one pinned revision.
pub(super) fn read_conversation_selection(
    connection: &Connection,
    character_id: &str,
    conversation_id: &str,
    target: &ReadTarget,
    fields: &[String],
    keys: &[String],
) -> StoreResult<Option<super::ConversationSelection>> {
    use record_fields::{FieldValue, MAP_FIELD};
    one_snapshot(connection, || {
        let generation = &target.generation;
        let Some(total_messages) = connection.query_row(
            "SELECT message_count FROM conversations WHERE generation = ?1 AND character_id = ?2 AND conversation_id = ?3",
            params![generation, character_id, conversation_id],
            |row| row.get::<_, i64>(0),
        ).optional()? else { return Ok(None); };
        if !(0..=JAVASCRIPT_MAX_SAFE_INTEGER).contains(&total_messages) {
            return Err(StoreError::Validation {
                message: "conversation message count must be a nonnegative safe integer".to_owned(),
            });
        }
        let owner = conversation_owner(character_id, conversation_id);
        let mut result = super::ConversationSelection {
            revision: target.revision,
            total_messages,
            fields: Map::new(),
            scriptstate: Map::new(),
            scriptstate_is_map: false,
            scriptstate_present: false,
        };
        let whole_map = fields.iter().any(|name| name == MAP_FIELD);
        let mut names: Vec<_> = fields.iter().map(String::as_str).collect();
        if !whole_map {
            names.push(MAP_FIELD);
        }
        let values = record_fields::read_fields(connection, generation, owner, &names)?;
        for (name, value) in names.into_iter().zip(values) {
            let value: Value = match value {
                FieldValue::Absent => continue,
                FieldValue::Json(bytes) => serde_json::from_slice(&bytes)?,
                FieldValue::Map { id, .. } if !whole_map => {
                    result.scriptstate_present = true;
                    result.scriptstate_is_map = true;
                    let names: Vec<_> = keys.iter().map(String::as_str).collect();
                    let entries = record_fields::read_entries(connection, generation, id, &names)?;
                    for (key, entry) in keys.iter().zip(entries) {
                        if let Some(bytes) = entry {
                            result.scriptstate.insert(key.clone(), serde_json::from_slice(&bytes)?);
                        }
                    }
                    continue;
                }
                FieldValue::Map { .. } => {
                    let mut bytes = Vec::new();
                    record_fields::stream_field(connection, generation, owner, name, &mut bytes)?;
                    serde_json::from_slice(&bytes)?
                }
            };
            if name == MAP_FIELD {
                result.scriptstate_present = true;
                result.scriptstate_is_map = value.is_object();
                for key in keys {
                    if let Some(value) = value.get(key) {
                        result.scriptstate.insert(key.clone(), value.clone());
                    }
                }
                if !whole_map {
                    continue;
                }
            }
            result.fields.insert(name.to_owned(), value);
        }
        Ok(Some(result))
    })
}

pub(super) fn read_conversation_metadata(
    connection: &Connection,
    character_id: &str,
    conversation_id: &str,
    target: &ReadTarget,
) -> StoreResult<Option<Versioned<super::PersistentConversationMetadata>>> {
    let total_messages: Option<i64> = connection
        .query_row(
            "SELECT message_count FROM conversations WHERE generation = ?1 AND character_id = ?2 AND conversation_id = ?3",
            params![target.generation, character_id, conversation_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(total_messages) = total_messages else {
        return Ok(None);
    };
    let detail = record_text(connection, &target.generation, conversation_owner(character_id, conversation_id))?
        .ok_or_else(|| StoreError::Store { message: "The conversation record is missing".to_owned() })?;
    if !(0..=JAVASCRIPT_MAX_SAFE_INTEGER).contains(&total_messages) {
        return Err(StoreError::Validation {
            message: "conversation message count must be a nonnegative safe integer".to_owned(),
        });
    }
    let mut conversation = into_object(
        serde_json::from_str(&detail)?,
        "Conversation detail must be an object",
    )?;
    conversation.remove("message");
    Ok(Some(Versioned {
        revision: target.revision,
        value: super::PersistentConversationMetadata {
            character_id: character_id.to_owned(),
            conversation_id: conversation_id.to_owned(),
            conversation: Value::Object(conversation),
            total_messages,
        },
    }))
}

pub(super) fn read_conversation_window(
    connection: &Connection,
    query: &ConversationWindowQuery,
    target: &ReadTarget,
) -> StoreResult<Option<Versioned<ConversationWindow>>> {
    read_conversation_window_with(connection, query, target, parsed_message)
}

pub(super) fn read_stored_conversation_window(
    connection: &Connection,
    query: &ConversationWindowQuery,
    target: &ReadTarget,
) -> StoreResult<Option<Versioned<ConversationWindow<StoredJson>>>> {
    read_conversation_window_with(connection, query, target, stored_message)
}

fn read_conversation_window_with<M>(
    connection: &Connection,
    query: &ConversationWindowQuery,
    target: &ReadTarget,
    decode: fn(String) -> StoreResult<M>,
) -> StoreResult<Option<Versioned<ConversationWindow<M>>>> {
    if query.anchor_occurrence.is_some() && query.anchor_message_id.is_none() {
        return Err(StoreError::Validation {
            message: "conversation anchor occurrence requires anchorMessageId".to_owned(),
        });
    }
    let absolute_range = match query.start_index {
        None => None,
        Some(start_index) => {
            if !(0..=JAVASCRIPT_MAX_SAFE_INTEGER).contains(&start_index) {
                return Err(StoreError::Validation {
                    message: "conversation range startIndex must be a nonnegative safe integer"
                        .to_owned(),
                });
            }
            let Some(limit) = query.limit else {
                return Err(StoreError::Validation {
                    message: "conversation range limit must be a positive safe integer".to_owned(),
                });
            };
            if !(1..=CONVERSATION_RANGE_MAX_LIMIT).contains(&limit) {
                return Err(StoreError::Validation {
                    message: format!(
                        "conversation range limit must be between 1 and {CONVERSATION_RANGE_MAX_LIMIT}"
                    ),
                });
            }
            if query.anchor_message_id.is_some()
                || query.anchor_occurrence.is_some()
                || query.before.is_some()
                || query.after.is_some()
            {
                return Err(StoreError::Validation {
                    message: "conversation absolute range cannot include anchor options".to_owned(),
                });
            }
            Some((start_index, limit))
        }
    };
    let total: Option<i64> = connection
        .query_row(
            "SELECT message_count FROM conversations WHERE generation = ?1 AND character_id = ?2 AND conversation_id = ?3",
            params![target.generation, query.character_id, query.conversation_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(total_messages) = total else {
        return Ok(None);
    };

    let (start_index, end_index) = match absolute_range {
        Some((start_index, limit)) => {
            let start_index = start_index.min(total_messages);
            (start_index, (start_index + limit).min(total_messages))
        }
        None => match query.anchor_message_id.as_deref() {
            Some(anchor_id) => {
                let anchor: Option<i64> = match query
                    .anchor_occurrence
                    .as_ref()
                    .unwrap_or(&AnchorOccurrence::First)
                {
                    AnchorOccurrence::First => connection.query_row(
                        "SELECT message_index FROM messages
                         WHERE generation = ?1 AND character_id = ?2 AND conversation_id = ?3 AND message_id = ?4
                         ORDER BY message_index ASC LIMIT 1",
                        params![target.generation, query.character_id, query.conversation_id, anchor_id],
                        |row| row.get(0),
                    ).optional()?,
                    AnchorOccurrence::Last => connection.query_row(
                        "SELECT message_index FROM messages
                         WHERE generation = ?1 AND character_id = ?2 AND conversation_id = ?3 AND message_id = ?4
                         ORDER BY message_index DESC LIMIT 1",
                        params![target.generation, query.character_id, query.conversation_id, anchor_id],
                        |row| row.get(0),
                    ).optional()?,
                };
                let Some(anchor) = anchor else {
                    return Ok(None);
                };
                let before = validated_window_span(query.before, 0, "before")?;
                let after = validated_window_span(query.after, 0, "after")?;
                (
                    (anchor - before).max(0),
                    (anchor + after + 1).min(total_messages),
                )
            }
            None => {
                let limit = validated_window_span(query.limit, 128, "limit")?;
                ((total_messages - limit).max(0), total_messages)
            }
        },
    };
    let messages = read_message_rows(
        connection,
        &target.generation,
        &query.character_id,
        &query.conversation_id,
        start_index,
        end_index,
        decode,
    )?;
    Ok(Some(Versioned {
        revision: target.revision,
        value: ConversationWindow {
            character_id: query.character_id.clone(),
            conversation_id: query.conversation_id.clone(),
            messages,
            start_index,
            end_index,
            total_messages,
            has_more_before: start_index > 0,
            has_more_after: end_index < total_messages,
        },
    }))
}

pub(super) fn read_conversation_message_metadata_window(
    connection: &Connection,
    query: &ConversationWindowQuery,
    target: &ReadTarget,
) -> StoreResult<Option<Versioned<ConversationMessageMetadataWindow>>> {
    let Some(start_index) = query.start_index else {
        return Err(StoreError::Validation {
            message: "conversation metadata range requires startIndex".to_owned(),
        });
    };
    if !(0..=JAVASCRIPT_MAX_SAFE_INTEGER).contains(&start_index) {
        return Err(StoreError::Validation {
            message: "conversation metadata range startIndex must be a nonnegative safe integer"
                .to_owned(),
        });
    }
    let Some(limit) = query.limit else {
        return Err(StoreError::Validation {
            message: "conversation metadata range requires limit".to_owned(),
        });
    };
    if !(1..=CONVERSATION_RANGE_MAX_LIMIT).contains(&limit)
        || query.anchor_message_id.is_some()
        || query.anchor_occurrence.is_some()
        || query.before.is_some()
        || query.after.is_some()
    {
        return Err(StoreError::Validation {
            message: "conversation metadata range is invalid".to_owned(),
        });
    }
    let total_messages: Option<i64> = connection
        .query_row(
            "SELECT message_count FROM conversations WHERE generation = ?1 AND character_id = ?2 AND conversation_id = ?3",
            params![target.generation, query.character_id, query.conversation_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(total_messages) = total_messages else {
        return Ok(None);
    };
    let start_index = start_index.min(total_messages);
    let end_index = (start_index + limit).min(total_messages);
    // Scanning bodies for parser markers is most of this read's cost.
    let parser_inert = if query.skip_parser_work == Some(true) {
        "0"
    } else {
        "COALESCE(json_type(value, '$.data') = 'text'
                AND instr(json_extract(value, '$.data'), '{{') = 0
                AND instr(json_extract(value, '$.data'), '}}') = 0
                AND instr(json_extract(value, '$.data'), '<Thoughts>') = 0
                AND instr(json_extract(value, '$.data'), '</Thoughts>') = 0, 0)"
    };
    let mut statement = connection.prepare(&format!(
        "SELECT message_id, json_extract(value, '$.role'), value -> '$.disabled', {parser_inert}
         FROM messages
         WHERE generation = ?1 AND character_id = ?2 AND conversation_id = ?3
           AND message_index >= ?4 AND message_index < ?5
         ORDER BY message_index ASC",
    ))?;
    let rows = statement.query_map(
        params![
            target.generation,
            query.character_id,
            query.conversation_id,
            start_index,
            end_index
        ],
        |row| {
            let disabled_json: Option<String> = row.get(2)?;
            Ok((
                row.get::<_, Option<String>>(0)?,
                row.get::<_, Option<String>>(1)?,
                disabled_json,
                row.get::<_, bool>(3)?,
            ))
        },
    )?;
    let mut messages = Vec::with_capacity((end_index - start_index) as usize);
    for row in rows {
        let (chat_id, role, disabled_json, parser_inert) = row?;
        let disabled = disabled_json
            .filter(|value| value != "null")
            .map(|value| serde_json::from_str(&value))
            .transpose()?;
        messages.push(ConversationMessageMetadata {
            chat_id,
            role,
            disabled,
            parser_inert,
        });
    }
    if messages.len() != (end_index - start_index) as usize {
        return Err(StoreError::Store {
            message: "Conversation metadata range is incomplete".to_owned(),
        });
    }
    Ok(Some(Versioned {
        revision: target.revision,
        value: ConversationMessageMetadataWindow {
            character_id: query.character_id.clone(),
            conversation_id: query.conversation_id.clone(),
            messages,
            start_index,
            end_index,
            total_messages,
            has_more_before: start_index > 0,
            has_more_after: end_index < total_messages,
        },
    }))
}

// The anchor and anchorless window paths accept untrusted JSON, so their
// spans get the same safe-integer bound as the absolute-range path to keep
// the index arithmetic overflow-free.
fn validated_window_span(value: Option<i64>, default: i64, name: &str) -> StoreResult<i64> {
    let value = value.unwrap_or(default);
    if !(0..=JAVASCRIPT_MAX_SAFE_INTEGER).contains(&value) {
        return Err(StoreError::Validation {
            message: format!("conversation window {name} must be a nonnegative safe integer"),
        });
    }
    Ok(value)
}

pub(super) fn materialize(connection: &Connection, revision: Option<i64>) -> StoreResult<Value> {
    materialize_with_target(connection, revision).map(|(value, _)| value)
}

pub(super) fn materialize_with_target(
    connection: &Connection,
    revision: Option<i64>,
) -> StoreResult<(Value, ReadTarget)> {
    let transaction = connection.unchecked_transaction()?;
    let actual = current_revision(&transaction)?;
    let expected = revision.unwrap_or(actual);
    if expected != actual {
        return Err(StoreError::RevisionConflict { expected, actual });
    }
    let generation = active_generation(&transaction)?;
    let value = materialize_generation(&transaction, &generation, Content::Library)?
        .ok_or(StoreError::RevisionConflict { expected, actual })?;
    transaction.commit()?;
    Ok((
        value,
        ReadTarget {
            revision: actual,
            generation,
        },
    ))
}

/// The current root fields and presets with the number of characters, for the
/// binding check. Character details and plugin storage values are left out.
pub(super) fn binding_library(connection: &Connection) -> StoreResult<(Value, u64, ReadTarget)> {
    let transaction = connection.unchecked_transaction()?;
    let revision = current_revision(&transaction)?;
    let generation = active_generation(&transaction)?;
    let value = materialize_generation(&transaction, &generation, Content::Binding)?
        .ok_or(StoreError::RevisionConflict { expected: revision, actual: revision })?;
    let characters: i64 = transaction.query_row(
        "SELECT COUNT(*) FROM characters WHERE generation = ?1 AND archived_object IS NULL",
        [&generation],
        |row| row.get(0),
    )?;
    transaction.commit()?;
    Ok((value, characters as u64, ReadTarget { revision, generation }))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Content {
    Library,
    /// Root fields and presets, with an empty character list.
    Binding,
}

pub(super) fn materialize_target(
    connection: &Connection,
    target: &ReadTarget,
) -> StoreResult<Value> {
    let value = materialize_generation(connection, &target.generation, Content::Library)?.ok_or_else(|| {
        StoreError::Store {
            message: "Persistent lease generation is missing its root".to_owned(),
        }
    })?;
    Ok(value)
}

pub(super) fn materialize_staging(connection: &Connection, staging_id: &str) -> StoreResult<Value> {
    let transaction = connection.unchecked_transaction()?;
    super::commit::require_staging(&transaction, staging_id)?;
    let value = materialize_generation(&transaction, staging_id, Content::Library)?.ok_or_else(|| {
        StoreError::Validation {
            message: "Staging generation does not exist".to_owned(),
        }
    })?;
    transaction.commit()?;
    Ok(value)
}

fn materialize_generation(
    connection: &Connection,
    generation: &str,
    content: Content,
) -> StoreResult<Option<Value>> {
    let Some(root) = root_text(connection, generation)? else {
        return Ok(None);
    };
    let mut database = into_object(
        serde_json::from_str(&root)?,
        "Persistent root must be an object",
    )?;
    database.shift_remove("account");
    if content == Content::Binding {
        database.insert("characters".to_owned(), Value::Array(Vec::new()));
        database.insert("botPresets".to_owned(), Value::Array(bot_presets(connection, generation)?));
        return Ok(Some(Value::Object(database)));
    }
    let character_ids = {
        let mut statement = connection.prepare(
            "SELECT character_id FROM characters
             WHERE generation = ?1 AND archived_object IS NULL
             ORDER BY configured_index ASC",
        )?;
        let rows = statement.query_map([&generation], |row| row.get::<_, String>(0))?;
        rows.collect::<Result<Vec<_>, _>>()?
    };
    let mut characters = Vec::new();
    for character_id in character_ids {
        let detail = record_body(connection, generation, character_owner(&character_id))?;
        let mut character = into_object(
            serde_json::from_str(&detail)?,
            "Character detail must be an object",
        )?;
        let conversation_ids = {
            let mut statement = connection.prepare(
                "SELECT conversation_id FROM conversations
                 WHERE generation = ?1 AND character_id = ?2 ORDER BY configured_index ASC",
            )?;
            let rows = statement.query_map(params![generation, character_id], |row| row.get::<_, String>(0))?;
            rows.collect::<Result<Vec<_>, _>>()?
        };
        let mut chats = Vec::new();
        for conversation_id in conversation_ids {
            let detail = record_body(connection, generation, conversation_owner(&character_id, &conversation_id))?;
            chats.push(conversation_value(
                connection,
                generation,
                &character_id,
                &conversation_id,
                detail,
            )?);
        }
        character.insert("chats".to_owned(), Value::Array(chats));
        characters.push(Value::Object(character));
    }
    database.insert("characters".to_owned(), Value::Array(characters));
    database.insert("botPresets".to_owned(), Value::Array(bot_presets(connection, generation)?));
    let plugin_storage = super::export::materialized_plugin_storage(connection, &generation)?;
    database.insert(
        "pluginCustomStorage".to_owned(),
        Value::Object(plugin_storage),
    );
    Ok(Some(Value::Object(database)))
}

fn bot_presets(connection: &Connection, generation: &str) -> StoreResult<Vec<Value>> {
    let mut statement = connection.prepare(
        "SELECT preset_id FROM bot_presets WHERE generation = ?1 ORDER BY configured_index ASC",
    )?;
    let ids = statement
        .query_map([generation], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    ids.iter()
        .map(|id| Ok(serde_json::from_str(&record_body(connection, generation, preset_owner(id))?)?))
        .collect()
}

/// The logical body of a record whose parent row exists.
pub(super) fn record_body(connection: &Connection, generation: &str, owner: RecordOwner<'_>) -> StoreResult<String> {
    let mut text = Vec::new();
    one_snapshot(connection, || record_fields::stream_record(connection, generation, owner, &mut text))?;
    String::from_utf8(text).map_err(|_| stored_text_error())
}

fn page_input(limit: i64, cursor: Option<&str>) -> StoreResult<(i64, i64)> {
    if limit <= 0 {
        return Err(StoreError::Validation {
            message: "Query limit must be a positive number".to_owned(),
        });
    }
    Ok((limit, cursor.and_then(parse_cursor).unwrap_or(0)))
}

fn parse_cursor(value: &str) -> Option<i64> {
    let value = value.trim_start();
    let value = value.strip_prefix('+').unwrap_or(value);
    let digits: String = value
        .chars()
        .take_while(|character| character.is_ascii_digit())
        .collect();
    digits.parse().ok()
}

fn order_sql(order: QueryOrder) -> &'static str {
    match order {
        QueryOrder::Configured => "configured_index ASC",
        QueryOrder::Recent => "recent_at DESC, configured_index ASC",
    }
}

fn parsed_message(row: String) -> StoreResult<Value> {
    Ok(serde_json::from_str(&row)?)
}

/// Validates the stored text without building a value; the renderer parses it once.
fn stored_message(row: String) -> StoreResult<StoredJson> {
    Ok(RawValue::from_string(row)?)
}

fn read_message_rows<M>(
    connection: &Connection,
    generation: &str,
    character_id: &str,
    conversation_id: &str,
    start: i64,
    end: i64,
    decode: fn(String) -> StoreResult<M>,
) -> StoreResult<Vec<M>> {
    let mut statement = connection.prepare("SELECT value FROM messages WHERE generation = ?1 AND character_id = ?2 AND conversation_id = ?3 AND message_index >= ?4 AND message_index < ?5 ORDER BY message_index ASC")?;
    let rows = statement.query_map(
        params![generation, character_id, conversation_id, start, end],
        |row| row.get::<_, String>(0),
    )?;
    rows.map(|row| decode(row?)).collect()
}

fn conversation_value(
    connection: &Connection,
    generation: &str,
    character_id: &str,
    conversation_id: &str,
    detail: String,
) -> StoreResult<Value> {
    let mut value = into_object(
        serde_json::from_str(&detail)?,
        "Conversation detail must be an object",
    )?;
    value.insert(
        "message".to_owned(),
        Value::Array(read_message_rows(
            connection,
            generation,
            character_id,
            conversation_id,
            0,
            i64::MAX,
            parsed_message,
        )?),
    );
    Ok(Value::Object(value))
}

fn into_object(value: Value, message: &str) -> StoreResult<Map<String, Value>> {
    match value {
        Value::Object(object) => Ok(object),
        _ => Err(StoreError::Store {
            message: message.to_owned(),
        }),
    }
}
