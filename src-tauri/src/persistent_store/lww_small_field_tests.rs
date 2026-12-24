use super::*;
use crate::persistent_store::{hash_work, ConversationMutation, RootMutation};
use serde_json::json;

fn fixture() -> (tempfile::TempDir, PersistentStore) {
    let directory = tempfile::tempdir().unwrap();
    let mut store = PersistentStore::open(directory.path()).unwrap();
    store.seed_previous_binding();
    store.commit(&WorkingSetCommit {
        expected_revision: 0,
        root: Some(json!({"language":"en", "opaque":{"keep":true},
            "plugins":[{"name":"synthetic-plugin","script":"x".repeat(512 * 1024)}],
            "modules":[{"id":"old-module","name":"Old"}],
            "personas":[{"id":"old-persona","name":"Old"}],
            "explicitGlobalChatVariables":{"synthetic":"before"}})),
        add_character: Some(json!({"type":"character","chaId":"synthetic-character","name":"Before",
            "desc":"y".repeat(512 * 1024),"creatorNotes":"delete me","lastInteraction":1,
            "statics":{"messages":2,"tokens":1},"chats":[]})),
        ..Default::default()
    }).unwrap();
    (directory, store)
}

fn set(parts: &[&str], value: Value) -> UnitMutation {
    UnitMutation::Set { key: UnitKey::new(parts).unwrap(), value }
}

fn shared(store: &PersistentStore, parts: &[&str]) -> Option<Value> {
    let (_, value) = read_unit(&store.connection, &UnitKey::new(parts).unwrap()).unwrap()?;
    json_value_resolved(&store.connection, &value).unwrap()
}

fn assert_no_large_values_hashed(work: &hash_work::HashWork) {
    assert!(work.incomplete.is_empty());
    assert_eq!(work.domains.get("native_large_unit_identity").map_or(0, |work| work.bytes), 0);
    assert!(work.domains["native_intent"].bytes < 2_048);
}

#[test]
fn root_patch_keeps_the_intent_and_capture_independent_of_unrelated_payloads() {
    let (_directory, mut store) = fixture();
    let before = store.read_root(None).unwrap().value;
    let account = |store: &PersistentStore| {
        let generation = active_generation(&store.connection).unwrap();
        crate::persistent_store::root_store::read_field(&store.connection, &generation, "account").unwrap()
    };
    crate::persistent_store::tests::put_root_field(&mut store, "account", &json!({"synthetic": true}));
    hash_work::reset_hash_work();
    hash_work::reset_commit_intent_inputs();
    store.commit(&WorkingSetCommit {
        expected_revision: 1,
        root_mutations: Some(vec![
            RootMutation::Set { key: "language".into(), value: json!("ko") },
            RootMutation::Delete { key: "opaque".into() },
        ]),
        ..Default::default()
    }).unwrap();
    assert_no_large_values_hashed(&hash_work::take_hash_work());
    let intents = hash_work::take_commit_intent_inputs();
    assert_eq!(intents.len(), 1);
    let intent: Value = serde_json::from_slice(&intents[0]).unwrap();
    assert!(intent["commit"].get("root").is_none());
    assert_eq!(intent["commit"]["rootMutations"].as_array().unwrap().len(), 2);
    let after = store.read_root(None).unwrap();
    assert_eq!(after.revision, 2);
    assert_eq!(after.value["language"], "ko");
    assert!(after.value.get("opaque").is_none());
    assert_eq!(after.value["plugins"], before["plugins"]);
    assert_eq!(after.value["modules"], before["modules"]);
    assert_eq!(shared(&store, &["root", "language"]), Some(json!("ko")));
    assert_eq!(account(&store), crate::persistent_store::root_store::RootFieldValue::Absent, "a root edit drops the stored account");
    // An empty mutation list reads and writes no root value, keeps the account, and still takes
    // a revision.
    crate::persistent_store::tests::put_root_field(&mut store, "account", &json!({"synthetic": true}));
    assert!(crate::persistent_store::tests::zero_overflow_pages(&store, &["library_roots", "root_fields", "root_members"]) > 0);
    store.commit(&WorkingSetCommit {
        expected_revision: 2,
        root_mutations: Some(Vec::new()),
        ..Default::default()
    }).unwrap();
    assert_eq!(store.revision().unwrap(), 3);
    assert_ne!(account(&store), crate::persistent_store::root_store::RootFieldValue::Absent);
}

/// Root edits read the stored owners only where they name them. A unit edit of one module
/// keeps the heads of the others, and the heads of owners the root no longer holds go with a
/// mutation of the modules, not with one of another field.
#[test]
fn root_owner_heads_follow_only_the_owners_an_edit_names() {
    let (_directory, mut store) = fixture();
    let generation = active_generation(&store.connection).unwrap();
    for locator in ["gone-module", "old-module"] {
        store.connection.execute(
            "INSERT INTO asset_owner_heads (generation, owner_kind, owner_locator, present, manifest_hash, entry_count)
             VALUES (?1, 'root-module-assets', ?2, 0, NULL, 0)",
            rusqlite::params![&generation, locator],
        ).unwrap();
    }
    let heads = |store: &PersistentStore| -> Vec<String> {
        store.connection.prepare(
            "SELECT owner_locator FROM asset_owner_heads WHERE generation=?1 AND owner_kind='root-module-assets' ORDER BY owner_locator",
        ).unwrap().query_map([&generation], |row| row.get(0)).unwrap().collect::<Result<_, _>>().unwrap()
    };
    let commit = |store: &mut PersistentStore, revision: i64, root_mutations: Option<Vec<RootMutation>>, unit_mutations: Option<Vec<UnitMutation>>| {
        store.commit(&WorkingSetCommit { expected_revision: revision, root_mutations, unit_mutations, ..Default::default() }).unwrap();
    };
    commit(&mut store, 1, Some(vec![RootMutation::Set { key: "language".into(), value: json!("ko") }]), None);
    assert_eq!(heads(&store), ["gone-module", "old-module"]);
    commit(&mut store, 2, None, Some(vec![
        set(&["exists", "modules", "added-module"], json!(true)),
        set(&["record", "modules", "added-module"], json!({"id":"added-module"})),
    ]));
    assert_eq!(heads(&store), ["gone-module", "old-module"]);
    commit(&mut store, 3, None, Some(vec![set(&["record", "modules", "old-module"], json!({"id":"old-module","name":"Renamed"}))]));
    assert_eq!(heads(&store), ["gone-module", "old-module"], "an edit that leaves the assets alone keeps the head");
    commit(&mut store, 4, None, Some(vec![UnitMutation::Delete { key: UnitKey::new(&["exists", "modules", "old-module"]).unwrap() }]));
    assert_eq!(heads(&store), ["gone-module"]);
    commit(&mut store, 5, Some(vec![RootMutation::Set { key: "modules".into(), value: json!([{"id":"added-module"}]) }]), None);
    assert!(heads(&store).is_empty());
}

