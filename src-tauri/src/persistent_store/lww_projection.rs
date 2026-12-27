use super::classification::*;
use super::*;
use serde_json::{json, Map};
use super::super::stored_json::{self, Depth, Document, Object, Raw};
use super::super::query::{self, character_owner, conversation_owner, preset_owner};
use super::super::record_fields::{self, RecordFamily, RecordOwner};
use super::super::stale_owner_heads::AffectedOwners;
use super::super::value_parts;
use super::super::root_store::{self, MemberEdit, RootFieldKind, RootFieldValue};
use std::collections::HashSet;
use device_store::plugin_values::{self, structure, text_value as plugin_text};

const PERSONA_FIELDS: &[&str] = &[
    "personaPrompt",
    "name",
    "icon",
    "largePortrait",
    "note",
    "embeddedModule",
];
const PROTECTED_FIELDS: &[&str] = &[
    "seperateModelsForAxModels",
    "seperateModels",
    "fallbackModels",
    "fallbackWhenBlankResponse",
    "seperateParameters",
];
pub(in crate::persistent_store) fn is_device(key: &UnitKey) -> bool {
    matches!(key.components()[0].as_str(), "hypa" | "plugin-local")
}
pub(in crate::persistent_store) fn plugin_participates(db: &Connection) -> StoreResult<bool> {
    Ok(db.query_row(
        "SELECT participating FROM device_sections WHERE section='local-plugins'",
        [],
        |r| r.get(0),
    )?)
}
pub(super) fn known(key: &UnitKey) -> bool {
    let p = key.components();
    match p[0].as_str() {
        "root" => ROOT_FIELDS.contains(&p[1].as_str()),
        "character" => {
            (CHARACTER_FIELDS.contains(&p[2].as_str()) || p[2] == "statics")
                && p[2] != "chatFolders"
        }
        "conversation" => CONVERSATION_FIELDS.contains(&p[3].as_str()),
        "preset" => PRESET_FIELDS.contains(&p[2].as_str()) && p[2] != "openAIKey",
        "persona" => PERSONA_FIELDS.contains(&p[2].as_str()),
        "appearance-preset" => APPEARANCE_PRESET_FIELDS.contains(&p[2].as_str()),
        "preset-protected" => PROTECTED_FIELDS.contains(&p[1].as_str()),
        "exists" => matches!(
            p[1].as_str(),
            "character"
                | "conversation"
                | "preset"
                | "persona"
                | "appearance-preset"
                | "modules"
                | "loadouts"
                | "customModels"
        ),
        "record" => matches!(
            p[1].as_str(),
            "modules" | "plugins" | "loadouts" | "customModels"
        ),
        "order" => matches!(
            p[1].as_str(),
            "characters"
                | "conversations"
                | "presets"
                | "personas"
                | "appearancePresets"
                | "modules"
                | "plugins"
                | "loadouts"
                | "customModels"
                | "plugin-storage"
        ),
        "toggle" | "variable" | "plugin" | "asset" | "inlay" | "hypa"
        | "plugin-local" | "messages" | "archive" => true,
        _ => false,
    }
}
#[cfg(test)]
fn text_value(
    db: &Connection,
    sql: &str,
    parameters: impl rusqlite::Params,
) -> StoreResult<Option<Value>> {
    let raw: Option<String> = db.query_row(sql, parameters, |r| r.get(0)).optional()?;
    raw.map(|raw| serde_json::from_str(&raw).map_err(Into::into))
        .transpose()
}
fn record_value(db: &Connection, generation: &str, owner: RecordOwner<'_>) -> StoreResult<Option<Value>> {
    query::record_text(db, generation, owner)?
        .map(|text| serde_json::from_str(&text).map_err(Into::into))
        .transpose()
}
fn add(
    db: &Connection,
    out: &mut BTreeMap<UnitKey, UnitValue>,
    parts: &[&str],
    value: &Value,
) -> StoreResult<()> {
    let key = unit_key(parts)?;
    let unit = if value_parts::is_scriptstate(&key) {
        scriptstate_unit_value(db, value)?
    } else {
        unit_value(db, value)?
    };
    out.insert(key, unit);
    Ok(())
}
#[cfg(test)]
fn fields(
    db: &Connection,
    out: &mut BTreeMap<UnitKey, UnitValue>,
    prefix: &[&str],
    record: &Value,
    names: &[&str],
) -> StoreResult<()> {
    for field in names {
        if let Some(value) = record.get(*field) {
            let mut p = prefix.to_vec();
            p.push(field);
            add(db, out, &p, value)?;
        }
    }
    Ok(())
}
fn capture_root(
    db: &Connection,
    generation: &str,
    out: &mut BTreeMap<UnitKey, UnitValue>,
) -> StoreResult<()> {
    capture_root_fields(db, generation, None, out)
}
/// `add` of a stored value, encoded from its text.
fn add_stored(
    db: &Connection,
    out: &mut BTreeMap<UnitKey, UnitValue>,
    parts: &[&str],
    write: impl FnOnce(&mut dyn std::io::Write) -> StoreResult<()>,
) -> StoreResult<()> {
    let key = unit_key(parts)?;
    out.insert(key, value_parts::encode_bytes(db, &[], write)?);
    Ok(())
}
fn add_order(
    db: &Connection,
    out: &mut BTreeMap<UnitKey, UnitValue>,
    parts: &[&str],
    ids: &[String],
) -> StoreResult<()> {
    add_stored(db, out, parts, |out| Ok(serde_json::to_writer(out, ids)?))
}
fn stored_fields(
    db: &Connection,
    out: &mut BTreeMap<UnitKey, UnitValue>,
    prefix: &[&str],
    record: Option<&Object<'_>>,
    names: &[&str],
) -> StoreResult<()> {
    for field in names {
        if let Some(value) = record.and_then(|record| record.get(field)) {
            let mut p = prefix.to_vec();
            p.push(field);
            add_stored(db, out, &p, |out| value.write_canonical(out))?;
        }
    }
    Ok(())
}
fn stored_str(value: Option<Raw<'_>>) -> StoreResult<Option<Cow<'_, str>>> {
    Ok(value.map(Raw::as_str).transpose()?.flatten())
}
fn stored_elements(value: Option<Raw<'_>>) -> StoreResult<Vec<Raw<'_>>> {
    Ok(value.map(Raw::elements).transpose()?.flatten().unwrap_or_default())
}
/// The root collections that units hold, by the field that names a record.
const ROOT_RECORDS: [(&str, &str); 6] = [
    ("modules", "id"),
    ("plugins", "name"),
    ("loadouts", "id"),
    ("customModels", "id"),
    ("personas", "id"),
    ("appearancePresets", "id"),
];
/// A root field as a capture reads it.
enum RootRead<'a> {
    /// The field's value in an exceptional root's text.
    Raw(Raw<'a>),
    /// The stored text of a field kept as one value.
    Text(Vec<u8>),
    /// The member names of a map or collection, whose bodies are read one at a time.
    Members(Vec<String>),
}
/// The fields of one stored root, read one at a time.
struct RootFields<'a> {
    db: &'a Connection,
    generation: &'a str,
    /// The members of an exceptional root, parsed once.
    object: Option<Object<'a>>,
    /// The stored field names, when every field is read.
    present: Option<HashSet<String>>,
}
impl<'a> RootFields<'a> {
    fn read(&self, field: &str) -> StoreResult<Option<RootRead<'a>>> {
        if let Some(object) = &self.object {
            return Ok(object.get(field).map(RootRead::Raw));
        }
        if self.present.as_ref().is_some_and(|present| !present.contains(field)) {
            return Ok(None);
        }
        Ok(match root_store::read_field(self.db, self.generation, field)? {
            RootFieldValue::Absent => None,
            RootFieldValue::Json(text) => Some(RootRead::Text(text)),
            RootFieldValue::Members { order, .. } => Some(RootRead::Members(order)),
        })
    }
    /// Runs `read` on a field's value as one text; a map or collection is rebuilt from its
    /// members.
    fn with_value<T>(&self, field: &str, value: &RootRead<'_>, read: impl FnOnce(Raw<'_>) -> StoreResult<T>) -> StoreResult<T> {
        match value {
            RootRead::Raw(raw) => read(*raw),
            RootRead::Text(text) => with_raw(text, read),
            RootRead::Members(_) => {
                let value = root_field(self.db, self.generation, field)?.ok_or_else(|| error("invalid-root"))?;
                with_raw(&serde_json::to_vec(&value)?, read)
            }
        }
    }
    /// Visits the records of a collection one at a time.
    fn visit_records(&self, field: &str, value: &RootRead<'_>, mut visit: impl FnMut(Raw<'_>) -> StoreResult<()>) -> StoreResult<()> {
        match value {
            RootRead::Members(names) => {
                for name in names {
                    with_raw(&member_body(self.db, self.generation, field, name)?, &mut visit)?;
                }
                Ok(())
            }
            value => self.with_value(field, value, |raw| stored_elements(Some(raw))?.into_iter().try_for_each(visit)),
        }
    }
    /// Visits the entries of a map one at a time.
    fn visit_entries(&self, field: &str, value: &RootRead<'_>, mut visit: impl FnMut(&str, Raw<'_>) -> StoreResult<()>) -> StoreResult<()> {
        match value {
            RootRead::Members(names) => {
                for name in names {
                    with_raw(&member_body(self.db, self.generation, field, name)?, |raw| visit(name, raw))?;
                }
                Ok(())
            }
            value => self.with_value(field, value, |raw| {
                for (name, member) in raw.object()?.iter().flat_map(Object::members) {
                    visit(name, member)?;
                }
                Ok(())
            }),
        }
    }
}
/// Runs `read` on a stored value text.
fn with_raw<T>(text: &[u8], read: impl FnOnce(Raw<'_>) -> StoreResult<T>) -> StoreResult<T> {
    let text = std::str::from_utf8(text).map_err(|_| error("invalid-root"))?;
    let document = Document::parse(text, Depth::Limited)?;
    read(document.value())
}
/// The stored body of one member of a root map or collection.
fn member_body(db: &Connection, generation: &str, field: &str, name: &str) -> StoreResult<Vec<u8>> {
    root_store::read_members(db, generation, field, &[name])?.pop().flatten().ok_or_else(|| error("invalid-root"))
}
/// Captures one record of a root collection and returns its identity.
fn capture_root_record(
    db: &Connection,
    out: &mut BTreeMap<UnitKey, UnitValue>,
    collection: &str,
    record: Raw<'_>,
) -> StoreResult<String> {
    let (id_field, required, invalid) = match collection {
        "personas" => ("id", "persona-identity-required", "persona-identity-invalid"),
        "appearancePresets" => (
            "id",
            "appearance-preset-identity-required",
            "appearance-preset-identity-invalid",
        ),
        "plugins" => ("name", "record-identity-required", "record-identity-invalid"),
        _ => ("id", "record-identity-required", "record-identity-invalid"),
    };
    let record = record.object()?.ok_or_else(|| error(required))?;
    let id = stored_str(record.get(id_field))?.ok_or_else(|| error(required))?;
    if id.is_empty() {
        return Err(error(invalid));
    }
    if collection == "personas" {
        add(db, out, &["exists", "persona", &id], &json!(true))?;
        stored_fields(db, out, &["persona", &id], Some(&record), PERSONA_FIELDS)?;
    } else if collection == "appearancePresets" {
        add(db, out, &["exists", "appearance-preset", &id], &json!(true))?;
        stored_fields(
            db,
            out,
            &["appearance-preset", &id],
            Some(&record),
            APPEARANCE_PRESET_FIELDS,
        )?;
    } else {
        if collection != "plugins" {
            add(db, out, &["exists", collection, &id], &json!(true))?;
        }
        out.insert(unit_key(&["record", collection, &id])?, record_unit(db, &record)?);
    }
    Ok(id.into_owned())
}
fn record_unit(db: &Connection, record: &Object<'_>) -> StoreResult<UnitValue> {
    let members = record.members().filter(|(name, _)| *name != "configured_index");
    value_parts::encode_bytes(db, &[], |out| stored_json::write_canonical_object(members, out))
}
/// Captures the root's units one field at a time, and a map's or collection's members one at
/// a time, so no record is held as a value and records are not held together.
fn capture_root_fields(
    db: &Connection,
    generation: &str,
    selected: Option<&BTreeSet<String>>,
    out: &mut BTreeMap<UnitKey, UnitValue>,
) -> StoreResult<()> {
    let includes = |field: &str| selected.is_none_or(|fields| fields.contains(field));
    let Some(header) = root_store::read_header(db, generation)? else {
        return Ok(());
    };
    // An exceptional root is one text, parsed once.
    let text = if header.exceptional { query::root_text(db, generation)? } else { None };
    let document = text.as_deref().map(|text| Document::parse(text, Depth::Limited)).transpose()?;
    let object = match &document {
        Some(document) => match document.value().object()? {
            Some(object) => Some(object),
            None => return Ok(()),
        },
        None => None,
    };
    // A whole capture asks once which fields are stored instead of once per unit field.
    let present = match (&object, selected) {
        (None, None) => Some(root_store::read_fields(db, generation)?.into_iter().map(|field| field.name).collect()),
        _ => None,
    };
    let fields = RootFields { db, generation, object, present };
    for field in ROOT_FIELDS.iter().copied().filter(|field| includes(field)) {
        if let Some(value) = fields.read(field)? {
            fields.with_value(field, &value, |value| add_stored(db, out, &["root", field], |out| value.write_canonical(out)))?;
        }
    }
    for (collection, _) in ROOT_RECORDS.into_iter().filter(|(collection, _)| includes(collection)) {
        let Some(value) = fields.read(collection)? else { continue };
        let mut order = Vec::new();
        let mut seen = HashSet::new();
        fields.visit_records(collection, &value, |record| {
            let id = capture_root_record(db, out, collection, record)?;
            if !seen.insert(id.clone()) {
                return Err(error(match collection {
                    "personas" => "persona-identity-invalid",
                    "appearancePresets" => "appearance-preset-identity-invalid",
                    _ => "record-identity-invalid",
                }));
            }
            order.push(id);
            Ok(())
        })?;
        add_order(db, out, &["order", collection], &order)?;
    }
    if includes("explicitGlobalChatVariables") {
        if let Some(value) = fields.read("explicitGlobalChatVariables")? {
            fields.visit_entries("explicitGlobalChatVariables", &value, |key, value| {
                let kind = if key.starts_with("toggle_") { "toggle" } else { "variable" };
                add_stored(db, out, &[kind, key], |out| value.write_canonical(out))
            })?;
        }
    }
    if includes("protectedPresetValues") {
        match fields.read("protectedPresetValues")? {
            None => {}
            Some(RootRead::Members(_)) => {
                let bodies = root_store::read_members(db, generation, "protectedPresetValues", PROTECTED_FIELDS)?;
                for (field, body) in PROTECTED_FIELDS.iter().zip(bodies) {
                    if let Some(body) = body {
                        with_raw(&body, |value| add_stored(db, out, &["preset-protected", field], |out| value.write_canonical(out)))?;
                    }
                }
            }
            Some(value) => fields.with_value("protectedPresetValues", &value, |values| {
                stored_fields(db, out, &["preset-protected"], values.object()?.as_ref(), PROTECTED_FIELDS)
            })?,
        }
    }
    if includes("characterOrder") {
        if let Some(value) = fields.read("characterOrder")? {
            fields.with_value("characterOrder", &value, |order| add_stored(db, out, &["order", "characters"], |out| order.write_canonical(out)))?;
        }
    }
    Ok(())
}
/// Captures one record of a root collection and the collection's order, reading no other
/// record when the collection is stored as members.
fn capture_root_member(
    db: &Connection,
    generation: &str,
    collection: &str,
    id: &str,
    out: &mut BTreeMap<UnitKey, UnitValue>,
) -> StoreResult<()> {
    if root_store::read_header(db, generation)?.is_some_and(|header| !header.exceptional) {
        if let RootFieldValue::Members { order, .. } = root_store::read_field(db, generation, collection)? {
            if let Some(body) = root_store::read_members(db, generation, collection, &[id])?.pop().flatten() {
                with_raw(&body, |record| capture_root_record(db, out, collection, record).map(drop))?;
            }
            return add_order(db, out, &["order", collection], &order);
        }
    }
    capture_root_fields(db, generation, Some(&BTreeSet::from([collection.to_owned()])), out)
}
/// One root field as a value, or `None` when the root or the field is absent.
fn root_field(db: &Connection, generation: &str, field: &str) -> StoreResult<Option<Value>> {
    if root_store::read_header(db, generation)?.is_none() {
        return Ok(None);
    }
    Ok(query::read_root_fields(db, generation, &[field])?.remove(field))
}
/// Reads only the named member when the field is stored as members.
fn root_member<T>(
    db: &Connection,
    generation: &str,
    field: &str,
    id_field: Option<&str>,
    name: &str,
    read: impl FnOnce(Raw<'_>) -> StoreResult<T>,
) -> StoreResult<Option<T>> {
    if root_store::read_header(db, generation)?.is_none() {
        return Ok(None);
    }
    match root_store::read_field(db, generation, field)? {
        RootFieldValue::Absent => Ok(None),
        RootFieldValue::Members { .. } => {
            let body = root_store::read_members(db, generation, field, &[name])?.pop().flatten();
            body.map(|body| with_raw(&body, read)).transpose()
        }
        RootFieldValue::Json(text) => with_raw(&text, |value| {
            if let Some(id_field) = id_field {
                for record in stored_elements(Some(value))? {
                    if stored_str(record.object()?.and_then(|record| record.get(id_field)))?.as_deref() == Some(name) {
                        return read(record).map(Some);
                    }
                }
                Ok(None)
            } else {
                value.object()?.and_then(|object| object.get(name)).map(read).transpose()
            }
        }),
    }
}
/// Whether a named member exists in a root collection.
pub(super) fn has_root_member(
    db: &Connection,
    generation: &str,
    field: &str,
    id_field: &str,
    name: &str,
) -> StoreResult<bool> {
    Ok(root_member(db, generation, field, Some(id_field), name, |_| Ok(()))?.is_some())
}
/// Whether a named member exists in a root collection and lacks `member_field`.
pub(super) fn root_member_lacks_field(
    db: &Connection,
    generation: &str,
    field: &str,
    id_field: &str,
    name: &str,
    member_field: &str,
) -> StoreResult<bool> {
    Ok(root_member(db, generation, field, Some(id_field), name, |record| {
        Ok(record
            .object()?
            .is_some_and(|object| object.get(member_field).is_none()))
    })?
    .unwrap_or(false))
}
/// Captures one root member or collection order by its unit key.
fn root_unit(db: &Connection, generation: &str, p: &[String]) -> StoreResult<Option<UnitValue>> {
    let id_field = |collection: &str| if collection == "plugins" { "name" } else { "id" };
    let encode = |value: Raw<'_>| value_parts::encode_bytes(db, &[], |out| value.write_canonical(out));
    match p[0].as_str() {
        "toggle" | "variable" => root_member(db, generation, "explicitGlobalChatVariables", None, &p[1], encode),
        "preset-protected" => root_member(db, generation, "protectedPresetValues", None, &p[1], encode),
        "persona" => root_member(db, generation, "personas", Some("id"), &p[1], |persona| {
            persona.object()?.and_then(|record| record.get(&p[2])).map(encode).transpose()
        }).map(Option::flatten),
        "appearance-preset" => root_member(db, generation, "appearancePresets", Some("id"), &p[1], |preset| {
            preset.object()?.and_then(|record| record.get(&p[2])).map(encode).transpose()
        }).map(Option::flatten),
        "record" => root_member(db, generation, &p[1], Some(id_field(&p[1])), &p[2], |record| {
            record_unit(db, &record.object()?.ok_or_else(|| error("record-identity-required"))?)
        }),
        "order" if root_store::read_header(db, generation)?.is_some() => {
            let ids = match root_store::read_field(db, generation, &p[1])? {
                RootFieldValue::Absent => None,
                RootFieldValue::Members { order, .. } => Some(order),
                RootFieldValue::Json(text) => with_raw(&text, |value| {
                    let Some(records) = value.elements()? else { return Ok(None) };
                    let mut ids = Vec::new();
                    for record in records {
                        if let Some(id) = stored_str(record.object()?.and_then(|record| record.get(id_field(&p[1]))))? {
                            ids.push(id.into_owned());
                        }
                    }
                    Ok(Some(ids))
                })?,
            };
            ids.map(|ids| value_parts::encode_bytes(db, &[], |out| Ok(serde_json::to_writer(out, &ids)?))).transpose()
        }
        _ => Ok(None),
    }
}
fn capture_preset(
    db: &Connection,
    generation: &str,
    id: &str,
    out: &mut BTreeMap<UnitKey, UnitValue>,
) -> StoreResult<()> {
    if let Some(text) = query::record_text(db, generation, preset_owner(id))? {
        let document = Document::parse(&text, Depth::Limited)?;
        add(db, out, &["exists", "preset", id], &json!(true))?;
        stored_fields(db, out, &["preset", id], document.value().object()?.as_ref(), PRESET_FIELDS)?;
    }
    Ok(())
}
fn capture_presets(
    db: &Connection,
    generation: &str,
    out: &mut BTreeMap<UnitKey, UnitValue>,
) -> StoreResult<()> {
    let ids: Vec<String> = {
        let mut s=db.prepare("SELECT preset_id FROM bot_presets WHERE generation=?1 ORDER BY configured_index,preset_id")?;
        let v = s
            .query_map([generation], |r| r.get(0))?
            .collect::<Result<_, _>>()?;
        v
    };
    for id in &ids {
        capture_preset(db, generation, id, out)?;
    }
    add_order(db, out, &["order", "presets"], &ids)?;
    Ok(())
}
fn capture_character(
    db: &Transaction<'_>,
    generation: &str,
    id: &str,
    full: bool,
    before: bool,
    out: &mut BTreeMap<UnitKey, UnitValue>,
) -> StoreResult<()> {
    if let Some(text) = query::record_text(db, generation, character_owner(id))? {
        let document = Document::parse(&text, Depth::Limited)?;
        capture_character_detail(db, generation, id, document.value().object()?.as_ref(), full, before, out)?;
    }
    Ok(())
}
/// The order unit of a character's conversations, with its `chatFolders`.
fn add_conversation_order(
    db: &Connection,
    out: &mut BTreeMap<UnitKey, UnitValue>,
    character_id: &str,
    ids: &[String],
    folders: Option<Raw<'_>>,
) -> StoreResult<()> {
    add_stored(db, out, &["order", "conversations", character_id], |mut out| {
        out.write_all(br#"{"folders":"#)?;
        if let Some(folders) = folders {
            folders.write_canonical_member(out)?;
        } else {
            out.write_all(b"[]")?;
        }
        out.write_all(br#","ids":"#)?;
        serde_json::to_writer(&mut out, ids)?;
        Ok(out.write_all(b"}")?)
    })
}
/// `detail` is the stored detail when it is an object.
fn capture_character_detail(
    db: &Transaction<'_>,
    generation: &str,
    id: &str,
    detail: Option<&Object<'_>>,
    full: bool,
    before: bool,
    out: &mut BTreeMap<UnitKey, UnitValue>,
) -> StoreResult<()> {
    let get = |field: &str| detail.and_then(|detail| detail.get(field));
    let character = Document::parse("\"character\"", Depth::Limited)?;
    let kind = [("type", get("type").unwrap_or(character.value()))];
    add_stored(db, out, &["exists", "character", id], |out| stored_json::write_canonical_object(kind, out))?;
    stored_fields(db, out, &["character", id], detail, CHARACTER_FIELDS)?;
    if let Some(statics) = get("statics") {
        add_character_field(db, out, id, "statics", statics)?;
    }
    let archived: Option<String> = db.query_row(
        "SELECT archived_object FROM characters WHERE generation=?1 AND character_id=?2",
        params![generation, id],
        |r| r.get(0),
    )?;
    if let Some(hash) = archived {
        let archived = serde_json::from_str::<super::super::archive::ArchivedObject>(&hash)?;
        let key = unit_key(&["archive", id])?;
        let prior =
            read_unit(db, &key)?.and_then(|(_, value)| match archive_metadata(db, &value) {
                Ok(metadata) if metadata.object_hash == archived.shared_object_hash => {
                    Some(value)
                }
                _ => None,
            });
        out.insert(
            key,
            if let Some(prior) = prior {
                prior
            } else {
                archive_value(db, &archived)?
            },
        );
    }
    if full {
        let ids: Vec<String> = {
            let mut s=db.prepare("SELECT conversation_id FROM conversations WHERE generation=?1 AND character_id=?2 ORDER BY configured_index,conversation_id")?;
            let v = s
                .query_map(params![generation, id], |r| r.get(0))?
                .collect::<Result<_, _>>()?;
            v
        };
        for conv in &ids {
            capture_conversation(db, generation, id, conv, None, before, out)?;
        }
        add_conversation_order(db, out, id, &ids, get("chatFolders"))?;
    }
    Ok(())
}
fn add_character_field(
    db: &Connection,
    out: &mut BTreeMap<UnitKey, UnitValue>,
    id: &str,
    field: &str,
    value: Raw<'_>,
) -> StoreResult<()> {
    add_stored(db, out, &["character", id, field], |out| {
        if field == "statics" {
            if let Some(object) = value.object()? {
                return stored_json::write_canonical_object(object.members().filter(|(name, _)| *name != "messages"), out);
            }
        }
        value.write_canonical(out)
    })
}
fn capture_character_fields(
    db: &Transaction<'_>,
    generation: &str,
    id: &str,
    fields: &BTreeSet<String>,
    out: &mut BTreeMap<UnitKey, UnitValue>,
) -> StoreResult<()> {
    if !query::record_exists(db, generation, character_owner(id))? {
        return Ok(());
    }
    for field in fields {
        let mut text = Vec::new();
        if record_fields::stream_field(db, generation, character_owner(id), field, &mut text)?.is_some() {
            with_raw(&text, |value| add_character_field(db, out, id, field, value))?;
        }
    }
    Ok(())
}
/// One top-level field of a stored record as a value, or `None` when the field is absent.
/// Fails with `parent-missing` when the record is.
fn record_field(db: &Connection, generation: &str, owner: RecordOwner<'_>, field: &str) -> StoreResult<Option<Value>> {
    if !query::record_exists(db, generation, owner)? {
        return Err(error("parent-missing"));
    }
    let mut text = Vec::new();
    Ok(match record_fields::stream_field(db, generation, owner, field, &mut text)? {
        Some(_) => Some(serde_json::from_slice(&text)?),
        None => None,
    })
}
fn capture_conversation_order(
    db: &Connection,
    generation: &str,
    id: &str,
    out: &mut BTreeMap<UnitKey, UnitValue>,
) -> StoreResult<()> {
    let ids: Vec<String> = db.prepare("SELECT conversation_id FROM conversations WHERE generation=?1 AND character_id=?2 ORDER BY configured_index,conversation_id")?
        .query_map(params![generation, id], |row| row.get(0))?
        .collect::<Result<_, _>>()?;
    let owner = character_owner(id);
    let mut text = Vec::new();
    if query::record_exists(db, generation, owner)? && record_fields::stream_field(db, generation, owner, "chatFolders", &mut text)?.is_some() {
        return with_raw(&text, |folders| add_conversation_order(db, out, id, &ids, Some(folders)));
    }
    add_conversation_order(db, out, id, &ids, None)
}
/// A variable map is one conflict unit. Its prior stamp already names the old contents,
/// so capturing a local edit never has to reconstruct the old map.
pub(in crate::persistent_store) fn capture_conversation_fields(
    db: &Connection,
    generation: &str,
    char_id: &str,
    id: &str,
    names: &[&str],
    prior: bool,
    out: &mut BTreeMap<UnitKey, UnitValue>,
) -> StoreResult<()> {
    use record_fields::{FieldValue, MAP_FIELD};
    let owner = conversation_owner(char_id, id);
    if names.is_empty() || !query::record_exists(db, generation, owner)? {
        return Ok(());
    }
    let mut fields = Vec::new();
    for &name in names {
        if !CONVERSATION_FIELDS.contains(&name) {
            continue;
        }
        if prior && name == MAP_FIELD {
            let key = unit_key(&["conversation", char_id, id, name])?;
            if let Some((_, value)) = read_unit(db, &key)? {
                out.insert(key, value);
                continue;
            }
        }
        fields.push(name);
    }
    if fields.is_empty() {
        return Ok(());
    }
    let values = record_fields::read_fields(db, generation, owner, &fields)?;
    for (field, value) in fields.into_iter().zip(values) {
        let key = unit_key(&["conversation", char_id, id, field])?;
        let next = match value {
            FieldValue::Absent => continue,
            FieldValue::Map { .. } => record_fields::capture_map(db, generation, owner)?
                .ok_or_else(|| error("map-missing"))?,
            FieldValue::Json(bytes) if field == MAP_FIELD => scriptstate_unit_value(db, &serde_json::from_slice(&bytes)?)?,
            FieldValue::Json(bytes) => {
                let text = stored_json::text(bytes)?;
                let document = Document::parse(&text, Depth::Limited)?;
                add_stored(db, out, &["conversation", char_id, id, field], |out| document.value().write_canonical(out))?;
                continue;
            }
        };
        out.insert(key, next);
    }
    Ok(())
}

fn capture_conversation(
    db: &Transaction<'_>,
    generation: &str,
    char_id: &str,
    id: &str,
    edits: Option<&[super::super::message_pages::MessageEdit]>,
    before: bool,
    out: &mut BTreeMap<UnitKey, UnitValue>,
) -> StoreResult<()> {
    capture_conversation_fields(db, generation, char_id, id, CONVERSATION_FIELDS, false, out)?;
    capture_conversation_messages(db, generation, char_id, id, edits, before, out)
}
/// The units of a conversation whose ranges carry no record, which keep its fields: its
/// membership and its messages, read without the record.
fn capture_conversation_messages(
    db: &Transaction<'_>,
    generation: &str,
    char_id: &str,
    id: &str,
    edits: Option<&[super::super::message_pages::MessageEdit]>,
    before: bool,
    out: &mut BTreeMap<UnitKey, UnitValue>,
) -> StoreResult<()> {
    if query::record_exists(db, generation, conversation_owner(char_id, id))? {
        add(db, out, &["exists", "conversation", char_id, id], &json!(true))?;
        capture_messages(db, generation, char_id, id, edits, before, out)?;
    }
    Ok(())
}
fn capture_messages(
    db: &Transaction<'_>,
    generation: &str,
    char_id: &str,
    id: &str,
    edits: Option<&[super::super::message_pages::MessageEdit]>,
    before: bool,
    out: &mut BTreeMap<UnitKey, UnitValue>,
) -> StoreResult<()> {
    let unchanged=edits.is_some_and(<[_]>::is_empty)||edits.is_none()&&out.contains_key(&unit_key(&["messages",char_id,id])?);
    let manifest=if before || unchanged {super::super::message_pages::current_manifest(db,generation,char_id,id)?}else{super::super::message_pages::capture_manifest(db,generation,char_id,id,edits)?};
    out.insert(unit_key(&["messages",char_id,id])?,manifest);
    Ok(())
}
pub(in crate::persistent_store) fn capture_targets(
    db: &Transaction<'_>,
    generation: &str,
    input: &WorkingSetCommit,
    aliases: &[super::super::AssetAlias],
    before: bool,
    conversation_orders: &BTreeSet<String>,
) -> StoreResult<BTreeMap<UnitKey, UnitValue>> {
    let mut out = BTreeMap::new();
    if input.root.is_some() {
        capture_root(db, generation, &mut out)?;
    } else if let Some(mutations) = input.root_mutations.as_ref().filter(|mutations| !mutations.is_empty()) {
        let fields = mutations.iter().map(|mutation| match mutation {
            super::super::RootMutation::Set { key, .. } | super::super::RootMutation::Delete { key } => key.clone(),
        }).collect();
        capture_root_fields(db, generation, Some(&fields), &mut out)?;
    }
    if input.replace_presets.is_some() {
        capture_presets(db, generation, &mut out)?;
    }
    let mut characters = BTreeMap::new();
    for value in input
        .character
        .iter()
        .chain(input.character_details.iter().flatten())
    {
        if let Some(id) = value.get("chaId").and_then(Value::as_str) {
            characters.entry(id.to_owned()).or_insert(false);
        }
    }
    for value in input
        .replace_character
        .iter()
        .chain(input.add_character.iter())
    {
        if let Some(id) = value.get("chaId").and_then(Value::as_str) {
            characters.insert(id.to_owned(), true);
        }
    }
    for id in input.delete_character_ids.iter().flatten() {
        characters.insert(id.clone(), true);
    }
    for (id, full) in characters {
        capture_character(db, generation, &id, full, before, &mut out)?;
    }
    // Every range of one conversation is captured once, from the pages the
    // ranges touch, so later ranges see the count the earlier ones left.
    let mut ranges: Vec<((&str, &str), Option<Vec<(i64, i64, i64)>>)> = Vec::new();
    // Conversations whose ranges carry a record; the others keep their fields.
    let mut records = BTreeSet::new();
    for mutation in input.conversations.iter().flatten() {
        let (conversation, range) = match mutation {
            super::super::ConversationMutation::ReplaceRange {
                character_id,
                conversation_id,
                start,
                delete_count,
                messages,
                conversation,
                patch,
                ..
            } => {
                if before {
                    if let Some(patch) = patch.as_ref().filter(|patch| !patch.delete.is_empty()) {
                        let names: Vec<_> = patch.delete.iter().map(String::as_str).collect();
                        capture_conversation_fields(db, generation, character_id, conversation_id, &names, true, &mut out)?;
                    }
                }
                if conversation.is_some() {
                    records.insert((character_id.as_str(), conversation_id.as_str()));
                }
                ((character_id.as_str(), conversation_id.as_str()), Some((*start, *delete_count, messages.len() as i64)))
            }
            super::super::ConversationMutation::Delete {
                character_id,
                conversation_id,
            } => ((character_id.as_str(), conversation_id.as_str()), None),
            super::super::ConversationMutation::Reorder { .. } => continue,
        };
        let index = match ranges.iter().position(|(existing, _)| *existing == conversation) {
            Some(index) => index,
            None => {
                ranges.push((conversation, Some(Vec::new())));
                ranges.len() - 1
            }
        };
        match (range, &mut ranges[index].1) {
            (Some(range), Some(group)) => group.push(range),
            (None, group) => *group = None,
            (Some(_), None) => {}
        }
    }
    let mut ranged = BTreeSet::new();
    for ((character_id, conversation_id), group) in ranges {
        ranged.insert((character_id, conversation_id));
        let count_only = group.is_some() && !records.contains(&(character_id, conversation_id));
        if count_only && group.as_ref().is_some_and(|edits| edits.iter().all(|(_, delete, insert)| *delete == 0 && *insert == 0)) {
            continue;
        }
        let edits = match group {
            Some(group) => conversation_edits(db, generation, character_id, conversation_id, &group, before)?,
            None => None,
        };
        if !count_only {
            capture_conversation_fields(db, generation, character_id, conversation_id, CONVERSATION_FIELDS, before, &mut out)?;
        }
        capture_conversation_messages(db, generation, character_id, conversation_id, edits.as_deref(), before, &mut out)?;
    }
    for character_id in conversation_orders {
        capture_conversation_order(db, generation, character_id, &mut out)?;
    }
    for loc in input.messages_changed.iter().flatten() {
        if ranged.contains(&(loc.character_id.as_str(), loc.conversation_id.as_str())) {
            continue;
        }
        capture_conversation(
            db,
            generation,
            &loc.character_id,
            &loc.conversation_id,
            None,
            before,
            &mut out,
        )?;
    }
    let mut character_fields: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    // An order a mutation sets is what the edit publishes, so no capture of the same order,
    // before or after it in the list, replaces it.
    let mut set_orders = BTreeMap::new();
    for mutation in input.unit_mutations.iter().flatten() {
        let key = mutation.key();
        if known(key) {
            let parts = key.components();
            if parts[0] == "character" {
                character_fields.entry(parts[1].clone()).or_default().insert(parts[2].clone());
                continue;
            }
            if parts[0] == "conversation" {
                capture_conversation_fields(db, generation, &parts[1], &parts[2], &[&parts[3]], before, &mut out)?;
                continue;
            }
            if !before && key.components()[0] == "order" {
                set_orders.insert(
                    key.clone(),
                    match mutation {
                        UnitMutation::Set { value, .. } => unit_value(db, value)?,
                        UnitMutation::Delete { .. } => UnitValue::Deleted,
                    },
                );
            } else {
                capture_key(db, generation, key, &mut out)?;
            }
        }
    }
    for (id, fields) in character_fields {
        capture_character_fields(db, generation, &id, &fields, &mut out)?;
    }
    for mutation in input.plugin_storage.iter().flatten() {
        match mutation {
            super::super::PluginStorageMutation::Set { owner, key, .. }
            | super::super::PluginStorageMutation::Delete { owner, key } => capture_key(
                db,
                generation,
                &unit_key(&["plugin", owner, key])?,
                &mut out,
            )?,
            super::super::PluginStorageMutation::Clear { owner } => {
                let keys: Vec<String> = {
                    let mut s = db.prepare(
                        "SELECT storage_key FROM plugin_storage WHERE generation=?1 AND owner=?2",
                    )?;
                    let v = s
                        .query_map(params![generation, owner], |r| r.get(0))?
                        .collect::<Result<_, _>>()?;
                    v
                };
                for key in keys {
                    capture_key(
                        db,
                        generation,
                        &unit_key(&["plugin", owner, &key])?,
                        &mut out,
                    )?;
                }
            }
        }
    }
    let owners = input
        .plugin_storage
        .iter()
        .flatten()
        .map(|m| match m {
            super::super::PluginStorageMutation::Set { owner, .. }
            | super::super::PluginStorageMutation::Delete { owner, .. }
            | super::super::PluginStorageMutation::Clear { owner } => owner,
        })
        .collect::<BTreeSet<_>>();
    for owner in owners {
        capture_plugin_order(db, generation, owner, &mut out)?;
    }
    for alias in aliases {
        capture_key(
            db,
            generation,
            &unit_key(&[&alias.kind, &alias.key])?,
            &mut out,
        )?;
    }
    out.extend(set_orders);
    Ok(out)
}
fn capture_key(
    db: &Transaction<'_>,
    generation: &str,
    key: &UnitKey,
    out: &mut BTreeMap<UnitKey, UnitValue>,
) -> StoreResult<()> {
    let p = key.components();
    match p[0].as_str() {
        "character" => capture_character_fields(db, generation, &p[1], &BTreeSet::from([p[2].clone()]), out)?,
        "archive" => capture_character(db, generation, &p[1], false, true, out)?,
        "order" if p[1] == "conversations" => capture_conversation_order(db, generation, &p[2], out)?,
        "order" if p[1] == "plugin-storage" => {
            capture_plugin_order(db, generation, &p[2], out)?;
        }
        "order" if p[1] == "presets" => {
            let ids: Vec<String> = {
                let mut q=db.prepare("SELECT preset_id FROM bot_presets WHERE generation=?1 ORDER BY configured_index,preset_id")?;
                let v = q
                    .query_map([generation], |r| r.get(0))?
                    .collect::<Result<_, _>>()?;
                v
            };
            add_order(db, out, &["order", "presets"], &ids)?;
        }
        "messages" => capture_conversation_messages(db, generation, &p[1], &p[2], None, true, out)?,
        "preset" => {
            let owner = preset_owner(&p[1]);
            let mut text = Vec::new();
            if query::record_exists(db, generation, owner)?
                && record_fields::stream_field(db, generation, owner, &p[2], &mut text)?.is_some()
            {
                with_raw(&text, |value| add_stored(db, out, &["preset", &p[1], &p[2]], |out| value.write_canonical(out)))?;
            }
        }
        "exists" => match p[1].as_str() {
            "character" => capture_character(db, generation, &p[2], false, true, out)?,
            "conversation" => capture_conversation(db, generation, &p[2], &p[3], None, true, out)?,
            "preset" => capture_preset(db, generation, &p[2], out)?,
            "persona" => capture_root_member(db, generation, "personas", &p[2], out)?,
            "appearance-preset" => capture_root_member(db, generation, "appearancePresets", &p[2], out)?,
            collection => capture_root_member(db, generation, collection, &p[2], out)?,
        },
        "plugin" => {
            let mut statement = db.prepare_cached("SELECT value FROM plugin_storage WHERE generation=?1 AND owner=?2 AND storage_key=?3")?;
            let mut rows = statement.query(params![generation, p[1], p[2]])?;
            if let Some(row) = rows.next()? {
                let text = row.get_ref(0)?.as_str().map_err(error)?;
                let document = Document::parse(text, Depth::Limited)?;
                out.insert(key.clone(), value_parts::encode_bytes(db, &[], |out| document.value().write_canonical(out))?);
            }
        }
        "asset" | "inlay" => {
            let alias = super::super::query::read_asset_alias(
                db,
                &p[0],
                &p[1],
                &super::super::ReadTarget {
                    generation: generation.into(),
                    revision: 0,
                },
            )?;
            if let Some(alias) = alias {
                out.insert(key.clone(), inline(&serde_json::to_value(alias.value)?)?);
            }
        }
        "root" => capture_root_fields(db, generation, Some(&BTreeSet::from([p[1].clone()])), out)?,
        "order" if p[1] == "characters" => capture_root_fields(db, generation, Some(&BTreeSet::from(["characterOrder".into()])), out)?,
        _ => {
            if let Some(value) = root_unit(db, generation, &p)? {
                out.insert(key.clone(), value);
            }
        }
    }
    Ok(())
}
/// Visits one record at a time. Order arrays remain single logical unit values.
pub(in crate::persistent_store) fn visit_generation_units(
    tx: &Transaction<'_>, generation: &str,
    mut emit: impl FnMut(UnitKey, UnitValue) -> StoreResult<()>,
) -> StoreResult<()> {
    let mut flush = |values: BTreeMap<UnitKey, UnitValue>| -> StoreResult<()> {
        for (key, value) in values { emit(key, value)?; }
        Ok(())
    };
    let mut values = BTreeMap::new();
    capture_root(tx, generation, &mut values)?;
    flush(values)?;
    let mut characters = tx.prepare("SELECT character_id FROM characters WHERE generation=?1 ORDER BY character_id")?;
    let mut rows = characters.query([generation])?;
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        let Some(text) = query::record_text(tx, generation, character_owner(&id))? else { continue; };
        let document = Document::parse(&text, Depth::Limited)?;
        let detail = document.value().object()?;
        let mut values = BTreeMap::new();
        capture_character_detail(tx, generation, &id, detail.as_ref(), false, true, &mut values)?;
        flush(values)?;
        let mut conversations = tx.prepare("SELECT conversation_id FROM conversations WHERE generation=?1 AND character_id=?2 ORDER BY configured_index,conversation_id")?;
        let mut conversations = conversations.query(params![generation,id])?;
        let mut order = Vec::<String>::new();
        while let Some(row) = conversations.next()? {
            let conversation: String = row.get(0)?;
            let mut values = BTreeMap::new();
            capture_conversation(tx, generation, &id, &conversation, None, true, &mut values)?;
            flush(values)?;
            order.push(conversation);
        }
        let mut values = BTreeMap::new();
        add_conversation_order(tx, &mut values, &id, &order, detail.as_ref().and_then(|detail| detail.get("chatFolders")))?;
        flush(values)?;
    }
    let mut presets = tx.prepare("SELECT preset_id FROM bot_presets WHERE generation=?1 ORDER BY configured_index,preset_id")?;
    let mut rows = presets.query([generation])?;
    let mut order = Vec::<String>::new();
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        let mut values = BTreeMap::new();
        capture_preset(tx, generation, &id, &mut values)?;
        flush(values)?;
        order.push(id);
    }
    let mut values = BTreeMap::new();
    add_order(tx, &mut values, &["order","presets"], &order)?;
    flush(values)?;
    let mut plugins = tx.prepare("SELECT owner,storage_key FROM plugin_storage WHERE generation=?1 ORDER BY owner,storage_key")?;
    let mut rows = plugins.query([generation])?;
    while let Some(row) = rows.next()? {
        let (owner,key): (String,String) = (row.get(0)?,row.get(1)?);
        let mut values = BTreeMap::new();
        capture_key(tx, generation, &unit_key(&["plugin",&owner,&key])?, &mut values)?;
        flush(values)?;
    }
    let mut owners = tx.prepare("SELECT DISTINCT owner FROM plugin_storage WHERE generation=?1 ORDER BY owner")?;
    let mut rows = owners.query([generation])?;
    while let Some(row) = rows.next()? {
        let owner: String = row.get(0)?;
        let mut values = BTreeMap::new();
        capture_plugin_order(tx, generation, &owner, &mut values)?;
        flush(values)?;
    }
    let mut aliases = tx.prepare("SELECT kind,logical_key FROM asset_aliases WHERE generation=?1 ORDER BY kind,logical_key")?;
    let mut rows = aliases.query([generation])?;
    while let Some(row) = rows.next()? {
        let (kind,key): (String,String) = (row.get(0)?,row.get(1)?);
        let mut values = BTreeMap::new();
        capture_key(tx, generation, &unit_key(&[&kind,&key])?, &mut values)?;
        flush(values)?;
    }
    Ok(())
}

/// The whole library in one map, as replacements captured it before they
/// merged one character at a time. With `current_manifests`, a conversation
/// that already has a page manifest is read from it rather than paged again.
#[cfg(test)]
pub(in crate::persistent_store) fn capture_all(
    db: &mut Connection,
    generation: &str,
    current_manifests: bool,
) -> StoreResult<BTreeMap<UnitKey, UnitValue>> {
    let tx = db.transaction()?;
    let mut out = BTreeMap::new();
    value_reference::capture_root(&tx, generation, &mut out)?;
    value_reference::capture_presets(&tx, generation, &mut out)?;
    let ids: Vec<String> = {
        let mut s = tx.prepare("SELECT character_id FROM characters WHERE generation=?1")?;
        let v = s
            .query_map([generation], |r| r.get(0))?
            .collect::<Result<_, _>>()?;
        v
    };
    for id in ids {
        value_reference::capture_character(&tx, generation, &id, true, current_manifests, &mut out)?;
    }
    let plugins: Vec<(String, String)> = {
        let mut s =
            tx.prepare("SELECT owner,storage_key FROM plugin_storage WHERE generation=?1")?;
        let v = s
            .query_map([generation], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<Result<_, _>>()?;
        v
    };
    for (owner, key) in plugins {
        value_reference::capture_plugin(&tx, generation, &owner, &key, &mut out)?;
    }
    let owners: Vec<String> = {
        let mut q = tx.prepare("SELECT DISTINCT owner FROM plugin_storage WHERE generation=?1")?;
        let rows = q
            .query_map([generation], |r| r.get(0))?
            .collect::<Result<_, _>>()?;
        rows
    };
    for owner in owners {
        capture_plugin_order(&tx, generation, &owner, &mut out)?;
    }
    let aliases: Vec<(String, String)> = {
        let mut s = tx.prepare("SELECT kind,logical_key FROM asset_aliases WHERE generation=?1")?;
        let v = s
            .query_map([generation], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<Result<_, _>>()?;
        v
    };
    for (kind, key) in aliases {
        capture_key(&tx, generation, &unit_key(&[&kind, &key])?, &mut out)?;
    }
    tx.commit()?;
    Ok(out)
}
/// Captures and root rewrites as they were made from the parsed stored value,
/// before the stored text was read one value at a time. Tests compare both.
#[cfg(test)]
pub(in crate::persistent_store) mod value_reference {
    use super::*;

    fn root(db: &Connection, generation: &str) -> StoreResult<Value> {
        Ok(match query::root_text(db, generation)? {
            Some(text) => serde_json::from_str(&text)?,
            None => json!({}),
        })
    }

    fn write_root(tx: &Transaction<'_>, generation: &str, value: &Value) -> StoreResult<()> {
        let text = serde_json::to_vec(value)?;
        root_store::write_root(tx, generation, &text)
    }

    /// A root-held unit applied to the whole parsed root.
    pub(in crate::persistent_store) fn apply_root_unit(
        tx: &Transaction<'_>,
        generation: &str,
        p: &[String],
        next: Option<Value>,
    ) -> StoreResult<()> {
        let mut v = root(tx, generation)?;
        patch_root(&mut v, p, next)?;
        write_root(tx, generation, &v)
    }

    pub(in crate::persistent_store) fn set_character_order(
        tx: &Transaction<'_>,
        generation: &str,
        order: &Value,
    ) -> StoreResult<()> {
        let mut v = root(tx, generation)?;
        patch(&mut v, "characterOrder", Some(order.clone()))?;
        write_root(tx, generation, &v)
    }

    pub(in crate::persistent_store) fn sort_root_records(
        tx: &Transaction<'_>,
        generation: &str,
        collection: &str,
        ids: &[String],
    ) -> StoreResult<()> {
        let mut v = root(tx, generation)?;
        let records = v.get_mut(collection).and_then(Value::as_array_mut);
        if let Some(records) = records {
            let id_field = if collection == "plugins" { "name" } else { "id" };
            records.sort_by_key(|r| {
                ids.iter()
                    .position(|id| r.get(id_field).and_then(Value::as_str) == Some(id))
            });
        }
        write_root(tx, generation, &v)
    }

    pub(in crate::persistent_store) fn preserve_local_root(
        db: &Transaction<'_>,
        active: &str,
        staged: &str,
    ) -> StoreResult<()> {
        let old = root(db, active)?;
        let mut next = root(db, staged)?;
        for (key, value) in old.as_object().ok_or_else(|| error("invalid-root"))? {
            if is_local_root_field(key) {
                patch(&mut next, key, Some(value.clone()))?;
            }
        }
        write_root(db, staged, &next)
    }

    pub(in crate::persistent_store) fn capture_root(
        db: &Connection,
        generation: &str,
        out: &mut BTreeMap<UnitKey, UnitValue>,
    ) -> StoreResult<()> {
        capture_root_fields(db, generation, None, out)
    }
    pub(in crate::persistent_store) fn capture_root_fields(
        db: &Connection,
        generation: &str,
        selected: Option<&BTreeSet<String>>,
        out: &mut BTreeMap<UnitKey, UnitValue>,
    ) -> StoreResult<()> {
        let includes = |field: &str| selected.is_none_or(|fields| fields.contains(field));
        let value = root(db, generation)?;
        let root_fields: Vec<_> = ROOT_FIELDS.iter().copied().filter(|field| includes(field)).collect();
        fields(db, out, &["root"], &value, &root_fields)?;
        for (collection, id_field) in [
            ("modules", "id"),
            ("plugins", "name"),
            ("loadouts", "id"),
            ("customModels", "id"),
        ] {
            if !includes(collection) { continue; }
            let mut order = Vec::new();
            let mut seen = BTreeSet::new();
            for record in value
                .get(collection)
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                let id = record
                    .get(id_field)
                    .and_then(Value::as_str)
                    .ok_or_else(|| error("record-identity-required"))?;
                if id.is_empty() || !seen.insert(id) {
                    return Err(error("record-identity-invalid"));
                }
                if collection != "plugins" {
                    add(db, out, &["exists", collection, id], &json!(true))?;
                }
                let mut record = record.clone();
                if let Some(o) = record.as_object_mut() {
                    o.shift_remove("configured_index");
                }
                add(db, out, &["record", collection, id], &record)?;
                order.push(id.to_owned());
            }
            if value.get(collection).is_some() {
                add(db, out, &["order", collection], &json!(order))?;
            }
        }
        let mut personas = Vec::new();
        for persona in value
            .get("personas").filter(|_| includes("personas"))
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let id = persona
                .get("id")
                .and_then(Value::as_str)
                .ok_or_else(|| error("persona-identity-required"))?;
            if id.is_empty() || personas.iter().any(|old| old == id) {
                return Err(error("persona-identity-invalid"));
            }
            add(db, out, &["exists", "persona", id], &json!(true))?;
            fields(db, out, &["persona", id], persona, PERSONA_FIELDS)?;
            personas.push(id.to_owned());
        }
        if includes("personas") && value.get("personas").is_some() {
            add(db, out, &["order", "personas"], &json!(personas))?;
        }
        let mut appearance_presets = Vec::new();
        for preset in value
            .get("appearancePresets").filter(|_| includes("appearancePresets"))
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let id = preset
                .get("id")
                .and_then(Value::as_str)
                .ok_or_else(|| error("appearance-preset-identity-required"))?;
            if id.is_empty() || appearance_presets.iter().any(|old| old == id) {
                return Err(error("appearance-preset-identity-invalid"));
            }
            add(db, out, &["exists", "appearance-preset", id], &json!(true))?;
            fields(db, out, &["appearance-preset", id], preset, APPEARANCE_PRESET_FIELDS)?;
            appearance_presets.push(id.to_owned());
        }
        if includes("appearancePresets") && value.get("appearancePresets").is_some() {
            add(db, out, &["order", "appearancePresets"], &json!(appearance_presets))?;
        }
        if let Some(vars) = value
            .get("explicitGlobalChatVariables").filter(|_| includes("explicitGlobalChatVariables"))
            .and_then(Value::as_object)
        {
            for (key, value) in vars {
                add(
                    db,
                    out,
                    &[
                        if key.starts_with("toggle_") {
                            "toggle"
                        } else {
                            "variable"
                        },
                        key,
                    ],
                    value,
                )?;
            }
        }
        if let Some(values) = value.get("protectedPresetValues").filter(|_| includes("protectedPresetValues")) {
            fields(db, out, &["preset-protected"], values, PROTECTED_FIELDS)?;
        }
        if let Some(order) = value.get("characterOrder").filter(|_| includes("characterOrder")) {
            add(db, out, &["order", "characters"], order)?;
        }
        Ok(())
    }
    pub(in crate::persistent_store) fn capture_character(
        db: &Transaction<'_>,
        generation: &str,
        id: &str,
        full: bool,
        before: bool,
        out: &mut BTreeMap<UnitKey, UnitValue>,
    ) -> StoreResult<()> {
        if let Some(value) = record_value(db, generation, character_owner(id))? {
            add(
                db,
                out,
                &["exists", "character", id],
                &json!({"type":value.get("type").cloned().unwrap_or(json!("character"))}),
            )?;
            fields(db, out, &["character", id], &value, CHARACTER_FIELDS)?;
            out.remove(&unit_key(&["character", id, "statics"])?);
            if let Some(mut statics) = value.get("statics").cloned() {
                if let Some(o) = statics.as_object_mut() {
                    o.shift_remove("messages");
                }
                add(db, out, &["character", id, "statics"], &statics)?;
            }
            let archived: Option<String> = db.query_row(
                "SELECT archived_object FROM characters WHERE generation=?1 AND character_id=?2",
                params![generation, id],
                |r| r.get(0),
            )?;
            if let Some(hash) = archived {
                let archived = serde_json::from_str::<crate::persistent_store::archive::ArchivedObject>(&hash)?;
                let key = unit_key(&["archive", id])?;
                let prior =
                    read_unit(db, &key)?.and_then(|(_, value)| match archive_metadata(db, &value) {
                        Ok(metadata) if metadata.object_hash == archived.shared_object_hash => {
                            Some(value)
                        }
                        _ => None,
                    });
                out.insert(
                    key,
                    if let Some(prior) = prior {
                        prior
                    } else {
                        archive_value(db, &archived)?
                    },
                );
            }
            if full {
                let ids: Vec<String> = {
                    let mut s=db.prepare("SELECT conversation_id FROM conversations WHERE generation=?1 AND character_id=?2 ORDER BY configured_index,conversation_id")?;
                    let v = s
                        .query_map(params![generation, id], |r| r.get(0))?
                        .collect::<Result<_, _>>()?;
                    v
                };
                for conv in &ids {
                    capture_conversation(db, generation, id, conv, None, before, out)?;
                }
                add(
                    db,
                    out,
                    &["order", "conversations", id],
                    &json!({"ids":ids,"folders":value.get("chatFolders").cloned().unwrap_or(json!([]))}),
                )?;
            }
        }
        Ok(())
    }

    pub(in crate::persistent_store) fn capture_presets(
        db: &Connection,
        generation: &str,
        out: &mut BTreeMap<UnitKey, UnitValue>,
    ) -> StoreResult<()> {
        let ids: Vec<String> = {
            let mut s = db.prepare("SELECT preset_id FROM bot_presets WHERE generation=?1 ORDER BY configured_index,preset_id")?;
            let v = s.query_map([generation], |r| r.get(0))?.collect::<Result<_, _>>()?;
            v
        };
        for id in &ids {
            if let Some(value) = record_value(db, generation, preset_owner(id))? {
                add(db, out, &["exists", "preset", id], &json!(true))?;
                fields(db, out, &["preset", id], &value, PRESET_FIELDS)?;
            }
        }
        add(db, out, &["order", "presets"], &json!(ids))?;
        Ok(())
    }

    pub(in crate::persistent_store) fn capture_plugin(
        db: &Connection,
        generation: &str,
        owner: &str,
        key: &str,
        out: &mut BTreeMap<UnitKey, UnitValue>,
    ) -> StoreResult<()> {
        if let Some(value) = text_value(db, "SELECT value FROM plugin_storage WHERE generation=?1 AND owner=?2 AND storage_key=?3", params![generation, owner, key])? {
            out.insert(unit_key(&["plugin", owner, key])?, unit_value(db, &value)?);
        }
        Ok(())
    }

    fn capture_conversation(
        db: &Transaction<'_>,
        generation: &str,
        char_id: &str,
        id: &str,
        edits: Option<&[crate::persistent_store::message_pages::MessageEdit]>,
        before: bool,
        out: &mut BTreeMap<UnitKey, UnitValue>,
    ) -> StoreResult<()> {
        if let Some(value)=record_value(db,generation,conversation_owner(char_id,id))? {
            add(db,out,&["exists","conversation",char_id,id],&json!(true))?;fields(db,out,&["conversation",char_id,id],&value,CONVERSATION_FIELDS)?;
            let unchanged=edits.is_some_and(<[_]>::is_empty)||edits.is_none()&&out.contains_key(&unit_key(&["messages",char_id,id])?);
            let manifest=if before || unchanged {crate::persistent_store::message_pages::current_manifest(db,generation,char_id,id)?}else{crate::persistent_store::message_pages::capture_manifest(db,generation,char_id,id,edits)?};
            out.insert(unit_key(&["messages",char_id,id])?,manifest);
        }
        Ok(())
    }
}
/// Both admission and projection compare with the current generation's map.
/// A held unit can be projected against a different index later.
fn receive_map(
    db: &Connection, key: &UnitKey, value: &UnitValue, apply: Option<(&Transaction<'_>, &str)>,
) -> StoreResult<bool> {
    if !value_parts::is_scriptstate(key) { return Ok(false); }
    let UnitValue::Object { descriptor, .. } = value else { return Ok(false); };
    let Some(list) = value_parts::read_list(db, descriptor, true, &[])? else { return Ok(false); };
    if list.shape != risunest_sync_wire::value_parts::Shape::Map { return Ok(false); }
    let p = key.components();
    let owner = conversation_owner(&p[1], &p[2]);
    match apply {
        Some((tx, generation)) => {
            if !query::record_exists(tx, generation, owner)? { return Err(error("parent-missing")); }
            record_fields::receive_map(db, generation, owner, &list, Some(tx))
        }
        None => record_fields::receive_map(db, &active_generation(db)?, owner, &list, None),
    }
}

pub(in crate::persistent_store) fn validate_received(
    db: &Connection,
    key: &UnitKey,
    value: &UnitValue,
) -> StoreResult<()> {
    if known(key) {
        validate_received_payload(db, key, value)?;
    }
    value_parts::require_reference_pages(db, value)
}

fn validate_received_payload(db: &Connection, key: &UnitKey, value: &UnitValue) -> StoreResult<()> {
    if key.components()[0] == "plugin-local" {
        return validate_plugin_unit(db, &key.components()[2], value).map(|_| ());
    }
    if key.components()[0] == "messages" && !matches!(value, UnitValue::Deleted) {
        return super::super::message_pages::validate_manifest(db, value);
    }
    if key.components()[0] == "archive" && !matches!(value, UnitValue::Deleted) {
        archive_metadata(db, value)?;
        return Ok(());
    }
    if matches!(key.components()[0].as_str(), "asset" | "inlay")
        && matches!(value, UnitValue::Object { .. })
    {
        return Err(error("invalid-unit-payload"));
    }
    if receive_map(db, key, value, None)? { return Ok(()); }
    if let Some(v) = validate_large_unit_for_key(db, key, value)? {
        let p = key.components();
        match p[0].as_str() {
            "exists" => {
                if !(v.is_object() || v == Value::Bool(true)) {
                    return Err(error("invalid-unit-payload"));
                }
            }
            "record" => {
                if !v.is_object()
                    || v.get(if p[1] == "plugins" { "name" } else { "id" })
                        .and_then(Value::as_str)
                        != Some(&p[2])
                {
                    return Err(error("record-identity-mismatch"));
                }
            }
            "order" => {
                if p[1] == "conversations" {
                    if !v.get("ids").is_some_and(Value::is_array)
                        || !v.get("folders").is_some_and(Value::is_array)
                    {
                        return Err(error("invalid-order-value"));
                    }
                } else if !v.is_array() {
                    return Err(error("invalid-order-value"));
                }
            }
            _ => {}
        }
    }
    Ok(())
}
fn mutation_value(
    tx: &Transaction<'_>,
    mutation: &UnitMutation,
) -> StoreResult<Option<UnitValue>> {
    let value = match mutation {
        UnitMutation::Set { key, value } if value_parts::is_scriptstate(key) => scriptstate_unit_value(tx, value)?,
        UnitMutation::Set { value, .. } => unit_value(tx, value)?,
        UnitMutation::Delete { .. } => UnitValue::Deleted,
    };
    let key = mutation.key();
    let p = key.components();
    if is_device(key) || p[0] == "messages" {
        return Err(error("unit-not-editable"));
    }
    if !known(key)
        && !matches!(
            p[0].as_str(),
            "root" | "character" | "conversation" | "preset" | "persona" | "appearance-preset"
        )
    {
        return Err(error("unit-not-editable"));
    }
    if (p[0] == "root"
        && matches!(
            p[1].as_str(),
            "characters" | "botPresets" | "account" | "pluginCustomStorage" | "pluginStorageMeta"
        ))
        || (matches!(
            p[0].as_str(),
            "character" | "conversation" | "preset" | "persona" | "appearance-preset"
        ) && matches!(
            p.last().unwrap().as_str(),
            "id" | "chaId" | "type" | "message" | "chats"
        ))
    {
        return Err(error("unit-not-editable"));
    }
    if parent_status(tx, key)? == "retired" {
        return Ok(None);
    }
    Ok(Some(value))
}
pub(in crate::persistent_store) fn apply_mutation(
    tx: &Transaction<'_>, generation: &str, mutation: &UnitMutation,
) -> StoreResult<()> {
    // A supplied whole map goes through the entry comparison once. The final capture
    // publishes the changed parts, without first storing a temporary object of the input.
    if let UnitMutation::Set { key, value } = mutation {
        let p = key.components();
        if p[0] == "conversation" && p[3] == record_fields::MAP_FIELD {
            if parent_status(tx, key)? == "retired" {
                return Ok(());
            }
            return write_record_field(tx, generation, conversation_owner(&p[1], &p[2]), &p[3], Some(value));
        }
    }
    if let Some(value) = mutation_value(tx, mutation)? {
        apply_value(tx, generation, mutation.key(), &value, true)?;
    }
    Ok(())
}

pub(in crate::persistent_store) fn apply_mutations(
    tx: &Transaction<'_>, generation: &str, mutations: &[UnitMutation],
) -> StoreResult<()> {
    // A character's field units are written together. A root unit edits only its own field
    // or member, so it is applied in place.
    let mut characters: BTreeMap<String, Vec<&UnitMutation>> = BTreeMap::new();
    let flush = |characters: &mut BTreeMap<String, Vec<&UnitMutation>>| -> StoreResult<()> {
        for (id, mutations) in std::mem::take(characters) {
            let mut edits = Vec::new();
            for mutation in mutations {
                if let Some(next) = mutation_value(tx, mutation)? {
                    edits.push((mutation.key().components(), json_value_resolved(tx, &next)?));
                }
            }
            patch_character_fields(tx, generation, &id, edits, true)?;
        }
        Ok(())
    };
    for mutation in mutations {
        let p = mutation.key().components();
        if p[0] == "character" {
            characters.entry(p[1].clone()).or_default().push(mutation);
            continue;
        }
        if !matches!(
            p[0].as_str(),
            "root"
                | "toggle"
                | "variable"
                | "preset-protected"
                | "persona"
                | "appearance-preset"
                | "record"
        ) {
            flush(&mut characters)?;
        }
        apply_mutation(tx, generation, mutation)?;
    }
    flush(&mut characters)
}

fn patch_root(v: &mut Value, p: &[String], next: Option<Value>) -> StoreResult<()> {
    match p[0].as_str() {
        "root" => patch(v, &p[1], next),
        "toggle" | "variable" | "preset-protected" => {
            let map = if p[0] == "preset-protected" { "protectedPresetValues" } else { "explicitGlobalChatVariables" };
            let field = v.as_object_mut().ok_or_else(|| error("invalid-root"))?.entry(map).or_insert(json!({}));
            patch(field, &p[1], next)
        }
        "persona" => {
            let mut next = next;
            if p[2] == "embeddedModule" {
                // A unit written before modules had to carry an id would leave the root unsavable.
                if let Some(module) = next.as_mut() {
                    super::super::record_projection::assign_embedded_module_id(module, Some(&p[1]));
                }
            }
            patch_array(v, "personas", "id", &p[1], Some(&p[2]), next)
        }
        "appearance-preset" => patch_array(v, "appearancePresets", "id", &p[1], Some(&p[2]), next),
        "record" => patch_array(v, &p[1], if p[1] == "plugins" { "name" } else { "id" }, &p[2], None, next),
        _ => Err(error("unit-not-editable")),
    }
}

fn patch(value: &mut Value, field: &str, next: Option<Value>) -> StoreResult<()> {
    let map = value
        .as_object_mut()
        .ok_or_else(|| error("invalid-unit-record"))?;
    if let Some(v) = next {
        map.insert(field.into(), v);
    } else {
        map.shift_remove(field);
    }
    Ok(())
}
/// Gives a generation without a root an empty one, as writing the parsed root did.
fn ensure_root(tx: &Transaction<'_>, generation: &str) -> StoreResult<()> {
    if root_store::read_header(tx, generation)?.is_none() {
        root_store::write_root(tx, generation, b"{}")?;
    }
    Ok(())
}
/// Writes one field of a partial root, or removes it when the partial root lacks it.
fn write_root_field(tx: &Transaction<'_>, generation: &str, field: &str, partial: &Value) -> StoreResult<()> {
    match partial.get(field) {
        Some(value) => {
            root_store::set_field(tx, generation, field, &serde_json::to_vec(value)?)?;
        }
        None => {
            root_store::delete_field(tx, generation, field)?;
        }
    }
    Ok(())
}
/// Applies a root-held unit to the one field it edits. A map or collection stored as members
/// has only the named member read and written; any other field is read, patched and written
/// as one value.
pub(in crate::persistent_store) fn apply_root_unit(
    tx: &Transaction<'_>,
    generation: &str,
    p: &[String],
    next: Option<Value>,
) -> StoreResult<()> {
    ensure_root(tx, generation)?;
    let field = match p[0].as_str() {
        "root" => {
            match &next {
                Some(value) => {
                    root_store::set_field(tx, generation, &p[1], &serde_json::to_vec(value)?)?;
                }
                None => {
                    root_store::delete_field(tx, generation, &p[1])?;
                }
            }
            return Ok(());
        }
        "toggle" | "variable" => "explicitGlobalChatVariables",
        "preset-protected" => "protectedPresetValues",
        "persona" => "personas",
        "appearance-preset" => "appearancePresets",
        "record" => p[1].as_str(),
        _ => return Err(error("unit-not-editable")),
    };
    if let RootFieldValue::Members { kind, .. } = root_store::read_field(tx, generation, field)? {
        let name = if p[0] == "record" { &p[2] } else { &p[1] };
        let stored = root_store::read_members(tx, generation, field, &[name])?.pop().flatten();
        let stored: Option<Value> = stored.map(|body| serde_json::from_slice(&body)).transpose()?;
        // The field holding only the named member, patched as the whole root was.
        let only = match kind {
            RootFieldKind::Map => Value::Object(stored.map(|body| (name.clone(), body)).into_iter().collect()),
            _ => Value::Array(stored.into_iter().collect()),
        };
        let mut partial = json!({ field: only });
        patch_root(&mut partial, p, next)?;
        let body = match partial.get_mut(field).map(Value::take) {
            Some(Value::Object(mut members)) if kind == RootFieldKind::Map => members.remove(name.as_str()),
            Some(Value::Array(mut records)) if kind == RootFieldKind::Collection => records.pop(),
            _ => return Err(error("invalid-root")),
        };
        let Some(body) = body else {
            root_store::edit_members(tx, generation, field, &MemberEdit { set: &[], delete: &[name], order: None })?;
            return Ok(());
        };
        let identity = ROOT_RECORDS.iter().find(|(collection, _)| *collection == field).map(|(_, identity)| *identity);
        if kind == RootFieldKind::Map || identity.is_some_and(|identity| body.get(identity).and_then(Value::as_str) == Some(name)) {
            let text = serde_json::to_vec(&body)?;
            root_store::edit_members(tx, generation, field, &MemberEdit { set: &[(name, &text)], delete: &[], order: None })?;
            return Ok(());
        }
        // A record that no longer carries its name takes its place in the whole collection.
        let mut whole = Value::Object(query::read_root_fields(tx, generation, &[field])?);
        patch_root(&mut whole, &[String::from("record"), field.to_owned(), name.clone()], Some(body))?;
        return write_root_field(tx, generation, field, &whole);
    }
    let mut whole = Value::Object(query::read_root_fields(tx, generation, &[field])?);
    patch_root(&mut whole, p, next)?;
    write_root_field(tx, generation, field, &whole)
}
pub(in crate::persistent_store) fn set_character_order(
    tx: &Transaction<'_>,
    generation: &str,
    order: &Value,
) -> StoreResult<()> {
    ensure_root(tx, generation)?;
    root_store::set_field(tx, generation, "characterOrder", &serde_json::to_vec(order)?)?;
    Ok(())
}
/// Sorts a root collection's records by the position of their ids in `ids`,
/// records without one first. A collection stored as members has only its list rewritten.
pub(in crate::persistent_store) fn sort_root_records(
    tx: &Transaction<'_>,
    generation: &str,
    collection: &str,
    ids: &[String],
) -> StoreResult<()> {
    ensure_root(tx, generation)?;
    if !query::root_is_object(tx, generation)? {
        return Ok(());
    }
    let rank = |id: Option<&str>| id.and_then(|id| ids.iter().position(|old| old == id));
    match root_store::read_field(tx, generation, collection)? {
        RootFieldValue::Absent => {}
        RootFieldValue::Members { order, .. } => {
            let mut next: Vec<&str> = order.iter().map(String::as_str).collect();
            next.sort_by_key(|name| rank(Some(name)));
            if next != order {
                root_store::edit_members(tx, generation, collection, &MemberEdit { set: &[], delete: &[], order: Some(&next) })?;
            }
        }
        RootFieldValue::Json(text) => {
            let id_field = if collection == "plugins" { "name" } else { "id" };
            let sorted = with_raw(&text, |value| {
                let Some(records) = value.elements()? else { return Ok(None) };
                let mut ranked = Vec::with_capacity(records.len());
                for record in records {
                    let id = stored_str(record.object()?.and_then(|record| record.get(id_field)))?;
                    ranked.push((rank(id.as_deref()), record));
                }
                ranked.sort_by_key(|(position, _)| *position);
                let mut out = Vec::new();
                stored_json::write_json_array(ranked.into_iter().map(|(_, record)| record), &mut out)?;
                Ok(Some(out))
            })?;
            if let Some(sorted) = sorted {
                root_store::set_field(tx, generation, collection, &sorted)?;
            }
        }
    }
    Ok(())
}
fn patch_array(
    root: &mut Value,
    collection: &str,
    id_field: &str,
    id: &str,
    field: Option<&str>,
    next: Option<Value>,
) -> StoreResult<()> {
    let root = root.as_object_mut().ok_or_else(|| error("invalid-root"))?;
    let list = root
        .entry(collection)
        .or_insert(json!([]))
        .as_array_mut()
        .ok_or_else(|| error("invalid-record-collection"))?;
    let index = list
        .iter()
        .position(|v| v.get(id_field).and_then(Value::as_str) == Some(id));
    match (field, next) {
        (None, None) => {
            if let Some(i) = index {
                list.remove(i);
            }
        }
        (None, Some(v)) => {
            if let Some(i) = index {
                list[i] = v;
            } else {
                list.push(v);
            }
        }
        (Some(field), next) => {
            let i = if let Some(i) = index {
                i
            } else {
                list.push(json!({id_field:id}));
                list.len() - 1
            };
            patch(&mut list[i], field, next)?;
        }
    }
    Ok(())
}
pub(in crate::persistent_store) fn apply(
    tx: &Transaction<'_>,
    generation: &str,
    key: &UnitKey,
    value: &UnitValue,
) -> StoreResult<()> {
    if key.components()[0] == "plugin-local" {
        apply_received(tx, generation, key, value).map(|_| ())
    } else {
        apply_remote(tx, generation, key, value)
    }
}

/// Applies a value this device did not commit, which brings no owner head for the assets it changes.
fn apply_remote(tx: &Transaction<'_>, generation: &str, key: &UnitKey, value: &UnitValue) -> StoreResult<()> {
    let owners = AffectedOwners::of_unit(tx, generation, key)?;
    apply_value(tx, generation, key, value, false)?;
    owners.release_changed(tx, generation)
}

pub(in crate::persistent_store) fn apply_received(
    tx: &Transaction<'_>, generation: &str, key: &UnitKey, value: &UnitValue,
) -> StoreResult<bool> {
    let changed = plugin_storage_changed(tx, generation, key, value)?;
    apply_remote(tx, generation, key, value)?;
    let p = key.components();
    if changed && p[0] == "plugin-local" {
        plugin_values::advance_remote_sequence(tx, &p[1], &p[2], &p[3])?;
    }
    Ok(changed)
}

fn plugin_storage_changed(tx: &Transaction<'_>, generation: &str, key: &UnitKey, value: &UnitValue) -> StoreResult<bool> {
    let p = key.components();
    let current = if p[0] == "plugin-local" {
        if !plugin_participates(tx)? { return Ok(false); }
        plugin_unit_value(tx, &p[1], &p[2], &p[3])?
    } else if p[0] == "plugin" {
        let mut values = BTreeMap::new();
        capture_key(tx, generation, key, &mut values)?;
        values.remove(key).unwrap_or(UnitValue::Deleted)
    } else { return Ok(false); };
    Ok(!value_parts::same_content(tx, &current, value)?)
}
/// The character whose detail `apply` patches for this key, when the patch
/// touches nothing else.
pub(in crate::persistent_store) fn character_detail_key(key: &UnitKey) -> Option<String> {
    let mut p = key.components();
    (matches!(p[0].as_str(), "character") && known(key)).then(|| p.swap_remove(1))
}
pub(in crate::persistent_store) fn character_detail(
    tx: &Transaction<'_>,
    generation: &str,
    id: &str,
) -> StoreResult<Value> {
    record_value(tx, generation, character_owner(id))?.ok_or_else(|| error("parent-missing"))
}
/// Patches a held character detail the way `apply` would, for a key that
/// `character_detail_key` accepts.
pub(in crate::persistent_store) fn patch_character_detail(
    tx: &Transaction<'_>,
    detail: &mut Value,
    key: &UnitKey,
    value: &UnitValue,
) -> StoreResult<()> {
    patch_character(detail, &key.components(), json_value_resolved(tx, value)?, false)
}
/// Writes one field of an existing record that is not kept in the compact body.
fn write_record_field(
    tx: &Transaction<'_>,
    generation: &str,
    owner: RecordOwner<'_>,
    field: &str,
    next: Option<&Value>,
) -> StoreResult<()> {
    if !query::record_exists(tx, generation, owner)? {
        return Err(error("parent-missing"));
    }
    let value = next.map(serde_json::to_vec).transpose()?;
    record_fields::write_field(tx, generation, owner, field, value.as_deref())?;
    Ok(())
}
/// A batch touching catalog fields publishes one compact edit and refreshes the summary.
fn patch_character_fields(
    tx: &Transaction<'_>,
    generation: &str,
    id: &str,
    edits: Vec<(Vec<String>, Option<Value>)>,
    local: bool,
) -> StoreResult<()> {
    if edits.is_empty() {
        return Ok(());
    }
    if edits.iter().any(|(p, _)| record_fields::compact_only(RecordFamily::Character, &p[2])) {
        let owner = character_owner(id);
        if !query::record_exists(tx, generation, owner)? { return Err(error("parent-missing")); }
        let mut fields = Vec::with_capacity(edits.len());
        for (mut p, next) in edits {
            let field = p.swap_remove(2);
            let next = if field == "statics" { Some(statics_value(tx, generation, id, next, local)?) } else { next };
            fields.push((field, next.as_ref().map(serde_json::to_vec).transpose()?));
        }
        record_fields::write_catalog_fields(tx, generation, owner,
            fields.iter().map(|(name, bytes)| (name.as_str(), bytes.as_deref())))?;
        return commit::refresh_character_catalog(tx, generation, id);
    }
    for (p, next) in edits {
        let next = if p[2] == "statics" { Some(statics_value(tx, generation, id, next, local)?) } else { next };
        write_record_field(tx, generation, character_owner(id), &p[2], next.as_ref())?;
        match p[2].as_str() {
            "lastInteraction" => {
                tx.execute(
                    "UPDATE characters SET recent_at=?3 WHERE generation=?1 AND character_id=?2",
                    params![generation, id, next.as_ref().and_then(Value::as_i64).unwrap_or_default()],
                )?;
            }
            "trashTime" => {
                tx.execute(
                    "UPDATE characters SET trashed=?3,trash_time=?4 WHERE generation=?1 AND character_id=?2",
                    params![generation, id, next.is_some(), next.as_ref().and_then(Value::as_i64)],
                )?;
            }
            _ => {}
        }
    }
    Ok(())
}
/// The `statics` a unit writes. One received from another device keeps this device's stored
/// `messages`.
fn statics_value(tx: &Transaction<'_>, generation: &str, id: &str, next: Option<Value>, local: bool) -> StoreResult<Value> {
    let messages = if local {
        None
    } else {
        record_field(tx, generation, character_owner(id), "statics")?
            .and_then(|mut statics| statics.get_mut("messages").map(Value::take))
    };
    let mut next = next.unwrap_or(json!({}));
    if let Some(messages) = messages {
        patch(&mut next, "messages", Some(messages))?;
    }
    Ok(next)
}
fn patch_character(v: &mut Value, p: &[String], next: Option<Value>, local: bool) -> StoreResult<()> {
    if p[2] == "statics" {
        let messages = if local {
            None
        } else {
            v.get("statics").and_then(|v| v.get("messages")).cloned()
        };
        let mut next = next.unwrap_or(json!({}));
        if let Some(messages) = messages {
            patch(&mut next, "messages", Some(messages))?;
        }
        patch(v, "statics", Some(next))?;
    } else {
        patch(v, &p[2], next)?;
    }
    Ok(())
}
fn apply_value(
    tx: &Transaction<'_>,
    generation: &str,
    key: &UnitKey,
    value: &UnitValue,
    local: bool,
) -> StoreResult<()> {
    if !local && !known(key) {
        return Ok(());
    }
    let p = key.components();
    if p[0] == "messages" {
        if matches!(value, UnitValue::Deleted) {
            return Ok(());
        }
        return super::super::message_pages::apply_manifest(tx, generation, &p[1], &p[2], value);
    }
    if p[0] == "archive" {
        if matches!(value, UnitValue::Deleted) {
            tx.execute("UPDATE characters SET archived_object=NULL WHERE generation=?1 AND character_id=?2",params![generation,p[1]])?;
        } else {
            let mut archived = archive_metadata(tx, value)?;
            if let Some(mut local) =
                super::super::archive::read_archived_object(tx, generation, &p[1])?
            {
                local.shared_object_hash = archived.shared_object_hash;
                local.shared_asset_hashes = archived.shared_asset_hashes;
                local.archived_at = archived.archived_at;
                archived = local;
            }
            let name = record_field(tx, generation, character_owner(&p[1]), "name")?;
            let kind = record_field(tx, generation, character_owner(&p[1]), "type")?;
            let marker = super::super::archive::marker_detail(
                &p[1],
                name.as_ref().and_then(Value::as_str).unwrap_or_default(),
                kind.as_ref().and_then(Value::as_str).unwrap_or("character"),
            );
            commit::delete_character_contents(tx, generation, &p[1])?;
            let record = commit::write_record_text(tx, generation, character_owner(&p[1]), &serde_json::to_vec(&marker)?)?;
            tx.execute("UPDATE characters SET archived_object=?3,compact_detail=?4,external_fields=?5,conversation_count=0 WHERE generation=?1 AND character_id=?2",params![generation,p[1],serde_json::to_string(&archived)?,record.compact,record.external_fields])?;
        }
        return Ok(());
    }
    if p[0] == "plugin-local" {
        if !plugin_participates(tx)? { return Ok(()); }
        if !matches!(p[2].as_str(), "string" | "json") {
            return Err(error("plugin-local-namespace-invalid"));
        }
        if let Some(info) = validate_plugin_unit(tx, &p[2], value)? {
            let (clock, writer): (String, String) = tx.query_row(
                "SELECT write_clock,writer_id FROM plugin_device_storage WHERE owner=?1 AND space=?2 AND key=?3",
                params![p[1], p[2], p[3]], |row| Ok((row.get(0)?, row.get(1)?))).optional()?.unwrap_or(("0".into(), String::new()));
            plugin_values::write_reserved(tx, &p[1], &p[2], &p[3], info.byte_length, &clock, &writer, |output| {
                let mut decoder = plugin_text::Decoder::new(output, plugin_text::MAX_VALUE_BYTES);
                value_parts::stream_plugin_text(tx, value, &mut decoder)?;
                if decoder.finish()? != info { return Err(error("invalid-large-unit")); }
                Ok(())
            })?;
            return plugin_values::admit_structure_row(tx, &p[1], &p[2], &p[3], plugin_text::MAX_VALUE_BYTES);
        }
    }
    if receive_map(tx, key, value, Some((tx, generation)))? { return Ok(()); }
    let next = json_value_resolved(tx, value)?;
    match p[0].as_str() {
        "root"
        | "toggle"
        | "variable"
        | "preset-protected"
        | "persona"
        | "appearance-preset"
        | "record" => {
            apply_root_unit(tx, generation, &p, next)?;
        }
        "character" => patch_character_fields(tx, generation, &p[1], vec![(p.clone(), next)], local)?,
        "conversation" => {
            let owner = conversation_owner(&p[1], &p[2]);
            if !query::record_exists(tx, generation, owner)? { return Err(error("parent-missing")); }
            let body = next.as_ref().map(serde_json::to_vec).transpose()?;
            if !local && p[3] == record_fields::MAP_FIELD {
                if let Some(bytes) = body.as_deref() {
                    if record_fields::receive_whole_map(tx, generation, owner, bytes)? { return Ok(()); }
                }
            }
            record_fields::write_conversation_field(tx, generation, owner, &p[3], body.as_deref())?;
            if p[3] == "name" {
                tx.execute("UPDATE conversations SET name=?4 WHERE generation=?1 AND character_id=?2 AND conversation_id=?3",params![generation,p[1],p[2],next.as_ref().and_then(Value::as_str).unwrap_or_default()])?;
            } else if p[3] == "lastDate" {
                tx.execute("UPDATE conversations SET recent_at=?4 WHERE generation=?1 AND character_id=?2 AND conversation_id=?3",params![generation,p[1],p[2],next.as_ref().and_then(Value::as_i64).unwrap_or_default()])?;
            }
        }
        "preset" => {
            let owner = preset_owner(&p[1]);
            if record_fields::compact_only(RecordFamily::Preset, &p[2]) {
                if !query::record_exists(tx, generation, owner)? { return Err(error("parent-missing")); }
                let value = next.as_ref().map(serde_json::to_vec).transpose()?;
                record_fields::write_catalog_fields(tx, generation, owner, [(p[2].as_str(), value.as_deref())])?;
                let preset = commit::catalog_fields(tx, generation, owner, &["name", "image"])?;
                tx.execute(
                    "UPDATE bot_presets SET name=?3,image=?4 WHERE generation=?1 AND preset_id=?2",
                    params![generation, p[1], preset.get("name").and_then(Value::as_str).unwrap_or_default(), preset.get("image").and_then(Value::as_str)],
                )?;
            } else {
                write_record_field(tx, generation, owner, &p[2], next.as_ref())?;
            }
        }
        "exists" => {
            if next.is_none() {
                match p[1].as_str() {
                    "character" => commit::delete_character(tx, generation, &p[2])?,
                    "conversation" => {
                        let present: bool = tx.query_row(
                            "SELECT EXISTS(SELECT 1 FROM conversations WHERE generation=?1 AND character_id=?2 AND conversation_id=?3)",
                            params![generation, p[2], p[3]],
                            |r| r.get(0),
                        )?;
                        commit::apply_conversation_mutation(
                            tx,
                            generation,
                            &super::super::ConversationMutation::Delete {
                                character_id: p[2].clone(),
                                conversation_id: p[3].clone(),
                            },
                        )?;
                        if present {
                            commit::reset_stale_chat_page(tx, generation, &p[2])?;
                        }
                    }
                    "preset" => {
                        record_fields::delete_record(tx, generation, preset_owner(&p[2]))?;
                        tx.execute(
                            "DELETE FROM bot_presets WHERE generation=?1 AND preset_id=?2",
                            params![generation, p[2]],
                        )?;
                    }
                    collection => {
                        let collection = match collection {
                            "persona" => "personas",
                            "appearance-preset" => "appearancePresets",
                            other => other,
                        };
                        apply_root_unit(tx, generation, &[String::from("record"), collection.to_owned(), p[2].clone()], None)?;
                    }
                }
            } else {
                match p[1].as_str() {
                    "character" => {
                        let present: bool = tx.query_row(
                            "SELECT EXISTS(SELECT 1 FROM characters WHERE generation=?1 AND character_id=?2)",
                            params![generation, p[2]],
                            |r| r.get(0),
                        )?;
                        if !present {
                            // `chatPage` never syncs, so a character first seen here
                            // selects its first conversation, as a new upstream one does.
                            commit::put_character_detail(
                                tx,
                                generation,
                                &json!({"chaId":p[2],"name":"","type":next.unwrap().get("type").cloned().unwrap_or(json!("character")),"chatPage":0}),
                            )?;
                        }
                    }
                    "conversation" => {
                        let present: bool = tx.query_row(
                            "SELECT EXISTS(SELECT 1 FROM conversations WHERE generation=?1 AND character_id=?2 AND conversation_id=?3)",
                            params![generation, p[2], p[3]],
                            |r| r.get(0),
                        )?;
                        // A replacement writes characters before their conversations, and
                        // no later unit has to recount them.
                        if !present {
                            let body = serde_json::to_vec(&json!({"id":p[3],"name":""}))?;
                            let record = commit::write_record_text(tx, generation, conversation_owner(&p[2], &p[3]), &body)?;
                            tx.execute(
                                "INSERT INTO conversations (generation,character_id,conversation_id,configured_index,
                                     recent_at,name,message_count,compact_detail,external_fields)
                                 VALUES(?1,?2,?3,0,0,'',0,?4,?5)",
                                params![generation, p[2], p[3], record.compact, record.external_fields],
                            )?;
                            commit::refresh_character_summary(tx, generation, &p[2])?;
                        }
                    }
                    "preset" => {
                        let present: bool = tx.query_row(
                            "SELECT EXISTS(SELECT 1 FROM bot_presets WHERE generation=?1 AND preset_id=?2)",
                            params![generation, p[2]],
                            |r| r.get(0),
                        )?;
                        if !present {
                            let body = serde_json::to_vec(&json!({"id":p[2],"name":""}))?;
                            let record = commit::write_record_text(tx, generation, preset_owner(&p[2]), &body)?;
                            tx.execute(
                                "INSERT INTO bot_presets (generation,preset_id,configured_index,name,image,compact_value,external_fields)
                                 VALUES(?1,?2,0,'',NULL,?3,?4)",
                                params![generation, p[2], record.compact, record.external_fields],
                            )?;
                        }
                    }
                    "persona" => {
                        // Fields can arrive in a later receive than the membership.
                        if root_member(tx, generation, "personas", Some("id"), &p[2], |_| Ok(()))?.is_none() {
                            let unit = [String::from("record"), String::from("personas"), p[2].clone()];
                            apply_root_unit(tx, generation, &unit, Some(json!({"id":p[2]})))?;
                        }
                    }
                    "appearance-preset" => {
                        // Fields can arrive in a later receive than the membership.
                        if root_member(tx, generation, "appearancePresets", Some("id"), &p[2], |_| Ok(()))?.is_none() {
                            let unit = [String::from("record"), String::from("appearancePresets"), p[2].clone()];
                            apply_root_unit(tx, generation, &unit, Some(json!({"id":p[2]})))?;
                        }
                    }
                    _ => {}
                }
            }
        }
        "order" => {
            if p[1] == "characters" {
                apply_root_unit(tx, generation, &[String::from("root"), String::from("characterOrder")], next)?;
            } else if p[1] == "conversations" {
                let owner = character_owner(&p[2]);
                let stored = record_field(tx, generation, owner, "chatFolders")?.is_some();
                let folders = next.and_then(|mut v| v.get_mut("folders").map(Value::take));
                if stored || folders.as_ref().is_some_and(|value| value.as_array().is_none_or(|items| !items.is_empty())) {
                    write_record_field(tx, generation, owner, "chatFolders", folders.as_ref())?;
                }
                commit::refresh_character_summary(tx, generation, &p[2])?;
            }
        }
        "plugin" => {
            let mutation = if let Some(value) = next {
                super::super::PluginStorageMutation::Set {
                    owner: p[1].clone(),
                    key: p[2].clone(),
                    value,
                }
            } else {
                super::super::PluginStorageMutation::Delete {
                    owner: p[1].clone(),
                    key: p[2].clone(),
                }
            };
            commit::apply_plugin_storage_mutation(tx, generation, &mutation)?;
        }
        "asset" | "inlay" => {
            if let Some(v) = next {
                let alias: super::super::AssetAlias = serde_json::from_value(v)?;
                if alias.kind != p[0] || alias.key != p[1] {
                    return Err(error("alias-identity-mismatch"));
                }
                commit::put_asset_alias(tx, generation, &alias)?;
            } else {
                tx.execute(
                    "DELETE FROM asset_aliases WHERE generation=?1 AND kind=?2 AND logical_key=?3",
                    params![generation, p[0], p[1]],
                )?;
            }
        }
        "plugin-local" => {
            let value = next
                .as_ref()
                .map(|v| {
                    v.as_str()
                        .ok_or_else(|| error("plugin-local-value-invalid"))
                })
                .transpose()?;
            tx.execute("INSERT INTO plugin_device_storage VALUES(?1,?2,?3,?4,?5,?6,'0','',NULL,NULL,NULL) ON CONFLICT(owner,space,key) DO UPDATE SET value=excluded.value,byte_size=excluded.byte_size,tombstone=excluded.tombstone",params![p[1],p[2],p[3],value,value.map(str::len).unwrap_or(0) as i64,i64::from(value.is_none())])?;
            plugin_values::admit_structure_row(tx, &p[1], &p[2], &p[3], plugin_text::MAX_VALUE_BYTES)?;
        }
        "hypa" => apply_hypa(tx, &p[1], next)?,
        _ => {}
    }
    Ok(())
}
fn apply_hypa(tx: &Connection, key: &str, next: Option<Value>) -> StoreResult<()> {
    use base64::Engine;
    let v = next.unwrap_or(json!({}));
    let vector = v
        .get("vector")
        .and_then(Value::as_str)
        .map(|s| {
            base64::engine::general_purpose::URL_SAFE_NO_PAD
                .decode(s)
                .map_err(error)
        })
        .transpose()?;
    tx.execute("INSERT INTO hypa_embeddings VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,'0','',NULL,NULL,NULL) ON CONFLICT(cache_key) DO UPDATE SET producer=excluded.producer,model=excluded.model,endpoint=excluded.endpoint,preprocess_version=excluded.preprocess_version,dimensions=excluded.dimensions,vector=excluded.vector,metadata=excluded.metadata,tombstone=excluded.tombstone",params![key,v.get("producer").and_then(Value::as_str).unwrap_or_default(),v.get("model").and_then(Value::as_str).unwrap_or_default(),v.get("endpoint").and_then(Value::as_str),v.get("preprocessVersion").and_then(Value::as_i64).unwrap_or(0),v.get("dimensions").and_then(Value::as_i64).unwrap_or(1),vector,v.get("metadata").and_then(Value::as_str),i64::from(v.as_object().is_none_or(Map::is_empty))])?;
    Ok(())
}

pub(in crate::persistent_store) fn device_replacement_changes(
    tx: &Transaction<'_>,
    replacement: &device_store::sections::FrozenBackupSections,
) -> StoreResult<Vec<(UnitKey, UnitValue)>> {
    use device_store::sections::{FrozenBackupSections, SectionValueRow};
    use base64::Engine;
    fn units(tx: &Connection, rows: &FrozenBackupSections, local: bool) -> StoreResult<BTreeMap<UnitKey, UnitValue>> {
        let mut values = BTreeMap::new();
        for row in &rows.hypa {
            let value = match &row.value {
                SectionValueRow::Hypa { producer, model, endpoint, preprocess_version, dimensions, vector, metadata } => unit_value(
                    tx,
                    &json!({"producer":producer,"model":model,"endpoint":endpoint,"preprocessVersion":preprocess_version,"dimensions":dimensions,
                        "vector":base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(vector),"metadata":metadata}),
                )?,
                SectionValueRow::Tombstone { .. } => UnitValue::Deleted,
                _ => return Err(error("replacement-hypa-row-invalid")),
            };
            values.insert(unit_key(&["hypa", &row.key1])?, value);
        }
        for row in &rows.local_plugins {
            let value = match &row.value {
                SectionValueRow::Plugin { space, value } => {
                    let prefix = if space == "json" { structure::read_prefix(value.as_bytes())? } else { None };
                    encode_plugin_unit(tx, value.as_bytes(), prefix)?
                }
                SectionValueRow::PluginObject { object, structure: parts, .. } => {
                    if local { plugin_unit_value(tx, &row.key1, &row.key2, &row.key3)? }
                    else {
                        let parts: Vec<String> = parts.iter().flatten().map(|part| hex::encode(part.content_sha256)).collect();
                        let (rowid, _) = plugin_text::object_row(tx, &object.hash)?;
                        value_parts::encode_bytes(tx, &parts, |output| {
                            let mut input = tx.blob_open(rusqlite::MAIN_DB, "message_page_objects", "body", rowid, true)?;
                            if std::io::copy(&mut input, output)? != object.encoded_length {
                                return Err(error("replacement-plugin-row-invalid"));
                            }
                            Ok(())
                        })?
                    }
                }
                SectionValueRow::Tombstone { .. } => UnitValue::Deleted,
                _ => return Err(error("replacement-plugin-row-invalid")),
            };
            values.insert(unit_key(&["plugin-local", &row.key1, &row.key2, &row.key3])?, value);
        }
        Ok(values)
    }
    let before = units(tx, &device_store::sections::capture_replacement_device_rows(tx)?, true)?;
    let after = units(tx, replacement, false)?;
    let mut keys: BTreeSet<_> = before.keys().chain(after.keys()).cloned().collect();
    let mut statement = tx.prepare("SELECT key FROM lww_units WHERE json_extract(key,'$[0]') IN ('hypa','plugin-local')")?;
    let stored = statement.query_map([], |row| row.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
    for key in stored { keys.insert(wire(key.try_into())?); }
    let mut changes = vec![];
    for key in keys {
        let value = after.get(&key).cloned().unwrap_or(UnitValue::Deleted);
        let prior = read_unit(tx, &key)?.map(|(_, value)| value)
            .or_else(|| before.get(&key).cloned()).unwrap_or(UnitValue::Deleted);
        #[cfg(test)]
        count_work();
        if !value_parts::same_content(tx, &prior, &value)? { changes.push((key, value)); }
    }
    Ok(changes)
}

pub(in crate::persistent_store) fn capture_device_changes(
    tx: &Transaction<'_>,
    stamp: &Stamp,
    publishes: bool,
) -> StoreResult<()> {
    use base64::Engine;
    let publish = publishes.then_some(authority(tx)?);
    let revision: i64 = tx.query_row(
        "SELECT revision FROM device_change_context WHERE singleton=1",
        [],
        |r| r.get(0),
    )?;
    let rows: Vec<(String, String, String, String)> = {
        let mut s =
            tx.prepare("SELECT section,key1,key2,key3 FROM device_changes WHERE revision=?1")?;
        let v = s
            .query_map([revision], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
            })?
            .collect::<Result<_, _>>()?;
        v
    };
    for (section, k1, k2, k3) in rows {
        let (key, value) = if section == "hypa" {
            let row:Option<(String,String,Option<String>,i64,i64,Option<Vec<u8>>,Option<String>,bool)>=tx.query_row("SELECT producer,model,endpoint,preprocess_version,dimensions,vector,metadata,tombstone FROM hypa_embeddings WHERE cache_key=?1",[&k1],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?,r.get(6)?,r.get(7)?))).optional()?;
            let value = match row {
                Some((
                    producer,
                    model,
                    endpoint,
                    preprocess,
                    dimensions,
                    vector,
                    metadata,
                    false,
                )) => unit_value(
                    tx,
                    &json!({"producer":producer,"model":model,"endpoint":endpoint,"preprocessVersion":preprocess,"dimensions":dimensions,"vector":vector.map(|v|base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(v)),"metadata":metadata}),
                )?,
                _ => UnitValue::Deleted,
            };
            (unit_key(&["hypa", &k1])?, value)
        } else {
            let value = plugin_unit_value(tx, &k1, &k2, &k3)?;
            (unit_key(&["plugin-local", &k1, &k2, &k3])?, value)
        };
        #[cfg(test)]
        count_work();
        if let Some((_, old)) = read_unit(tx, &key)? {
            if value_parts::same_content(tx, &old, &value)? { continue; }
        }
        put_unit(
            tx,
            &key,
            stamp,
            &value,
            &Uuid::new_v4().to_string(),
            publish,
        )?;
    }
    Ok(())
}
fn validate_plugin_unit(db: &Connection, space: &str, value: &UnitValue) -> StoreResult<Option<plugin_text::TextInfo>> {
    let UnitValue::Object { descriptor, .. } = value else {
        if let Some(Value::String(text)) = json_value(value)? {
            if space == "json" && structure::read_prefix(text.as_bytes())?.is_some_and(|prefix| !prefix.parts.is_empty()) {
                return Err(error("invalid-large-unit"));
            }
        }
        return Ok(None);
    };
    // A binary part is named by the text itself. Check the combined descriptor
    // only after the text is decoded, including for values held while disabled.
    let (info, prefix) = structure::unit_prefix(space == "json", |output| {
        value_parts::stream_plugin_text(db, value, output)
    }).map_err(|failure| {
        if failure.to_string().contains("too large") || failure.to_string() == "unit-object-body-required" {
            failure
        } else { error("invalid-large-unit") }
    })?;
    let mut extra = Vec::new();
    if let Some(prefix) = prefix {
        if info.encoded_length.checked_add(prefix.bytes).is_none_or(|size| size > plugin_text::MAX_VALUE_BYTES) {
            return Err(error("plugin device value is too large"));
        }
        extra = prefix.parts;
    }
    if value_parts::read_list(db, descriptor, false, &extra).map_err(|_| error("invalid-large-unit"))?.is_none() {
        if extra.is_empty() && info.encoded_length <= MAX_INLINE_UNIT_BYTES as u64 {
            return Err(error("invalid-large-unit"));
        }
        extra.sort();
        extra.dedup();
        let expected = RecordDescriptor { dependencies: extra, ..RecordDescriptor::content(info.hash.clone()) };
        if *descriptor != expected { return Err(error("invalid-large-unit")); }
    }
    Ok(Some(info))
}

