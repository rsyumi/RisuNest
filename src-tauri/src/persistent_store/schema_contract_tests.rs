//! Explicit ownership coverage for the current live PDS schema. This is not an archive whitelist.
use std::collections::BTreeSet;
#[test]
fn all_live_tables_have_an_explicit_preservation_owner() {
    let portable = [
        "root",
        "bot_presets",
        "characters",
        "conversations",
        "messages",
        "plugin_storage",
        "asset_aliases",
        "asset_owner_heads",
    ];
    let local_operations = [
        "meta",
        "app_kv",
        "generations",
        // Process-bound import claims are cleared on eligibility closure or store reopen.
        "plugin_claim_eligibility",
        "snapshot_leases",
        "asset_objects",
        "asset_gc_maintenance_state",
        "asset_alias_replacement_candidates",
        "asset_object_deletions",
        "content_change_context",
        "content_changes",
        "content_change_consumers",
        "content_change_floor",
        "library_sync_selection",
        "local_library_identity",
        "external_storage_jobs",
        "external_storage_backup_points",
        "external_storage_history_points",
        "external_storage_captures",
        "external_storage_capture_refs",
        "external_storage_capture_files",
        "lww_binding_identity",
        "lww_binding_inspections",
        "lww_binding_source_units",
        "lww_binding_sources",
        "lww_binding_stages",
        "lww_binding_switch_requests",
        "lww_binding_switch_retained",
        "lww_initial_publication",
        "lww_initialization_scopes",
        "lww_outbox",
        "lww_publications",
        "lww_receive_rows",
        "lww_requests",
        "message_page_object_marks",
        "message_page_sweep_cursor",
        "plugin_gc_revision",
        "snapshot_original_meta",
        "snapshot_original_units",
        "snapshot_restore_body_jobs",
        "snapshot_restore_payloads",
        "snapshot_restore_stages",
        "replacement_source_units",
    ];
    let shared_unit_state = ["lww_units", "lww_retired", "message_page_objects"];
    let derived_message_state = [
        "message_page_indexes", "message_page_manifests",
        "message_page_proofs", "message_page_verified_objects",
    ];
    let server_operations = [
        "server_sync_state",
    ];
    let groups = [
        &portable[..], &shared_unit_state[..], &derived_message_state[..],
        &local_operations[..], &server_operations[..],
    ];
    let mut classified = BTreeSet::new();
    for group in groups {
        for name in group {
            assert!(
                classified.insert(name.to_string()),
                "table classified twice: {name}"
            );
        }
    }
    let mut db = rusqlite::Connection::open_in_memory().unwrap();
    super::schema::initialize(&mut db).unwrap();
    let actual = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .unwrap()
        .query_map([], |r| r.get::<_, String>(0))
        .unwrap()
        .collect::<Result<BTreeSet<_>, _>>()
        .unwrap();
    assert_eq!(
        actual, classified,
        "Update preservation ownership when adding or removing a table"
    );
    assert!(!portable.contains(&"asset_alias_replacement_candidates"));
    assert!(!portable.contains(&"plugin_claim_eligibility"));
    assert!(!portable.contains(&"server_sync_operation"));
}

#[test]
fn content_change_schema_retains_live_protections_without_write_only_tables() {
    let mut db = rusqlite::Connection::open_in_memory().unwrap();
    super::schema::initialize(&mut db).unwrap();
    for name in [
        "content_capture_reservations",
        "external_storage_content_cache",
        "external_storage_conflicts",
        "external_storage_base_records",
        "external_storage_base_record_state",
    ] {
        let exists: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
            [name],
            |row| row.get(0),
        ).unwrap();
        assert!(!exists, "retired table remains: {name}");
    }
    for name in [
        "content_changes", "content_change_context", "content_change_floor",
        "content_change_consumers", "external_storage_captures",
        "external_storage_capture_files", "external_storage_capture_refs",
    ] {
        let exists: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
            [name],
            |row| row.get(0),
        ).unwrap();
        assert!(exists, "live protection table missing: {name}");
    }
    let primary_key = db.prepare(
        "SELECT name FROM pragma_table_info('content_changes') WHERE pk>0 ORDER BY pk",
    ).unwrap().query_map([], |row| row.get::<_, String>(0)).unwrap()
        .collect::<Result<Vec<_>, _>>().unwrap();
    assert_eq!(primary_key, ["generation", "kind", "key1", "key2"]);
    assert!(db.execute("UPDATE content_change_floor SET revision=-1", []).is_err());
    assert!(db.execute("INSERT INTO content_change_consumers VALUES('negative','revision-0',-1,0)", []).is_err());
    assert!(db.execute("INSERT INTO content_change_consumers VALUES('invalid-rebuild','revision-0',0,2)", []).is_err());
    assert!(db.execute("INSERT INTO content_change_context VALUES(1,'revision-0',0,'unknown')", []).is_err());
    let version: u32 = db.query_row("PRAGMA user_version", [], |row| row.get(0)).unwrap();
    assert_eq!(version, super::schema::SCHEMA_VERSION);
}