/// A head describes the assets its owner listed when it was stored. A received unit that removes
/// the owner or changes its list releases that head, and every other unit keeps it.
#[test]
fn received_units_release_only_the_heads_of_owners_whose_assets_they_change() {
    use super::tests::{change, receive};
    use crate::persistent_store::{AssetOwnerHead, AssetOwnerLocator};
    const CHARACTER: &str = "character-additional-assets";
    const MODULE: &str = "root-module-assets";
    const PERSONA: &str = "persona-embedded-module-assets";
    let listed = json!([["synthetic", "assets/imported", "bin"]]);
    let other = json!([["renamed", "assets/imported", "bin"]]);
    let module = |id: &str, name: &str, assets: &Value| json!({"id": id, "name": name, "assets": assets});
    let id = "synthetic-character";
    let cases: Vec<(&str, Vec<&str>, Option<Value>, Vec<&str>)> = vec![
        ("character deleted", vec!["exists", "character", id], None, vec![PERSONA, MODULE]),
        ("character assets changed", vec!["character", id, "additionalAssets"], Some(other.clone()), vec![PERSONA, MODULE]),
        ("character assets removed", vec!["character", id, "additionalAssets"], None, vec![PERSONA, MODULE]),
        ("character assets rewritten", vec!["character", id, "additionalAssets"], Some(listed.clone()), vec![CHARACTER, PERSONA, MODULE]),
        ("character renamed", vec!["character", id, "name"], Some(json!("Renamed")), vec![CHARACTER, PERSONA, MODULE]),
        ("module deleted", vec!["exists", "modules", "old-module"], None, vec![CHARACTER, PERSONA]),
        ("module record deleted", vec!["record", "modules", "old-module"], None, vec![CHARACTER, PERSONA]),
        ("module assets changed", vec!["record", "modules", "old-module"], Some(module("old-module", "Old", &other)), vec![CHARACTER, PERSONA]),
        ("module renamed", vec!["record", "modules", "old-module"], Some(module("old-module", "Renamed", &listed)), vec![CHARACTER, PERSONA, MODULE]),
        ("persona deleted", vec!["exists", "persona", "old-persona"], None, vec![CHARACTER, MODULE]),
        ("embedded module removed", vec!["persona", "old-persona", "embeddedModule"], None, vec![CHARACTER, MODULE]),
        ("embedded module replaced", vec!["persona", "old-persona", "embeddedModule"], Some(module("other", "Embedded", &listed)), vec![CHARACTER, MODULE]),
        ("embedded module assets changed", vec!["persona", "old-persona", "embeddedModule"], Some(module("embedded", "Embedded", &other)), vec![CHARACTER, MODULE]),
        ("embedded module renamed", vec!["persona", "old-persona", "embeddedModule"], Some(module("embedded", "Renamed", &listed)), vec![CHARACTER, PERSONA, MODULE]),
    ];
    for (case, parts, value, kept) in cases {
        let (_directory, mut store) = fixture();
        let head = |owner| AssetOwnerHead::present(owner, "ab".repeat(32), 1);
        store.commit(&WorkingSetCommit {
            expected_revision: 1,
            unit_mutations: Some(vec![
                set(&["character", id, "additionalAssets"], listed.clone()),
                set(&["record", "modules", "old-module"], module("old-module", "Old", &listed)),
                set(&["persona", "old-persona", "embeddedModule"], module("embedded", "Embedded", &listed)),
            ]),
            asset_owner_heads: Some(vec![
                head(AssetOwnerLocator::CharacterAdditionalAssets { character_id: id.into() }),
                head(AssetOwnerLocator::RootModuleAssets { module_id: "old-module".into() }),
                head(AssetOwnerLocator::PersonaEmbeddedModuleAssets { persona_id: "old-persona".into(), module_id: "embedded".into() }),
            ]),
            ..Default::default()
        }).unwrap();
        let mut received = change(&parts, 9_999_999_999_999, json!(null));
        received.value = value.map_or(UnitValue::Deleted, |value| inline(&value).unwrap());
        let applied = receive(&mut store, "synthetic-receive", vec![received.clone()], Vec::new());
        assert_eq!(applied.affected_keys, [received.key], "{case}");
        let generation = active_generation(&store.connection).unwrap();
        let heads: Vec<String> = store.connection
            .prepare("SELECT owner_kind FROM asset_owner_heads WHERE generation=?1 ORDER BY owner_kind").unwrap()
            .query_map([&generation], |row| row.get(0)).unwrap()
            .collect::<Result<_, _>>().unwrap();
        assert_eq!(heads, kept, "{case}");
    }
}

/// The units a restored backup carries are written over its characters, so a head the backup
/// holds goes when they change the assets it describes.
#[test]
fn restored_units_release_the_restored_head_of_a_character_whose_assets_they_change() {
    use crate::persistent_store::{AssetOwnerHead, AssetOwnerLocator};
    let listed = json!([["synthetic", "assets/imported", "bin"]]);
    for (field, value, kept) in [
        ("additionalAssets", json!([["renamed", "assets/imported", "bin"]]), 0),
        ("name", json!("Renamed"), 1),
    ] {
        let (_directory, mut store) = fixture();
        let stage = store.replace_begin().unwrap().staging_id;
        store.replace_put_root(&stage, &json!({"language":"en"})).unwrap();
        store.replace_put_character_detail(&stage, &json!({"type":"character","chaId":"restored","name":"Restored","additionalAssets":listed}), 0).unwrap();
        store.replace_put_asset_owner_heads(&stage, &[AssetOwnerHead::present(
            AssetOwnerLocator::CharacterAdditionalAssets { character_id: "restored".into() }, "ab".repeat(32), 1,
        )]).unwrap();
        let units = BTreeMap::from([(UnitKey::new(&["character", "restored", field]).unwrap(), inline(&value).unwrap())]);
        let header = Header { binding_authority: 0.into(), request_id: "synthetic-restore".into() };
        store.lww_commit_replacement_units(&header, &stage, Some(&units)).unwrap();
        assert_eq!(store.read_character("restored", None).unwrap().unwrap().value[field], value);
        assert_eq!(store.list_asset_owner_heads(None).unwrap().value.len(), kept, "{field}");
    }
}