fn encode_plugin_unit(db: &Connection, input: impl std::io::Read, prefix: Option<structure::StructurePrefix>) -> StoreResult<UnitValue> {
    let parts = prefix.map(|prefix| prefix.parts).unwrap_or_default();
    value_parts::encode_bytes(db, &parts, |output| {
        plugin_text::encode(input, output, plugin_text::MAX_VALUE_BYTES)?;
        Ok(())
    })
}

pub(in crate::persistent_store) fn plugin_unit_value(db: &Connection, owner: &str, space: &str, key: &str) -> StoreResult<UnitValue> {
    let row: Option<(i64, i64)> = db.query_row(
        "SELECT rowid,byte_size FROM plugin_device_storage WHERE owner=?1 AND space=?2 AND key=?3 AND tombstone=0",
        params![owner, space, key], |row| Ok((row.get(0)?, row.get(1)?))).optional()?;
    let Some((rowid, size)) = row else { return Ok(UnitValue::Deleted); };
    if size < 0 { return Err(error("plugin device size is invalid")); }
    let prefix = if space == "json" && size >= structure::MIN_TEXT_BYTES {
        structure::row_prefix(db, "main", rowid)?
    } else { None };
    let input = db.blob_open(rusqlite::MAIN_DB, "plugin_device_storage", "value", rowid, true)?;
    encode_plugin_unit(db, input, prefix)
}
const PLAYGROUND_CHARACTER_ID: &str = "§playground";

