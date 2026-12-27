use super::*;
use serde_json::{json, Value};

fn assign_ids(records: &mut [Value]) -> StoreResult<()> {
    let mut seen = std::collections::HashSet::new();
    for record in records {
        let object = record
            .as_object_mut()
            .ok_or_else(|| StoreError::Validation {
                message: "Imported record must be an object".into(),
            })?;
        let id = object
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .map(str::to_owned);
        let id = if let Some(id) = id.filter(|id| seen.insert(id.clone())) {
            id
        } else {
            let id = uuid::Uuid::new_v4().to_string();
            seen.insert(id.clone());
            id
        };
        object.insert("id".into(), json!(id));
    }
    Ok(())
}
fn selected_index(root: &Value, field: &str, records: &[Value]) -> usize {
    match root.get(field) {
        Some(Value::String(id)) => records
            .iter()
            .position(|record| record.get("id").and_then(Value::as_str) == Some(id))
            .unwrap_or(0),
        Some(value) => value.as_u64().unwrap_or(0) as usize,
        None => 0,
    }
    .min(records.len().saturating_sub(1))
}
fn normalize_root(mut root: Value) -> StoreResult<Value> {
    let selected = root.get("selectedPersona").cloned();
    for field in [
        "modules",
        "loadouts",
        "customModels",
        "personas",
        "appearancePresets",
    ] {
        if let Some(records) = root.get_mut(field).and_then(Value::as_array_mut) {
            assign_ids(records)?;
        }
    }
    for module in root
        .get_mut("modules")
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten()
    {
        if let Some(assets) = module.get_mut("assets") {
            super::upstream_stream::fill_asset_extensions(assets);
        }
    }
    let index = {
        let records = root
            .get("personas")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut selection = json!({});
        selection["selectedPersona"] = selected.unwrap_or(json!(0));
        selected_index(&selection, "selectedPersona", &records)
    };
    let mirrors = [
        ("username", "name"),
        ("userIcon", "icon"),
        ("personaPrompt", "personaPrompt"),
        ("userNote", "note"),
    ]
    .into_iter()
    .filter_map(|(key, field)| root.get(key).cloned().map(|value| (field, value)))
    .collect::<Vec<_>>();
    if let Some(personas) = root.get_mut("personas").and_then(Value::as_array_mut) {
        for persona in personas.iter_mut() {
            if let Some(module) = persona.get_mut("embeddedModule") {
                assign_ids(std::slice::from_mut(module))?;
                if let Some(assets) = module.get_mut("assets") {
                    super::upstream_stream::fill_asset_extensions(assets);
                }
            }
        }
        if let Some(persona) = personas.get_mut(index) {
            for (field, value) in mirrors {
                persona[field] = value;
            }
            let id = persona["id"].clone();
            root["selectedPersona"] = id;
        }
    }
    if let Some(presets) = root
        .get("appearancePresets")
        .and_then(Value::as_array)
        .filter(|presets| !presets.is_empty())
    {
        let index = selected_index(&root, "appearancePresetId", presets);
        let fields = super::export::appearance_mirrors()
            .filter_map(|field| root.get(field).cloned().map(|value| (field, value)))
            .collect::<Vec<_>>();
        let preset = &mut root["appearancePresets"][index];
        for (field, value) in fields {
            preset[field] = value;
        }
        let id = preset["id"].clone();
        root["appearancePresetId"] = id;
    }
    // Upstream RisuAI edits only `globalChatVariables`, so a copy an earlier export left
    // in the file is replaced.
    if let Some(value) = root.get("globalChatVariables").cloned() {
        root["explicitGlobalChatVariables"] = value;
    }
    record_protected_preset_values(&mut root);
    Ok(root)
}
/// Records the root's value of every protected preset field, as the TypeScript import does
/// whether or not a preset is selected.
fn record_protected_preset_values(root: &mut Value) {
    for (key, _) in super::export::PRESET_MIRRORS {
        let protected = super::export::protected_preset_flag(key)
            .is_some_and(|flag| root.get(flag).and_then(Value::as_bool).unwrap_or(false));
        if !protected {
            continue;
        }
        if !root
            .get("protectedPresetValues")
            .is_some_and(Value::is_object)
        {
            root["protectedPresetValues"] = json!({});
        }
        match root.get(*key).cloned() {
            Some(value) => root["protectedPresetValues"][*key] = value,
            None => {
                if let Some(values) = root["protectedPresetValues"].as_object_mut() {
                    values.shift_remove(*key);
                }
            }
        }
    }
}
/// The preset the selection addresses, by id or by position. A missing selection is the
/// first preset, and one that names no preset is none.
fn selected_preset(root: &Value, presets: &[Value]) -> Option<usize> {
    match root.get("botPresetsId") {
        Some(Value::String(id)) => presets
            .iter()
            .position(|preset| preset.get("id").and_then(Value::as_str) == Some(id)),
        Some(value) => value
            .as_u64()
            .map(|index| index as usize)
            .filter(|index| *index < presets.len()),
        None => Some(0),
    }
}
fn preserve_preset_mirrors(root: &mut Value, presets: &mut [Value]) {
    if presets.is_empty() {
        return;
    }
    let Some(index) = selected_preset(root, presets) else {
        // The TypeScript import stores a selection that names no preset as an empty id and
        // writes no mirror.
        root["botPresetsId"] = json!("");
        return;
    };
    if let Some(preset) = presets.get_mut(index) {
        for (key, field) in super::export::PRESET_MIRRORS {
            if let Some(value) = root.get(*key).cloned() {
                preset[*field] = value;
            }
        }
        root["botPresetsId"] = preset["id"].clone();
    }
}
impl PersistentStore {
    pub(crate) fn replace_put_upstream_root(
        &mut self,
        staging_id: &str,
        root: &Value,
    ) -> StoreResult<()> {
        commit::require_staging(&self.connection, staging_id)?;
        let mut root = normalize_root(root.clone())?;
        let mut presets: Vec<Value> = {
            let mut q=self.connection.prepare("SELECT preset_id FROM bot_presets WHERE generation=?1 ORDER BY configured_index,preset_id")?;
            let ids = q
                .query_map([staging_id], |r| r.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()?;
            ids.iter()
                .map(|id| {
                    let text = super::query::record_body(&self.connection, staging_id, super::query::preset_owner(id))?;
                    serde_json::from_str(&text).map_err(Into::into)
                })
                .collect::<StoreResult<_>>()?
        };
        if !presets.is_empty() {
            preserve_preset_mirrors(&mut root, &mut presets);
            self.replace_put_presets(staging_id, &presets)?;
        }
        self.replace_put_root(staging_id, &root)
    }
    pub(crate) fn replace_put_upstream_presets(
        &mut self,
        staging_id: &str,
        presets: &[Value],
    ) -> StoreResult<()> {
        commit::require_staging(&self.connection, staging_id)?;
        let mut presets = presets.to_vec();
        assign_ids(&mut presets)?;
        let raw = super::query::root_text(&self.connection, staging_id)?.ok_or_else(|| StoreError::Validation {
            message: "Staging generation does not exist".into(),
        })?;
        let mut root: Value = serde_json::from_str(&raw)?;
        preserve_preset_mirrors(&mut root, &mut presets);
        self.replace_put_presets(staging_id, &presets)?;
        self.replace_put_root(staging_id, &root)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn upstream_identity_assignment_is_confined_to_stage_and_preserves_mirror_edits() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = PersistentStore::open(dir.path()).unwrap();
        let before = store.read_root(None).unwrap().value;
        let stage = store.replace_begin().unwrap().staging_id;
        store.replace_put_upstream_root(&stage,&json!({"botPresetsId":1,"selectedPersona":0,"appearancePresetId":1,"customCSS":".loose-root {}","temperature":0.8,"NAIsettings":{"synthetic":true},"username":"edited","doNotChangeFallbackModels":true,"fallbackModels":["protected"],"personas":[{"id":"persona-kept","name":"stale","embeddedModule":{"assets":[]}},{"id":"persona-kept","name":"duplicate"},{"name":"missing"}],"appearancePresets":[{"id":"appearance-kept","name":"Alpha","customCSS":".alpha {}"},{"id":"appearance-kept","name":"Beta","customCSS":".beta {}"}],"modules":[{"id":"kept"},{"id":"kept"},{}],"loadouts":[{}],"globalChatVariables":{"toggle_synthetic":"1"},"explicitGlobalChatVariables":{"stale":"0"}})).unwrap();
        assert!(store.replace_put_presets(&stage, &[json!({"name":"missing"})]).is_err());
        store
            .replace_put_upstream_presets(
                &stage,
                &[
                    json!({"id":"existing","name":"one"}),
                    json!({"temperature":0.1,"fallbackModels":["preset"]}),
                    json!({"id":"existing","name":"duplicate"}),
                ],
            )
            .unwrap();
        let raw = super::super::query::root_text(&store.connection, &stage).unwrap().unwrap();
        let root: Value = serde_json::from_str(&raw).unwrap();
        let selected = root["botPresetsId"].as_str().unwrap();
        let raw = super::super::query::record_text(&store.connection, &stage, super::super::query::preset_owner(selected))
            .unwrap()
            .unwrap();
        let preset: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(preset["temperature"], 0.8);
        assert_eq!(preset["NAISettings"]["synthetic"], true);
        assert_eq!(preset["fallbackModels"], json!(["protected"]));
        assert_eq!(
            root["protectedPresetValues"]["fallbackModels"],
            json!(["protected"])
        );
        assert_eq!(root["personas"][0]["name"], "edited");
        assert_eq!(root["personas"][0]["id"], "persona-kept");
        assert_eq!(root["selectedPersona"], "persona-kept");
        assert_eq!(root["appearancePresets"][0]["id"], "appearance-kept");
        assert_ne!(root["appearancePresets"][1]["id"], "appearance-kept");
        assert_eq!(root["appearancePresetId"], root["appearancePresets"][1]["id"]);
        assert_eq!(root["appearancePresets"][0]["customCSS"], ".alpha {}");
        assert_eq!(root["appearancePresets"][1]["customCSS"], ".loose-root {}");
        assert!(root["personas"][0]["embeddedModule"]["id"]
            .as_str()
            .is_some());
        assert_eq!(root["modules"][0]["id"], "kept");
        assert_ne!(root["modules"][1]["id"], "kept");
        assert_eq!(root["explicitGlobalChatVariables"], json!({"toggle_synthetic":"1"}));
        let staged = store.materialize_staging(&stage).unwrap();
        for field in ["botPresets", "personas", "appearancePresets"] {
            let records = staged[field].as_array().unwrap();
            let ids = records.iter().map(|record| record["id"].as_str().unwrap()).collect::<std::collections::HashSet<_>>();
            assert_eq!(ids.len(), records.len());
            for record in &records[1..] {
                assert!(uuid::Uuid::parse_str(record["id"].as_str().unwrap()).is_ok());
            }
        }
        assert_eq!(staged["botPresets"][0]["id"], "existing");
        store.replace_put_upstream_root(&stage, &root).unwrap();
        store.replace_put_upstream_presets(&stage, staged["botPresets"].as_array().unwrap()).unwrap();
        assert_eq!(store.materialize_staging(&stage).unwrap(), staged);
        assert_eq!(store.read_root(None).unwrap().value, before);
        assert_eq!(store.revision().unwrap(), 0);
        store.replace_commit(&stage, None).unwrap();
        let generation = active_generation(&store.connection).unwrap();
        let mut exported = root.as_object().unwrap().clone();
        exported.insert("temperature".into(), json!(999));
        exported.insert("username".into(), json!("stale"));
        super::super::export::derive_identity_root(&store.connection, &generation, &mut exported)
            .unwrap();
        assert_eq!(exported["temperature"], 0.8);
        assert_eq!(exported["username"], "edited");
        assert_eq!(exported["botPresetsId"], 1);
        assert_eq!(exported["selectedPersona"], 0);
        assert_eq!(exported["appearancePresetId"], 1);
        assert_eq!(exported["customCSS"], ".loose-root {}");
        assert_eq!(exported["fallbackModels"], json!(["protected"]));
        let mut file = Value::Null;
        for no_preset in [json!("missing-preset"), json!(""), json!(-1)] {
            let mut exported = root.as_object().unwrap().clone();
            exported.insert("botPresetsId".into(), no_preset);
            exported.insert("temperature".into(), json!(999));
            super::super::export::derive_identity_root(&store.connection, &generation, &mut exported)
                .unwrap();
            assert_eq!(exported["botPresetsId"], -1);
            assert_eq!(exported["temperature"], 999);
            file = Value::Object(exported);
        }
        // Imported again, such a file selects no preset and no preset takes its values. The
        // protected value is recorded all the same.
        file.as_object_mut().unwrap().shift_remove("protectedPresetValues");
        file["fallbackModels"] = json!(["live"]);
        for selection in [json!(-1), json!("gone"), json!(3)] {
            file["botPresetsId"] = selection;
            let stage = store.replace_begin().unwrap().staging_id;
            store.replace_put_upstream_root(&stage, &file).unwrap();
            store
                .replace_put_upstream_presets(&stage, staged["botPresets"].as_array().unwrap())
                .unwrap();
            let imported = store.materialize_staging(&stage).unwrap();
            assert_eq!(imported["botPresets"], staged["botPresets"]);
            assert_eq!(imported["botPresetsId"], "");
            assert_eq!(imported["temperature"], 999);
            assert_eq!(
                imported["protectedPresetValues"],
                json!({"fallbackModels": ["live"]})
            );
        }
    }
}
