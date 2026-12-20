use super::*;
use crate::persistent_store::message_pages;

const LANGUAGE: [&str; 2] = ["root", "language"];
const PLUGIN_KEY: [&str; 4] = ["plugin-local", "synthetic-owner", "string", "large"];
const STRUCTURED_KEY: [&str; 4] = ["plugin-local", "synthetic-owner", "json", "structured"];

fn store() -> (tempfile::TempDir, PersistentStore) {
    let dir = tempfile::tempdir().unwrap();
    let store = PersistentStore::open(dir.path()).unwrap();
    store.seed_previous_binding();
    (dir, store)
}
// A JSON string whose canonical form is exactly `len` bytes.
fn text(len: usize) -> String {
    "a".repeat(len - 2)
}
fn canonical(value: &Value) -> Vec<u8> {
    risunest_sync_wire::payload_value::encode(value).unwrap()
}
fn save(store: &mut PersistentStore, parts: &[&str], value: Value) {
    store
        .commit(&WorkingSetCommit {
            expected_revision: store.revision().unwrap(),
            unit_mutations: Some(vec![UnitMutation::Set { key: unit_key(parts).unwrap(), value }]),
            ..Default::default()
        })
        .unwrap();
}
fn outbox_value(store: &PersistentStore, parts: &[&str]) -> OutboxEntry {
    let key = unit_key(parts).unwrap();
    store.lww_read_outbox(store.lww_binding_authority().unwrap(), 1000).unwrap()
        .entries.into_iter().find(|entry| entry.key == key).unwrap()
}
fn ack_all(store: &mut PersistentStore) {
    let entries = store.lww_read_outbox(store.lww_binding_authority().unwrap(), 1000).unwrap().entries;
    store.lww_ack_outbox(
        &Header { binding_authority: store.lww_binding_authority().unwrap(), request_id: uuid::Uuid::new_v4().to_string() },
        &entries.into_iter().map(|entry| AckEntry {
            key: entry.key, version: entry.version, stamp: entry.stamp, value_identity: entry.value.identity().unwrap(),
        }).collect::<Vec<_>>(),
    ).unwrap();
}
fn stamp(time: u64) -> Stamp {
    Stamp { physical_ms: time.into(), logical: 0, writer_id: "00000000-0000-4000-8000-000000000002".into() }
}
fn stage(store: &mut PersistentStore, change: Change) -> StoreResult<Header> {
    let header = Header { binding_authority: store.lww_binding_authority().unwrap(), request_id: uuid::Uuid::new_v4().to_string() };
    store.lww_stage_receive(&StageReceive {
        header: header.clone(),
        changes: vec![change],
        progress: Progress { kind: "server".into(), cursor: 1.into(), writer_id: None },
        admitted_time_upper_ms: u64::MAX.into(),
    })?;
    Ok(header)
}
fn receive(store: &mut PersistentStore, change: Change) -> ApplyResult {
    let header = stage(store, change).unwrap();
    let result = store.lww_apply_receive(&ApplyReceive { header: header.clone(), generating: vec![] }).unwrap();
    store.lww_finish_receive(&header).unwrap();
    result
}
fn stage_error(store: &mut PersistentStore, change: Change) -> String {
    stage(store, change).unwrap_err().to_string()
}
// Places a body in the library store the way transport receive does, then
// returns the large unit that names it.
fn published(store: &PersistentStore, body: &[u8]) -> UnitValue {
    let hash = risunest_sync_wire::hash(body);
    store.lww_put_object(&hash, body).unwrap();
    UnitValue::object(RecordDescriptor::content(hash)).unwrap()
}
fn object_hash(value: &UnitValue) -> &str {
    match value {
        UnitValue::Object { descriptor, .. } => &descriptor.object_hash,
        other => panic!("expected a large unit, found {}", serde_json::to_string(other).unwrap().len()),
    }
}
fn transfer_plugin_unit(source: &PersistentStore, target: &PersistentStore, value: &UnitValue) {
    let UnitValue::Object { descriptor_hash, .. } = value else { panic!("expected a plugin object") };
    let db = source.device_store().unwrap().connection();
    for hash in message_pages::named_objects(db, value).unwrap().unwrap() {
        if &hash == descriptor_hash { continue; }
        let mut input = source.lww_native_object(&hash).unwrap().unwrap();
        let len = input.len() as u64;
        target.lww_put_object_reader(&hash, &mut input, len).unwrap();
    }
}
fn plugin_value(store: &PersistentStore) -> Option<String> {
    plugin_value_at(store, &PLUGIN_KEY)
}
fn plugin_value_at(store: &PersistentStore, key: &[&str; 4]) -> Option<String> {
    store.device_store().unwrap().connection().query_row(
        "SELECT value FROM plugin_device_storage WHERE owner=?1 AND space=?2 AND key=?3 AND tombstone=0",
        [key[1], key[2], key[3]], |row| row.get(0),
    ).optional().unwrap()
}
// Structure text naming `parts` for a stream of `bytes`, padded by `pad` bytes.
fn structured_text(parts: &[String], bytes: u64, pad: usize) -> String {
    format!(
        "#risunest-structured:1\n{{\"parts\":[{}],\"bytes\":{bytes},\"nodes\":[{{\"type\":\"ArrayBuffer\",\"offset\":0,\"byteLength\":{bytes}}}],\"root\":{{\"ref\":0}},\"pad\":\"{}\"}}",
        parts.iter().map(|part| format!("\"p:{part}\"")).collect::<Vec<_>>().join(","), "p".repeat(pad),
    )
}

// Send the same library through each transport, once with retained released
// objects and once with freshly captured parts. Use distinct object hashes so
// a missing dependency of one kind cannot be supplied by another.
fn transfer_values(a: &mut PersistentStore, b: &mut PersistentStore, released: bool) -> BTreeMap<UnitKey, Value> {
    use device_store::plugin_values::{structure, PluginDeviceMutation};
    use serde_json::json;
    for store in [&mut *a, b] {
        store.device_store_mut().unwrap().set_section_participating(device_store::Section::LocalPlugins, true).unwrap();
    }
    let large = |tag: &str| format!("{tag}{}", "x".repeat(MAX_INLINE_UNIT_BYTES));
    let mut expected = BTreeMap::new();
    let mut mutations = Vec::new();
    let mut set = |parts: &[&str], value: Value| {
        let key = unit_key(parts).unwrap();
        if parts[0] != "exists" { expected.insert(key.clone(), value.clone()); }
        mutations.push(UnitMutation::Set { key, value });
    };
    set(&["exists", "character", "char"], json!({"type":"character"}));
    set(&["exists", "conversation", "char", "chat"], json!(true));
    set(&["exists", "preset", "p"], json!(true));
    set(&["exists", "persona", "person"], json!(true));
    set(&["root", "additionalPrompt"], json!(large("root")));
    set(&["character", "char", "desc"], json!(large("desc")));
    set(&["conversation", "char", "chat", "scriptstate"], json!({"2":large("map"),"10":7}));
    set(&["conversation", "char", "chat", "hypaV3Data"], json!({"summary":large("summary")}));
    set(&["preset", "p", "mainPrompt"], json!(large("preset")));
    set(&["preset-protected", "fallbackModels"], json!([large("protected")]));
    set(&["persona", "person", "personaPrompt"], json!(large("persona")));
    set(&["variable", "global"], json!(large("global")));
    set(&["toggle", "toggle_global"], json!(large("toggle")));
    set(&["order", "characters"], json!([{"name":large("folder"),"data":["char"]}]));
    for collection in ["modules", "loadouts", "customModels"] {
        set(&["exists", collection, "id"], json!(true));
        set(&["record", collection, "id"], json!({"id":"id","name":large(collection)}));
    }
    set(&["record", "plugins", "test"], json!({"name":"test","script":large("installed")}));
    set(&["plugin", "test", "saved"], json!(large("saved")));
    a.commit(&WorkingSetCommit {
        expected_revision: a.revision().unwrap(), unit_mutations: Some(mutations), ..Default::default()
    }).unwrap();
    let device = a.device_store_mut().unwrap();
    let binary = structure::put_part(device.connection(), &[0, 255, 128]).unwrap();
    let text = structured_text(&[binary.clone()], 3, MAX_INLINE_UNIT_BYTES);
    device.write_plugin_device_values(STRUCTURED_KEY[1], &[PluginDeviceMutation::Set {
        space: STRUCTURED_KEY[2].into(), key: STRUCTURED_KEY[3].into(), value: text.clone(),
    }]).unwrap();
    expected.insert(unit_key(&STRUCTURED_KEY).unwrap(), Value::String(text));
    let queue = a.lww_read_outbox(a.lww_binding_authority().unwrap(), 1000).unwrap().entries;
    for (key, value) in &expected {
        let entry = queue.iter().find(|entry| entry.key == *key).unwrap_or_else(|| panic!("missing {key:?}"));
        assert!(matches!(&entry.value, UnitValue::Object { descriptor, .. }
            if crate::persistent_store::value_parts::is_parts(descriptor)), "{key:?}");
        if released {
            let body = canonical(value);
            let mut descriptor = RecordDescriptor::content(risunest_sync_wire::hash(&body));
            let db = if projection::is_device(key) {
                descriptor.dependencies.push(binary.clone());
                a.device_store().unwrap().connection()
            } else { &a.connection };
            message_pages::put_object(db, &descriptor.object_hash, &body).unwrap();
            put_unit(db, key, &entry.stamp, &UnitValue::object(descriptor).unwrap(),
                &entry.version, Some(entry.target_authority)).unwrap();
        }
    }
    expected
}