pub(in crate::persistent_store) fn refresh_orders(
    tx: &Transaction<'_>,
    generation: &str,
    changed: &[UnitKey],
) -> StoreResult<()> {
    refresh_orders_charged(tx, generation, changed, None)
}

pub(in crate::persistent_store) fn refresh_orders_charged(
    tx: &Transaction<'_>, generation: &str, changed: &[UnitKey], mut written: Option<&mut dyn FnMut(i64) -> StoreResult<()>>,
) -> StoreResult<()> {
    let mut scopes = BTreeSet::new();
    for key in changed {
        let p = key.components();
        let scope = match p[0].as_str() {
            "order" => Some(key.clone()),
            "exists" => Some(match p[1].as_str() {
                "character" => unit_key(&["order", "characters"])?,
                "conversation" => unit_key(&["order", "conversations", &p[2]])?,
                "preset" => unit_key(&["order", "presets"])?,
                "persona" => unit_key(&["order", "personas"])?,
                "appearance-preset" => unit_key(&["order", "appearancePresets"])?,
                other => unit_key(&["order", other])?,
            }),
            "record" => Some(unit_key(&["order", &p[1]])?),
            "plugin" => Some(unit_key(&["order", "plugin-storage", &p[1]])?),
            "character" if p.get(2).is_some_and(|field| field == "trashTime") => {
                Some(unit_key(&["order", "characters"])?)
            }
            _ => None,
        };
        if let Some(scope) = scope {
            scopes.insert(scope);
        }
    }
    let mut rows = Vec::new();
    for scope in scopes {
        if let Some((_, value)) = read_unit(tx, &scope)? {
            rows.push((scope.as_str().to_owned(), serde_json::to_string(&value)?));
        }
    }
    for (key, value) in rows {
        let key: UnitKey = wire(key.try_into())?;
        let p = key.components();
        let value: UnitValue = serde_json::from_str(&value)?;
        let Some(order) = json_value_resolved(tx, &value)? else {
            continue;
        };
        let Some(order) = (if p[1] == "conversations" {
            order.get("ids").and_then(Value::as_array)
        } else {
            order.as_array()
        }) else {
            continue;
        };
        if p[1] == "plugin-storage" {
            let units: Vec<(String, String)> = {
                let mut q=tx.prepare("SELECT key,stamp FROM lww_units WHERE json_extract(key,'$[0]')='plugin' AND json_extract(key,'$[1]')=?1 AND value<>?2")?;
                let rows = q
                    .query_map(
                        params![p[2], serde_json::to_string(&UnitValue::Deleted)?],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )?
                    .collect::<Result<_, _>>()?;
                rows
            };
            let mut live = Vec::new();
            for (key, stamp) in units {
                let key: UnitKey = wire(key.try_into())?;
                live.push(risunest_sync_wire::order::LiveRecord {
                    id: key.components()[2].clone(),
                    creation_stamp: serde_json::from_str(&stamp)?,
                });
            }
            let ids = risunest_sync_wire::order::read_order(
                &order
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect::<Vec<_>>(),
                &live,
                &BTreeSet::new(),
            );
            let positions: Vec<i64> = {
                let mut q = tx.prepare(
                    "SELECT ordinal FROM plugin_storage WHERE generation=?1 AND owner=?2 ORDER BY ordinal,storage_key",
                )?;
                let rows = q
                    .query_map(params![generation, p[2]], |r| r.get(0))?
                    .collect::<Result<_, _>>()?;
                rows
            };
            if positions.len() != ids.len() {
                return Err(error("plugin-order-projection-mismatch"));
            }
            // Owner-local reordering must retain the positions of other owners
            // in the flattened upstream object.
            for (id, position) in ids.iter().zip(positions) {
                if tx.execute("UPDATE plugin_storage SET ordinal=?4 WHERE generation=?1 AND owner=?2 AND storage_key=?3 AND ordinal<>?4",params![generation,p[2],id,position])? > 0 {
                    if let Some(written) = written.as_deref_mut() { written(tx.query_row("SELECT length(CAST(value AS BLOB)) FROM plugin_storage WHERE generation=?1 AND owner=?2 AND storage_key=?3", params![generation,p[2],id], |row| row.get(0))?)?; }
                }
            }
            continue;
        }
        let exists_kind = match p[1].as_str() {
            "characters" => "character",
            "conversations" => "conversation",
            "presets" => "preset",
            "personas" => "persona",
            "appearancePresets" => "appearance-preset",
            other => other,
        };
        let units: Vec<(String, String)> = {
            let scope_filter = if exists_kind == "conversation" {
                "json_extract(u.key,'$[2]')=?3"
            } else {
                "?3 IS NULL"
            };
            let mut s=tx.prepare(&format!("SELECT u.key,u.stamp FROM lww_units u LEFT JOIN lww_retired r ON r.key=u.key WHERE r.key IS NULL AND json_extract(u.key,'$[0]')=?4 AND json_extract(u.key,'$[1]')=?1 AND u.value<>?2 AND {scope_filter}"))?;
            let v = s
                .query_map(
                    params![
                        exists_kind,
                        serde_json::to_string(&UnitValue::Deleted)?,
                        if exists_kind == "conversation" {
                            Some(&p[2])
                        } else {
                            None
                        },
                        if exists_kind == "plugins" {
                            "record"
                        } else {
                            "exists"
                        }
                    ],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )?
                .collect::<Result<_, _>>()?;
            v
        };
        let mut live = Vec::new();
        for (k, stamp) in units {
            let k: UnitKey = wire(k.try_into())?;
            let parts = k.components();
            if exists_kind == "conversation" && parts[2] != p[2] {
                continue;
            }
            live.push(risunest_sync_wire::order::LiveRecord {
                id: parts.last().unwrap().clone(),
                creation_stamp: serde_json::from_str(&stamp)?,
            });
        }
        let ordered = order
            .iter()
            .flat_map(|v| {
                if let Some(id) = v.as_str() {
                    vec![id.to_owned()]
                } else {
                    v.get("data")
                        .and_then(Value::as_array)
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect()
                }
            })
            .collect::<Vec<_>>();
        let ids = risunest_sync_wire::order::read_order(&ordered, &live, &BTreeSet::new());
        if p[1] == "characters" {
            // Trashed characters keep their configured index for the trash
            // view but stay out of the order the sidebar shows. So does the
            // app-owned playground character, which the Playground menu opens.
            let trashed: BTreeSet<String> = {
                let mut s = tx.prepare(
                    "SELECT character_id FROM characters WHERE generation=?1 AND trashed=1",
                )?;
                let v = s
                    .query_map([generation], |r| r.get(0))?
                    .collect::<Result<_, _>>()?;
                v
            };
            let valid = ids
                .iter()
                .filter(|id| !trashed.contains(*id) && id.as_str() != PLAYGROUND_CHARACTER_ID)
                .cloned()
                .collect::<BTreeSet<_>>();
            let mut seen = BTreeSet::new();
            let mut projected = Vec::new();
            for entry in order {
                if let Some(id) = entry.as_str() {
                    if valid.contains(id) && seen.insert(id.to_owned()) {
                        projected.push(entry.clone());
                    }
                } else if let Some(data) = entry.get("data").and_then(Value::as_array) {
                    let mut folder = entry.clone();
                    let filtered = data
                        .iter()
                        .filter_map(Value::as_str)
                        .filter(|id| valid.contains(*id) && seen.insert((*id).to_owned()))
                        .map(|id| json!(id))
                        .collect::<Vec<_>>();
                    patch(&mut folder, "data", Some(json!(filtered)))?;
                    projected.push(folder);
                }
            }
            for id in &ids {
                if valid.contains(id) && seen.insert(id.clone()) {
                    projected.push(json!(id));
                }
            }
            set_character_order(tx, generation, &Value::Array(projected))?;
            if let Some(written) = written.as_deref_mut() { written(root_bytes(tx, generation)?)?; }
        }
        for (i, id) in ids.iter().enumerate() {
            match p[1].as_str() {
                "characters" => {
                    if tx.execute("UPDATE characters SET configured_index=?3 WHERE generation=?1 AND character_id=?2 AND configured_index<>?3",params![generation,id,i as i64])? > 0 {
                        if let Some(written) = written.as_deref_mut() { written(query::record_bytes(tx, generation, character_owner(id))?)?; }
                    }
                }
                "conversations" => {
                    if tx.execute("UPDATE conversations SET configured_index=?4 WHERE generation=?1 AND character_id=?2 AND conversation_id=?3 AND configured_index<>?4",params![generation,p[2],id,i as i64])? > 0 {
                        if let Some(written) = written.as_deref_mut() { written(query::record_bytes(tx, generation, conversation_owner(&p[2], id))?)?; }
                    }
                }
                "presets" => {
                    if tx.execute("UPDATE bot_presets SET configured_index=?3 WHERE generation=?1 AND preset_id=?2 AND configured_index<>?3",params![generation,id,i as i64])? > 0 {
                        if let Some(written) = written.as_deref_mut() { written(query::record_bytes(tx, generation, preset_owner(id))?)?; }
                    }
                }
                _ => {}
            }
        }
        if matches!(
            p[1].as_str(),
            "personas" | "appearancePresets" | "modules" | "loadouts" | "customModels" | "plugins"
        ) {
            sort_root_records(tx, generation, &p[1], &ids)?;
            if let Some(written) = written.as_deref_mut() { written(root_bytes(tx, generation)?)?; }
        }
    }
    Ok(())
}