/// A root mutation checks for retired identities only in the collections it sets.
#[test]
fn root_mutations_check_retired_identities_only_in_the_collections_they_set() {
    let (_directory, mut store) = fixture();
    let retired = UnitKey::new(&["exists", "modules", "old-module"]).unwrap();
    store.connection.execute("INSERT INTO lww_retired (key, stamp) VALUES (?1, 'synthetic')", [retired.as_str()]).unwrap();
    let mutate = |store: &mut PersistentStore, revision: i64, key: &str, value: Value| {
        store.commit(&WorkingSetCommit {
            expected_revision: revision,
            root_mutations: Some(vec![RootMutation::Set { key: key.into(), value }]),
            ..Default::default()
        })
    };
    mutate(&mut store, 1, "language", json!("ko")).unwrap();
    let refused = mutate(&mut store, 2, "modules", json!([{"id":"old-module","name":"Old"}]));
    assert!(matches!(refused, Err(StoreError::Validation { ref message }) if message == "retired-record-id"), "{refused:?}");
}

#[test]
fn patched_collections_capture_deletions_and_keep_unrelated_records_out() {
    let (_directory, mut store) = fixture();
    hash_work::reset_hash_work();
    store.commit(&WorkingSetCommit {
        expected_revision: 1,
        root_mutations: Some(vec![
            RootMutation::Set { key: "modules".into(), value: json!([{"id":"new-module","name":"New"}]) },
            RootMutation::Delete { key: "personas".into() },
            RootMutation::Set { key: "explicitGlobalChatVariables".into(), value: json!({"next":"after"}) },
        ]),
        ..Default::default()
    }).unwrap();
    assert_no_large_values_hashed(&hash_work::take_hash_work());
    assert_eq!(shared(&store, &["exists", "modules", "old-module"]), None);
    assert_eq!(shared(&store, &["exists", "modules", "new-module"]), Some(json!(true)));
    assert_eq!(shared(&store, &["order", "modules"]), Some(json!(["new-module"])));
    assert_eq!(shared(&store, &["exists", "persona", "old-persona"]), None);
    assert_eq!(shared(&store, &["variable", "synthetic"]), None);
    assert_eq!(shared(&store, &["variable", "next"]), Some(json!("after")));
}