fn check_transfer(a: &PersistentStore, b: &mut PersistentStore, expected: BTreeMap<UnitKey, Value>) {
    let generation = active_generation(&b.connection).unwrap();
    let projected = projection::capture_all(&mut b.connection, &generation, true).unwrap();
    for (key, value) in expected {
        let unit = |store: &PersistentStore| {
            let db = if projection::is_device(&key) { store.device_store().unwrap().connection() } else { &store.connection };
            read_unit(db, &key).unwrap().unwrap_or_else(|| panic!("missing {key:?}"))
        };
        assert!(unit(a) == unit(b), "transferred identity or stamp differs for {key:?}");
        if projection::is_device(&key) {
            assert!(plugin_value_at(b, &STRUCTURED_KEY).as_deref() == value.as_str());
            assert_eq!(b.lww_object_body(&risunest_sync_wire::hash(&[0, 255, 128])).unwrap(), Some(vec![0, 255, 128]));
        } else {
            let received = projected.get(&key).unwrap_or_else(|| panic!("not projected: {key:?}"));
            assert!(json_value_resolved(&b.connection, received).unwrap() == Some(value), "{key:?}");
        }
    }
}

#[test]
fn retained_and_split_values_reach_another_store_through_sync() {
    use crate::server_sync::lww_tests::{LocalServerFixture, local, drain_publications, receive_available};
    for released in [true, false] {
        let server = LocalServerFixture::new();
        let (_a, mut a) = local();
        let (_b, mut b) = local();
        let sender = server.client(&a);
        let receiver = server.client(&b);
        let expected = transfer_values(&mut a, &mut b, released);
        drain_publications(&sender, &mut a, &[]).unwrap();
        receive_available(&receiver, &mut b, &[]).unwrap();
        check_transfer(&a, &mut b, expected);
    }
}

#[test]
fn retained_and_split_values_reach_another_store_through_external_storage() {
    use crate::external_storage::lww_tests::CycleFixture;
    tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
        for released in [true, false] {
            let mut f = CycleFixture::new();
            let expected = transfer_values(&mut f.a, &mut f.b, released);
            f.publish_a().await;
            assert!(f.receive_b().await > 0);
            check_transfer(&f.a, &mut f.b, expected);
        }
    });
}

#[test]
#[ignore = "ten-run storage measurement"]
fn ten_run_growth_hundred_variable_map_saves() {
    use crate::persistent_store::{commands, MessageObjectStore, MESSAGE_PAGE_SWEEP_LIMIT};
    use serde_json::json;
    use std::collections::BTreeSet;

    let (dir, mut store) = store();
    store.commit(&WorkingSetCommit {
        add_character: Some(json!({"type":"character","chaId":"char","name":"Character",
            "chats":[{"id":"chat","name":"Chat","message":[]}]})),
        ..Default::default()
    }).unwrap();
    let objects = |store: &PersistentStore| store.connection.prepare("SELECT hash FROM message_page_objects").unwrap()
        .query_map([], |row| row.get::<_,String>(0)).unwrap().collect::<Result<BTreeSet<_>,_>>().unwrap();
    let initial = objects(&store);
    drop(store);

    let key = ["conversation", "char", "chat", "scriptstate"];
    let mut map = Value::Object((0..24).map(|i| (format!("$key{i:02}"), json!("x".repeat(4096)))).collect());
    crate::persistent_store::tests::ten_run_growth(dir.path(), "100 saves", &[], |mut store, iteration| {
        for edit in 0..100 {
            map["$turn"] = json!(format!("{:04}", (iteration - 1) * 100 + edit));
            save(&mut store, &key, map.clone());
        }
        let (_, unit) = read_unit(&store.connection, &unit_key(&key).unwrap()).unwrap().unwrap();
        let UnitValue::Object { descriptor, .. } = &unit else { panic!("large map was not split"); };
        assert!(!descriptor.dependencies.is_empty());
        let mut expected = initial.clone();
        expected.insert(descriptor.object_hash.clone());
        expected.extend(descriptor.dependencies.iter().cloned());
        let before = objects(&store).len();
        assert!(before > expected.len());
        let now = commands::current_time_ms().unwrap() + 10 * 60 * 1000;
        while !store.sweep_message_page_objects(MessageObjectStore::Library, now, MESSAGE_PAGE_SWEEP_LIMIT).unwrap().wrapped {}
        assert_eq!(objects(&store), expected);
        assert_eq!(json_value_resolved(&store.connection, &unit).unwrap().as_ref(), Some(&map));
        eprintln!("100 saves {iteration}: objects {before} -> {}", expected.len());
    });
}

#[test]
fn shared_values_above_the_inline_bound_round_trip_in_parts_and_keep_prior_stamps() {
    let (_dir, mut store) = store();
    let at_limit = Value::String(text(MAX_INLINE_UNIT_BYTES));
    save(&mut store, &LANGUAGE, at_limit.clone());
    assert_eq!(outbox_value(&store, &LANGUAGE).value, inline(&at_limit).unwrap());

    let large = Value::String(text(MAX_INLINE_UNIT_BYTES + 1));
    save(&mut store, &LANGUAGE, large.clone());
    let entry = outbox_value(&store, &LANGUAGE);
    let body = canonical(&large);
    let UnitValue::Object { descriptor, .. } = &entry.value else { panic!("missing list") };
    let list = risunest_sync_wire::value_parts::PartList::decode(
        &store.lww_object_body(&descriptor.object_hash).unwrap().unwrap(), false,
    ).unwrap();
    list.check_descriptor(descriptor, &[]).unwrap();
    assert_eq!(list.content_hash, Some(risunest_sync_wire::hash(&body)));
    assert!(list.parts.len() > 1);
    assert_eq!(read_unit(&store.connection, &entry.key).unwrap().unwrap().1, entry.value);
    assert_eq!(json_value_resolved(&store.connection, &entry.value).unwrap(), Some(large.clone()));
    assert_eq!(json_value(&entry.value).unwrap_err().to_string(), "unit-object-body-required");
    assert_eq!(store.read_root(None).unwrap().value["language"], large);

    ack_all(&mut store);
    save(&mut store, &LANGUAGE, large.clone());
    assert!(store.lww_read_outbox(store.lww_binding_authority().unwrap(), 1000).unwrap().entries.is_empty());

    let (_dir, mut other) = self::store();
    let whole = published(&other, &body);
    receive(&mut other, Change { key: entry.key.clone(), stamp: stamp(1), value: whole.clone() });
    save(&mut other, &LANGUAGE, large);
    let before = other.read_root(None).unwrap();
    let stage = other.replace_begin().unwrap().staging_id;
    other.replace_put_root(&stage, &before.value).unwrap();
    other.replace_commit(&stage, Some(before.revision)).unwrap();
    assert!(other.read_root(None).unwrap().value["language"] == before.value["language"]);
    assert_eq!(read_unit(&other.connection, &entry.key).unwrap(), Some((stamp(1), whole)));
    assert!(other.lww_read_outbox(other.lww_binding_authority().unwrap(), 1000).unwrap().entries.is_empty());
}

#[test]
fn equal_variable_maps_keep_their_released_inline_or_whole_unit_until_an_edit() {
    let fields = ["conversation", "char", "chat", "scriptstate"];
    let key = unit_key(&fields).unwrap();
    for size in [80 * 1024, 270 * 1024] {
        let (_dir, mut store) = store();
        store.commit(&WorkingSetCommit {
            expected_revision: store.revision().unwrap(),
            add_character: Some(serde_json::json!({
                "type": "character", "chaId": "char", "name": "Synthetic",
                "chats": [{"id": "chat", "name": "Before", "message": []}],
            })),
            ..Default::default()
        }).unwrap();
        ack_all(&mut store);
        // Array-index keys reverse order between the two encodings.
        let mut map = serde_json::json!({"2": "가".repeat(size / 3), "10": false, "": 7});
        let whole = if size > MAX_INLINE_UNIT_BYTES {
            published(&store, &canonical(&map))
        } else {
            inline(&map).unwrap()
        };
        let original = (stamp(1), whole.clone());
        receive(&mut store, Change { key: key.clone(), stamp: stamp(1), value: whole });
        save(&mut store, &["conversation", "char", "chat", "name"], Value::String("After".into()));
        save(&mut store, &fields, map.clone());
        assert!(read_unit(&store.connection, &key).unwrap().as_ref() == Some(&original));
        assert!(store.lww_read_outbox(store.lww_binding_authority().unwrap(), 1000).unwrap()
            .entries.iter().all(|entry| entry.key != key));

        map["10"] = Value::Bool(true);
        save(&mut store, &fields, map.clone());
        let edited = outbox_value(&store, &fields);
        assert_ne!(edited.stamp, original.0);
        let UnitValue::Object { descriptor, .. } = &edited.value else { panic!("missing map parts") };
        let list = risunest_sync_wire::value_parts::PartList::decode(
            &store.lww_object_body(&descriptor.object_hash).unwrap().unwrap(), true,
        ).unwrap();
        assert_eq!(list.shape, risunest_sync_wire::value_parts::Shape::Map);
        assert!(json_value_resolved(&store.connection, &edited.value).unwrap() == Some(map));
    }
}