fn root_bytes(db: &Connection, generation: &str) -> StoreResult<i64> {
    let header = root_store::read_header(db, generation)?;
    Ok(header.map_or(0, |header| i64::try_from(header.byte_size).unwrap_or(i64::MAX)))
}

/// Folds a conversation's ranges into edits against the stored manifest,
/// clamping each one to the count the earlier ones leave, as the commit applies
/// them. Ranges that change nothing are dropped.
fn conversation_edits(
    db: &Connection,
    generation: &str,
    char_id: &str,
    conv: &str,
    ranges: &[(i64, i64, i64)],
    before: bool,
) -> StoreResult<Option<Vec<super::super::message_pages::MessageEdit>>> {
    if before {
        return Ok(None);
    }
    let body:Option<Vec<u8>>=db.query_row("SELECT body FROM message_page_manifests WHERE generation=?1 AND character_id=?2 AND conversation_id=?3",params![generation,char_id,conv],|r|r.get(0)).optional()?;
    let Some(body) = body else {
        return Ok(None);
    };
    let old = {
        let result = risunest_external_storage_format::message_pages::MessageManifest::decode(&body);
        #[cfg(test)]
        crate::persistent_store::hash_work::decoded("native_manifest_decode_identity", &body, &result);
        result
    }
        .map_err(error)?
        .message_count
        .0;
    let mut count = i64::try_from(old).map_err(error)?;
    let mut edits = Vec::new();
    for &(start, deleted, inserted) in ranges {
        let start = start.clamp(0, count);
        let deleted = deleted.clamp(0, count - start);
        if deleted == 0 && inserted == 0 {
            continue;
        }
        edits.push(super::super::message_pages::MessageEdit {
            start,
            delete_count: deleted,
            insert_count: inserted,
        });
        count = count - deleted + inserted;
    }
    Ok(Some(edits))
}