fn table_names(db: &rusqlite::Connection) -> BTreeSet<String> {
    db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .unwrap()
        .query_map([], |r| r.get::<_, String>(0))
        .unwrap()
        .collect::<Result<BTreeSet<_>, _>>()
        .unwrap()
}

fn table_columns(db: &rusqlite::Connection, table: &str) -> Vec<(String, i64)> {
    db.prepare("SELECT name, pk FROM pragma_table_info(?1) ORDER BY cid")
        .unwrap()
        .query_map([table], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap()
}

#[test]
fn fresh_split_layout_validates_and_matches_an_in_place_upgrade() {
    let mut fresh = rusqlite::Connection::open_in_memory().unwrap();
    super::schema::create_v2_schema(&mut fresh).unwrap();
    super::schema::validate_v2_schema(&fresh).unwrap();
    let version: u32 = fresh.query_row("PRAGMA user_version", [], |row| row.get(0)).unwrap();
    assert_eq!(version, super::schema::V2_SCHEMA_VERSION);

    let mut upgraded = rusqlite::Connection::open_in_memory().unwrap();
    super::schema::initialize(&mut upgraded).unwrap();
    upgraded.execute_batch(
        "ALTER TABLE bot_presets RENAME COLUMN value TO compact_value;
         ALTER TABLE bot_presets ADD COLUMN external_fields TEXT NOT NULL DEFAULT '[]';
         ALTER TABLE characters RENAME COLUMN detail TO compact_detail;
         ALTER TABLE characters ADD COLUMN external_fields TEXT NOT NULL DEFAULT '[]';
         ALTER TABLE conversations RENAME COLUMN detail TO compact_detail;
         ALTER TABLE conversations ADD COLUMN external_fields TEXT NOT NULL DEFAULT '[]';",
    ).unwrap();
    for table in ["bot_presets", "characters", "conversations"] {
        let definition = |db: &rusqlite::Connection| -> String {
            let sql: String = db.query_row(
                "SELECT sql FROM sqlite_master WHERE type='table' AND name=?1", [table], |row| row.get(0),
            ).unwrap();
            super::schema::normalize_schema_sql(&sql)
        };
        assert_eq!(definition(&upgraded), definition(&fresh), "{table}");
    }
    // The indexes and change triggers of those tables survive the upgrade unchanged.
    let attached = |db: &rusqlite::Connection| -> BTreeSet<(String, String, String)> {
        db.prepare(
            "SELECT type, name, sql FROM sqlite_master WHERE type IN ('index', 'trigger') AND sql IS NOT NULL
             AND tbl_name IN ('bot_presets', 'characters', 'conversations')",
        ).unwrap().query_map([], |row| {
            let (kind, name, sql): (String, String, String) = (row.get(0)?, row.get(1)?, row.get(2)?);
            let sql = if kind == "index" { super::schema::normalize_schema_sql(&sql) } else { sql };
            Ok((kind, name, sql))
        }).unwrap().collect::<Result<_, _>>().unwrap()
    };
    assert_eq!(attached(&upgraded), attached(&fresh));
}

#[test]
fn split_layout_inventories_classify_every_generation_table_and_column() {
    use super::{GenerationRows, GENERATION_BYTE_COLUMNS, GENERATION_STORAGE, LOGICAL_V1_TABLES};
    let mut released = rusqlite::Connection::open_in_memory().unwrap();
    super::schema::initialize(&mut released).unwrap();
    let mut split = rusqlite::Connection::open_in_memory().unwrap();
    super::schema::create_v2_schema(&mut split).unwrap();

    // Generation rows outside the copied library: leases, change feeds and replacement
    // sources keep their own lifecycle.
    let operational = BTreeSet::from([
        "content_change_consumers", "content_change_context", "content_change_floor",
        "content_changes", "replacement_source_units", "snapshot_leases", "snapshot_original_meta",
    ].map(String::from));
    let storage: Vec<&str> = GENERATION_STORAGE.iter().map(|(table, _)| *table).collect();
    let stored = storage.iter().map(|table| table.to_string()).collect::<BTreeSet<_>>();
    assert_eq!(stored.len(), storage.len(), "a table is listed twice");
    let scoped = table_names(&split)
        .into_iter()
        .filter(|table| table_columns(&split, table).iter().any(|(name, _)| name == "generation"))
        .collect::<BTreeSet<_>>();
    assert_eq!(scoped, &stored | &operational, "classify every generation-scoped table");
    // Every other table is shared with the released layout and classified there.
    let added = &table_names(&split) - &table_names(&released);
    let removed = &table_names(&released) - &table_names(&split);
    assert!(added.is_subset(&stored), "unclassified tables: {added:?}");
    assert_eq!(removed, BTreeSet::from(["root".to_owned()]));

    // Cleanup walks the list in reverse, so children come after their parents.
    let at = |table: &str| storage.iter().position(|name| *name == table).unwrap();
    assert!(at("library_roots") < at("root_fields") && at("root_fields") < at("root_members"));
    assert!(at("record_fields") < at("record_entries") && at("record_fields") < at("record_entry_pages"));

    let accounted: Vec<&str> = GENERATION_BYTE_COLUMNS.iter().map(|(table, ..)| *table).collect();
    assert_eq!(accounted, storage);
    for (table, counted, uncounted) in GENERATION_BYTE_COLUMNS {
        let mut listed = counted.iter().chain(uncounted.iter()).map(|name| name.to_string()).collect::<Vec<_>>();
        listed.sort();
        let mut actual = table_columns(&split, table)
            .into_iter()
            .map(|(name, _)| name)
            .filter(|name| name != "generation")
            .collect::<Vec<_>>();
        actual.sort();
        assert_eq!(listed, actual, "classify every stored column of {table}");
    }

    let logical: Vec<&str> = LOGICAL_V1_TABLES.iter().map(|table| table.name).collect();
    let released_order: Vec<&str> = super::GENERATION_TABLES.iter().map(|(table, _)| *table).collect();
    assert_eq!(logical, released_order);
    let mut sourced = BTreeSet::new();
    for table in LOGICAL_V1_TABLES {
        let columns = table_columns(&released, table.name);
        let names = columns.iter().map(|(name, _)| name.as_str()).filter(|name| *name != "generation").collect::<Vec<_>>();
        assert_eq!(names, table.columns, "{}", table.name);
        let mut key = columns.iter().filter(|(name, pk)| *pk > 0 && name != "generation").collect::<Vec<_>>();
        key.sort_by_key(|(_, pk)| *pk);
        assert_eq!(key.into_iter().map(|(name, _)| name.as_str()).collect::<Vec<_>>(), table.key, "{}", table.name);
        sourced.extend(table.sources.iter().copied());
    }
    for (table, rows) in GENERATION_STORAGE {
        assert_eq!(sourced.contains(table), *rows == GenerationRows::Library, "{table}");
    }
}

fn split_store() -> rusqlite::Connection {
    let mut db = rusqlite::Connection::open_in_memory().unwrap();
    super::schema::create_v2_schema(&mut db).unwrap();
    db
}

fn store_root(tx: &rusqlite::Transaction<'_>, text: &[u8]) -> super::StoreResult<()> {
    super::root_store::write_root(tx, "g", &mut &text[..], text.len() as u64)
}

fn write_root(db: &mut rusqlite::Connection, text: &[u8]) -> super::StoreResult<()> {
    let tx = db.transaction().unwrap();
    store_root(&tx, text)?;
    tx.commit().unwrap();
    Ok(())
}

fn streamed_root(db: &rusqlite::Connection) -> super::StoreResult<Vec<u8>> {
    let mut out = Vec::new();
    let length = super::root_store::stream_root(db, "g", &mut out)?;
    assert_eq!(length, out.len() as u64);
    Ok(out)
}

/// The root selectors that `edit` publishes inside a change context at `revision`.
fn published_root_changes(
    db: &mut rusqlite::Connection,
    revision: i64,
    edit: impl FnOnce(&rusqlite::Transaction<'_>),
) -> BTreeSet<super::root_store::RootSelector> {
    let tx = db.transaction().unwrap();
    super::content_change_index::begin_mutation(&tx, "g", revision, "local").unwrap();
    edit(&tx);
    super::content_change_index::finish_mutation(&tx).unwrap();
    tx.commit().unwrap();
    super::root_store::read_changes(db, "g", revision - 1, 1000)
        .unwrap()
        .into_iter()
        .filter(|(_, at)| *at == revision)
        .map(|(selector, _)| selector)
        .collect()
}

fn is_validation<T: std::fmt::Debug>(result: super::StoreResult<T>) -> bool {
    matches!(result, Err(super::StoreError::Validation { .. }))
}

#[test]
fn root_store_keeps_the_exact_bytes_of_every_root_form() {
    use super::root_store::{delete_field, edit_members, read_field, read_fields, read_header, read_members, set_field};
    use super::root_store::{validate_root, MemberEdit, RootFieldKind::*, RootFieldValue};
    let long_key = "k".repeat(10_000);
    let korean = "{\"이름\":\"한국어 text 123\",\"modules\":[{\"id\":\"모듈-1\",\"name\":\"이름 A\"},{\"id\":\"m2\",\"lore\":[{\"key\":\"한\"}]}],\"explicitGlobalChatVariables\":{\"변수\":\"값\",\"x\":null}}";
    // Each text with its field kinds, or `None` for a root kept whole.
    let cases: Vec<(Vec<u8>, Option<Vec<(&str, super::root_store::RootFieldKind)>>)> = vec![
        (b"{}".to_vec(), Some(vec![])),
        (br#"{"":"","a":null,"b":[],"c":{},"d":false}"#.to_vec(), Some(vec![("", Json), ("a", Json), ("b", Json), ("c", Json), ("d", Json)])),
        (br#"{"a\"b\\c":1,"\u0001":2,"/":3}"#.to_vec(), Some(vec![("a\"b\\c", Json), ("\u{1}", Json), ("/", Json)])),
        (format!("{{\"{long_key}\":1}}").into_bytes(), Some(vec![(long_key.as_str(), Json)])),
        (br#"{"s":"q\"\\\/\b\f\n\r\t\u00e9\ud83d\ude00 \u0000"}"#.to_vec(), Some(vec![("s", Json)])),
        (korean.as_bytes().to_vec(), Some(vec![("이름", Json), ("modules", Collection), ("explicitGlobalChatVariables", Map)])),
        (br#"{"a":[1, 2],"modules":[{"id":"m1"}, {"id":"m2"}]}"#.to_vec(), Some(vec![("a", Json), ("modules", Json)])),
        (br#"{"modules":[{"id":"m1" , "x" : 1}],"protectedPresetValues":{"a" :1}}"#.to_vec(), Some(vec![("modules", Collection), ("protectedPresetValues", Json)])),
        (br#"{"x":{"$serde_json::private::RawValue":"1"},"modules":[{"$serde_json::private::RawValue":"{\"id\":\"m\"}"}],"protectedPresetValues":{"$serde_json::private::RawValue":"{}"}}"#.to_vec(), Some(vec![("x", Json), ("modules", Json), ("protectedPresetValues", Json)])),
        (br#"{"plugins":[{"name":"p1","script":"x","futureField":{"nested":[1,2]}},{"name":"p2","version":"3.0"}],"unknownRootSetting":{"v":1}}"#.to_vec(), Some(vec![("plugins", Collection), ("unknownRootSetting", Json)])),
        (br#"{"modules":[],"explicitGlobalChatVariables":{},"loadouts":[{"id":"l"}],"customModels":[{"id":"c"}],"personas":[{"id":"p"}]}"#.to_vec(), Some(vec![("modules", Collection), ("explicitGlobalChatVariables", Map), ("loadouts", Collection), ("customModels", Collection), ("personas", Collection)])),
        (br#"{"a":1,"a":2}"#.to_vec(), None),
        (br#"{"\u00e9":1}"#.to_vec(), None),
        (br#"{ "a":1}"#.to_vec(), None),
        (br#"{"a" :1}"#.to_vec(), None),
        (b"{}\n".to_vec(), None),
        (br#"{"$serde_json::private::RawValue":"{\"a\":1}"}"#.to_vec(), None),
        (b"[]".to_vec(), None),
        (b"null".to_vec(), None),
        (br#"{"a":}"#.to_vec(), None),
        (b"{\"a\":\"\xff\"}".to_vec(), None),
        (br#"{"a":"\ud800"}"#.to_vec(), None),
        (br#"{"a":1e400}"#.to_vec(), None),
    ];
    for (text, forms) in &cases {
        let label = String::from_utf8_lossy(text);
        let mut db = split_store();
        write_root(&mut db, text).unwrap();
        assert_eq!(streamed_root(&db).unwrap(), *text, "{label}");
        validate_root(&db, "g").unwrap();
        let header = read_header(&db, "g").unwrap().unwrap();
        assert_eq!((header.byte_size, header.exceptional), (text.len() as u64, forms.is_none()), "{label}");
        let stored: Vec<_> = read_fields(&db, "g").unwrap().into_iter().map(|field| (field.name, field.kind)).collect();
        let expected: Vec<_> = forms.iter().flatten().map(|(name, kind)| (name.to_string(), *kind)).collect();
        assert_eq!(stored, expected, "{label}");
        assert!(published_root_changes(&mut db, 1, |tx| store_root(tx, text).unwrap()).is_empty(), "{label}");
        let content_changes: i64 = db.query_row("SELECT count(*) FROM content_changes", [], |row| row.get(0)).unwrap();
        assert_eq!(content_changes, 0, "{label}");
    }

    let read = |text: &[u8], field: &str| {
        let mut db = split_store();
        write_root(&mut db, text).unwrap();
        read_field(&db, "g", field)
    };
    assert_eq!(read(br#"{"a":null}"#, "a").unwrap(), RootFieldValue::Json(b"null".to_vec()));
    assert_eq!(read(br#"{"a":null}"#, "b").unwrap(), RootFieldValue::Absent);
    assert_eq!(read(br#"{"a":1,"a":2}"#, "a").unwrap(), RootFieldValue::Json(b"2".to_vec()));
    assert_eq!(read(br#"{"$serde_json::private::RawValue":"{\"a\":1}"}"#, "a").unwrap(), RootFieldValue::Json(b"1".to_vec()));
    assert!(read(br#"{"a":}"#, "a").is_err());
    let mut db = split_store();
    write_root(&mut db, korean.as_bytes()).unwrap();
    assert_eq!(
        read_field(&db, "g", "modules").unwrap(),
        RootFieldValue::Members { kind: Collection, order: vec!["모듈-1".into(), "m2".into()] },
    );
    assert_eq!(
        read_members(&db, "g", "modules", &["m2", "m3"]).unwrap(),
        [Some(r#"{"id":"m2","lore":[{"key":"한"}]}"#.as_bytes().to_vec()), None],
    );
    assert!(is_validation(read_members(&db, "g", "이름", &["m2"])));

    // The first edit of a root kept whole writes it as the released writer did, in fields.
    let mut db = split_store();
    write_root(&mut db, br#"{"a" : 1,"a":2,"b":[ 3 ]}"#).unwrap();
    let tx = db.transaction().unwrap();
    set_field(&tx, "g", "c", b"true").unwrap();
    assert!(delete_field(&tx, "g", "b").unwrap());
    tx.commit().unwrap();
    assert_eq!(streamed_root(&db).unwrap(), br#"{"a":2,"c":true}"#);
    assert!(!read_header(&db, "g").unwrap().unwrap().exceptional);

    // A narrow edit that puts the raw value token first stores the form a complete write would.
    let token = "$serde_json::private::RawValue";
    let mut db = split_store();
    write_root(&mut db, format!(r#"{{"a":1,"{token}":"{{}}","explicitGlobalChatVariables":{{"b":"1","{token}":"2"}}}}"#).as_bytes()).unwrap();
    let tx = db.transaction().unwrap();
    edit_members(&tx, "g", "explicitGlobalChatVariables", &MemberEdit { set: &[], delete: &["b"], order: None }).unwrap();
    let map = format!(r#"{{"{token}":"2"}}"#);
    assert_eq!(read_field(&tx, "g", "explicitGlobalChatVariables").unwrap(), RootFieldValue::Json(map.clone().into_bytes()));
    assert!(delete_field(&tx, "g", "a").unwrap());
    tx.commit().unwrap();
    assert!(read_header(&db, "g").unwrap().unwrap().exceptional);
    assert_eq!(streamed_root(&db).unwrap(), format!(r#"{{"{token}":"{{}}","explicitGlobalChatVariables":{map}}}"#).as_bytes());
    let mut db = split_store();
    write_root(&mut db, b"{}").unwrap();
    let tx = db.transaction().unwrap();
    set_field(&tx, "g", token, br#""{\"x\":1}""#).unwrap();
    tx.commit().unwrap();
    assert!(read_header(&db, "g").unwrap().unwrap().exceptional);
    assert_eq!(read_field(&db, "g", "x").unwrap(), RootFieldValue::Json(b"1".to_vec()));
}

fn root_rows(db: &rusqlite::Connection) -> Vec<String> {
    let mut rows = Vec::new();
    for sql in [
        "SELECT generation||'|'||byte_size||'|'||coalesce(hex(raw_value),'-') FROM library_roots",
        "SELECT generation||'|'||field||'|'||position||'|'||kind||'|'||hex(value) FROM root_fields",
        "SELECT generation||'|'||field||'|'||member||'|'||hex(value) FROM root_members",
    ] {
        let mut statement = db.prepare(sql).unwrap();
        rows.extend(statement.query_map([], |row| row.get::<_, String>(0)).unwrap().map(Result::unwrap));
    }
    rows.sort();
    rows
}

#[test]
fn root_store_fails_closed_on_inconsistent_rows() {
    use super::root_store::{edit_members, set_field, stream_root, validate_root, MemberEdit};
    let text = br#"{"theme":"dark","modules":[{"id":"m1","v":1},{"id":"m2","v":2}],"explicitGlobalChatVariables":{"a":"1"}}"#;
    // Each injection, and whether it breaks the modules field that a narrow edit reads.
    let injections = [
        ("missing member row", "DELETE FROM root_members WHERE member='m2'", true),
        ("extra member row", "INSERT INTO root_members VALUES('g','modules','m3',2,CAST('{}' AS BLOB))", true),
        ("member under a JSON field", "INSERT INTO root_members VALUES('g','theme','x',2,CAST('{}' AS BLOB))", false),
        ("list naming a missing member", "UPDATE root_fields SET value=CAST('[\"m1\",\"m2\",\"m9\"]' AS BLOB), byte_size=16 WHERE field='modules'", true),
        ("list naming a member twice", "UPDATE root_fields SET value=CAST('[\"m1\",\"m1\"]' AS BLOB), byte_size=11 WHERE field='modules'", true),
        ("malformed list", "UPDATE root_fields SET value=CAST('m1' AS BLOB), byte_size=2 WHERE field='modules'", true),
        ("duplicate positions", "DROP INDEX root_fields_position; UPDATE root_fields SET position=0", false),
        ("member of another generation", "UPDATE root_members SET generation='other' WHERE member='m1'", true),
        ("header length", "UPDATE library_roots SET byte_size=byte_size+1", false),
        ("fields under a root kept whole", "UPDATE library_roots SET raw_value=CAST('{}' AS BLOB), byte_size=2", false),
    ];
    for (name, injection, narrow) in injections {
        let mut db = split_store();
        write_root(&mut db, text).unwrap();
        db.execute_batch(injection).unwrap();
        let before = root_rows(&db);
        let mut out = Vec::new();
        assert!(is_validation(stream_root(&db, "g", &mut out)), "{name}");
        assert!(out.is_empty(), "{name}");
        assert!(is_validation(validate_root(&db, "g")), "{name}");
        // Refused writes are committed, so an unchanged dump shows the store wrote nothing.
        let tx = db.transaction().unwrap();
        for replacement in [&br#"{"theme":"light"}"#[..], br#"{"theme" :"light"}"#] {
            assert!(is_validation(store_root(&tx, replacement)), "{name}");
        }
        if narrow {
            let edit = MemberEdit { set: &[("m1", &br#"{"id":"m1","v":3}"#[..])], delete: &[], order: None };
            assert!(is_validation(edit_members(&tx, "g", "modules", &edit)), "{name}");
            assert!(is_validation(set_field(&tx, "g", "modules", br#"[{"id":"m1","v":3}]"#)), "{name}");
        }
        tx.commit().unwrap();
        assert_eq!(root_rows(&db), before, "{name}");
    }
}

#[test]
fn root_store_keeps_order_lists_and_members_in_agreement() {
    use super::root_store::{check_members, delete_field, edit_members, read_field, set_field, validate_root};
    use super::root_store::{MemberEdit, RootFieldKind, RootFieldValue, RootSelector, RootWrite};
    let module = |id: &str, lore: &str| format!(r#"{{"id":"{id}","lore":"{lore}"}}"#);
    let root = |modules: &[&String]| {
        let modules: Vec<&str> = modules.iter().map(|module| module.as_str()).collect();
        format!(r#"{{"theme":"dark","modules":[{}],"plugins":[{{"name":"p1","script":"a"}},{{"name":"p2","script":"b"}}]}}"#, modules.join(","))
    };
    let field = |name: &str| RootSelector::Field(name.into());
    let member = |field: &str, name: &str| RootSelector::Member { field: field.into(), member: name.into() };
    let assert_root = |db: &rusqlite::Connection, expected: &str| {
        validate_root(db, "g").unwrap();
        assert_eq!(String::from_utf8(streamed_root(db).unwrap()).unwrap(), expected);
    };
    // The first module is larger than one inline value.
    let (m1, m2, m3) = (module("m1", &"x".repeat(100_000)), module("m2", "two"), module("m3", "three"));
    let mut db = split_store();
    write_root(&mut db, root(&[&m1, &m2, &m3]).as_bytes()).unwrap();
    assert_eq!(
        read_field(&db, "g", "plugins").unwrap(),
        RootFieldValue::Members { kind: RootFieldKind::Collection, order: vec!["p1".into(), "p2".into()] },
    );

    let reorder = MemberEdit { set: &[], delete: &[], order: Some(&["m3", "m1", "m2"]) };
    let changes = published_root_changes(&mut db, 1, |tx| {
        assert_eq!(edit_members(tx, "g", "modules", &reorder).unwrap(), RootWrite::Changed);
    });
    assert_eq!(changes, BTreeSet::from([field("modules")]));
    assert_root(&db, &root(&[&m3, &m1, &m2]));

    // A body edit of the same length writes that member alone.
    let m1 = module("m1", &"y".repeat(100_000));
    let edit = MemberEdit { set: &[("m1", m1.as_bytes())], delete: &[], order: None };
    let changes = published_root_changes(&mut db, 2, |tx| {
        assert_eq!(edit_members(tx, "g", "modules", &edit).unwrap(), RootWrite::Changed);
    });
    assert_eq!(changes, BTreeSet::from([member("modules", "m1")]));
    assert_root(&db, &root(&[&m3, &m1, &m2]));

    // A complete root writes the changed body, or only the list for another order.
    let m2 = module("m2", "two, longer");
    let changes = published_root_changes(&mut db, 3, |tx| store_root(tx, root(&[&m3, &m1, &m2]).as_bytes()).unwrap());
    assert_eq!(changes, BTreeSet::from([member("modules", "m2")]));
    let changes = published_root_changes(&mut db, 4, |tx| store_root(tx, root(&[&m1, &m2, &m3]).as_bytes()).unwrap());
    assert_eq!(changes, BTreeSet::from([field("modules")]));
    assert_root(&db, &root(&[&m1, &m2, &m3]));

    // Insertion and deletion change the list and those members together.
    let m4 = module("m4", "four");
    let edit = MemberEdit { set: &[("m4", m4.as_bytes())], delete: &["m3"], order: None };
    let changes = published_root_changes(&mut db, 5, |tx| {
        edit_members(tx, "g", "modules", &edit).unwrap();
    });
    assert_eq!(changes, BTreeSet::from([field("modules"), member("modules", "m3"), member("modules", "m4")]));
    check_members(&db, "g", "modules").unwrap();
    assert_root(&db, &root(&[&m1, &m2, &m4]));

    // A whole collection value is compared member by member.
    let m5 = module("m5", "five");
    let modules = format!("[{m1},{m2},{m4},{m5}]");
    let changes = published_root_changes(&mut db, 6, |tx| {
        assert_eq!(set_field(tx, "g", "modules", modules.as_bytes()).unwrap(), RootWrite::Changed);
        assert_eq!(set_field(tx, "g", "modules", modules.as_bytes()).unwrap(), RootWrite::Unchanged);
    });
    assert_eq!(changes, BTreeSet::from([field("modules"), member("modules", "m5")]));
    assert_root(&db, &root(&[&m1, &m2, &m4, &m5]));

    // Removing a field removes its members and keeps the length exact.
    let changes = published_root_changes(&mut db, 7, |tx| assert!(delete_field(tx, "g", "plugins").unwrap()));
    assert_eq!(changes, BTreeSet::from([field("plugins"), member("plugins", "p1"), member("plugins", "p2")]));
    assert_root(&db, &format!(r#"{{"theme":"dark","modules":[{m1},{m2},{m4},{m5}]}}"#));

    // Edits that would break agreement, or that name a member ambiguously, write nothing.
    let before = root_rows(&db);
    let other = module("m9", "nine");
    let refused = [
        MemberEdit { set: &[], delete: &[], order: Some(&["m1", "m2", "m4"]) },
        MemberEdit { set: &[], delete: &["m2"], order: Some(&["m1", "m2", "m4", "m5"]) },
        MemberEdit { set: &[("m2", m2.as_bytes())], delete: &["m2"], order: None },
        MemberEdit { set: &[("m6", other.as_bytes())], delete: &[], order: None },
        MemberEdit { set: &[("m6", &b"{\"id\":\"m6\"} "[..])], delete: &[], order: None },
    ];
    let tx = db.transaction().unwrap();
    for edit in &refused {
        assert!(is_validation(edit_members(&tx, "g", "modules", edit)));
    }
    assert!(is_validation(edit_members(&tx, "g", "theme", &MemberEdit { set: &[], delete: &[], order: None })));
    tx.commit().unwrap();
    assert_eq!(root_rows(&db), before);

    // A collection whose members cannot be named stays one JSON value.
    for modules in [
        r#"[{"id":"a"},{"id":"a"}]"#,
        r#"[{"name":"a"}]"#,
        r#"[{"id":1}]"#,
        r#"[{"id":""}]"#,
        r#"[{"id":"a","id":"b"}]"#,
        r#"[{"id":"a"},null]"#,
    ] {
        let text = format!(r#"{{"modules":{modules},"plugins":[{{"name":"p"}}]}}"#);
        let mut db = split_store();
        write_root(&mut db, text.as_bytes()).unwrap();
        assert_eq!(read_field(&db, "g", "modules").unwrap(), RootFieldValue::Json(modules.as_bytes().to_vec()), "{modules}");
        assert_eq!(streamed_root(&db).unwrap(), text.as_bytes(), "{modules}");
    }
}

#[test]
fn root_store_publishes_the_root_key_with_its_selector_only_in_a_change_context() {
    use super::root_store::{clear_changes, prune_changes, read_changes, set_field, RootSelector};
    let content_changes = |db: &rusqlite::Connection| -> Vec<(String, String, String, String, i64)> {
        let mut statement = db.prepare("SELECT generation, kind, key1, key2, revision FROM content_changes").unwrap();
        let rows = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?))).unwrap();
        rows.map(Result::unwrap).collect()
    };
    let root_changes = |db: &rusqlite::Connection| -> Vec<(String, RootSelector, i64)> {
        let mut statement = db.prepare("SELECT generation, selector, revision FROM root_changes").unwrap();
        let rows = statement.query_map([], |row| Ok((row.get(0)?, row.get::<_, String>(1)?, row.get(2)?))).unwrap();
        rows.map(|row| {
            let (generation, selector, revision) = row.unwrap();
            (generation, RootSelector::parse(&selector).unwrap(), revision)
        })
        .collect()
    };
    let mut db = split_store();
    write_root(&mut db, br#"{"theme":"dark","a":1,"b":2}"#).unwrap();
    assert!(content_changes(&db).is_empty() && root_changes(&db).is_empty());

    let edit = |db: &mut rusqlite::Connection, context: &str, revision: i64, value: &[u8]| {
        let tx = db.transaction().unwrap();
        super::content_change_index::begin_mutation(&tx, context, revision, "local").unwrap();
        set_field(&tx, "g", "theme", value).unwrap();
        super::content_change_index::finish_mutation(&tx).unwrap();
        tx.commit().unwrap();
    };
    edit(&mut db, "g", 7, br#""light""#);
    assert_eq!(content_changes(&db), [("g".into(), "root".into(), String::new(), String::new(), 7)]);
    assert_eq!(root_changes(&db), [("g".to_owned(), RootSelector::Field("theme".into()), 7)]);
    // A context of another generation publishes nothing for this one.
    edit(&mut db, "other", 8, br#""dim""#);
    assert_eq!(content_changes(&db), [("g".into(), "root".into(), String::new(), String::new(), 7)]);
    assert_eq!(root_changes(&db), [("g".to_owned(), RootSelector::Field("theme".into()), 7)]);

    // Pages hold whole revisions.
    let tx = db.transaction().unwrap();
    super::content_change_index::begin_mutation(&tx, "g", 9, "local").unwrap();
    for field in ["a", "b"] {
        set_field(&tx, "g", field, b"3").unwrap();
    }
    super::content_change_index::finish_mutation(&tx).unwrap();
    tx.commit().unwrap();
    let revisions = |db: &rusqlite::Connection, limit: usize| {
        read_changes(db, "g", 0, limit).unwrap().into_iter().map(|(_, at)| at).collect::<Vec<_>>()
    };
    assert_eq!(revisions(&db, 2), [7]);
    assert_eq!(read_changes(&db, "g", 7, 1).unwrap().len(), 2);

    let tx = db.transaction().unwrap();
    prune_changes(&tx, "g", 7).unwrap();
    tx.commit().unwrap();
    assert_eq!(revisions(&db, 10), [9, 9]);
    let tx = db.transaction().unwrap();
    clear_changes(&tx, "g").unwrap();
    tx.commit().unwrap();
    assert!(revisions(&db, 10).is_empty());
}