#[test]
fn replacing_a_root_marks_its_body_and_the_first_sweep_after_restart_collects_old_marks() {
    use crate::persistent_store::{MessageObjectStore::Library, MESSAGE_PAGE_SWEEP_LIMIT};
    let (dir, mut store) = store();
    let hash = risunest_sync_wire::hash;
    let orphan = hash(b"abandoned download");
    store.lww_put_object(&orphan, b"abandoned download").unwrap();
    let mut replaced = Vec::new();
    let before = super::super::commands::current_time_ms().unwrap();
    // Whole values retained from a previous version. The same low-level
    // writer also removes unprojected unit kinds and a deleted owner's units.
    let keys: &[&[&str]] = &[
        &LANGUAGE, &["variable", "v"], &["toggle", "toggle_v"], &["record", "modules", "m"],
        &["order", "characters"], &["character", "owner", "desc"], &["preset", "p", "name"],
        &["persona", "p", "name"], &["conversation", "owner", "chat", "scriptstate"],
        &["archive", "archived"], &["asset", "image"], &["inlay", "id"], &["hypa", "embedding"],
        &["preset-protected", "openAIKey"], &["unknown", "retained"],
    ];
    for (i, key) in keys.iter().enumerate() {
        let body = canonical(&Value::String(text(MAX_INLINE_UNIT_BYTES + 1 + i)));
        let previous = published(&store, &body);
        let unit = unit_key(key).unwrap();
        put_unit(&store.connection, &unit, &stamp(1), &previous, "old", None).unwrap();
        replaced.push(hash(&body));
        match key[0] {
            "root" => save(&mut store, &LANGUAGE, Value::String("new".into())),
            "character" | "conversation" => {}
            _ => put_unit(&store.connection, &unit, &stamp(2), &UnitValue::Deleted, "delete", None).unwrap(),
        }
    }
    let owner = unit_key(&["exists", "character", "owner"]).unwrap();
    put_unit(&store.connection, &owner, &stamp(2), &UnitValue::Deleted, "delete", None).unwrap();
    let now = super::super::commands::current_time_ms().unwrap();
    let sweep = |store: &mut PersistentStore, time| store.sweep_message_page_objects(Library, time, MESSAGE_PAGE_SWEEP_LIMIT).unwrap();
    let mark = |store: &PersistentStore, hash: &str| -> Option<i64> {
        store.connection.query_row("SELECT unreferenced_since FROM message_page_object_marks WHERE hash=?1", [hash], |row| row.get(0)).optional().unwrap()
    };
    for (key, old) in keys.iter().zip(&replaced) {
        assert!(mark(&store, old).is_some_and(|time| (before..=now).contains(&time)), "{key:?} was not marked at the write");
    }
    replaced.push(orphan.clone());
    sweep(&mut store, now);
    assert_eq!(mark(&store, &orphan), Some(now));
    let mut worker = store.open_native_job_store().unwrap();
    assert_eq!(worker.opened_at_ms, store.opened_at_ms);
    sweep(&mut worker, before + 9 * 60_000);
    for key in &replaced {
        assert!(worker.lww_object_body(key).unwrap().is_some());
    }
    sweep(&mut worker, now + 10 * 60_000);
    for key in &replaced {
        assert!(worker.lww_object_body(key).unwrap().is_none());
    }
    drop(worker);
    let released = hash(b"released");
    let recent = hash(b"recent");
    store.lww_put_object(&released, b"released").unwrap();
    store.lww_put_object(&recent, b"recent").unwrap();
    let opened = store.opened_at_ms;
    message_pages::mark_unreferenced(&store.connection, [released.as_str()], opened - 6 * 86_400_000).unwrap();
    message_pages::mark_unreferenced(&store.connection, [recent.as_str()], opened - 1).unwrap();
    drop(store);
    let mut reopened = PersistentStore::open(dir.path()).unwrap();
    assert_eq!(reopened.opened_at_ms, opened);
    assert_eq!(mark(&reopened, &released), Some(opened - 6 * 86_400_000));
    assert_eq!(mark(&reopened, &recent), Some(opened - 1));
    sweep(&mut reopened, opened);
    assert_eq!(reopened.lww_object_body(&released).unwrap(), None);
    assert_eq!(reopened.lww_object_body(&recent).unwrap(), None);
}

#[test]
fn received_large_units_resolve_from_bodies_and_reject_other_object_forms() {
    let (_dir, mut store) = store();
    let large = Value::String(text(MAX_INLINE_UNIT_BYTES + 1));
    let value = published(&store, &canonical(&large));
    receive(&mut store, Change { key: unit_key(&LANGUAGE).unwrap(), stamp: stamp(1), value: value.clone() });
    assert_eq!(store.read_root(None).unwrap().value["language"], large);
    assert_eq!(read_unit(&store.connection, &unit_key(&LANGUAGE).unwrap()).unwrap(), Some((stamp(1), value.clone())));
    assert!(store.lww_read_outbox(store.lww_binding_authority().unwrap(), 1000).unwrap().entries.is_empty());

    let other = |value: UnitValue| Change { key: unit_key(&LANGUAGE).unwrap(), stamp: stamp(2), value };
    let missing = UnitValue::object(RecordDescriptor::content(risunest_sync_wire::hash(b"\"absent\""))).unwrap();
    assert_eq!(stage_error(&mut store, other(missing)), "unit-object-body-required");
    let mut with_dependency = RecordDescriptor::content(object_hash(&value).to_owned());
    with_dependency.dependencies.push(risunest_sync_wire::hash(b"dependency"));
    assert_eq!(stage_error(&mut store, other(UnitValue::object(with_dependency).unwrap())), "invalid-large-unit");
    let small = published(&store, &canonical(&Value::String(text(MAX_INLINE_UNIT_BYTES))));
    assert_eq!(stage_error(&mut store, other(small)), "invalid-large-unit");
    let padded = published(&store, format!("[{}0]", " ".repeat(MAX_INLINE_UNIT_BYTES)).as_bytes());
    assert_eq!(stage_error(&mut store, other(padded)), "invalid-large-unit");
    let alias = Change { key: unit_key(&["asset", "synthetic-asset"]).unwrap(), stamp: stamp(2), value };
    assert_eq!(stage_error(&mut store, alias), "invalid-unit-payload");
}