pub(in crate::persistent_store) fn preserve_local_root(
    db: &Transaction<'_>,
    active: &str,
    staged: &str,
) -> StoreResult<()> {
    ensure_root(db, staged)?;
    for (field, value) in local_root_fields(db, active)? {
        root_store::set_field(db, staged, &field, &value)?;
    }
    Ok(())
}
/// The root fields that are not units, in root order, each as serde_json writes its value.
fn local_root_fields(db: &Connection, generation: &str) -> StoreResult<Vec<(String, Vec<u8>)>> {
    let Some(header) = root_store::read_header(db, generation)? else {
        return Ok(Vec::new());
    };
    let mut local: Vec<(String, Vec<u8>)> = Vec::new();
    if header.exceptional {
        let text = query::root_text(db, generation)?.unwrap_or_default();
        let document = Document::parse(&text, Depth::Limited)?;
        let root = document.value().object()?.ok_or_else(|| error("invalid-root"))?;
        for (name, member) in root.members().filter(|(name, _)| is_local_root_field(name)) {
            let mut value = Vec::new();
            member.write_json(&mut value)?;
            // A repeated name keeps its first place and its last value, as a parse does.
            match local.iter_mut().find(|(old, _)| old == name) {
                Some((_, old)) => *old = value,
                None => local.push((name.to_owned(), value)),
            }
        }
        return Ok(local);
    }
    for field in root_store::read_fields(db, generation)? {
        if !is_local_root_field(&field.name) {
            continue;
        }
        let value = match root_store::read_field(db, generation, &field.name)? {
            RootFieldValue::Json(text) => with_raw(&text, |member| {
                let mut value = Vec::new();
                member.write_json(&mut value)?;
                Ok(value)
            })?,
            _ => serde_json::to_vec(&root_field(db, generation, &field.name)?)?,
        };
        local.push((field.name, value));
    }
    Ok(local)
}
/// Root fields that are not units, which a replacement keeps from this device.
fn is_local_root_field(key: &str) -> bool {
    !ROOT_FIELDS.contains(&key)
        && !matches!(
            key,
            "modules"
                | "plugins"
                | "loadouts"
                | "customModels"
                | "personas"
                | "appearancePresets"
                | "characterOrder"
                | "protectedPresetValues"
                | "explicitGlobalChatVariables"
        )
}
fn capture_plugin_order(
    db: &Connection,
    generation: &str,
    owner: &str,
    out: &mut BTreeMap<UnitKey, UnitValue>,
) -> StoreResult<()> {
    let ids: Vec<String> = {
        let mut q=db.prepare("SELECT storage_key FROM plugin_storage WHERE generation=?1 AND owner=?2 ORDER BY ordinal,storage_key")?;
        let rows = q
            .query_map(params![generation, owner], |r| r.get(0))?
            .collect::<Result<_, _>>()?;
        rows
    };
    add_order(db, out, &["order", "plugin-storage", owner], &ids)
}