#[test]
fn character_field_batch_preserves_unedited_body_and_filters_local_statics() {
    use crate::persistent_store::{AssetOwnerHead, AssetOwnerLocator};
    let (_directory, mut store) = fixture();
    store.connection.execute_batch("CREATE TEMP TABLE detail_writes (body TEXT);
        CREATE TEMP TRIGGER count_detail_writes AFTER UPDATE OF compact_detail ON characters
        BEGIN INSERT INTO detail_writes VALUES ('compact'); END;
        CREATE TEMP TRIGGER count_field_writes AFTER UPDATE OF payload ON record_fields
        BEGIN INSERT INTO detail_writes VALUES (NEW.field); END;").unwrap();
    let count = |store: &PersistentStore| -> i64 {
        store.connection.query_row(
            "SELECT conversation_count FROM characters WHERE generation=?1 AND character_id='synthetic-character'",
            [active_generation(&store.connection).unwrap()],
            |row| row.get(0),
        ).unwrap()
    };
    hash_work::reset_hash_work();
    store.commit(&WorkingSetCommit {
        expected_revision: 1,
        unit_mutations: Some(vec![
            set(&["character", "synthetic-character", "name"], json!("After")),
            UnitMutation::Delete { key: UnitKey::new(&["character", "synthetic-character", "creatorNotes"]).unwrap() },
            set(&["character", "synthetic-character", "statics"], json!({"messages":99,"tokens":7})),
            set(&["character", "synthetic-character", "lastInteraction"], json!(2)),
        ]),
        ..Default::default()
    }).unwrap();
    assert_no_large_values_hashed(&hash_work::take_hash_work());
    let detail = store.read_character("synthetic-character", None).unwrap().unwrap().value;
    assert_eq!(detail["name"], "After");
    assert_eq!(detail["desc"].as_str().unwrap().len(), 512 * 1024);
    assert!(detail.get("creatorNotes").is_none());
    assert_eq!(detail["lastInteraction"], 2);
    assert_eq!(detail["statics"]["messages"], 99);
    assert_eq!(shared(&store, &["character", "synthetic-character", "name"]), Some(json!("After")));
    assert_eq!(shared(&store, &["character", "synthetic-character", "creatorNotes"]), None);
    assert_eq!(shared(&store, &["character", "synthetic-character", "statics"]), Some(json!({"tokens":7})));
    let writes: Vec<String> = store.connection.prepare("SELECT body FROM detail_writes").unwrap()
        .query_map([], |row| row.get(0)).unwrap().collect::<Result<_, _>>().unwrap();
    assert_eq!(writes, ["compact"], "one local commit rewrites the compact body once and leaves the large field alone");
    // A field kept apart from the compact body is written alone, without counting the
    // character's conversations again.
    store.connection.execute("UPDATE characters SET conversation_count=7 WHERE character_id='synthetic-character'", []).unwrap();
    store.commit(&WorkingSetCommit {
        expected_revision: 2,
        unit_mutations: Some(vec![set(&["character", "synthetic-character", "lastInteraction"], json!(3))]),
        ..Default::default()
    }).unwrap();
    assert_eq!(count(&store), 7);
    let id = "synthetic-character";
    let owner = AssetOwnerLocator::CharacterAdditionalAssets { character_id: id.into() };
    let head = AssetOwnerHead::present(owner.clone(), "ab".repeat(32), 1);
    assert!(crate::persistent_store::tests::zero_overflow_pages(&store, &["record_fields"]) > 0);
    store.commit(&WorkingSetCommit {
        expected_revision: 3,
        unit_mutations: Some(vec![
            set(&["character", id, "name"], json!("")),
            set(&["character", id, "image"], json!("synthetic.png")),
            set(&["character", id, "creatorNotes"], json!("Notes")),
            set(&["character", id, "trashTime"], json!(11)),
            set(&["character", id, "additionalAssets"], json!([["synthetic", "assets/imported", "bin"]])),
        ]),
        asset_owner_heads: Some(vec![head.clone()]),
        ..Default::default()
    }).unwrap();
    let summary = store.read_character_summary(id, None).unwrap().unwrap();
    assert_eq!(summary.name, "");
    assert_eq!(summary.image.as_deref(), Some("synthetic.png"));
    assert_eq!(summary.creator_notes.as_deref(), Some("Notes"));
    assert!(summary.trashed);
    assert_eq!(summary.trash_time, Some(11));
    assert_eq!(summary.recent_at, 3);
    assert_eq!(summary.conversation_count, 0);
    assert_eq!(store.read_asset_owner_head(&owner, None).unwrap().unwrap().value, head);
    let rejected = store.commit(&WorkingSetCommit {
        expected_revision: 4,
        unit_mutations: Some(vec![
            set(&["character", id, "additionalAssets"], json!([])),
            UnitMutation::Delete { key: UnitKey::new(&["character", id, "name"]).unwrap() },
        ]),
        ..Default::default()
    });
    assert!(matches!(rejected, Err(StoreError::Validation { ref message }) if message == "Character detail requires name"), "{rejected:?}");
    assert_eq!(store.read_character_summary(id, None).unwrap().unwrap(), summary);
    assert_eq!(store.read_asset_owner_head(&owner, None).unwrap().unwrap().value, head);
}

#[test]
fn preset_catalog_edits_do_not_read_the_prompt() {
    let (_directory, mut store) = fixture();
    store.commit(&WorkingSetCommit {
        expected_revision: 1,
        replace_presets: Some(vec![json!({"id":"one","name":"Before","image":"old.png","mainPrompt":"x".repeat(128 * 1024)})]),
        ..Default::default()
    }).unwrap();
    assert!(crate::persistent_store::tests::zero_overflow_pages(&store, &["record_fields"]) > 0);
    store.commit(&WorkingSetCommit {
        expected_revision: 2,
        unit_mutations: Some(vec![
            set(&["preset", "one", "name"], json!("After")),
            UnitMutation::Delete { key: UnitKey::new(&["preset", "one", "image"]).unwrap() },
        ]),
        ..Default::default()
    }).unwrap();
    let catalog = store.query_presets(None).unwrap();
    assert_eq!(catalog.items[0].name, "After");
    assert_eq!(catalog.items[0].image, None);
    assert_eq!(shared(&store, &["preset", "one", "name"]), Some(json!("After")));
    assert_eq!(shared(&store, &["preset", "one", "image"]), None);
}

#[test]
fn deleting_the_selected_chat_resets_its_index_without_reading_the_character_description() {
    use crate::persistent_store::{query::character_owner, record_fields};
    let (_directory, mut store) = fixture();
    let id = "synthetic-character";
    store.commit(&WorkingSetCommit {
        expected_revision: 1,
        unit_mutations: Some(vec![
            set(&["exists", "conversation", id, "first"], json!(true)),
            set(&["exists", "conversation", id, "second"], json!(true)),
            set(&["character", id, "chatPage"], json!(1)),
        ]),
        ..Default::default()
    }).unwrap();
    assert!(crate::persistent_store::tests::zero_overflow_pages(&store, &["record_fields"]) > 0);
    store.commit(&WorkingSetCommit {
        expected_revision: 2,
        unit_mutations: Some(vec![UnitMutation::Delete { key: UnitKey::new(&["exists", "conversation", id, "second"]).unwrap() }]),
        ..Default::default()
    }).unwrap();
    let generation = active_generation(&store.connection).unwrap();
    let page = record_fields::read_fields(&store.connection, &generation, character_owner(id), &["chatPage"]).unwrap();
    assert_eq!(page, [record_fields::FieldValue::Json(b"0".to_vec())]);
    assert_eq!(store.read_character_summary(id, None).unwrap().unwrap().conversation_count, 1);
}

#[test]
fn compact_root_intent_recovers_before_and_after_library_commit_exactly_once() {
    for applied in [false, true] {
        let (directory, mut store) = fixture();
        let header = Header { binding_authority: store.lww_binding_authority().unwrap(), request_id: "synthetic-recovery".into() };
        let input = WorkingSetCommit {
            expected_revision: 1,
            root_mutations: Some(vec![RootMutation::Set { key: "language".into(), value: json!("ko") }]),
            unit_mutations: Some(vec![set(&["character", "synthetic-character", "lastInteraction"], json!(2))]),
            ..Default::default()
        };
        let intent = Intent::Commit { commit: input.clone(), aliases: vec![] };
        let (stamp, digest) = store.reserve_intent(&header, &intent).unwrap();
        if applied {
            commit::commit_lww(&mut store.connection, &input, &[], &header, &stamp, &digest).unwrap();
        }
        drop(store);
        let mut store = PersistentStore::open(directory.path()).unwrap();
        assert_eq!(store.revision().unwrap(), 2);
        assert_eq!(store.read_root(None).unwrap().value["language"], "ko");
        assert_eq!(store.read_character("synthetic-character", None).unwrap().unwrap().value["lastInteraction"], 2);
        store.lww_recover_intents().unwrap();
        assert_eq!(store.revision().unwrap(), 2);
        let pending: i64 = store.device_store().unwrap().connection().query_row("SELECT count(*) FROM lww_intents", [], |row| row.get(0)).unwrap();
        assert_eq!(pending, 0);
    }
}

#[test]
fn conversation_turn_saves_only_its_range_fields_and_variable_keys() {
    for size in [16, 1024 * 1024] {
        let (_directory, mut store) = fixture();
        let character = "synthetic-character";
        let conversation = "turn";
        let commit = |revision: i64, edit: Value| -> WorkingSetCommit {
            let mut range = json!({"type":"replace-range","characterId":character,"conversationId":conversation,
                "start":0,"deleteCount":0,"messages":[]});
            range.as_object_mut().unwrap().extend(edit.as_object().unwrap().clone());
            serde_json::from_value(json!({"expectedRevision":revision,"conversations":[range]})).unwrap()
        };
        store.commit(&commit(1, json!({"conversation":{
            "name":"Chat","note":"old","hypaV3Data":{"summary":"old"},"hypaV2Data":"h".repeat(512 * 1024),
            "scriptstate":{"turn":1,"gone":true,"sibling":"s".repeat(size)}
        }}))).unwrap();
        let pinned = store.acquire_revision(2).unwrap();
        let input = commit(2, json!({
            "messages":[{"chatId":"synthetic-message","role":"char","data":"reply"}],
            "patch":{"set":[["hypaV3Data",{"summary":"new"}],["name","After"],["lastDate",42]],"delete":["note"],
                "scriptstate":{"set":[["turn",2],["translator",{"source":"reply"}],["__proto__",null]],"delete":["gone"]}}
        }));
        hash_work::reset_commit_intent_inputs();
        store.commit(&input).unwrap();
        let intents = hash_work::take_commit_intent_inputs();
        let [body] = &intents[..] else { panic!("expected one turn intent") };
        assert!(body.len() < 2048);
        assert_eq!(serde_json::from_slice::<Value>(body).unwrap()["commit"], serde_json::to_value(&input).unwrap());
        let read = |lease: Option<&str>| store.read_conversation_selection(
            character, conversation, &["name".into(), "note".into(), "hypaV3Data".into()],
            &["turn".into(), "gone".into(), "translator".into(), "__proto__".into()], lease,
        ).unwrap().unwrap();
        let old = read(Some(&pinned.lease));
        assert_eq!(old.revision, 2);
        assert_eq!(old.scriptstate["turn"], 1);
        assert_eq!(old.fields["note"], "old");
        assert_eq!(serde_json::to_value(read(None)).unwrap(), json!({
            "revision":3,"totalMessages":1,"scriptstatePresent":true,"scriptstateIsMap":true,
            "fields":{"name":"After","hypaV3Data":{"summary":"new"}},
            "scriptstate":{"turn":2,"translator":{"source":"reply"},"__proto__":null}
        }));
        store.release_revision(&pinned.lease).unwrap();
        let map = ["conversation", character, conversation, "scriptstate"];
        let result = store.read_conversation(character, conversation, None).unwrap().unwrap().value;
        assert_eq!(result["message"][0]["data"], "reply");
        assert_eq!(result["scriptstate"]["sibling"].as_str().unwrap().len(), size);
        assert_eq!(shared(&store, &map).unwrap(), result["scriptstate"]);
        assert_eq!(shared(&store, &["conversation",character,conversation,"note"]), None);
        assert_eq!(shared(&store, &["conversation",character,conversation,"hypaV3Data"]).unwrap()["summary"], "new");
        let catalog: (String, i64, i64) = store.connection.query_row(
            "SELECT name,recent_at,message_count FROM conversations WHERE character_id=?1 AND conversation_id=?2",
            [character, conversation], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        ).unwrap();
        assert_eq!(catalog, ("After".into(), 42, 1));
        let key = unit_key(&map).unwrap();
        let version = read_unit(&store.connection, &key).unwrap().unwrap();
        assert!(crate::persistent_store::tests::zero_overflow_pages(&store, &["record_fields"]) > 0);
        store.commit(&commit(3, json!({"patch":{"set":[],"delete":[],
            "scriptstate":{"set":[["turn",2]],"delete":["gone"]}}}))).unwrap();
        assert_eq!(read_unit(&store.connection, &key).unwrap().unwrap(), version);
        if size > 65536 {
            assert!(crate::persistent_store::tests::zero_overflow_pages(&store, &["record_entries"]) > 0);
        }
        store.commit(&commit(4, json!({"patch":{"set":[["note","again"]],"delete":[]}}))).unwrap();
        let selected = store.read_conversation_selection(character, conversation, &["note".into()], &["turn".into()], None)
            .unwrap().unwrap();
        assert_eq!(selected.fields["note"], "again");
        assert_eq!(selected.scriptstate["turn"], 2);
        assert_eq!(read_unit(&store.connection, &key).unwrap().unwrap(), version);
    }
}

#[test]
fn conversation_patch_preserves_map_presence_and_rejects_ambiguous_turns_atomically() {
    let (_directory, mut store) = fixture();
    let save = |store: &mut PersistentStore, edit: Value| {
        let mut range = json!({"type":"replace-range","characterId":"synthetic-character","conversationId":"c",
            "start":0,"deleteCount":0,"messages":[{"data":"turn"}]});
        range.as_object_mut().unwrap().extend(edit.as_object().unwrap().clone());
        store.commit(&serde_json::from_value(json!({
            "expectedRevision":store.revision().unwrap(),"conversations":[range]
        })).unwrap())
    };
    let read = |store: &PersistentStore| store.read_conversation_selection(
        "synthetic-character", "c", &["scriptstate".into()], &[], None,
    ).unwrap().unwrap();
    let empty = json!({"set":[],"delete":[],"scriptstate":{"set":[],"delete":[]}});
    save(&mut store, json!({"conversation":{"name":"Chat"}})).unwrap();
    assert!(!read(&store).scriptstate_present);
    save(&mut store, json!({"patch":empty})).unwrap();
    assert_eq!(read(&store).fields["scriptstate"], json!({}));
    for edit in [
        json!({"patch":empty,"conversation":{"name":"Other"}}),
        json!({"patch":{"set":[["scriptstate",{}]],"delete":[],"scriptstate":{"set":[],"delete":[]}}}),
        json!({"patch":{"set":[["name","Other"]],"delete":["name"]}}),
        json!({"patch":{"set":[],"delete":[],"scriptstate":{"set":[["a",1]],"delete":["a"]}}}),
        json!({"patch":{"set":[],"delete":[],"scriptstate":{"set":[],"delete":["b","b"]}}}),
    ] {
        assert!(matches!(save(&mut store, edit), Err(StoreError::Validation { .. })));
    }
    save(&mut store, json!({"patch":{"set":[["scriptstate",null]],"delete":[]}})).unwrap();
    let invalid = json!({"patch":{"set":[["name","discarded"]],"delete":[],"scriptstate":{"set":[["x",1]],"delete":[]}}});
    assert!(matches!(save(&mut store, invalid), Err(StoreError::Validation { .. })));
    let current = read(&store);
    assert!(current.scriptstate_present && !current.scriptstate_is_map);
    assert_eq!(current.fields["scriptstate"], Value::Null);
    assert_eq!(current.total_messages, 3);
    assert_eq!(current.revision, 4);
    assert_eq!(store.read_conversation("synthetic-character","c",None).unwrap().unwrap().value["name"], "Chat");
    save(&mut store, json!({"patch":{"set":[],"delete":["scriptstate"]}})).unwrap();
    assert!(!read(&store).scriptstate_present);
}

#[test]
fn whole_and_keyed_conversation_intents_keep_their_request_digests_on_replay() {
    let (directory, mut store) = fixture();
    let bodies = [
        r#"{"kind":"commit","commit":{"expectedRevision":1,"conversations":[{"type":"replace-range","characterId":"synthetic-character","conversationId":"c","start":0,"deleteCount":0,"messages":[],"conversation":{"name":"Chat","scriptstate":{"first":1,"other":2}}}]},"aliases":[]}"#,
        r#"{"kind":"commit","commit":{"expectedRevision":2,"conversations":[{"type":"replace-range","characterId":"synthetic-character","conversationId":"c","start":0,"deleteCount":0,"messages":[{"data":"turn"}],"patch":{"set":[],"delete":[],"scriptstate":{"set":[["first",3]],"delete":[]}}}]},"aliases":[]}"#,
        r#"{"kind":"commit","commit":{"expectedRevision":3,"conversations":[{"type":"replace-range","characterId":"synthetic-character","conversationId":"c","start":1,"deleteCount":0,"messages":[],"conversation":{"name":"Chat","scriptstate":{"first":4,"other":2}}}]},"aliases":[]}"#,
    ];
    for (i, body) in bodies.iter().enumerate() {
        let header = Header { binding_authority: store.lww_binding_authority().unwrap(), request_id: format!("replay-{i}") };
        let intent: Intent<'_> = serde_json::from_str(body).unwrap();
        let (stamp, digest) = store.reserve_intent(&header, &intent).unwrap();
        assert_eq!(digest, risunest_sync_wire::hash(body.as_bytes()));
        let Intent::Commit { commit: input, .. } = intent else { unreachable!() };
        if i == 1 {
            commit::commit_lww(&mut store.connection, &input, &[], &header, &stamp, &digest).unwrap();
        }
        drop(store);
        store = PersistentStore::open(directory.path()).unwrap();
        let value = store.read_conversation("synthetic-character", "c", None).unwrap().unwrap();
        assert_eq!(value.revision, i as i64 + 2);
        assert_eq!(value.value["scriptstate"], json!({"first":([1,3,4][i]),"other":2}));
        assert_eq!(value.value["message"].as_array().unwrap().len(), usize::from(i != 0));
    }
}

#[test]
fn root_patch_and_later_unit_edit_keep_order_and_reject_stale_revisions() {
    let (_directory, mut store) = fixture();
    store.connection.execute_batch("CREATE TEMP TABLE root_writes (field TEXT);
        CREATE TEMP TRIGGER count_root_writes AFTER UPDATE ON root_fields
        BEGIN INSERT INTO root_writes VALUES (NEW.field); END;
        CREATE TEMP TRIGGER count_root_inserts AFTER INSERT ON root_fields
        BEGIN INSERT INTO root_writes VALUES (NEW.field); END;
        CREATE TEMP TRIGGER count_member_writes AFTER UPDATE ON root_members
        BEGIN INSERT INTO root_writes VALUES ('member ' || NEW.member); END;
        CREATE TEMP TRIGGER count_member_inserts AFTER INSERT ON root_members
        BEGIN INSERT INTO root_writes VALUES ('member ' || NEW.member); END;
        CREATE TEMP TRIGGER count_member_deletes AFTER DELETE ON root_members
        BEGIN INSERT INTO root_writes VALUES ('member ' || OLD.member); END;").unwrap();
    let input = WorkingSetCommit {
        expected_revision: 1,
        root_mutations: Some(vec![RootMutation::Set { key: "language".into(), value: json!("ko") }]),
        unit_mutations: Some(vec![set(&["root", "language"], json!("ja")), set(&["root", "username"], json!("synthetic"))]),
        ..Default::default()
    };
    store.commit(&input).unwrap();
    assert_eq!(store.read_root(None).unwrap().value["language"], "ja");
    assert_eq!(shared(&store, &["root", "language"]), Some(json!("ja")));
    assert_eq!(store.read_root(None).unwrap().value["username"], "synthetic");
    let writes: Vec<String> = store.connection.prepare("SELECT field FROM root_writes").unwrap()
        .query_map([], |row| row.get(0)).unwrap().collect::<Result<_, _>>().unwrap();
    assert_eq!(writes, ["language", "language", "username"],
        "the root patch and the following group each write their fields once and leave the rest alone");
    assert!(matches!(store.commit(&input), Err(StoreError::RevisionConflict { expected: 1, actual: 2 })));
    assert_eq!(store.read_root(None).unwrap().value["language"], "ja");
}

/// A unit edit of a root map or collection reads and writes only the member it names, so it
/// succeeds while a large sibling is unreadable. A pure reorder writes only the identifier
/// list, and a chat state change no root row.
#[test]
fn root_member_units_write_only_their_member() {
    let (_directory, mut store) = fixture();
    store.commit(&WorkingSetCommit {
        expected_revision: 1,
        root_mutations: Some(vec![
            RootMutation::Set { key: "modules".into(), value: json!([
                {"id":"large-module","lorebook":"m".repeat(512 * 1024)}, {"id":"a"}, {"id":"b"}, {"id":"c"},
            ]) },
            RootMutation::Set { key: "plugins".into(), value: json!([
                {"name":"synthetic-plugin","script":"x".repeat(512 * 1024)}, {"name":"small-plugin"},
            ]) },
            RootMutation::Set { key: "explicitGlobalChatVariables".into(), value: json!({
                "large":"v".repeat(512 * 1024), "synthetic":"before",
            }) },
        ]),
        conversations: Some(vec![ConversationMutation::ReplaceRange {
            character_id: "synthetic-character".into(),
            conversation_id: "synthetic-conversation".into(),
            start: 0,
            delete_count: 0,
            messages: vec![],
            conversation: Some(json!({"name":"Chat","scriptstate":{"turn":1}})),
            patch: None,
            configured_index: None,
        }]),
        ..Default::default()
    }).unwrap();
    store.connection.execute_batch("CREATE TEMP TABLE root_writes (row TEXT);
        CREATE TEMP TRIGGER field_updates AFTER UPDATE ON root_fields
        BEGIN INSERT INTO root_writes VALUES ('field ' || NEW.field); END;
        CREATE TEMP TRIGGER field_inserts AFTER INSERT ON root_fields
        BEGIN INSERT INTO root_writes VALUES ('field ' || NEW.field); END;
        CREATE TEMP TRIGGER field_deletes AFTER DELETE ON root_fields
        BEGIN INSERT INTO root_writes VALUES ('field ' || OLD.field); END;
        CREATE TEMP TRIGGER member_updates AFTER UPDATE ON root_members
        BEGIN INSERT INTO root_writes VALUES ('member ' || NEW.field || ' ' || NEW.member); END;
        CREATE TEMP TRIGGER member_inserts AFTER INSERT ON root_members
        BEGIN INSERT INTO root_writes VALUES ('member ' || NEW.field || ' ' || NEW.member); END;
        CREATE TEMP TRIGGER member_deletes AFTER DELETE ON root_members
        BEGIN INSERT INTO root_writes VALUES ('member ' || OLD.field || ' ' || OLD.member); END;").unwrap();
    assert!(crate::persistent_store::tests::zero_overflow_pages(&store, &["root_members"]) > 0);
    let mut revision = 2;
    let mut edit = |store: &mut PersistentStore, mutations: Vec<UnitMutation>| -> Vec<String> {
        store.connection.execute("DELETE FROM root_writes", []).unwrap();
        store.commit(&WorkingSetCommit { expected_revision: revision, unit_mutations: Some(mutations), ..Default::default() }).unwrap();
        revision += 1;
        store.connection.prepare("SELECT row FROM root_writes ORDER BY rowid").unwrap()
            .query_map([], |row| row.get(0)).unwrap().collect::<Result<_, _>>().unwrap()
    };
    assert_eq!(edit(&mut store, vec![set(&["record", "modules", "a"], json!({"id":"a","name":"A"}))]), ["member modules a"]);
    assert_eq!(edit(&mut store, vec![set(&["persona", "old-persona", "name"], json!("New"))]), ["member personas old-persona"]);
    assert_eq!(
        edit(&mut store, vec![set(&["record", "plugins", "small-plugin"], json!({"name":"small-plugin","script":"y"}))]),
        ["member plugins small-plugin"],
    );
    assert_eq!(
        edit(&mut store, vec![set(&["exists", "modules", "d"], json!(true)), set(&["record", "modules", "d"], json!({"id":"d"}))]),
        ["member modules d", "field modules"],
    );
    assert_eq!(
        edit(&mut store, vec![UnitMutation::Delete { key: UnitKey::new(&["exists", "modules", "b"]).unwrap() }]),
        ["member modules b", "field modules"],
    );
    assert_eq!(edit(&mut store, vec![set(&["order", "modules"], json!(["c", "a", "large-module", "d"]))]), ["field modules"]);
    assert_eq!(
        edit(&mut store, vec![set(&["variable", "synthetic"], json!("after"))]),
        ["member explicitGlobalChatVariables synthetic"],
    );
    let chat_state = ["conversation", "synthetic-character", "synthetic-conversation", "scriptstate"];
    assert!(edit(&mut store, vec![set(&chat_state, json!({"turn":2}))]).is_empty());
    let generation = active_generation(&store.connection).unwrap();
    let modules = crate::persistent_store::root_store::read_field(&store.connection, &generation, "modules").unwrap();
    assert_eq!(modules, crate::persistent_store::root_store::RootFieldValue::Members {
        kind: crate::persistent_store::root_store::RootFieldKind::Collection,
        order: ["c", "a", "large-module", "d"].map(String::from).into(),
    });
    for field in ["plugins", "explicitGlobalChatVariables"] {
        let fields = crate::persistent_store::query::read_root_fields(&store.connection, &generation, &["personas", field]);
        assert!(fields.is_err(), "the large {field} member stays unreadable");
    }
    let fields = crate::persistent_store::query::read_root_fields(&store.connection, &generation, &["personas"]).unwrap();
    assert_eq!(fields["personas"], json!([{"id":"old-persona","name":"New"}]));
    let variables = crate::persistent_store::root_store::read_members(&store.connection, &generation, "explicitGlobalChatVariables", &["synthetic"]).unwrap();
    assert_eq!(variables, [Some(br#""after""#.to_vec())]);
    let members = crate::persistent_store::root_store::read_members(&store.connection, &generation, "modules", &["a", "b", "d"]).unwrap();
    assert_eq!(members, [Some(br#"{"id":"a","name":"A"}"#.to_vec()), None, Some(br#"{"id":"d"}"#.to_vec())]);
}

/// An order unit moves records across the index widths 127 to 128 and 130 to 131 by their
/// configured index alone, so it reads and writes no record body.
#[test]
fn order_units_move_records_by_their_index_alone() {
    let (_directory, mut store) = fixture();
    let mut ids: Vec<String> = (0..132).map(|index| format!("preset-{index:03}")).collect();
    let presets = ids.iter().map(|id| json!({"id":id,"name":id,"mainPrompt":"p".repeat(64 * 1024)})).collect();
    store.commit(&WorkingSetCommit { expected_revision: 1, replace_presets: Some(presets), ..Default::default() }).unwrap();
    store.connection.execute_batch("CREATE TEMP TABLE record_writes (row TEXT);
        CREATE TEMP TRIGGER preset_updates AFTER UPDATE ON bot_presets
        BEGIN INSERT INTO record_writes VALUES (NEW.preset_id || ' ' || OLD.configured_index || ' ' || NEW.configured_index
            || CASE WHEN NEW.compact_value IS OLD.compact_value AND NEW.external_fields IS OLD.external_fields
                AND NEW.name IS OLD.name AND NEW.image IS OLD.image THEN '' ELSE ' body' END); END;
        CREATE TEMP TRIGGER field_updates AFTER UPDATE ON record_fields
        BEGIN INSERT INTO record_writes VALUES ('field ' || NEW.key1); END;
        CREATE TEMP TRIGGER field_inserts AFTER INSERT ON record_fields
        BEGIN INSERT INTO record_writes VALUES ('field ' || NEW.key1); END;
        CREATE TEMP TRIGGER field_deletes AFTER DELETE ON record_fields
        BEGIN INSERT INTO record_writes VALUES ('field ' || OLD.key1); END;").unwrap();
    assert!(crate::persistent_store::tests::zero_overflow_pages(&store, &["bot_presets", "record_fields"]) > 0);
    ids.swap(127, 128);
    ids.swap(130, 131);
    store.commit(&WorkingSetCommit {
        expected_revision: 2,
        unit_mutations: Some(vec![set(&["order", "presets"], json!(ids))]),
        ..Default::default()
    }).unwrap();
    let mut writes: Vec<String> = store.connection.prepare("SELECT row FROM record_writes").unwrap()
        .query_map([], |row| row.get(0)).unwrap().collect::<Result<_, _>>().unwrap();
    writes.sort();
    assert_eq!(writes, ["preset-127 127 128", "preset-128 128 127", "preset-130 130 131", "preset-131 131 130"]);
}

#[test]
fn scoped_capture_queues_exactly_the_units_a_small_save_changed() {
    let (_directory, mut store) = fixture();
    let plugin = json!({"z": "한\n".repeat(64 * 1024), "10": [{"b":1e-7,"a":true}], "2": null});
    store.commit(&WorkingSetCommit {
        expected_revision: 1,
        plugin_storage: Some(vec![crate::persistent_store::PluginStorageMutation::Set {
            owner: "synthetic-plugin".into(), key: "data".into(), value: plugin.clone(),
        }]),
        ..Default::default()
    }).unwrap();
    for (parts, expected) in [
        (["record", "plugins", "synthetic-plugin"], json!({"name":"synthetic-plugin","script":"x".repeat(512 * 1024)})),
        (["character", "synthetic-character", "desc"], json!("y".repeat(512 * 1024))),
        (["plugin", "synthetic-plugin", "data"], plugin),
    ] {
        let (_, value) = read_unit(&store.connection, &UnitKey::new(&parts).unwrap()).unwrap().unwrap();
        assert!(matches!(&value, UnitValue::Object { descriptor, .. } if crate::persistent_store::value_parts::is_parts(descriptor)), "{parts:?}");
        let mut joined = Vec::new();
        crate::persistent_store::value_parts::stream_stored_db(&store.connection, &value, &mut joined).unwrap();
        assert!(joined == risunest_sync_wire::payload_value::encode(&expected).unwrap(), "{parts:?}");
    }
    let delete = |parts: &[&str]| UnitMutation::Delete { key: UnitKey::new(parts).unwrap() };
    store.commit(&WorkingSetCommit {
        expected_revision: 2,
        request_id: Some("synthetic-scoped-save".into()),
        root_mutations: Some(vec![
            RootMutation::Set { key: "language".into(), value: json!("ko") },
            RootMutation::Delete { key: "opaque".into() },
            RootMutation::Set { key: "modules".into(), value: json!([{"id":"new-module","name":"New"}]) },
            RootMutation::Set { key: "characterOrder".into(), value: json!(["synthetic-character"]) },
        ]),
        unit_mutations: Some(vec![
            set(&["character", "synthetic-character", "name"], json!("After")),
            delete(&["character", "synthetic-character", "creatorNotes"]),
            delete(&["character", "synthetic-character", "notes"]),
            set(&["character", "synthetic-character", "statics"], json!({"messages":5,"tokens":1})),
            set(&["character", "synthetic-character", "lastInteraction"], json!(2)),
        ]),
        ..Default::default()
    }).unwrap();
    let queued = |table: &str| -> Vec<String> {
        let mut statement = store.connection
            .prepare(&format!("SELECT key FROM {table} WHERE version=?1 ORDER BY key")).unwrap();
        statement.query_map(["synthetic-scoped-save"], |row| row.get(0)).unwrap()
            .collect::<Result<_, _>>().unwrap()
    };
    let mut expected: Vec<String> = [
        &["root", "language"][..],
        &["exists", "modules", "new-module"],
        &["record", "modules", "new-module"],
        // Retiring the record covers its fields.
        &["exists", "modules", "old-module"],
        &["order", "modules"],
        &["order", "characters"],
        &["character", "synthetic-character", "name"],
        &["character", "synthetic-character", "creatorNotes"],
    ].iter().map(|parts| UnitKey::new(parts).unwrap().as_str().to_owned()).collect();
    expected.sort();
    assert_eq!(queued("lww_units"), expected);
    assert_eq!(queued("lww_outbox"), expected);
    assert_eq!(shared(&store, &["exists", "modules", "old-module"]), None);
    assert_eq!(shared(&store, &["character", "synthetic-character", "statics"]), Some(json!({"tokens":1})));
    let detail = store.read_character("synthetic-character", None).unwrap().unwrap().value;
    assert_eq!(detail["statics"]["messages"], 5);
    assert_eq!(detail["lastInteraction"], 2);
    assert!(detail.get("notes").is_none());
    let root = store.read_root(None).unwrap().value;
    assert!(root.get("opaque").is_none());
    assert_eq!(root["personas"][0]["id"], "old-persona");
}