#[test]
fn received_map_preserves_positions_and_rejects_bad_parts_before_projection() {
    use risunest_sync_wire::value_parts::{PartList, Run, RunPart};
    use crate::persistent_store::{query, record_fields};

    let (_dir, mut store) = store();
    for parent in [&["exists", "character", "c"][..], &["exists", "conversation", "c", "chat"]] {
        receive(&mut store, Change { key: unit_key(parent).unwrap(), stamp: stamp(1), value: inline(&Value::Bool(true)).unwrap() });
    }
    let key = unit_key(&["conversation", "c", "chat", "scriptstate"]).unwrap();
    receive(&mut store, Change {
        key: key.clone(), stamp: stamp(1), value: inline(&serde_json::json!({"c":1,"obsolete":true})).unwrap(),
    });
    let generation = active_generation(&store.connection).unwrap();
    let owner = query::conversation_owner("c", "chat");
    let keys = |store: &PersistentStore| {
        let mut text = Vec::new();
        record_fields::stream_field(&store.connection, &generation, owner, "scriptstate", &mut text).unwrap();
        serde_json::from_slice::<Value>(&text).unwrap().as_object().unwrap().keys().cloned().collect::<Vec<_>>()
    };
    let run = |store: &PersistentStore, key: &str, len: usize| {
        let separator = if key == "a" { "{" } else { "," };
        let close = if key == "d" { "}" } else { "" };
        let bytes = format!(r#"{separator}"{key}":"{}"{close}"#, "x".repeat(len));
        let hash = risunest_sync_wire::hash(bytes.as_bytes());
        store.lww_put_object(&hash, bytes.as_bytes()).unwrap();
        Run { first_key: key.into(), entry_count: 1, parts: vec![RunPart { hash, byte_length: bytes.len() as u64 }] }
    };
    let change = |store: &PersistentStore, time, runs: &[Run]| {
        let list = PartList::map(runs);
        list.validate(true).unwrap();
        let (descriptor, _) = list.descriptor(&[]).unwrap();
        store.lww_put_object(&descriptor.object_hash, &list.encode().unwrap()).unwrap();
        Change { key: key.clone(), stamp: stamp(time), value: UnitValue::object(descriptor).unwrap() }
    };
    // a closes only because b would not fit. c and d start their own runs.
    let [a, b, c, d] = [("a", 10_000), ("b", 125_000), ("c", 125_000), ("d", 1)]
        .map(|(key, len)| run(&store, key, len));
    let initial = change(&store, 2, &[a.clone(), b.clone(), c.clone(), d.clone()]);
    receive(&mut store, initial.clone());
    assert_eq!(keys(&store), ["c", "a", "b", "d"]);

    let mut missing = b.clone();
    missing.parts[0].hash = risunest_sync_wire::hash(b"absent");
    let mut wrong = b.clone();
    wrong.parts[0].hash = risunest_sync_wire::hash(b"wrong");
    store.connection.execute("INSERT INTO message_page_objects(hash,body) VALUES(?1,?2)",
        params![wrong.parts[0].hash, vec![0u8; wrong.byte_length() as usize]]).unwrap();
    for bad in [
        vec![a.clone(), missing, c.clone(), d.clone()],
        vec![a.clone(), wrong, c.clone(), d.clone()],
        vec![a.clone(), c.clone(), b.clone(), d.clone()],
        vec![a.clone(), run(&store, "b", 80_000), c.clone(), d.clone()],
    ] {
        let incoming = change(&store, 3, &bad);
        assert!(stage(&mut store, incoming).is_err());
        assert_eq!(read_unit(&store.connection, &key).unwrap(), Some((stamp(2), initial.value.clone())));
    }
    // Adjacent reused runs can have a deletion between them with no changed body.
    let gap = change(&store, 3, &[a, c, d]);
    receive(&mut store, gap);
    assert_eq!(keys(&store), ["c", "a", "d"]);
    receive(&mut store, Change {
        key, stamp: stamp(4), value: inline(&serde_json::json!({"a":3,"c":4,"e":5})).unwrap(),
    });
    assert_eq!(keys(&store), ["c", "a", "e"]);
    assert!(record_fields::map_runs(&store.connection, &generation, owner).unwrap().is_empty());
}

impl PersistentStore {
    // Emulate a peer that publishes a field this build cannot project.
    pub(crate) fn seed_future_split_unit(&self) -> (UnitKey, UnitValue) {
        let key = unit_key(&["future-unit", "value"]).unwrap();
        let value = unit_value(&self.connection, &Value::String(format!("{{{{inlay::future}}}}{}", text(MAX_INLINE_UNIT_BYTES)))).unwrap();
        assert!(matches!(&value, UnitValue::Object { descriptor, .. }
            if crate::persistent_store::value_parts::is_parts(descriptor)));
        put_unit(&self.connection, &key, &stamp(1), &value, "future", Some(self.lww_binding_authority().unwrap())).unwrap();
        (key, value)
    }
}

#[test]
fn a_staged_value_in_parts_needs_neither_media_custody_nor_a_download() {
    let (_dir, mut store) = store();
    let key = unit_key(&["future-unit", "value"]).unwrap();
    let body = canonical(&Value::String(text(MAX_INLINE_UNIT_BYTES + 1)));
    let value = crate::persistent_store::value_parts::encode_bytes(&store.connection, &[], |out| {
        out.write_all(&body)?;
        Ok(())
    }).unwrap();
    let header = stage(&mut store, Change { key: key.clone(), stamp: stamp(1), value: value.clone() }).unwrap();
    // A drain can run before the interrupted receive resumes.
    let request = ApplyReceive { header, generating: vec![] };
    store.lww_drain_deferred(&request).unwrap();
    assert_eq!(read_unit(&store.connection, &key).unwrap().unwrap().1, value);
    let result = store.lww_apply_receive(&request).unwrap();
    assert_eq!(serde_json::to_value(result).unwrap()["hasBodyReferences"], false);
    store.lww_finish_receive(&request.header).unwrap();
    assert!(!store.lww_apply_receive(&request).unwrap().has_body_references);

    let mut descriptor = RecordDescriptor::content(risunest_sync_wire::hash(b"opaque"));
    descriptor.dependencies.push(risunest_sync_wire::hash(b"media"));
    let media = Change { key: key.clone(), stamp: stamp(2), value: UnitValue::object(descriptor.clone()).unwrap() };
    let request = ApplyReceive { header: stage(&mut store, media).unwrap(), generating: vec![] };
    assert!(store.lww_apply_receive(&request).unwrap().has_body_references);
    store.lww_finish_receive(&request.header).unwrap();
    assert!(store.lww_apply_receive(&request).unwrap().has_body_references);
    let (root, pages) = risunest_sync_wire::descriptor::build_reference_tree(&descriptor.dependencies, false).unwrap();
    for (hash, bytes) in pages { store.lww_put_object(&hash, &bytes).unwrap(); }
    descriptor.dependencies.clear();
    descriptor.dependency_root = root;
    let tree = Change { key, stamp: stamp(3), value: UnitValue::object(descriptor).unwrap() };
    assert!(receive(&mut store, tree).has_body_references);
    for kind in ["asset", "inlay"] {
        let alias = serde_json::json!({
            "kind": kind, "key": "synthetic", "objectHash": risunest_sync_wire::hash(b"media"),
            "size": 5, "mime": "image/png", "name": "synthetic", "ext": "png",
            "inlayType": (kind == "inlay").then_some("image")
        });
        let change = Change { key: unit_key(&[kind, "synthetic"]).unwrap(), stamp: stamp(4), value: inline(&alias).unwrap() };
        assert!(receive(&mut store, change).has_body_references);
    }
}

#[test]
fn large_plugin_local_values_keep_bodies_in_the_device_store() {
    use device_store::plugin_values::PluginDeviceMutation;
    use risunest_sync_wire::value_parts::PartList;
    let (_dir, mut store) = store();
    store.device_store_mut().unwrap().set_section_participating(device_store::Section::LocalPlugins, true).unwrap();
    let large = text(MAX_INLINE_UNIT_BYTES + 3);
    store.device_store_mut().unwrap().write_plugin_device_values(PLUGIN_KEY[1], &[
        PluginDeviceMutation::Set { space: PLUGIN_KEY[2].into(), key: PLUGIN_KEY[3].into(), value: large.clone() },
    ]).unwrap();
    let entry = outbox_value(&store, &PLUGIN_KEY);
    let body = canonical(&Value::String(large.clone()));
    let hash = object_hash(&entry.value).to_owned();
    let list_body = message_pages::object_body(store.device_store().unwrap().connection(), &hash).unwrap().unwrap();
    let list = PartList::decode(&list_body, false).unwrap();
    assert_eq!(list.content_hash, Some(risunest_sync_wire::hash(&body)));
    assert_eq!(entry.value, UnitValue::object(list.descriptor(&[]).unwrap().0).unwrap());
    assert!(list.parts.iter().all(|part| device_object(&store, "message_page_objects", &part.hash)));
    assert_eq!(message_pages::object_body(&store.connection, &hash).unwrap(), None);
    assert_eq!(store.lww_object_body(&hash).unwrap(), Some(list_body));
    assert!(store.external_lww_object_is_control(&hash).unwrap());

    let (_dir, mut target) = self::store();
    target.device_store_mut().unwrap().set_section_participating(device_store::Section::LocalPlugins, true).unwrap();
    let value = published(&target, &body);
    receive(&mut target, Change { key: unit_key(&PLUGIN_KEY).unwrap(), stamp: stamp(1), value });
    assert_eq!(plugin_value(&target).as_deref(), Some(large.as_str()));
    write_plugin(&mut target, &large);
    assert!(target.lww_read_outbox(target.lww_binding_authority().unwrap(), 100).unwrap().entries.is_empty());
    transfer_plugin_unit(&store, &target, &entry.value);
    let received = receive(&mut target, Change { key: unit_key(&PLUGIN_KEY).unwrap(), stamp: stamp(2), value: entry.value });
    assert!(received.plugin_storage_changed_keys.is_empty());

    use device_store::plugin_values::text_value;
    let large = format!("{}가{}가😀\"\\", "a".repeat(risunest_sync_wire::value_parts::MAX_PART_BYTES - 2), "x".repeat(text_value::PART_BYTES));
    let device = store.device_store_mut().unwrap();
    let opened = device.open_plugin_device_write(PLUGIN_KEY[1], PLUGIN_KEY[2], PLUGIN_KEY[3], text_value::encoded_length(&large)).unwrap();
    let id = serde_json::to_value(opened).unwrap()["sessionId"].as_str().unwrap().to_owned();
    for (offset, part) in [(0, &large[..text_value::PART_BYTES-8]), (text_value::PART_BYTES-8, &large[text_value::PART_BYTES-8..])] {
        device.append_plugin_device_write(PLUGIN_KEY[1], &id, offset as u64, part).unwrap();
    }
    device.write_plugin_device_values(PLUGIN_KEY[1], &[PluginDeviceMutation::Staged { session_id: id }]).unwrap();
    let entry = outbox_value(&store, &PLUGIN_KEY);
    let expected = canonical(&Value::String(large.clone()));
    let hash = object_hash(&entry.value);
    let list = PartList::decode(&store.lww_object_body(hash).unwrap().unwrap(), false).unwrap();
    assert_eq!(list.content_hash, Some(risunest_sync_wire::hash(&expected)));
    transfer_plugin_unit(&store, &target, &entry.value);
    let body = list.encode().unwrap();
    target.lww_put_object_reader(hash, body.as_slice(), body.len() as u64).unwrap();
    receive(&mut target, Change { key: unit_key(&PLUGIN_KEY).unwrap(), stamp: stamp(3), value: entry.value.clone() });
    assert_eq!(plugin_value(&target), Some(large.clone()));
    use device_store::plugin_values::{PluginDeviceRead, PluginDeviceRange};
    let Some(PluginDeviceRead::Ranges { version, .. }) = target.device_store().unwrap()
        .read_plugin_device_transfer(PLUGIN_KEY[1], PLUGIN_KEY[2], PLUGIN_KEY[3]).unwrap() else { panic!("expected ranged value"); };
    let mut replacement = large;
    replacement.replace_range(..1, "y");
    let value = published(&target, &canonical(&Value::String(replacement.clone())));
    receive(&mut target, Change { key: unit_key(&PLUGIN_KEY).unwrap(), stamp: stamp(4), value });
    assert!(matches!(target.device_store().unwrap()
        .read_plugin_device_range(PLUGIN_KEY[1], PLUGIN_KEY[2], PLUGIN_KEY[3], &version, 0).unwrap(), PluginDeviceRange::Changed));
    assert_eq!(plugin_value(&target), Some(replacement));
    let invalid_hash = "e".repeat(64);
    assert!(target.lww_put_object_reader(&invalid_hash, expected.as_slice(), expected.len() as u64).is_err());
    assert!(target.lww_native_object(&invalid_hash).unwrap().is_none());
}

#[test]
fn large_plugin_local_values_received_while_disabled_apply_on_enable() {
    let (_dir, mut store) = store();
    let large = text(MAX_INLINE_UNIT_BYTES + 5);
    let value = published(&store, &canonical(&Value::String(large.clone())));
    receive(&mut store, Change { key: unit_key(&PLUGIN_KEY).unwrap(), stamp: stamp(1), value: value.clone() });
    assert_eq!(plugin_value(&store), None);
    assert!(message_pages::verified_object_present(store.device_store().unwrap().connection(), object_hash(&value)).unwrap());
    store.device_store_mut().unwrap().set_section_participating(device_store::Section::LocalPlugins, true).unwrap();
    assert_eq!(plugin_value(&store), Some(large));
    assert!(store.lww_read_outbox(store.lww_binding_authority().unwrap(), 1000).unwrap().entries.is_empty());
}

#[test]
fn waiting_and_staged_parts_hold_files_and_aliases_across_a_part_boundary() {
    use crate::persistent_store::{asset_alias_orphans::OrphanAliasScope, snapshot, value_parts};
    use crate::persistent_store::tests::asset_catalog_gc_tests::backdate_alias;
    use risunest_sync_wire::value_parts::MAX_PART_BYTES;
    let (_dir, mut store) = store();
    let key = "assets/waiting-alias.png";
    crate::server_sync::lww_tests::put_asset(&mut store, key, b"waiting-alias");
    backdate_alias(&store, key, 1);
    let file = crate::asset_repository::PayloadCas::new(store.repository_root()).unwrap().prepare_bytes(b"waiting-file").unwrap();
    let media = crate::asset_repository::object_physical_key(&file.content_hash);
    let mut text = format!("\"{} {key} ", "x".repeat(MAX_PART_BYTES - 6));
    text.push_str(&"y".repeat(2 * MAX_PART_BYTES - 16 - text.len()));
    text.push_str(&media);
    text.push('"');
    let value = value_parts::encode_bytes(&store.connection, &[], |out| Ok(out.write_all(text.as_bytes())?)).unwrap();
    let UnitValue::Object { descriptor, .. } = &value else { panic!("large value expected") };
    let list = value_parts::read_list(&store.connection, descriptor, false, &[]).unwrap().unwrap();
    assert!(list.parts.len() >= 3);
    for part in &list.parts {
        let bytes = message_pages::object_body(&store.connection, &part.hash).unwrap().unwrap();
        let piece = std::str::from_utf8(&bytes).unwrap();
        assert!(!piece.contains(key) && !piece.contains(&media));
    }
    let page = StageReceive {
        header: Header { binding_authority: store.lww_binding_authority().unwrap(), request_id: "pending-media".into() },
        changes: vec![Change { key: unit_key(&LANGUAGE).unwrap(), stamp: stamp(1), value: value.clone() }],
        progress: Progress { kind: "external".into(), cursor: 1.into(), writer_id: None },
        admitted_time_upper_ms: 1.into(),
    };
    store.external_lww_stable_receive("synthetic", &page).unwrap();
    let cleanup = OrphanAliasScope::Cleanup { now_ms: i64::MAX };
    assert!(snapshot::waiting_asset_roots(&store).unwrap().object_hashes.contains(&file.content_hash));
    assert!(store.delete_orphaned_asset_aliases(&cleanup).unwrap().is_empty());
    store.device_store().unwrap().connection().execute("DELETE FROM external_lww_receives", []).unwrap();
    store.connection.execute("INSERT INTO lww_receive_rows VALUES('stage',?1,?2,?3,'staged')",
        params![page.changes[0].key.as_str(), serde_json::to_string(&stamp(1)).unwrap(), serde_json::to_string(&value).unwrap()]).unwrap();
    let roots = snapshot::collect_asset_roots(&store.connection).unwrap();
    assert!(roots.object_hashes.contains(&file.content_hash));
    assert!(store.delete_orphaned_asset_aliases(&cleanup).unwrap().is_empty());
    let future = unit_key(&["future-unit", "value"]).unwrap();
    store.connection.execute("UPDATE lww_receive_rows SET key=?1", [future.as_str()]).unwrap();
    let roots = snapshot::collect_asset_roots(&store.connection).unwrap();
    assert!(roots.object_hashes.contains(&file.content_hash));
    assert!(store.delete_orphaned_asset_aliases(&cleanup).unwrap().is_empty());
    store.connection.execute("DELETE FROM message_page_objects WHERE hash=?1", [&list.parts[0].hash]).unwrap();
    assert!(snapshot::collect_asset_roots(&store.connection).unwrap().retain_all_objects);
    assert!(store.delete_orphaned_asset_aliases(&cleanup).unwrap().is_empty());
    store.connection.execute("UPDATE lww_receive_rows SET status='done'", []).unwrap();
    assert_eq!(store.delete_orphaned_asset_aliases(&cleanup).unwrap().len(), 1);
}

#[test]
fn held_large_units_are_scanned_for_local_asset_roots() {
    let (_dir, mut store) = store();
    let asset = "b".repeat(64);
    let large = serde_json::json!([asset, "x".repeat(MAX_INLINE_UNIT_BYTES)]);
    let value = published(&store, &canonical(&large));
    receive(&mut store, Change { key: unit_key(&["character", "held-character", "desc"]).unwrap(), stamp: stamp(1), value });
    assert_eq!(store.connection.query_row("SELECT count(*) FROM lww_receive_rows WHERE status='held'", [], |row| row.get::<_, i64>(0)).unwrap(), 1);
    let roots = super::super::snapshot::collect_asset_roots_with_plugin_cache(&store.connection, &Default::default()).unwrap();
    assert!(roots.object_hashes.contains(&asset));
    assert!(roots.blockers.is_empty(), "{:?}", roots.blockers);
}

#[test]
fn large_plugin_local_units_are_scanned_from_the_device_store() {
    let (_dir, mut store) = store();
    let large = format!("assets/{}", "p".repeat(MAX_INLINE_UNIT_BYTES));
    let value = published(&store, &canonical(&Value::String(large.clone())));
    receive(&mut store, Change { key: unit_key(&PLUGIN_KEY).unwrap(), stamp: stamp(1), value });
    assert_eq!(plugin_value(&store), None);
    let (_, roots) = super::super::snapshot::collect_device_plugin_asset_roots(&store).unwrap();
    assert!(roots.legacy_asset_keys.contains(&large));
    assert!(roots.blockers.is_empty(), "{:?}", roots.blockers);
}

#[test]
fn large_units_are_backup_controls_above_the_metadata_bound() {
    let (_dir, mut store) = store();
    let large = Value::String(text(risunest_sync_wire::MAX_METADATA_BYTES + 1));
    save(&mut store, &LANGUAGE, large.clone());
    let body = canonical(&large);
    let (lease, _) = store.lww_acquire_backup_capture(store.revision().unwrap()).unwrap();
    let units = store.lww_backup_unit_values(&lease.lease).unwrap();
    let closure = store.lww_backup_dependency_closure(&lease.lease, &units, &crate::local_backup::NeverCancelled).unwrap();
    let mut joined = Vec::new();
    let value = &units[&unit_key(&LANGUAGE).unwrap()];
    crate::persistent_store::value_parts::stream(value, false, &[], |hash| {
        closure.controls.get(hash).cloned().ok_or_else(|| error("missing backup part"))
    }, &mut joined).unwrap();
    assert_eq!(joined, body);
    assert!(closure.payload_bodies.is_empty() && closure.managed_payloads.is_empty() && closure.record_payloads.is_empty());
    store.release_revision(&lease.lease).unwrap();
}

fn write_plugin(store: &mut PersistentStore, value: &str) {
    use device_store::plugin_values::PluginDeviceMutation;
    store.device_store_mut().unwrap().write_plugin_device_values(PLUGIN_KEY[1], &[
        PluginDeviceMutation::Set { space: PLUGIN_KEY[2].into(), key: PLUGIN_KEY[3].into(), value: value.into() },
    ]).unwrap();
}
fn device_object(store: &PersistentStore, table: &str, hash: &str) -> bool {
    store.device_store().unwrap().connection().query_row(
        &format!("SELECT EXISTS(SELECT 1 FROM {table} WHERE hash=?1)"), [hash], |row| row.get(0),
    ).unwrap()
}

#[test]
fn a_superseded_device_large_unit_body_is_reclaimed_once_no_backup_lease_reads_it() {
    use device_store::plugin_values::PluginDeviceMutation;
    let short = super::super::SUPERSEDED_OBJECT_GRACE_MS;
    let limit = super::super::MESSAGE_PAGE_SWEEP_LIMIT;
    let device = super::super::MessageObjectStore::Device;
    let clock = || super::super::commands::current_time_ms().unwrap();
    let (_dir, mut store) = store();
    store.device_store_mut().unwrap().set_section_participating(device_store::Section::LocalPlugins, true).unwrap();
    let [old, new, newer, newest] = [3, 4, 5, 6].map(|extra| text(MAX_INLINE_UNIT_BYTES + extra));
    let hash = |store: &PersistentStore| object_hash(&outbox_value(store, &PLUGIN_KEY).value).to_owned();
    write_plugin(&mut store, &old);
    let old = hash(&store);
    ack_all(&mut store);
    let lease = store.lww_acquire_library_backup_capture(store.revision().unwrap()).unwrap();
    write_plugin(&mut store, &new);
    let new = hash(&store);
    ack_all(&mut store);
    assert!(device_object(&store, "message_page_objects", &old));

    let now = clock();
    store.sweep_message_page_objects(device, now + short, limit).unwrap();
    assert!(device_object(&store, "message_page_objects", &old), "a backup lease still reads the old device unit");
    assert!(!device_object(&store, "message_page_object_marks", &old), "a referenced body kept its mark");
    store.release_revision(&lease.lease).unwrap();
    store.sweep_message_page_objects(device, now + 2 * short, limit).unwrap();
    assert!(device_object(&store, "message_page_object_marks", &old));
    store.sweep_message_page_objects(device, now + 3 * short, limit).unwrap();
    assert!(!device_object(&store, "message_page_objects", &old), "the superseded device body survived");

    // With no reader left, a replaced body waits only the short grace, unless
    // another key still names it.
    store.device_store_mut().unwrap().write_plugin_device_values(PLUGIN_KEY[1], &[
        PluginDeviceMutation::Set { space: PLUGIN_KEY[2].into(), key: "copy".into(), value: newer.clone() },
    ]).unwrap();
    let before = clock();
    write_plugin(&mut store, &newer);
    let newer = hash(&store);
    write_plugin(&mut store, &newest);
    let current = hash(&store);
    let after = clock();
    ack_all(&mut store);
    store.sweep_message_page_objects(device, before + short - 60_000, limit).unwrap();
    assert!(device_object(&store, "message_page_objects", &new), "a replaced body went before its grace");
    store.sweep_message_page_objects(device, after + short, limit).unwrap();
    assert!(!device_object(&store, "message_page_objects", &new), "a replaced body outlived the short grace");
    assert!(device_object(&store, "message_page_objects", &newer), "a body another key names was deleted");
    assert!(!device_object(&store, "message_page_object_marks", &newer));
    assert!(!device_object(&store, "message_page_object_marks", &current));
    assert_eq!(plugin_value(&store), Some(newest.clone()));
    let body = store.lww_object_body(&current).unwrap().unwrap();
    let list = risunest_sync_wire::value_parts::PartList::decode(&body, false).unwrap();
    let joined: Vec<u8> = list.parts.iter().flat_map(|part| store.lww_object_body(&part.hash).unwrap().unwrap()).collect();
    assert_eq!(joined, canonical(&Value::String(newest)));
}

#[test]
fn a_marked_body_is_stored_again_before_a_write_or_receive_relies_on_it() {
    let limit = super::super::MESSAGE_PAGE_SWEEP_LIMIT;
    let (_dir, mut store) = store();
    store.device_store_mut().unwrap().set_section_participating(device_store::Section::LocalPlugins, true).unwrap();
    let values = [MAX_INLINE_UNIT_BYTES + 3, MAX_INLINE_UNIT_BYTES + 4, MAX_INLINE_UNIT_BYTES + 5].map(text);
    let now = super::super::commands::current_time_ms().unwrap();
    write_plugin(&mut store, &values[0]);
    let first = outbox_value(&store, &PLUGIN_KEY).value;
    write_plugin(&mut store, &values[1]);
    let second = outbox_value(&store, &PLUGIN_KEY).value;
    let hashes = [object_hash(&first), object_hash(&second)];
    ack_all(&mut store);
    store.sweep_message_page_objects(super::super::MessageObjectStore::Device, now, limit).unwrap();
    assert!(device_object(&store, "message_page_object_marks", &hashes[0]));
    write_plugin(&mut store, &values[0]);
    assert!(!device_object(&store, "message_page_object_marks", &hashes[0]), "a local write trusted a marked device body");

    write_plugin(&mut store, &values[2]);
    ack_all(&mut store);
    store.sweep_message_page_objects(super::super::MessageObjectStore::Device, now, limit).unwrap();
    assert!(device_object(&store, "message_page_object_marks", &hashes[1]));
    transfer_plugin_unit(&store, &store, &second);
    stage(&mut store, Change { key: unit_key(&PLUGIN_KEY).unwrap(), stamp: stamp(1), value: second.clone() }).unwrap();
    assert!(!device_object(&store, "message_page_object_marks", &hashes[1]), "a staged receive trusted a marked device body");

    let control = b"synthetic-control-object".to_vec();
    let control_hash = risunest_sync_wire::hash(&control);
    store.lww_put_object(&control_hash, &control).unwrap();
    assert_eq!(store.external_lww_verified_control_size(&control_hash).unwrap(), Some(control.len() as u64));
    store.sweep_message_page_objects(super::super::MessageObjectStore::Library, now, limit).unwrap();
    assert_eq!(store.external_lww_verified_control_size(&control_hash).unwrap(), None, "a marked control was trusted");
    assert!(store.external_lww_object_is_control(&control_hash).unwrap());
    store.lww_put_object(&control_hash, &control).unwrap();
    assert_eq!(store.external_lww_verified_control_size(&control_hash).unwrap(), Some(control.len() as u64));
}


#[test]
fn received_plugin_bodies_wait_the_short_grace_in_either_store() {
    let (short, limit) = (super::super::SUPERSEDED_OBJECT_GRACE_MS, super::super::MESSAGE_PAGE_SWEEP_LIMIT);
    let (library, device) = (super::super::MessageObjectStore::Library, super::super::MessageObjectStore::Device);
    let clock = || super::super::commands::current_time_ms().unwrap();
    let (_dir, mut store) = store();
    store.device_store_mut().unwrap().set_section_participating(device_store::Section::LocalPlugins, true).unwrap();
    let library_object = |store: &PersistentStore, table: &str, hash: &str| -> bool {
        store.connection.query_row(&format!("SELECT EXISTS(SELECT 1 FROM {table} WHERE hash=?1)"), [hash], |row| row.get(0)).unwrap()
    };
    let bodies = [3, 4, 5, 6].map(|extra| canonical(&Value::String(text(MAX_INLINE_UNIT_BYTES + extra))));
    let hashes = bodies.clone().map(|body| risunest_sync_wire::hash(&body));
    let change = |key: &[&str], value, time| Change { key: unit_key(key).unwrap(), stamp: stamp(time), value };

    // A shared plugin value lives in the library store.
    const SHARED: [&str; 3] = ["plugin", "synthetic-owner", "settings"];
    let value = published(&store, &bodies[0]);
    receive(&mut store, change(&SHARED, value, 1));
    let value = published(&store, &bodies[1]);
    let before = clock();
    receive(&mut store, change(&SHARED, value, 2));
    let after = clock();
    store.sweep_message_page_objects(library, before + short - 60_000, limit).unwrap();
    assert!(library_object(&store, "message_page_objects", &hashes[0]), "a replaced shared body went before its grace");
    store.sweep_message_page_objects(library, after + short, limit).unwrap();
    assert!(!library_object(&store, "message_page_objects", &hashes[0]), "a replaced shared body outlived the short grace");
    assert!(library_object(&store, "message_page_objects", &hashes[1]));

    // A received device value leaves its body in the library store as well.
    let value = published(&store, &bodies[2]);
    receive(&mut store, change(&PLUGIN_KEY, value, 3));
    assert!(device_object(&store, "message_page_objects", &hashes[2]) && library_object(&store, "message_page_objects", &hashes[2]));
    let value = published(&store, &bodies[3]);
    receive(&mut store, change(&PLUGIN_KEY, value, 4));
    let after = clock();
    // A mark the library store refuses keeps the device copy for the next sweep.
    store.connection.execute_batch("CREATE TEMP TRIGGER synthetic_mark_refusal BEFORE INSERT ON main.message_page_object_marks
        BEGIN SELECT RAISE(ABORT,'synthetic mark refusal'); END;").unwrap();
    assert!(store.sweep_message_page_objects(device, after + short, limit).is_err());
    assert!(device_object(&store, "message_page_objects", &hashes[2]), "the device copy went without marking the library copy");
    store.connection.execute_batch("DROP TRIGGER temp.synthetic_mark_refusal").unwrap();
    store.sweep_message_page_objects(device, after + short, limit).unwrap();
    assert!(!device_object(&store, "message_page_objects", &hashes[2]));
    assert!(library_object(&store, "message_page_objects", &hashes[2]));
    store.sweep_message_page_objects(library, after + 2 * short - 60_000, limit).unwrap();
    assert!(library_object(&store, "message_page_objects", &hashes[2]), "the library copy went before its grace");
    store.sweep_message_page_objects(library, after + 2 * short, limit).unwrap();
    assert!(!library_object(&store, "message_page_objects", &hashes[2]), "the library copy of a reclaimed device body stayed");
    assert!(library_object(&store, "message_page_objects", &hashes[3]), "the library copy of the current device body was deleted");
    assert!(device_object(&store, "message_page_objects", &hashes[3]));
    assert_eq!(plugin_value(&store), Some(text(MAX_INLINE_UNIT_BYTES + 6)));
}

#[test]
fn a_body_only_a_pending_received_page_names_survives_the_sweep() {
    use crate::server_sync::lww_client::OperationLog;
    let (grace, limit) = (super::super::SUPERSEDED_OBJECT_GRACE_MS, super::super::MESSAGE_PAGE_SWEEP_LIMIT);
    let library = super::super::MessageObjectStore::Library;
    let (_dir, mut store) = store();
    let root = store.repository_root().to_owned();
    let present = |store: &PersistentStore, hash: &str| -> bool {
        store.connection.query_row("SELECT EXISTS(SELECT 1 FROM message_page_objects WHERE hash=?1)", [hash], |row| row.get(0)).unwrap()
    };
    let now = 1_900_000_000_000i64;
    store.sweep_message_page_objects(library, now, limit).unwrap();
    assert!(!OperationLog::path(&root).exists(), "a sweep created the operation log");

    let body = canonical(&Value::String(text(MAX_INLINE_UNIT_BYTES + 7)));
    let hash = risunest_sync_wire::hash(&body);
    let page = StageReceive {
        header: Header { binding_authority: store.lww_binding_authority().unwrap(), request_id: "synthetic-page".into() },
        changes: vec![Change { key: unit_key(&LANGUAGE).unwrap(), stamp: stamp(1), value: published(&store, &body) }],
        progress: Progress { kind: "server".into(), cursor: 1.into(), writer_id: None },
        admitted_time_upper_ms: 1.into(),
    };
    let log = OperationLog::open(&root).unwrap();
    log.0.execute("INSERT INTO receive_pages VALUES('synthetic-authority',?1,NULL,0,0)", [serde_json::to_string(&page).unwrap()]).unwrap();
    for step in 0..3 {
        store.sweep_message_page_objects(library, now + step * grace, limit).unwrap();
    }
    assert!(present(&store, &hash), "a body a pending received page names was deleted");
    log.0.execute("DELETE FROM receive_pages", []).unwrap();
    let worker = store.open_native_job_store().unwrap();
    worker.external_lww_stable_receive("synthetic", &page).unwrap();
    for step in 3..6 {
        store.sweep_message_page_objects(library, now + step * grace, limit).unwrap();
    }
    assert!(present(&store, &hash), "a waiting external page lost its body");
    assert!(!store.connection.query_row("SELECT EXISTS(SELECT 1 FROM message_page_object_marks WHERE hash=?1)", [&hash], |row| row.get::<_, bool>(0)).unwrap());
    worker.device_store().unwrap().connection().execute("DELETE FROM external_lww_receives", []).unwrap();
    store.sweep_message_page_objects(library, now + 6 * grace, limit).unwrap();
    store.sweep_message_page_objects(library, now + 7 * grace, limit).unwrap();
    assert!(!present(&store, &hash));
}

#[test]
fn conditional_plugin_local_writes_reject_received_values_deletions_and_staged_payloads() {
    use device_store::plugin_values::{PluginDeviceMutation as Mutation, PluginDeviceObservation, text_value};
    let (_dir, mut store) = store();
    store.device_store_mut().unwrap().set_section_participating(device_store::Section::LocalPlugins, true).unwrap();
    let change = |value: &str, time| Change { key: unit_key(&PLUGIN_KEY).unwrap(), stamp: stamp(time), value: inline(&serde_json::json!(value)).unwrap() };
    receive(&mut store, change("old", 1));
    let observed = PluginDeviceObservation { space: PLUGIN_KEY[2].into(), key: PLUGIN_KEY[3].into(),
        sequence: store.device_store().unwrap().plugin_device_sequence(PLUGIN_KEY[1], PLUGIN_KEY[2], PLUGIN_KEY[3]).unwrap() };
    let staged = store.device_store_mut().unwrap().open_plugin_device_write(PLUGIN_KEY[1], PLUGIN_KEY[2], PLUGIN_KEY[3], 7).unwrap();
    let id = serde_json::to_value(staged).unwrap()["sessionId"].as_str().unwrap().to_owned();
    store.device_store_mut().unwrap().append_plugin_device_write(PLUGIN_KEY[1], &id, 0, "stale").unwrap();
    assert_eq!(receive(&mut store, change("remote", 2)).plugin_storage_changed_keys, vec![unit_key(&PLUGIN_KEY).unwrap()]);
    let current = store.device_store().unwrap().plugin_device_sequence(PLUGIN_KEY[1], PLUGIN_KEY[2], PLUGIN_KEY[3]).unwrap();
    assert_ne!(current, observed.sequence);
    assert!(receive(&mut store, change("remote", 2)).plugin_storage_changed_keys.is_empty());
    assert!(receive(&mut store, change("remote", 3)).plugin_storage_changed_keys.is_empty());
    assert_eq!(current, store.device_store().unwrap().plugin_device_sequence(PLUGIN_KEY[1], PLUGIN_KEY[2], PLUGIN_KEY[3]).unwrap());
    let hydrated = store.device_store().unwrap().hydrate_plugin_device_storage(PLUGIN_KEY[1]).unwrap();
    assert_eq!(hydrated.entries.len(), 1);
    assert_eq!(hydrated.entries[0].value, "remote");
    assert_eq!(hydrated.entries[0].sequence, current);
    for mutation in [Mutation::Set { space: PLUGIN_KEY[2].into(), key: PLUGIN_KEY[3].into(), value: "stale".into() },
        Mutation::Delete { space: PLUGIN_KEY[2].into(), key: PLUGIN_KEY[3].into() },
        Mutation::Clear { space: PLUGIN_KEY[2].into() }, Mutation::Staged { session_id: id }] {
        let failed = store.device_store_mut().unwrap().write_plugin_device_values_observed(PLUGIN_KEY[1], &[
            Mutation::Set { space: "string".into(), key: "batch-sibling".into(), value: "must roll back".into() }, mutation,
        ], &[observed.clone()], text_value::PART_BYTES as u64, text_value::REQUEST_BYTES).unwrap_err();
        assert!(failed.to_string().contains("PLUGIN_STORAGE_STALE"));
        assert_eq!(plugin_value(&store), Some("remote".into()));
        assert!(store.device_store().unwrap().read_plugin_device_value(PLUGIN_KEY[1], "string", "batch-sibling").unwrap().is_none());
        assert!(store.lww_read_outbox(store.lww_binding_authority().unwrap(), 100).unwrap().entries.is_empty());
    }
    assert_eq!(receive(&mut store, Change { key: unit_key(&PLUGIN_KEY).unwrap(), stamp: stamp(4), value: UnitValue::Deleted }).plugin_storage_changed_keys, vec![unit_key(&PLUGIN_KEY).unwrap()]);
    let mutation = Mutation::Set { space: PLUGIN_KEY[2].into(), key: PLUGIN_KEY[3].into(), value: "fresh".into() };
    assert!(store.device_store_mut().unwrap().write_plugin_device_values_observed(PLUGIN_KEY[1], &[mutation.clone()], &[observed], text_value::PART_BYTES as u64, text_value::REQUEST_BYTES).is_err());
    assert_eq!(plugin_value(&store), None);
    let fresh = PluginDeviceObservation { space: PLUGIN_KEY[2].into(), key: PLUGIN_KEY[3].into(),
        sequence: store.device_store().unwrap().plugin_device_sequence(PLUGIN_KEY[1], PLUGIN_KEY[2], PLUGIN_KEY[3]).unwrap() };
    let committed = store.device_store_mut().unwrap().write_plugin_device_values_observed(PLUGIN_KEY[1], &[mutation], &[fresh.clone()], text_value::PART_BYTES as u64, text_value::REQUEST_BYTES).unwrap();
    assert_eq!(committed[0].sequence, fresh.sequence);
    assert_eq!(plugin_value(&store), Some("fresh".into()));
    let cleared = store.device_store_mut().unwrap().write_plugin_device_values_observed(PLUGIN_KEY[1],
        &[Mutation::Clear { space: PLUGIN_KEY[2].into() }], &[], text_value::PART_BYTES as u64, text_value::REQUEST_BYTES).unwrap();
    assert_eq!(cleared.len(), 1);
    assert_eq!(cleared[0].key, PLUGIN_KEY[3]);
    assert_eq!(cleared[0].sequence, fresh.sequence);
    assert_eq!(plugin_value(&store), None);
}

#[test]
fn plugin_local_observations_ignore_nonparticipating_receives_and_fence_a_reopened_connection() {
    use device_store::plugin_values::{PluginDeviceMutation as Mutation, PluginDeviceObservation, text_value};
    let (dir, mut store) = store();
    let sequence = store.device_store().unwrap().plugin_device_sequence(PLUGIN_KEY[1], PLUGIN_KEY[2], PLUGIN_KEY[3]).unwrap();
    assert!(receive(&mut store, Change { key: unit_key(&PLUGIN_KEY).unwrap(), stamp: stamp(1), value: inline(&serde_json::json!("remote")).unwrap() }).plugin_storage_changed_keys.is_empty());
    assert_eq!(sequence, store.device_store().unwrap().plugin_device_sequence(PLUGIN_KEY[1], PLUGIN_KEY[2], PLUGIN_KEY[3]).unwrap());
    let observed = PluginDeviceObservation { space: PLUGIN_KEY[2].into(), key: PLUGIN_KEY[3].into(), sequence };
    let mutation = Mutation::Set { space: PLUGIN_KEY[2].into(), key: PLUGIN_KEY[3].into(), value: "local".into() };
    store.device_store_mut().unwrap().write_plugin_device_values_observed(PLUGIN_KEY[1], &[mutation.clone()], &[observed.clone()], text_value::PART_BYTES as u64, text_value::REQUEST_BYTES).unwrap();
    assert_eq!(plugin_value(&store), Some("local".into()));
    drop(store);
    let mut reopened = PersistentStore::open(dir.path()).unwrap();
    assert!(reopened.device_store_mut().unwrap().write_plugin_device_values_observed(PLUGIN_KEY[1], &[mutation.clone()], &[observed], text_value::PART_BYTES as u64, text_value::REQUEST_BYTES).is_err());
    reopened.device_store_mut().unwrap().write_plugin_device_values_observed(PLUGIN_KEY[1], &[mutation], &[], text_value::PART_BYTES as u64, text_value::REQUEST_BYTES).unwrap();
}

#[test]
fn shared_plugin_change_keys_exclude_echoes_equal_values_and_losing_changes() {
    let (_dir, mut store) = store();
    let key = unit_key(&["plugin", "synthetic-owner", "settings"]).unwrap();
    let change = |value, time| Change { key: key.clone(), stamp: stamp(time), value };
    let value = inline(&serde_json::json!({ "count": 1 })).unwrap();
    assert_eq!(receive(&mut store, change(value.clone(), 2)).plugin_storage_changed_keys, vec![key.clone()]);
    assert!(receive(&mut store, change(value.clone(), 2)).plugin_storage_changed_keys.is_empty());
    assert!(receive(&mut store, change(value, 3)).plugin_storage_changed_keys.is_empty());
    assert!(receive(&mut store, change(inline(&serde_json::json!({ "count": 0 })).unwrap(), 1)).plugin_storage_changed_keys.is_empty());
    assert_eq!(receive(&mut store, change(UnitValue::Deleted, 4)).plugin_storage_changed_keys, vec![key.clone()]);
    assert!(receive(&mut store, change(UnitValue::Deleted, 5)).plugin_storage_changed_keys.is_empty());
}

#[test]
fn structured_plugin_values_carry_their_parts_as_dependencies() {
    use device_store::plugin_values::{structure, text_value, PluginDeviceMutation};
    let (_dir, mut store) = store();
    store.device_store_mut().unwrap().set_section_participating(device_store::Section::LocalPlugins, true).unwrap();
    let part = vec![0u8, 255, 128];
    let hash = structure::put_part(store.device_store().unwrap().connection(), &part).unwrap();
    let text = structured_text(&[hash.clone()], 3, 0);
    store.device_store_mut().unwrap().write_plugin_device_values(STRUCTURED_KEY[1], &[
        PluginDeviceMutation::Set { space: STRUCTURED_KEY[2].into(), key: STRUCTURED_KEY[3].into(), value: text.clone() },
    ]).unwrap();
    // Shorter than the inline bound, the value is still an object naming its part.
    let body = canonical(&Value::String(text.clone()));
    assert!(body.len() <= MAX_INLINE_UNIT_BYTES);
    let descriptor = RecordDescriptor { dependencies: vec![hash.clone()], ..RecordDescriptor::content(risunest_sync_wire::hash(&body)) };
    let entry = outbox_value(&store, &STRUCTURED_KEY);
    assert_eq!(entry.value, UnitValue::object(descriptor.clone()).unwrap());
    assert_eq!(store.lww_object_body(&descriptor.object_hash).unwrap(), Some(body.clone()));
    assert_eq!(store.lww_object_body(&hash).unwrap(), Some(part.clone()));

    let (_dir, mut target) = self::store();
    target.device_store_mut().unwrap().set_section_participating(device_store::Section::LocalPlugins, true).unwrap();
    let change = |value: UnitValue, time: u64| Change { key: unit_key(&STRUCTURED_KEY).unwrap(), stamp: stamp(time), value };
    published(&target, &body);
    for dependencies in [vec![], vec![risunest_sync_wire::hash(b"other")]] {
        let other = RecordDescriptor { dependencies, ..RecordDescriptor::content(descriptor.object_hash.clone()) };
        assert_eq!(stage_error(&mut target, change(UnitValue::object(other).unwrap(), 1)), "invalid-large-unit");
    }
    // The stored size counts the parts as well as the text.
    let count = text_value::MAX_VALUE_BYTES.div_ceil(structure::PART_BYTES) as usize;
    let oversized = canonical(&Value::String(structured_text(&vec![hash.clone(); count], text_value::MAX_VALUE_BYTES, 0)));
    published(&target, &oversized);
    let oversized = RecordDescriptor { dependencies: vec![hash.clone()], ..RecordDescriptor::content(risunest_sync_wire::hash(&oversized)) };
    assert_eq!(stage_error(&mut target, change(UnitValue::object(oversized).unwrap(), 1)), "plugin device value is too large");
    // A value whose part the device cannot find is left out, and the rest of its page applies.
    const PLAIN_KEY: [&str; 4] = ["plugin-local", "synthetic-owner", "json", "plain"];
    let header = Header { binding_authority: target.lww_binding_authority().unwrap(), request_id: uuid::Uuid::new_v4().to_string() };
    target.lww_stage_receive(&StageReceive {
        header: header.clone(),
        changes: vec![change(entry.value.clone(), 1),
            Change { key: unit_key(&PLAIN_KEY).unwrap(), stamp: stamp(1), value: inline(&serde_json::json!("remote")).unwrap() }],
        progress: Progress { kind: "server".into(), cursor: 1.into(), writer_id: None },
        admitted_time_upper_ms: u64::MAX.into(),
    }).unwrap();
    target.lww_apply_receive(&ApplyReceive { header: header.clone(), generating: vec![] }).unwrap();
    target.lww_finish_receive(&header).unwrap();
    assert_eq!(plugin_value_at(&target, &STRUCTURED_KEY), None);
    assert_eq!(plugin_value_at(&target, &PLAIN_KEY).as_deref(), Some("remote"));
    target.lww_put_object(&hash, &part).unwrap();
    receive(&mut target, change(entry.value.clone(), 1));
    assert_eq!(plugin_value_at(&target, &STRUCTURED_KEY), Some(text));
    assert!(message_pages::verified_object_present(target.device_store().unwrap().connection(), &hash).unwrap());

    // A row never names a part the device lacks, whatever form the unit takes.
    let (_dir, mut bare) = self::store();
    bare.device_store_mut().unwrap().set_section_participating(device_store::Section::LocalPlugins, true).unwrap();
    let missing = structured_text(&[hash.clone()], 6, MAX_INLINE_UNIT_BYTES);
    let value = published(&bare, &canonical(&Value::String(missing)));
    assert_eq!(stage_error(&mut bare, change(value.clone(), 1)), "invalid-large-unit");
    bare.lww_put_object(&hash, &part).unwrap();
    let value = UnitValue::object(RecordDescriptor {
        dependencies: vec![hash.clone()], ..RecordDescriptor::content(object_hash(&value).to_owned())
    }).unwrap();
    let header = stage(&mut bare, change(value, 1)).unwrap();
    let failure = bare.lww_apply_receive(&ApplyReceive { header, generating: vec![] }).unwrap_err().to_string();
    assert!(failure.contains("part is missing"), "{failure}");
    assert_eq!(plugin_value_at(&bare, &STRUCTURED_KEY), None);
}

#[test]
fn structured_plugin_values_received_while_disabled_keep_their_parts_until_enabled() {
    let grace = super::super::SUPERSEDED_OBJECT_GRACE_MS;
    let limit = super::super::MESSAGE_PAGE_SWEEP_LIMIT;
    let (_dir, mut store) = store();
    let part = vec![7u8; 5];
    let hash = risunest_sync_wire::hash(&part);
    store.lww_put_object(&hash, &part).unwrap();
    let text = structured_text(&[hash.clone()], 5, 0);
    let UnitValue::Object { descriptor, .. } = published(&store, &canonical(&Value::String(text.clone()))) else { unreachable!() };
    let value = UnitValue::object(RecordDescriptor { dependencies: vec![hash.clone()], ..descriptor }).unwrap();
    receive(&mut store, Change { key: unit_key(&STRUCTURED_KEY).unwrap(), stamp: stamp(1), value });
    assert_eq!(plugin_value_at(&store, &STRUCTURED_KEY), None);
    let now = 1_900_000_000_000i64;
    for step in 0..3 {
        store.sweep_message_page_objects(super::super::MessageObjectStore::Device, now + step * grace, limit).unwrap();
    }
    assert!(device_object(&store, "message_page_objects", &hash), "a part the device unit names was collected");
    store.device_store_mut().unwrap().set_section_participating(device_store::Section::LocalPlugins, true).unwrap();
    assert_eq!(plugin_value_at(&store, &STRUCTURED_KEY), Some(text));
}

#[test]
fn a_restored_structured_value_publishes_the_unit_its_writer_published() {
    use device_store::plugin_values::{structure, text_value, PluginDeviceMutation};
    const LARGE_KEY: [&str; 4] = ["plugin-local", "synthetic-owner", "json", "large-structured"];
    let (_dir, mut store) = store();
    store.device_store_mut().unwrap().set_section_participating(device_store::Section::LocalPlugins, true).unwrap();
    let part = vec![0u8, 255, 128];
    let hash = structure::put_part(store.device_store().unwrap().connection(), &part).unwrap();
    let device = store.device_store_mut().unwrap();
    device.write_plugin_device_values(STRUCTURED_KEY[1], &[PluginDeviceMutation::Set {
        space: STRUCTURED_KEY[2].into(), key: STRUCTURED_KEY[3].into(), value: structured_text(&[hash.clone()], 3, 0),
    }]).unwrap();
    // Past one section object the backup keeps the text as objects. Vary
    // each 32 KiB so the Sync dependencies need a reference tree.
    let mut large = structured_text(&[hash.clone()], 3, text_value::PART_BYTES);
    for (id, offset) in (4096..text_value::PART_BYTES).step_by(32 * 1024).enumerate() {
        large.replace_range(offset..offset + 4, &format!("{id:04}"));
    }
    let opened = device.open_plugin_device_write(LARGE_KEY[1], LARGE_KEY[2], LARGE_KEY[3], text_value::encoded_length(&large)).unwrap();
    let id = serde_json::to_value(opened).unwrap()["sessionId"].as_str().unwrap().to_owned();
    let middle = large.len() / 2;
    for (offset, piece) in [(0, &large[..middle]), (middle, &large[middle..])] {
        device.append_plugin_device_write(LARGE_KEY[1], &id, offset as u64, piece).unwrap();
    }
    device.write_plugin_device_values(LARGE_KEY[1], &[PluginDeviceMutation::Staged { session_id: id }]).unwrap();
    let keys = [STRUCTURED_KEY, LARGE_KEY];
    let values = keys.map(|key| outbox_value(&store, &key).value);
    assert!(matches!(&values[0], UnitValue::Object { descriptor, .. } if descriptor.dependencies == [hash.clone()]));
    let body = store.lww_object_body(object_hash(&values[1])).unwrap().unwrap();
    let list = risunest_sync_wire::value_parts::PartList::decode(&body, false).unwrap();
    let (descriptor, pages) = list.descriptor(&[hash.clone()]).unwrap();
    assert!(descriptor.dependency_root.is_some());
    assert_eq!(values[1], UnitValue::object(descriptor).unwrap());

    let (lease, sections) = store.lww_acquire_backup_capture(store.revision().unwrap()).unwrap();
    let (_target_dir, mut target) = self::store();
    target.device_store_mut().unwrap().set_section_participating(device_store::Section::LocalPlugins, true).unwrap();
    let staging = target.replace_begin().unwrap().staging_id;
    target.replace_put_root(&staging, &target.read_root(None).unwrap().value).unwrap();
    target.replace_put_presets(&staging, &[]).unwrap();
    let header = Header { binding_authority: target.lww_binding_authority().unwrap(), request_id: "structured-restore".into() };
    target.lww_commit_replacement_with_device_sections(&header, &staging, None, &sections.iter().collect::<Vec<_>>()).unwrap();
    for (key, value) in keys.iter().zip(&values) {
        assert_eq!(outbox_value(&target, key).value, *value);
    }
    assert_eq!(target.lww_object_body(&hash).unwrap(), Some(part.clone()));
    assert_eq!(target.lww_object_body(object_hash(&values[1])).unwrap(), Some(body.clone()));
    for (name, page) in pages { assert_eq!(target.lww_object_body(&name).unwrap(), Some(page)); }
    store.release_revision(&lease.lease).unwrap();

    // A peer applies the large value with its part, and never without it.
    let change = |value: UnitValue| Change { key: unit_key(&LARGE_KEY).unwrap(), stamp: stamp(1), value };
    let (_dir, mut bare) = self::store();
    bare.device_store_mut().unwrap().set_section_participating(device_store::Section::LocalPlugins, true).unwrap();
    transfer_plugin_unit(&target, &bare, &values[1]);
    let (text_only, _) = list.descriptor(&[]).unwrap();
    assert_eq!(stage_error(&mut bare, change(UnitValue::object(text_only).unwrap())), "invalid-large-unit");
    assert_eq!(plugin_value_at(&bare, &LARGE_KEY), None);
    let (_dir, mut peer) = self::store();
    peer.device_store_mut().unwrap().set_section_participating(device_store::Section::LocalPlugins, true).unwrap();
    transfer_plugin_unit(&target, &peer, &values[1]);
    receive(&mut peer, change(values[1].clone()));
    assert_eq!(plugin_value_at(&peer, &LARGE_KEY), Some(large));
    assert!(device_object(&peer, "message_page_objects", &hash));
    assert!(list.parts.iter().all(|part| device_object(&peer, "message_page_objects", &part.hash)));
}