type ArchiveObjects = (
    String,
    Vec<u8>,
    risunest_sync_wire::descriptor::RecordDescriptor,
    Vec<(String, Vec<u8>)>,
);
fn archive_objects(archived: &super::super::archive::ArchivedObject) -> StoreResult<ArchiveObjects> {
    use risunest_sync_wire::{
        descriptor::{build_reference_tree, inline_references, RecordDescriptor},
        payload_value,
    };
    let mut archived = archived.clone();
    archived.object_hash = archived.shared_object_hash.clone();
    archived.asset_hashes = archived.shared_asset_hashes.clone();
    let body = payload_value::encode(&serde_json::to_value(&archived)?).map_err(error)?;
    let hash = {
        let hash_input = &body;
        #[cfg(test)]
        crate::persistent_store::hash_work::observe("native_archive", hash_input.len());
        risunest_sync_wire::hash(hash_input)
    };
    let mut descriptor = RecordDescriptor::content(hash.clone());
    let mut dependencies = archived
        .object_roots()
        .map(str::to_owned)
        .collect::<Vec<_>>();
    dependencies.sort();
    dependencies.dedup();
    if inline_references(&dependencies).map_err(error)? {
        descriptor.dependencies = dependencies;
    } else {
        let (root, objects) = {
            let result = build_reference_tree(&dependencies, false);
            #[cfg(test)]
            crate::persistent_store::hash_work::reference_creation(&result);
            result
        }.map_err(error)?;
        descriptor.dependency_root = root;
        return Ok((hash, body, descriptor, objects));
    }
    Ok((hash, body, descriptor, Vec::new()))
}
/// The message objects an archive value of `archived` keeps: its body and the
/// reference tree over its asset roots.
pub(in crate::persistent_store) fn archive_object_hashes(
    archived: &super::super::archive::ArchivedObject,
) -> StoreResult<Vec<String>> {
    let (hash, _, _, objects) = archive_objects(archived)?;
    Ok(std::iter::once(hash).chain(objects.into_iter().map(|(hash, _)| hash)).collect())
}
pub(in crate::persistent_store) fn archive_value(
    db: &Connection,
    archived: &super::super::archive::ArchivedObject,
) -> StoreResult<UnitValue> {
    let (hash, body, descriptor, objects) = archive_objects(archived)?;
    super::super::message_pages::put_object(db, &hash, &body)?;
    for (hash, body) in objects {
        super::super::message_pages::put_object(db, &hash, &body)?;
    }
    {
        let result = UnitValue::object(descriptor);
        #[cfg(test)]
        crate::persistent_store::hash_work::descriptor_creation(&result);
        result
    }.map_err(error)
}
pub(in crate::persistent_store) fn archive_metadata(
    db: &Connection,
    value: &UnitValue,
) -> StoreResult<super::super::archive::ArchivedObject> {
    let UnitValue::Object { descriptor, .. } = value else {
        return Err(error("invalid-archive-value"));
    };
    let body = super::super::message_pages::object_body(db, &descriptor.object_hash)?
        .ok_or_else(|| error("archive-metadata-missing"))?;
    let archived: super::super::archive::ArchivedObject = serde_json::from_slice(&body)?;
    let (_, _, descriptor, _) = archive_objects(&archived)?;
    let expected = {
        let result = UnitValue::object(descriptor);
        #[cfg(test)]
        crate::persistent_store::hash_work::descriptor_creation(&result);
        result
    }.map_err(error)?;
    if expected != *value {
        return Err(error("archive-descriptor-mismatch"));
    }
    Ok(archived)
}
pub(in crate::persistent_store) fn reproject_archived_children(
    tx: &Transaction<'_>,
    generation: &str,
    char_id: &str,
) -> StoreResult<()> {
    let rows: Vec<(String, String)> = {
        let mut q=tx.prepare("SELECT key,value FROM lww_units WHERE (json_extract(key,'$[0]') IN ('character','conversation','messages') AND json_extract(key,'$[1]')=?1) OR (json_extract(key,'$[0]')='order' AND json_extract(key,'$[1]')='conversations' AND json_extract(key,'$[2]')=?1) OR (json_extract(key,'$[0]')='exists' AND json_extract(key,'$[1]')='conversation' AND json_extract(key,'$[2]')=?1)")?;
        let rows = q
            .query_map([char_id], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<Result<_, _>>()?;
        rows
    };
    let mut rows = rows
        .into_iter()
        .map(|(key, value)| {
            Ok((
                wire(key.try_into())?,
                serde_json::from_str::<UnitValue>(&value)?,
            ))
        })
        .collect::<StoreResult<Vec<(UnitKey, UnitValue)>>>()?;
    rows.sort_by_key(|(key, _)| {
        if key.components()[0] == "exists" {
            0
        } else {
            1
        }
    });
    let keys = rows.iter().map(|(key, _)| key.clone()).collect::<Vec<_>>();
    for (key, value) in rows {
        if parent_status(tx, &key)? == "retired" {
            if key.components()[0] == "exists" {
                apply(tx, generation, &key, &UnitValue::Deleted)?;
            }
            continue;
        }
        // A large unit an earlier build stored without its body waits for a later receive.
        if matches!(key.components()[0].as_str(), "character" | "conversation")
            && !super::listed_fields::body_stored(tx, &value)?
        {
            continue;
        }
        if parent_status(tx, &key)? == "ready" {
            apply(tx, generation, &key, &value)?;
        }
    }
    refresh_orders(tx, generation, &keys)?;
    Ok(())
}

pub(in crate::persistent_store) fn shared_archive_character(mut value: Value) -> Value {
    if let Some(object) = value.as_object_mut() {
        object.retain(|key, _| {
            CHARACTER_FIELDS.contains(&key.as_str())
                || matches!(
                    key.as_str(),
                    "chaId"
                        | "type"
                        | "chatFolders"
                        | "statics"
                )
        });
        if let Some(statics) = object.get_mut("statics").and_then(Value::as_object_mut) {
            statics.shift_remove("messages");
        }
    }
    value
}
pub(in crate::persistent_store) fn shared_archive_conversation(mut value: Value) -> Value {
    if let Some(object) = value.as_object_mut() {
        object.retain(|key, _| CONVERSATION_FIELDS.contains(&key.as_str()) || key == "id");
    }
    value
}


#[cfg(test)]
mod hash_work_tests {
    use super::*;
    use crate::persistent_store::hash_work::{reset_hash_work, take_hash_work, DomainWork};
    #[test]
    fn effective_message_range_counts_only_executed_manifest_decode() {
        use risunest_external_storage_format::message_pages::{MessageManifest, MANIFEST_SCHEMA};
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE message_page_manifests(generation TEXT,character_id TEXT,conversation_id TEXT,body BLOB)").unwrap();
        let manifest = MessageManifest { schema: MANIFEST_SCHEMA.into(), message_count: 0.into(), pages: vec![] }.encode().unwrap();
        db.execute("INSERT INTO message_page_manifests VALUES('g','c','chat',?1)", [&manifest.bytes]).unwrap();
        reset_hash_work();
        conversation_edits(&db, "g", "c", "chat", &[(0, 0, 1), (1, 0, 1)], true).unwrap();
        assert!(take_hash_work().domains.is_empty());
        conversation_edits(&db, "g", "c", "chat", &[(0, 0, 1), (1, 0, 1)], false).unwrap();
        let work = take_hash_work();
        assert_eq!(work.domains["native_manifest_decode_identity"], DomainWork { calls: 1, bytes: manifest.bytes.len() as u64 });
        assert!(work.incomplete.is_empty());
    }
}
