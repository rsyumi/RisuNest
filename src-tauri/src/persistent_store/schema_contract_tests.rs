//! Explicit ownership coverage for the current live PDS schema. This is not an archive whitelist.
use std::collections::BTreeSet;
// Each group has an owner, the end of its lifetime and the operation that cleans it.
pub(crate) fn inventory(groups: &[(&[&str], &str, &str, &str)]) -> BTreeSet<String> {
    let mut classified = BTreeSet::new();
    for &(names, owner, end, cleanup) in groups {
        assert!(!names.is_empty() && [owner, end, cleanup].iter().all(|s| !s.trim().is_empty()));
        for &name in names {
            assert!(classified.insert(name.to_owned()), "classified twice: {name}");
        }
    }
    classified
}

#[test]
fn all_live_tables_have_an_explicit_preservation_owner() {
    let portable = [
        "library_roots", "root_fields", "root_members", "bot_presets", "characters",
        "conversations", "messages", "plugin_storage", "asset_aliases", "asset_owner_heads",
        "record_fields", "record_entries",
    ];
    let classified = inventory(&[
        (&portable, "library content", "record removed or generation retired", "commit or generation purge"),
        (&["record_entry_pages", "message_page_indexes", "message_page_manifests"],
            "record projections", "record rewritten or retired", "projection rebuild or generation purge"),
        (&["meta", "local_library_identity", "lww_binding_identity", "library_sync_selection", "plugin_gc_revision"],
            "library", "library reset", "replace database"),
        (&["generations"], "library and readers", "retired and unleased", "generation purge"),
        (&["app_kv"], "restore job", "receipt consumed", "remove marker"),
        (&["plugin_claim_eligibility"], "import", "claim window closes", "close claims or reopen"),
        (&["snapshot_leases"], "snapshot reader", "reader ends", "release or reopen"),
        (&["asset_objects", "asset_object_deletions"], "asset catalog", "last reference released",
            "permanent delete or unused-file cleanup and deletion recovery"),
        (&["asset_gc_maintenance_state"], "asset cleanup", "next pass", "replace cursor"),
        (&["asset_alias_replacement_candidates"], "replacement", "replacement ends", "finish replacement"),
        (&["content_change_context"], "content writer", "commit", "clear context"),
        (&["content_changes", "root_changes"], "incremental readers", "progress or rebuild", "prune changes"),
        (&["content_change_consumers", "content_change_floor"], "change tracking", "new baseline", "update progress"),
        (&["external_storage_jobs"], "external job list", "job leaves list", "remove job"),
        (&["external_storage_backup_points", "external_storage_history_points"],
            "connection history", "point removed", "history pruning or disconnect"),
        (&["external_storage_captures", "external_storage_capture_refs", "external_storage_capture_files"],
            "incremental backup", "next successful capture or disconnect", "release old capture"),
        (&["lww_binding_inspections", "lww_binding_source_units", "lww_binding_sources", "lww_binding_stages"],
            "binding and its intent", "activation or abandonment", "finish, abort or recover stage"),
        (&["lww_binding_switch_requests", "lww_binding_switch_retained"],
            "switch retry", "next switch", "replace switch receipt"),
        (&["lww_initial_publication", "lww_initialization_scopes", "lww_publications", "lww_outbox"],
            "sync authority", "published or superseded", "acknowledge or switch target"),
        (&["lww_receive_rows"], "incoming sync", "applied and superseded", "prune history or switch"),
        (&["lww_requests"], "operation retry", "ordinary request no longer needed", "prune on open, retain replacements"),
        (&["lww_units", "lww_retired"], "replicated library", "replacement or reset", "replace with library, retain tombstones"),
        (&["message_page_object_marks", "message_page_objects", "message_page_verified_objects"],
            "library object references", "unreferenced past grace", "idle object sweep"),
        (&["message_page_sweep_cursor"], "maintenance", "next batch", "advance cursor"),
        (&["message_page_proofs"], "object validation", "object deletion", "delete trigger"),
        (&["snapshot_original_meta", "snapshot_original_units"], "snapshot", "snapshot removed", "archive pruning"),
        (&["snapshot_restore_body_jobs", "snapshot_restore_payloads", "snapshot_restore_stages"],
            "restore", "abort or body copy complete", "abort or finish on activation or restart"),
        (&["replacement_source_units"], "staged replacement", "activation or abandonment", "clear replacement source"),
        (&["server_sync_state"], "sync client", "target replaced", "reset sync state"),
    ]);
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
    assert_eq!(version, super::schema::V2_SCHEMA_VERSION);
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

    // A released library, upgraded in place by the upgrade that runs at start.
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join(super::DATABASE_FILE);
    let mut released = rusqlite::Connection::open(&path).unwrap();
    released.query_row("PRAGMA journal_mode = WAL", [], |_| Ok(())).unwrap();
    super::schema::create_schema(&mut released).unwrap();
    drop(released);
    let context = super::upgrade_v2::UpgradeContext { retained_stage: None, available_space: &|_| Ok(u64::MAX) };
    let outcome = super::upgrade_v2::upgrade_library(&path, &context, &mut |_| Ok(())).unwrap();
    assert_eq!(outcome, super::upgrade_v2::Upgrade::Upgraded);
    let upgraded = rusqlite::Connection::open(&path).unwrap();
    super::schema::validate_v2_schema(&upgraded).unwrap();
    let version: u32 = upgraded.query_row("PRAGMA user_version", [], |row| row.get(0)).unwrap();
    assert_eq!(version, super::schema::V2_SCHEMA_VERSION);

    // Every object by type, name and table, tables and indexes under the production
    // normalization and triggers exactly; object order and page numbers differ.
    let objects = |db: &rusqlite::Connection| -> BTreeSet<(String, String, String, Option<String>)> {
        db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master").unwrap().query_map([], |row| {
            let (kind, name, table, sql): (String, String, String, Option<String>) =
                (row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?);
            let sql = if kind == "trigger" { sql } else { sql.as_deref().map(super::schema::normalize_schema_sql) };
            Ok((kind, name, table, sql))
        }).unwrap().collect::<Result<_, _>>().unwrap()
    };
    assert_eq!(objects(&upgraded), objects(&fresh));
    // Columns in order with their types, defaults and keys, index keys in order, and the rows
    // a new library starts with.
    let shape = |db: &rusqlite::Connection| -> Vec<String> {
        let mut shape = Vec::new();
        for (kind, name, ..) in objects(db) {
            let pragma = match kind.as_str() {
                "table" => "table_xinfo",
                "index" => "index_xinfo",
                _ => continue,
            };
            let mut statement = db.prepare(&format!("SELECT * FROM pragma_{pragma}(?1)")).unwrap();
            let columns = statement.column_count();
            let rows = statement.query_map([&name], |row| {
                (0..columns).map(|index| row.get::<_, rusqlite::types::Value>(index).map(|value| format!("{value:?}")))
                    .collect::<Result<Vec<_>, _>>()
            }).unwrap().collect::<Result<Vec<_>, _>>().unwrap();
            shape.push(format!("{kind} {name} {rows:?}"));
            if kind == "table" {
                let count: i64 = db.query_row(&format!("SELECT COUNT(*) FROM \"{name}\""), [], |row| row.get(0)).unwrap();
                shape.push(format!("rows {name} {count}"));
            }
        }
        shape
    };
    assert_eq!(shape(&upgraded), shape(&fresh));
}

#[test]
fn split_layout_inventories_classify_every_generation_table_and_column() {
    use super::{GenerationRows, GENERATION_BYTE_COLUMNS, GENERATION_STORAGE, LOGICAL_V1_TABLES};
    let mut released = rusqlite::Connection::open_in_memory().unwrap();
    super::schema::create_schema(&mut released).unwrap();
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
    assert_eq!(
        logical,
        [
            "root",
            "bot_presets",
            "characters",
            "conversations",
            "messages",
            "plugin_storage",
            "asset_aliases",
            "asset_alias_replacement_candidates",
            "asset_owner_heads",
            "message_page_indexes",
            "message_page_manifests",
        ]
    );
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

mod record_store {
    use super::super::record_fields::{
        self, CompactRecord, FieldValue, FieldWrite, MapEdit, MapEditOutcome, RecordFamily, RecordOwner,
    };
    use super::super::StoreError;
    use rusqlite::{params, Connection};
    use std::io::Cursor;
    use std::sync::{Arc, Mutex};

    use serde_json::Value;

    include!("../../../crates/sync-wire/tests/support/value_parts.rs");

    const G: &str = "generation-a";

    fn split_store() -> Connection {
        let mut db = Connection::open_in_memory().unwrap();
        super::super::schema::create_v2_schema(&mut db).unwrap();
        // Publish changes of G so the change triggers and their ordering rules run.
        db.execute("INSERT INTO content_change_context VALUES (1, ?1, 1, 'local')", [G]).unwrap();
        db
    }

    fn character(id: &str) -> RecordOwner<'_> {
        RecordOwner { family: RecordFamily::Character, key1: id, key2: "" }
    }

    fn conversation<'a>(character: &'a str, id: &'a str) -> RecordOwner<'a> {
        RecordOwner { family: RecordFamily::Conversation, key1: character, key2: id }
    }

    fn preset(id: &str) -> RecordOwner<'_> {
        RecordOwner { family: RecordFamily::Preset, key1: id, key2: "" }
    }

    /// Inserts or updates the parent row with the columns a full record write returns.
    fn put_parent(db: &Connection, generation: &str, owner: RecordOwner<'_>, record: &CompactRecord) {
        let arguments = params![generation, owner.key1, owner.key2, record.compact, record.external_fields];
        let sql = match owner.family {
            RecordFamily::Character => {
                "INSERT INTO characters (generation, character_id, configured_index, recent_at, trashed, name,
                     conversation_count, type, compact_detail, external_fields)
                 SELECT ?1, ?2, 0, 0, 0, '', 0, 'character', ?4, ?5 WHERE ?3 = ''
                 ON CONFLICT DO UPDATE SET compact_detail = excluded.compact_detail, external_fields = excluded.external_fields"
            }
            RecordFamily::Conversation => {
                "INSERT INTO conversations (generation, character_id, conversation_id, configured_index, recent_at, name,
                     message_count, compact_detail, external_fields)
                 VALUES (?1, ?2, ?3, 0, 0, '', 0, ?4, ?5)
                 ON CONFLICT DO UPDATE SET compact_detail = excluded.compact_detail, external_fields = excluded.external_fields"
            }
            RecordFamily::Preset => {
                "INSERT INTO bot_presets (generation, preset_id, configured_index, name, compact_value, external_fields)
                 SELECT ?1, ?2, 0, '', ?4, ?5 WHERE ?3 = ''
                 ON CONFLICT DO UPDATE SET compact_value = excluded.compact_value, external_fields = excluded.external_fields"
            }
        };
        assert_eq!(db.execute(sql, arguments).unwrap(), 1);
    }

    fn put(db: &mut Connection, generation: &str, owner: RecordOwner<'_>, body: &str) -> CompactRecord {
        let tx = db.transaction().unwrap();
        let record = record_fields::write_record(&tx, generation, owner, body.as_bytes()).unwrap();
        put_parent(&tx, generation, owner, &record);
        tx.commit().unwrap();
        record
    }

    fn upgrade(db: &mut Connection, owner: RecordOwner<'_>, body: &str) {
        let tx = db.transaction().unwrap();
        let mut source = Cursor::new(body.as_bytes());
        let record = record_fields::upgrade_record(&tx, G, owner, &mut source, body.len() as u64).unwrap();
        put_parent(&tx, G, owner, &record);
        tx.commit().unwrap();
    }

    /// The streamed record, or the error and whatever was written before it.
    fn stream(db: &Connection, generation: &str, owner: RecordOwner<'_>) -> Result<String, (StoreError, Vec<u8>)> {
        let mut out = Vec::new();
        match record_fields::stream_record(db, generation, owner, &mut out) {
            Ok(length) => {
                assert_eq!(length, out.len() as u64);
                Ok(String::from_utf8(out).unwrap())
            }
            Err(error) => Err((error, out)),
        }
    }

    fn field(db: &Connection, owner: RecordOwner<'_>, name: &str) -> Vec<u8> {
        let mut out = Vec::new();
        let length = record_fields::stream_field(db, G, owner, name, &mut out).unwrap().unwrap();
        assert_eq!(length, out.len() as u64);
        out
    }

    fn listing(db: &Connection, owner: RecordOwner<'_>) -> Vec<String> {
        record_fields::record_fields(db, G, owner).unwrap().into_iter().map(|field| field.name).collect()
    }

    /// Every row of the record tables and parents, to show that a failed operation wrote nothing.
    fn dump(db: &Connection) -> Vec<String> {
        let mut rows = Vec::new();
        for table in
            ["characters", "conversations", "bot_presets", "record_fields", "record_entries", "record_entry_pages"]
        {
            let mut statement = db.prepare(&format!("SELECT * FROM {table} ORDER BY rowid")).unwrap();
            let columns = statement.column_count();
            let mut query = statement.query([]).unwrap();
            while let Some(row) = query.next().unwrap() {
                let values: Vec<String> =
                    (0..columns).map(|index| format!("{:?}", row.get_ref(index).unwrap())).collect();
                rows.push(format!("{table}: {}", values.join(", ")));
            }
        }
        rows
    }

    /// Records the rows that SQLite changes in the record tables.
    fn watch(db: &Connection) -> Arc<Mutex<Vec<(String, i64)>>> {
        let changes = Arc::new(Mutex::new(Vec::new()));
        let seen = Arc::clone(&changes);
        db.update_hook(Some(move |action: rusqlite::hooks::Action, _: &str, table: &str, rowid: i64| {
            if table.starts_with("record_") || ["characters", "conversations", "bot_presets"].contains(&table) {
                seen.lock().unwrap().push((format!("{action:?} {table}"), rowid));
            }
        }))
        .unwrap();
        changes
    }

    fn entry_rowid(db: &Connection, key: &str) -> i64 {
        db.query_row("SELECT rowid FROM record_entries WHERE generation = ?1 AND entry_key = ?2", [G, key], |row| {
            row.get(0)
        })
        .unwrap()
    }

    fn positions(db: &Connection, field: &str) -> Vec<(String, i64)> {
        db.prepare(
            "SELECT e.entry_key, e.position FROM record_entries e JOIN record_fields f
             ON f.generation = e.generation AND f.field_id = e.field_id
             WHERE e.generation = ?1 AND f.field = ?2 ORDER BY e.position",
        )
        .unwrap()
        .query_map([G, field], |row| Ok((row.get(0)?, row.get(1)?)))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap()
    }

    fn big(text: &str, bytes: usize) -> String {
        text.repeat(bytes / text.len() + 1)
    }

    fn is_validation<T: std::fmt::Debug>(result: Result<T, StoreError>) -> bool {
        matches!(result, Err(StoreError::Validation { .. }))
    }

    #[test]
    fn record_bodies_stream_their_exact_bytes() {
        let large = big("lore ", 20_000);
        let korean = big("한국어 문장과 English가 섞인 설명. ", 100_000);
        let escaped = big(r#"line\nbreak \"quoted\" \\ \/ \u00e9 \ud83d\ude00 "#, 20_000);
        let long_key = "k".repeat(5_000);
        let deep = format!("{}0{}", "[".repeat(200), "]".repeat(200));
        // (owner, body, extracted names); an empty list keeps the body whole.
        let cases: Vec<(RecordOwner<'_>, String, Vec<&str>)> = vec![
            (
                character("odd"),
                format!(
                    r#"{{"":1,"\u0000":"\u001f","a\"b":2,"é":3,"😀":4,"\ud83d\ude00x":5,"{long_key}":6,"desc":"{large}"}}"#
                ),
                vec!["desc"],
            ),
            (character("duplicate"), format!(r#"{{"desc":"{large}","name":"a","desc":"b"}}"#), vec![]),
            (
                character("escaped"),
                format!(r#"{{"name":"e","desc":"{escaped}","\u0064esc2":"{escaped}"}}"#),
                vec!["desc", "desc2"],
            ),
            (character("korean"), format!(r#"{{"name":"한글 이름","firstMessage":"{korean}"}}"#), vec!["firstMessage"]),
            (
                character("spaced"),
                format!(" {{ \"name\" : \"s\" ,\n \"desc\":\t\"{large}\" , \"n\" : [ 1 , 2.50 , -0 ] }} \r\n"),
                vec!["desc"],
            ),
            (
                character("token"),
                format!(r#"{{"desc":"{large}","a":{{"$serde_json::private::RawValue":"[1]"}}}}"#),
                vec![],
            ),
            (character("root-token"), r#"{"$serde_json::private::RawValue":"{\"a\":1}"}"#.to_owned(), vec![]),
            (
                character("archived"),
                r#"{"chaId":"archived","name":"n","type":"character","risuNestArchived":true}"#.to_owned(),
                vec![],
            ),
            (
                character("unknown"),
                format!(r#"{{"futureField":{{"x":[1,null]}},"pluginField":"{large}","creatorNotes":"{large}"}}"#),
                vec!["pluginField"],
            ),
            (character("deep"), format!(r#"{{"desc":"{large}","deep":{deep}}}"#), vec![]),
            (character("invalid"), format!(r#"{{"desc":"{large}","n":1e400}}"#), vec![]),
            (character("truncated"), r#"{"desc":"x","#.to_owned(), vec![]),
            (character("array"), "[1,2]".to_owned(), vec![]),
            (character("null"), "null".to_owned(), vec![]),
            (character("empty"), "{}".to_owned(), vec![]),
            (
                preset("preset"),
                format!(r#"{{"name":"p","image":"","mainPrompt":"{large}","regex":[],"absent":null}}"#),
                vec!["mainPrompt"],
            ),
            (
                conversation("c", "variables"),
                format!(
                    r#"{{"name":"c","scriptstate":{{"$a":1,"":"","\u0000k":null,"$b":"{large}"}},"note":null,"hypaV3Data":{{"summaries":[]}}}}"#
                ),
                vec!["scriptstate", "hypaV3Data"],
            ),
            (
                conversation("c", "spaced-map"),
                r#"{"scriptstate":{ "a" : 1 },"hypaV3Data":null}"#.to_owned(),
                vec!["scriptstate", "hypaV3Data"],
            ),
            (conversation("c", "empty-map"), r#"{"scriptstate":{}}"#.to_owned(), vec!["scriptstate"]),
            (conversation("c", "escaped-key"), r#"{"scriptstate":{"\u0061":1}}"#.to_owned(), vec!["scriptstate"]),
            (conversation("c", "upper-escape"), r#"{"scriptstate":{"\u001F":2}}"#.to_owned(), vec!["scriptstate"]),
            (conversation("c", "repeated-key"), r#"{"scriptstate":{"a":1,"a":2}}"#.to_owned(), vec!["scriptstate"]),
            (conversation("c", "null-map"), r#"{"name":"n","scriptstate":null}"#.to_owned(), vec!["scriptstate"]),
            (conversation("c", "plain"), r#"{"name":"n","message":[],"note":"x"}"#.to_owned(), vec![]),
        ];
        let mut db = split_store();
        let mut upgraded = split_store();
        for (owner, body, names) in &cases {
            put(&mut db, G, *owner, body);
            upgrade(&mut upgraded, *owner, body);
            assert_eq!(stream(&upgraded, G, *owner).unwrap(), *body, "{owner:?}");
            assert_eq!(stream(&db, G, *owner).unwrap(), *body, "{owner:?}");
            assert_eq!(listing(&db, *owner), *names, "{owner:?}");
            // Writing the same body again changes nothing.
            let changes = watch(&db);
            let tx = db.transaction().unwrap();
            record_fields::write_record(&tx, G, *owner, body.as_bytes()).unwrap();
            tx.commit().unwrap();
            assert_eq!(*changes.lock().unwrap(), [], "{owner:?}");
            db.update_hook(None::<fn(rusqlite::hooks::Action, &str, &str, i64)>).unwrap();
        }
        assert!(dump(&upgraded) == dump(&db), "upgrading must reproduce the same storage as a fresh write");
        let kinds: Vec<(String, i64)> = db
            .prepare("SELECT key2, kind FROM record_fields WHERE field = 'scriptstate' ORDER BY key2")
            .unwrap()
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        // Only text that its entries rebuild byte for byte is stored by key.
        assert_eq!(
            kinds,
            [
                ("empty-map".to_owned(), 1),
                ("escaped-key".to_owned(), 0),
                ("null-map".to_owned(), 0),
                ("repeated-key".to_owned(), 0),
                ("spaced-map".to_owned(), 0),
                ("upper-escape".to_owned(), 0),
                ("variables".to_owned(), 1),
            ]
        );
        // A body too deep to split is read as a whole.
        assert_eq!(
            record_fields::read_fields(&db, G, character("deep"), &["deep"]).unwrap(),
            [FieldValue::Json(deep.into_bytes())]
        );
        record_fields::validate_generation(&db, G).unwrap();
    }

    #[test]
    fn extracted_null_ordinary_null_missing_field_and_empty_map_stay_distinct() {
        let mut db = split_store();
        let owner = conversation("c", "four");
        let body = r#"{"name":"c","note":null,"hypaV3Data":null,"scriptstate":{}}"#;
        let record = put(&mut db, G, owner, body);
        assert_eq!(record.compact, r#"{"name":"c","note":null,"hypaV3Data":null,"scriptstate":null}"#);
        assert_eq!(record.external_fields, r#"["hypaV3Data","scriptstate"]"#);
        let values =
            record_fields::read_fields(&db, G, owner, &["note", "hypaV3Data", "folderId", "scriptstate"]).unwrap();
        assert_eq!(values[0], FieldValue::Json(b"null".to_vec()));
        assert_eq!(values[1], FieldValue::Json(b"null".to_vec()));
        assert_eq!(values[2], FieldValue::Absent);
        assert!(matches!(values[3], FieldValue::Map { entry_count: 0, byte_size: 2, .. }));
        let stored: Vec<(String, i64, Option<Vec<u8>>)> = db
            .prepare("SELECT field, kind, payload FROM record_fields ORDER BY field")
            .unwrap()
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(stored, [("hypaV3Data".to_owned(), 0, Some(b"null".to_vec())), ("scriptstate".to_owned(), 1, None)]);
        assert_eq!(field(&db, owner, "scriptstate"), b"{}");
        assert_eq!(field(&db, owner, "note"), b"null");
        assert_eq!(record_fields::stream_field(&db, G, owner, "folderId", &mut Vec::new()).unwrap(), None);
        assert_eq!(stream(&db, G, owner).unwrap(), body);
        // An extracted value is read from its row, never from the placeholder.
        let summary = r#"{"summaries":[{"text":"요약"}]}"#;
        let tx = db.transaction().unwrap();
        assert_eq!(
            record_fields::write_field(&tx, G, owner, "hypaV3Data", Some(summary.as_bytes())).unwrap(),
            FieldWrite::Changed
        );
        tx.commit().unwrap();
        assert_eq!(field(&db, owner, "hypaV3Data"), summary.as_bytes());
        assert_eq!(
            stream(&db, G, owner).unwrap(),
            body.replace(r#""hypaV3Data":null"#, &format!(r#""hypaV3Data":{summary}"#))
        );
    }

    /// A conversation with a map and an extracted summary, and a character with an extracted field.
    fn injection_store() -> (Connection, String, String) {
        let mut db = split_store();
        let conversation_body =
            r#"{"name":"c","scriptstate":{"a":"1","b":"2","c":"3"},"note":null,"hypaV3Data":{"s":[]}}"#;
        let character_body = format!(r#"{{"name":"n","desc":"{}"}}"#, big("x", 20_000));
        put(&mut db, G, conversation("c", "x"), conversation_body);
        put(&mut db, G, character("c"), &character_body);
        (db, conversation_body.to_owned(), character_body)
    }

    #[test]
    fn damaged_record_rows_fail_closed_without_writing() {
        let owner = conversation("c", "x");
        let map = "(SELECT field_id FROM record_fields WHERE field = 'scriptstate')";
        let summary = "(SELECT field_id FROM record_fields WHERE field = 'hypaV3Data')";
        let injections = [
            "DELETE FROM record_fields WHERE field = 'hypaV3Data'".to_owned(),
            "DELETE FROM record_entries WHERE entry_key = 'b'".to_owned(),
            r#"UPDATE conversations SET external_fields = '["scriptstate"'"#.to_owned(),
            r#"UPDATE conversations SET external_fields = '{"scriptstate":1}'"#.to_owned(),
            r#"UPDATE conversations SET external_fields = '[1]'"#.to_owned(),
            r#"UPDATE conversations SET external_fields = '["scriptstate","scriptstate","hypaV3Data"]'"#.to_owned(),
            r#"UPDATE conversations SET external_fields = '["hypaV3Data","scriptstate"]'"#.to_owned(),
            r#"UPDATE conversations SET external_fields = '["scriptstate"]'"#.to_owned(),
            r#"UPDATE conversations SET external_fields = '[]'"#.to_owned(),
            r#"UPDATE conversations SET external_fields = '["scriptstate","note","hypaV3Data"]'"#.to_owned(),
            r#"UPDATE conversations SET external_fields = '["scriptstate","hypaV3Data","folderId"]'"#.to_owned(),
            "UPDATE record_entries SET position = 0 WHERE entry_key = 'b'".to_owned(),
            "UPDATE record_entries SET position = 3 WHERE entry_key = 'c'".to_owned(),
            format!("INSERT INTO record_entries VALUES ('{G}', {map}, 'z', 1, 1, x'31')"),
            format!("INSERT INTO record_entries VALUES ('{G}', {summary}, 'z', 0, 1, x'31')"),
            format!("INSERT INTO record_entry_pages VALUES ('{G}', {summary}, 'z', 1, 1, zeroblob(40))"),
            format!(
                "INSERT INTO record_fields (generation, field_id, family, key1, key2, field, kind, byte_size, payload)
                 VALUES ('{G}', 99, 'conversation', 'c', 'x', 'extra', 0, 1, x'31')"
            ),
            "UPDATE record_fields SET generation = 'generation-b' WHERE field = 'hypaV3Data'".to_owned(),
            "UPDATE record_entries SET generation = 'generation-b' WHERE entry_key = 'a'".to_owned(),
            "UPDATE record_fields SET key2 = 'y' WHERE field = 'hypaV3Data'".to_owned(),
            "UPDATE record_fields SET family = 'character', key2 = '' WHERE field = 'hypaV3Data'".to_owned(),
            r#"UPDATE conversations SET compact_detail = replace(compact_detail, '"hypaV3Data":null', '"hypaV3Data":{}')"#.to_owned(),
            r#"UPDATE conversations SET compact_detail = replace(compact_detail, '"note":null,', '"note":null,"note":null,')"#.to_owned(),
            "UPDATE conversations SET compact_detail = '[]'".to_owned(),
            "UPDATE record_fields SET entry_count = 2 WHERE field = 'scriptstate'".to_owned(),
            "UPDATE record_fields SET byte_size = byte_size + 1 WHERE field = 'scriptstate'".to_owned(),
            r#"UPDATE conversations SET external_fields = '["scriptstate","scriptstate"]'"#.to_owned(),
        ];
        for injection in &injections {
            let (db, _, _) = injection_store();
            db.execute(injection, []).unwrap();
            let before = dump(&db);
            let (error, written) = stream(&db, G, owner).expect_err(injection);
            assert!(matches!(error, StoreError::Validation { .. }), "{injection}: {error:?}");
            assert!(written.is_empty(), "{injection}");
            assert!(is_validation(record_fields::validate_record(&db, G, owner)), "{injection}");
            assert!(is_validation(record_fields::validate_generation(&db, G)), "{injection}");
            assert_eq!(dump(&db), before, "{injection}");
        }

        // A field write that depends on a damaged listing, placeholder or field row is refused
        // and writes nothing.
        for injection in [&injections[0], &injections[7], &injections[9], &injections[16], &injections[21]] {
            let (mut db, _, _) = injection_store();
            db.execute(injection, []).unwrap();
            let before = dump(&db);
            let tx = db.transaction().unwrap();
            let edit = record_fields::write_field(&tx, G, owner, "hypaV3Data", Some(b"{\"s\":[1]}"));
            assert!(is_validation(edit), "{injection}");
            tx.commit().unwrap();
            assert_eq!(dump(&db), before, "{injection}");
        }

        // A keyed edit against a map header that disagrees with its entries is refused.
        let (mut db, _, _) = injection_store();
        db.execute("UPDATE record_fields SET entry_count = 0 WHERE field = 'scriptstate'", []).unwrap();
        let before = dump(&db);
        let tx = db.transaction().unwrap();
        let edit = record_fields::edit_map(&tx, G, owner, "scriptstate", &MapEdit { set: &[], delete: &["a"] });
        assert!(is_validation(edit));
        tx.commit().unwrap();
        assert_eq!(dump(&db), before);

        // The field listing names each field row once.
        for injection in
            [&injections[0], &injections[5], &injections[7], &injections[9], &injections[16], &injections[26]]
        {
            let (db, _, _) = injection_store();
            db.execute(injection, []).unwrap();
            assert!(is_validation(record_fields::record_fields(&db, G, owner)), "{injection}");
        }

        // Rows without an owner or a field fail the generation check.
        for injection in [
            "DELETE FROM characters WHERE character_id = 'c'".to_owned(),
            format!(
                "DELETE FROM content_change_context; INSERT INTO record_entries VALUES ('{G}', 77, 'a', 0, 1, x'31')"
            ),
            format!("INSERT INTO record_entry_pages VALUES ('{G}', 77, 'a', 1, 1, zeroblob(40))"),
        ] {
            let (db, _, _) = injection_store();
            db.execute_batch(&injection).unwrap();
            assert!(is_validation(record_fields::validate_generation(&db, G)), "{injection}");
        }

        // A whole-map replacement interrupted after some entries were written leaves the
        // stored record as it was.
        let (mut db, body, _) = injection_store();
        let before = dump(&db);
        db.execute_batch(
            "CREATE TEMP TRIGGER interrupt BEFORE INSERT ON main.record_entries WHEN NEW.entry_key = 'e'
             BEGIN SELECT RAISE(ABORT, 'interrupted'); END",
        )
        .unwrap();
        let replacement =
            r#"{"name":"c","scriptstate":{"a":"10","c":"3","d":"4","e":"5"},"note":null,"hypaV3Data":{"s":[2]}}"#;
        let tx = db.transaction().unwrap();
        assert!(record_fields::write_record(&tx, G, owner, replacement.as_bytes()).is_err());
        assert_eq!(stream(&tx, G, owner).unwrap(), body);
        tx.commit().unwrap();
        assert_eq!(dump(&db), before);
        record_fields::validate_generation(&db, G).unwrap();

        // A write whose stored rows would not reproduce its source is refused.
        db.execute_batch(
            "DROP TRIGGER interrupt;
             CREATE TEMP TRIGGER tamper AFTER INSERT ON main.record_entries WHEN NEW.entry_key = 'd'
             BEGIN UPDATE main.record_entries SET value = x'223522' WHERE rowid = NEW.rowid; END",
        )
        .unwrap();
        let tx = db.transaction().unwrap();
        let tampered = record_fields::write_record(&tx, G, owner, replacement.as_bytes());
        assert!(is_validation(tampered));
        assert_eq!(stream(&tx, G, owner).unwrap(), body);
        tx.commit().unwrap();
        assert_eq!(dump(&db), before);

        // A released record must be read completely and reproduce the original before replacement.
        let tx = db.transaction().unwrap();
        let fresh = conversation("c", "upgrade");
        let len = replacement.len() as u64;
        for length in [len + 1, len - 1] {
            let mut source = Cursor::new(replacement.as_bytes());
            assert!(is_validation(record_fields::upgrade_record(&tx, G, fresh, &mut source, length)));
        }
        let directory = tempfile::tempdir().unwrap();
        let mut unreadable = std::fs::File::create(directory.path().join("write-only")).unwrap();
        assert!(matches!(record_fields::upgrade_record(&tx, G, fresh, &mut unreadable, len), Err(StoreError::Store { .. })));
        let mut source = Cursor::new(replacement.as_bytes());
        assert!(record_fields::upgrade_record(&tx, G, fresh, &mut source, len).is_err());
        tx.commit().unwrap();
        assert_eq!(dump(&db), before);
    }

    fn page(db: &Connection, field: &str) {
        db.execute(
            "INSERT INTO record_entry_pages SELECT generation, field_id, 'a', 1, 1, zeroblob(40) FROM record_fields WHERE field = ?1",
            [field],
        )
        .unwrap();
    }

    fn pages(db: &Connection) -> i64 {
        db.query_row("SELECT count(*) FROM record_entry_pages", [], |row| row.get(0)).unwrap()
    }

    fn edit(
        db: &mut Connection,
        owner: RecordOwner<'_>,
        set: &[(&str, &[u8])],
        delete: &[&str],
    ) -> Result<MapEditOutcome, StoreError> {
        let tx = db.transaction().unwrap();
        let outcome = record_fields::edit_map(&tx, G, owner, "scriptstate", &MapEdit { set, delete })?;
        tx.commit().unwrap();
        Ok(outcome)
    }

    #[test]
    fn keyed_map_edits_write_only_the_named_entries() {
        let mut db = split_store();
        let owner = conversation("c", "x");
        put(&mut db, G, owner, r#"{"name":"c","scriptstate":{"a":"1","b":"2","c":"3"}}"#);
        page(&db, "scriptstate");
        let (a, b) = (entry_rowid(&db, "a"), entry_rowid(&db, "b"));
        let map_row: i64 =
            db.query_row("SELECT rowid FROM record_fields WHERE field = 'scriptstate'", [], |row| row.get(0)).unwrap();

        let changes = watch(&db);
        let outcome = edit(&mut db, owner, &[("a", b"\"10\"")], &[]).unwrap();
        let expected = r#"{"name":"c","scriptstate":{"a":"10","b":"2","c":"3"}}"#;
        assert_eq!(outcome, MapEditOutcome::Changed { byte_size: 26, entry_count: 3 });
        let page_rows: Vec<i64> = changes
            .lock()
            .unwrap()
            .iter()
            .filter(|(action, _)| action.ends_with("pages"))
            .map(|(_, rowid)| *rowid)
            .collect();
        assert_eq!(page_rows.len(), 1);
        assert_eq!(
            *changes.lock().unwrap(),
            [
                ("SQLITE_UPDATE record_entries".to_owned(), a),
                ("SQLITE_UPDATE record_fields".to_owned(), map_row),
                ("SQLITE_DELETE record_entry_pages".to_owned(), page_rows[0]),
            ]
        );
        assert_eq!(stream(&db, G, owner).unwrap(), expected);

        changes.lock().unwrap().clear();
        assert_eq!(edit(&mut db, owner, &[("a", b"\"10\"")], &["missing"]).unwrap(), MapEditOutcome::Unchanged);
        assert_eq!(*changes.lock().unwrap(), []);

        // A removed key leaves a gap and a new key takes the next position.
        let outcome = edit(&mut db, owner, &[("d", b"{\"n\":[4]}")], &["b"]).unwrap();
        assert_eq!(outcome, MapEditOutcome::Changed { byte_size: 32, entry_count: 3 });
        assert!(changes.lock().unwrap().contains(&("SQLITE_DELETE record_entries".to_owned(), b)));
        assert_eq!(positions(&db, "scriptstate"), [("a".to_owned(), 0), ("c".to_owned(), 2), ("d".to_owned(), 3)]);
        assert_eq!(stream(&db, G, owner).unwrap(), r#"{"name":"c","scriptstate":{"a":"10","c":"3","d":{"n":[4]}}}"#);

        // Emptying and refilling keeps the length, count and next position exact.
        edit(&mut db, owner, &[], &["a", "c", "d"]).unwrap();
        assert_eq!(field(&db, owner, "scriptstate"), b"{}");
        assert_eq!(
            edit(&mut db, owner, &[("", b"null")], &[]).unwrap(),
            MapEditOutcome::Changed { byte_size: 9, entry_count: 1 }
        );
        assert_eq!(positions(&db, "scriptstate"), [(String::new(), 4)]);
        assert_eq!(stream(&db, G, owner).unwrap(), r#"{"name":"c","scriptstate":{"":null}}"#);
        record_fields::validate_record(&db, G, owner).unwrap();

        let before = dump(&db);
        assert!(is_validation(edit(&mut db, owner, &[("a", b"1")], &["a"])));
        assert!(is_validation(edit(&mut db, owner, &[("a", b"1"), ("a", b"2")], &[])));
        assert!(is_validation(edit(&mut db, owner, &[("a", b"1 2")], &[])));
        assert!(is_validation(edit(&mut db, owner, &[("a", b"\xff")], &[])));
        assert_eq!(dump(&db), before);
        let tx = db.transaction().unwrap();
        for name in ["hypaV3Data", "note"] {
            let outcome =
                record_fields::edit_map(&tx, G, owner, name, &MapEdit { set: &[("a", b"1")], delete: &[] }).unwrap();
            assert_eq!(outcome, MapEditOutcome::NotAMap);
        }
    }

    #[test]
    fn whole_map_replacement_writes_only_differences() {
        let mut db = split_store();
        let owner = conversation("c", "x");
        let body = |map: &str| format!(r#"{{"name":"c","scriptstate":{map},"hypaV3Data":null}}"#);
        let first = body(r#"{"k1":1,"k2":2,"k3":3,"k4":4,"k5":5}"#);
        let record = put(&mut db, G, owner, &first);
        page(&db, "scriptstate");
        let rowids: Vec<i64> = ["k1", "k2", "k3", "k4", "k5"].iter().map(|key| entry_rowid(&db, key)).collect();

        // Change k2, remove k3, insert k0 between k4 and k5 and append k6.
        let second = body(r#"{"k1":1,"k2":20,"k4":4,"k0":0,"k5":5,"k6":6}"#);
        let changes = watch(&db);
        assert_eq!(put(&mut db, G, owner, &second), record);
        let touched = changes.lock().unwrap().clone();
        assert_eq!(stream(&db, G, owner).unwrap(), second);
        let entries_touched: Vec<i64> =
            touched.iter().filter(|(action, _)| action.ends_with("record_entries")).map(|(_, rowid)| *rowid).collect();
        assert!(!entries_touched.contains(&rowids[0]) && !entries_touched.contains(&rowids[3]), "{touched:?}");
        assert!(touched.contains(&("SQLITE_UPDATE record_entries".to_owned(), rowids[1])));
        assert!(touched.contains(&("SQLITE_DELETE record_entries".to_owned(), rowids[2])));
        assert_eq!(touched.iter().filter(|(action, _)| action == "SQLITE_INSERT record_entries").count(), 2);
        assert_eq!(pages(&db), 0);
        let positions = positions(&db, "scriptstate");
        assert_eq!(positions[..3], [("k1".to_owned(), 0), ("k2".to_owned(), 1), ("k4".to_owned(), 3)]);
        assert_eq!(
            positions.iter().map(|(key, _)| key.as_str()).collect::<Vec<_>>(),
            ["k1", "k2", "k4", "k0", "k5", "k6"]
        );

        // Reordering existing keys renumbers only the keys that move.
        let third = body(r#"{"k1":1,"k4":4,"k2":20,"k0":0,"k5":5,"k6":6}"#);
        changes.lock().unwrap().clear();
        put(&mut db, G, owner, &third);
        assert_eq!(stream(&db, G, owner).unwrap(), third);
        let moved = changes
            .lock()
            .unwrap()
            .iter()
            .filter(|(action, _)| action.ends_with("record_entries"))
            .map(|(_, rowid)| *rowid)
            .collect::<Vec<_>>();
        assert!(!moved.contains(&rowids[0]) && !moved.contains(&rowids[3]), "{moved:?}");

        // An empty map keeps its field row; removing the field removes its entries and index.
        let empty = body("{}");
        put(&mut db, G, owner, &empty);
        assert_eq!(stream(&db, G, owner).unwrap(), empty);
        assert!(matches!(
            record_fields::read_fields(&db, G, owner, &["scriptstate"]).unwrap()[..],
            [FieldValue::Map { entry_count: 0, byte_size: 2, .. }]
        ));
        put(&mut db, G, owner, &third);
        page(&db, "scriptstate");
        let without = r#"{"name":"c","hypaV3Data":null}"#;
        put(&mut db, G, owner, without);
        assert_eq!(stream(&db, G, owner).unwrap(), without);
        assert_eq!(listing(&db, owner), ["hypaV3Data"]);
        let left: i64 = db
            .query_row(
                "SELECT (SELECT count(*) FROM record_entries) + (SELECT count(*) FROM record_entry_pages)",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(left, 0);
        record_fields::validate_generation(&db, G).unwrap();
    }

    #[test]
    fn map_pages_match_vectors_after_keyed_edits_replacement_and_index_loss() {
        use risunest_sync_wire::{unit::UnitValue, value_parts::{PartList, MAP_ROW_LIMIT}};

        let body = |entries: &Entries| {
            let object: serde_json::Map<_, _> = entries.iter().map(|(key, bytes)| {
                (key.clone(), serde_json::from_slice::<Value>(bytes).unwrap())
            }).collect();
            format!(r#"{{"scriptstate":{}}}"#, Value::Object(object))
        };
        let owner = conversation("c", "x");
        let check = |db: &Connection, case: &Value| {
            let unit = record_fields::capture_map(db, G, owner).unwrap().unwrap();
            let expected = &case["list"];
            let runs = record_fields::map_runs(db, G, owner).unwrap();
            let length = expected["byteLength"].as_str().map_or(2, |text| text.parse::<u64>().unwrap());
            if length <= MAP_ROW_LIMIT {
                assert!(runs.is_empty());
                assert_eq!(unit, UnitValue::inline(&field(db, owner, "scriptstate")).unwrap());
            } else {
                let UnitValue::Object { descriptor, .. } = &unit else { panic!("expected a map in parts") };
                let list = super::super::value_parts::read_list(db, descriptor, true, &[]).unwrap().unwrap();
                assert_eq!(serde_json::to_value(&list).unwrap(), *expected, "{}", case["name"]);
                assert_eq!(PartList::map(&runs), list);
            }
            unit
        };

        for case in map_vectors()["maps"].as_array().unwrap() {
            let mut db = split_store();
            let mut entries = Entries::new();
            vector_entries(case["entries"].as_array(), &mut entries);
            let original = body(&entries);
            put(&mut db, G, owner, &original);
            let base = check(&db, case);
            for change in case["edits"].as_array().into_iter().flatten() {
                let mut set = Entries::new();
                vector_entries(change["set"].as_array(), &mut set);
                let set: Vec<_> = set.iter().map(|(key, bytes)| (key.as_str(), bytes.as_slice())).collect();
                let delete: Vec<_> = change["delete"].as_array().into_iter().flatten()
                    .map(|key| key.as_str().unwrap()).collect();
                edit(&mut db, owner, &set, &delete).unwrap();
                let after = check(&db, change);

                // Replacing the whole map in reverse must give the same pages, even after regrowth.
                put(&mut db, G, owner, &original);
                assert_eq!(check(&db, case), base);
                db.execute("DELETE FROM record_entry_pages", []).unwrap();
                edit(&mut db, owner, &set, &delete).unwrap();
                assert_eq!(check(&db, change), after);
                put(&mut db, G, owner, &original);
            }
        }
    }

    #[test]
    fn changing_one_variable_writes_the_changed_part_and_list() {
        use risunest_sync_wire::unit::UnitValue;
        let owner = conversation("c", "x");
        for mib in [1, 12, 58] {
            let mut db = split_store();
            put(&mut db, G, owner, r#"{"scriptstate":{}}"#);
            let value = format!("\"{}\"", "a".repeat(10 * 1024 - 2));
            let keys: Vec<_> = (0..(mib << 20) / value.len()).map(|i| format!("v{i:05}")).collect();
            let initial: Vec<_> = keys.iter().map(|key| (key.as_str(), value.as_bytes())).collect();
            edit(&mut db, owner, &initial, &[]).unwrap();
            let capture = |db: &Connection| record_fields::capture_map(db, G, owner).unwrap().unwrap();
            let mut unit = capture(&db);
            let mut total = 0;
            let mut encoded = 0;
            let changes = watch(&db);
            for step in 0..8 {
                let last: i64 = db.query_row("SELECT max(rowid) FROM message_page_objects", [], |r| r.get(0)).unwrap();
                let key = &keys[(step * 2 + 1) * keys.len() / 16];
                let replacement = value.replacen('a', "b", 1);
                let before = unit;
                changes.lock().unwrap().clear();
                super::super::hash_work::reset_hash_work();
                edit(&mut db, owner, &[(key, replacement.as_bytes())], &[]).unwrap();
                unit = capture(&db);
                assert_ne!(before, unit);
                let work = super::super::hash_work::take_hash_work();
                encoded += work.domains["native_map_part"].bytes;
                let touched = changes.lock().unwrap();
                assert_eq!(touched.iter().filter(|(action, _)| action.ends_with("record_entries")).count(), 1);
                assert_eq!(touched.iter().filter(|(action, _)| action.ends_with("record_entry_pages")).count(), 2);
                let UnitValue::Object { descriptor, .. } = &unit else { panic!("expected a map in parts") };
                let bytes: i64 = db.query_row(
                    "SELECT sum(length(body)) FROM message_page_objects WHERE rowid > ?1", [last], |r| r.get(0),
                ).unwrap();
                total += bytes as usize + descriptor.bytes().unwrap().len();
            }
            println!("{mib} MiB map: mean {} bytes encoded, {} bytes written per variable edit", encoded / 8, total / 8);
            assert!(encoded / 8 < (mib as u64) << 19);
            assert!(total / 8 < (mib << 20) / 2);
            db.execute("DELETE FROM record_entry_pages WHERE rowid IN (SELECT min(rowid) FROM record_entry_pages)", []).unwrap();
            super::super::hash_work::reset_hash_work();
            assert_eq!(capture(&db), unit);
            let rebuilt = super::super::hash_work::take_hash_work().domains["native_map_part"].bytes;
            println!("{mib} MiB map: {rebuilt} bytes encoded to rebuild a partial index");
            assert!(rebuilt >= (keys.len() * value.len()) as u64);
            db.execute("DELETE FROM message_page_objects", []).unwrap();
            assert_eq!(capture(&db), unit);
        }
    }

    #[test]
    fn maps_hold_a_single_huge_key_and_thousands_of_small_values() {
        let mut db = split_store();
        let owner = conversation("c", "x");
        let huge = format!("\"{}\"", big("번역 원문과 translation. ", 3 << 20));
        let small: Vec<String> = (0..5_000).map(|index| format!(r#""$v{index}":{index}"#)).collect();
        let body = format!(r#"{{"scriptstate":{{"source":{huge},{}}},"hypaV3Data":null}}"#, small.join(","));
        upgrade(&mut db, owner, &body);
        assert_eq!(stream(&db, G, owner).unwrap(), body);
        let Some(FieldValue::Map { id, entry_count, byte_size }) =
            record_fields::read_fields(&db, G, owner, &["scriptstate"]).unwrap().pop()
        else {
            panic!("scriptstate is a map");
        };
        assert_eq!(
            (entry_count, byte_size),
            (5_001, (body.len() - r#"{"scriptstate":,"hypaV3Data":null}"#.len()) as u64)
        );
        assert_eq!(
            record_fields::read_entries(&db, G, id, &["source", "$v7", "none"]).unwrap(),
            [Some(huge.as_bytes().to_vec()), Some(b"7".to_vec()), None,]
        );
        let batch = record_fields::entries_after(&db, G, id, Some("$v4998"), 3).unwrap();
        assert_eq!(batch.iter().map(|entry| entry.key.as_str()).collect::<Vec<_>>(), ["$v4999", "$v5", "$v50"]);

        let replaced = huge.replace("원문", "본문");
        edit(&mut db, owner, &[("source", replaced.as_bytes()), ("$v7", b"\"seven\"")], &[]).unwrap();
        let edited = body.replacen(&huge, &replaced, 1).replace(r#""$v7":7,"#, r#""$v7":"seven","#);
        assert_eq!(stream(&db, G, owner).unwrap(), edited);
        put(&mut db, G, owner, &body);
        assert_eq!(stream(&db, G, owner).unwrap(), body);
        let unit = record_fields::capture_map(&db, G, owner).unwrap().unwrap();
        // Sync canonicalizes entry values without changing their stored spellings.
        let alternative = body.replace(r#""$v7":7,"#, r#""$v7":7.00,"#).replacen("번", r"\ubc88", 1);
        put(&mut db, G, owner, &alternative);
        assert_eq!(stream(&db, G, owner).unwrap(), alternative);
        assert_eq!(record_fields::capture_map(&db, G, owner).unwrap().unwrap(), unit);
        record_fields::validate_record(&db, G, owner).unwrap();
    }

    #[test]
    fn field_ids_stay_scoped_to_their_generation() {
        let mut db = split_store();
        let owner = conversation("c", "x");
        let large = format!("\"{}\"", big("x", 100_000));
        let body = format!(r#"{{"scriptstate":{{"a":1,"b":2,"big":{large}}},"hypaV3Data":{{"s":1}},"summary":{large}}}"#);
        let body = body.as_str();
        put(&mut db, G, owner, body);
        record_fields::capture_map(&db, G, owner).unwrap().unwrap();
        // The same owner in another generation gets the same field IDs.
        put(&mut db, "generation-b", owner, body);
        let ids: Vec<(String, i64)> = db
            .prepare("SELECT generation, field_id FROM record_fields WHERE field = 'scriptstate' ORDER BY generation")
            .unwrap()
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(ids, [(G.to_owned(), 1), ("generation-b".to_owned(), 1)]);
        let tx = db.transaction().unwrap();
        record_fields::edit_map(
            &tx,
            "generation-b",
            owner,
            "scriptstate",
            &MapEdit { set: &[("a", b"9")], delete: &["b"] },
        )
        .unwrap();
        tx.commit().unwrap();
        assert_eq!(stream(&db, G, owner).unwrap(), body);
        assert_eq!(
            stream(&db, "generation-b", owner).unwrap(),
            format!(r#"{{"scriptstate":{{"a":9,"big":{large}}},"hypaV3Data":{{"s":1}},"summary":{large}}}"#)
        );
        assert_eq!(pages(&db), 2);
        assert_ne!(record_fields::map_runs(&db, G, owner).unwrap(),
            record_fields::map_runs(&db, "generation-b", owner).unwrap());

        // A copy takes new IDs of its destination; entries and the index follow.
        put(&mut db, "generation-c", conversation("c", "other"), body);
        let tx = db.transaction().unwrap();
        record_fields::copy_record(&tx, G, "generation-c", owner).unwrap();
        let record = CompactRecord {
            compact: r#"{"scriptstate":null,"hypaV3Data":null,"summary":null}"#.to_owned(),
            external_fields: r#"["scriptstate","hypaV3Data","summary"]"#.to_owned(),
        };
        put_parent(&tx, "generation-c", owner, &record);
        assert!(is_validation(record_fields::copy_record(&tx, G, "generation-c", owner)));
        tx.commit().unwrap();
        let copied: Vec<i64> = db
            .prepare(
                "SELECT field_id FROM record_fields WHERE generation = 'generation-c' AND key2 = 'x' ORDER BY field_id",
            )
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(copied, [4, 5, 6]);
        assert_eq!(stream(&db, "generation-c", owner).unwrap(), body);
        let copied_pages: i64 = db
            .query_row(
                "SELECT count(*) FROM record_entry_pages p JOIN record_fields f ON f.generation = p.generation AND f.field_id = p.field_id
                 WHERE p.generation = 'generation-c' AND f.key2 = 'x' AND f.field = 'scriptstate'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(copied_pages, 1);
        record_fields::validate_generation(&db, "generation-c").unwrap();

        // A new identity takes the rows; entries follow by field ID.
        let renamed = conversation("c", "renamed");
        let tx = db.transaction().unwrap();
        assert!(is_validation(record_fields::rekey_record(&tx, G, owner, character("c"))));
        put_parent(
            &tx,
            G,
            conversation("c", "occupied"),
            &CompactRecord { compact: "{}".to_owned(), external_fields: "[]".to_owned() },
        );
        record_fields::rekey_record(&tx, G, owner, renamed).unwrap();
        tx.execute(
            "UPDATE conversations SET conversation_id = 'renamed' WHERE generation = ?1 AND conversation_id = 'x'",
            [G],
        )
        .unwrap();
        tx.commit().unwrap();
        assert_eq!(stream(&db, G, renamed).unwrap(), body);
        put(&mut db, G, conversation("c", "occupied"), r#"{"hypaV3Data":1}"#);
        let tx = db.transaction().unwrap();
        assert!(is_validation(record_fields::rekey_record(&tx, G, renamed, conversation("c", "occupied"))));
        drop(tx);

        // Deletion removes entries and the index with the fields.
        let tx = db.transaction().unwrap();
        record_fields::delete_record(&tx, G, renamed).unwrap();
        record_fields::delete_records_under(&tx, "generation-c", RecordFamily::Conversation, "c").unwrap();
        tx.execute("DELETE FROM conversations WHERE conversation_id = 'renamed' OR generation = 'generation-c'", [])
            .unwrap();
        tx.commit().unwrap();
        let left: Vec<(String, i64)> = db
            .prepare(
                "SELECT generation, count(*) FROM (SELECT generation FROM record_fields UNION ALL SELECT generation FROM record_entries
                 UNION ALL SELECT generation FROM record_entry_pages) GROUP BY generation ORDER BY generation",
            )
            .unwrap()
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(left, [(G.to_owned(), 1), ("generation-b".to_owned(), 6)]);
        for generation in [G, "generation-b", "generation-c"] {
            record_fields::validate_generation(&db, generation).unwrap();
        }
    }

    fn write(
        db: &mut Connection,
        owner: RecordOwner<'_>,
        name: &str,
        value: Option<&str>,
    ) -> Result<FieldWrite, StoreError> {
        let tx = db.transaction().unwrap();
        let written = record_fields::write_field(&tx, G, owner, name, value.map(str::as_bytes))?;
        tx.commit().unwrap();
        Ok(written)
    }

    fn compact(db: &Connection, owner: RecordOwner<'_>) -> (String, String) {
        let sql = match owner.family {
            RecordFamily::Conversation => {
                "SELECT compact_detail, external_fields FROM conversations
                 WHERE generation = ?1 AND character_id = ?2 AND conversation_id = ?3"
            }
            RecordFamily::Character => {
                "SELECT compact_detail, external_fields FROM characters
                 WHERE generation = ?1 AND character_id = ?2 AND ?3 = ''"
            }
            RecordFamily::Preset => {
                "SELECT compact_value, external_fields FROM bot_presets
                 WHERE generation = ?1 AND preset_id = ?2 AND ?3 = ''"
            }
        };
        db.query_row(sql, [G, owner.key1, owner.key2], |row| Ok((row.get(0)?, row.get(1)?))).unwrap()
    }

    #[test]
    fn received_maps_match_the_vectors_and_only_reopen_changed_runs() {
        use risunest_sync_wire::value_parts::{build_map, PartList, MAP_ROW_LIMIT};
        use super::super::{hash_work, message_pages};

        let mut db = split_store();
        let owner = conversation("c", "chat");
        put(&mut db, G, owner, r#"{"name":"chat"}"#);
        let mut receive = |case: &serde_json::Value, entries: &Entries| {
            let expected: serde_json::Map<String, serde_json::Value> = entries.iter()
                .map(|(key, value)| (key.clone(), serde_json::from_slice(value).unwrap())).collect();
            let tx = db.transaction().unwrap();
            let list = case.get("list").map(|value| serde_json::from_value::<PartList>(value.clone()).unwrap());
            if let Some(list) = list.filter(|list| list.byte_length.0 > MAP_ROW_LIMIT) {
                list.validate(true).unwrap();
                build_map::<StoreError>(|visit| {
                    for (key, value) in entries {
                        visit(key, value.len() as u64, &mut value.as_slice())?;
                    }
                    Ok(())
                }, |hash, bytes| message_pages::put_object(&tx, hash, bytes)).unwrap();
                let old = record_fields::map_runs(&tx, G, owner).unwrap();
                let changed: u64 = list.runs().into_iter().map(|range| &list.parts[range])
                    .filter(|parts| !old.iter().any(|run| run.parts[0].hash == parts[0].hash
                        && run.parts.len() == parts.len()
                        && run.parts.iter().zip(*parts).all(|(a, b)| a.hash == b.hash)))
                    .flatten().map(|p| p.byte_length.0).sum();
                hash_work::reset_hash_work();
                assert!(record_fields::receive_map(&tx, G, owner, &list, Some(&tx)).unwrap());
                let work = hash_work::take_hash_work();
                let read = work.domains.get("native_page_object_verify").map_or(0, |domain| domain.bytes);
                assert!(read <= changed, "{}: read {read} for {changed} changed bytes", case["name"]);
                assert_eq!(PartList::map(&record_fields::map_runs(&tx, G, owner).unwrap()), list);
            } else {
                let body = serde_json::to_vec(&expected).unwrap();
                assert!(record_fields::receive_whole_map(&tx, G, owner, &body).unwrap());
                assert_eq!(pages(&tx), 0);
            }
            let actual: serde_json::Value = serde_json::from_slice(&field(&tx, owner, "scriptstate")).unwrap();
            assert!(actual == serde_json::Value::Object(expected), "{}", case["name"]);
            tx.commit().unwrap();
        };
        for case in map_vectors()["maps"].as_array().unwrap() {
            let mut base = Entries::new();
            vector_entries(case["entries"].as_array(), &mut base);
            receive(case, &base);
            for edit in case["edits"].as_array().into_iter().flatten() {
                let mut edited = base.clone();
                vector_entries(edit["set"].as_array(), &mut edited);
                for key in edit["delete"].as_array().into_iter().flatten() {
                    edited.remove(key.as_str().unwrap());
                }
                receive(edit, &edited);
            }
        }
    }

    #[test]
    fn fields_move_out_once_and_never_back_on_shrinking() {
        let mut db = split_store();
        let owner = character("c");
        let large = format!("\"{}\"", big("설명 ", 20_000));
        put(&mut db, G, owner, r#"{"name":"n","desc":"small","tags":[]}"#);
        assert_eq!(write(&mut db, owner, "desc", Some(&large)).unwrap(), FieldWrite::Changed);
        assert_eq!(compact(&db, owner), (r#"{"name":"n","desc":null,"tags":[]}"#.to_owned(), r#"["desc"]"#.to_owned()));
        assert_eq!(stream(&db, G, owner).unwrap(), format!(r#"{{"name":"n","desc":{large},"tags":[]}}"#));

        // A smaller value stays in its row, through a field write and a whole write.
        assert_eq!(write(&mut db, owner, "desc", Some(r#""short""#)).unwrap(), FieldWrite::Changed);
        assert_eq!(write(&mut db, owner, "desc", Some(r#""short""#)).unwrap(), FieldWrite::Unchanged);
        assert_eq!(compact(&db, owner).1, r#"["desc"]"#);
        let shrunk = r#"{"name":"n","desc":"tiny","tags":[]}"#;
        assert_eq!(put(&mut db, G, owner, shrunk).external_fields, r#"["desc"]"#);
        assert_eq!(stream(&db, G, owner).unwrap(), shrunk);

        // Inline fields are replaced, appended and removed in place.
        write(&mut db, owner, "tags", Some(r#"["a"]"#)).unwrap();
        write(&mut db, owner, "added", Some("1")).unwrap();
        write(&mut db, owner, "desc", None).unwrap();
        assert_eq!(compact(&db, owner), (r#"{"name":"n","tags":["a"],"added":1}"#.to_owned(), "[]".to_owned()));
        assert_eq!(write(&mut db, owner, "absent", None).unwrap(), FieldWrite::Unchanged);
        let rows: i64 = db.query_row("SELECT count(*) FROM record_fields", [], |row| row.get(0)).unwrap();
        assert_eq!(rows, 0);
        let spaced = character("spaced");
        put(&mut db, G, spaced, r#"{ "a" : 1 , "b" : 2 , "c" : 3 }"#);
        for (name, left) in [("c", r#"{ "a" : 1 , "b" : 2 }"#), ("a", r#"{ "b" : 2 }"#), ("b", "{  }")] {
            write(&mut db, spaced, name, None).unwrap();
            assert_eq!(compact(&db, spaced), (left.to_owned(), "[]".to_owned()));
        }
        assert!(is_validation(write(&mut db, owner, "name", Some(r#""x""#))));
        assert!(is_validation(write(&mut db, character("missing"), "desc", Some("1"))));
        assert!(is_validation(write(&mut db, owner, "desc", Some("{"))));

        // A conversation's variables move out on their first write and change form in place.
        let chat = conversation("c", "x");
        put(&mut db, G, chat, r#"{"name":"c"}"#);
        write(&mut db, chat, "scriptstate", Some(r#"{"a":1}"#)).unwrap();
        assert_eq!(
            compact(&db, chat),
            (r#"{"name":"c","scriptstate":null}"#.to_owned(), r#"["scriptstate"]"#.to_owned())
        );
        write(&mut db, chat, "scriptstate", Some("null")).unwrap();
        write(&mut db, chat, "scriptstate", Some(r#"{"a":1,"b":[2]}"#)).unwrap();
        assert_eq!(positions(&db, "scriptstate"), [("a".to_owned(), 0), ("b".to_owned(), 1)]);
        assert_eq!(stream(&db, G, chat).unwrap(), r#"{"name":"c","scriptstate":{"a":1,"b":[2]}}"#);

        // A body kept whole is rewritten as the released writer writes it, then split again.
        let repeated = conversation("c", "repeated");
        put(&mut db, G, repeated, r#"{ "name" : "a", "name":"b" }"#);
        write(&mut db, repeated, "hypaV3Data", Some("[]")).unwrap();
        assert_eq!(
            compact(&db, repeated),
            (r#"{"name":"b","hypaV3Data":null}"#.to_owned(), r#"["hypaV3Data"]"#.to_owned())
        );
        assert_eq!(stream(&db, G, repeated).unwrap(), r#"{"name":"b","hypaV3Data":[]}"#);
        record_fields::validate_generation(&db, G).unwrap();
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
        (br#"{"plugins":[{"name":"p","name":"q"}],"modules":[{"id":"m"},{"id":"\u006d"}],"loadouts":[{"id":""}],"customModels":[{"id":1}],"personas":[{}]}"#.to_vec(), Some(vec![("plugins", Json), ("modules", Json), ("loadouts", Json), ("customModels", Json), ("personas", Json)])),
        (br#"{"protectedPresetValues":{"s":true,"s":false},"explicitGlobalChatVariables":{"":"x"}}"#.to_vec(), Some(vec![("protectedPresetValues", Json), ("explicitGlobalChatVariables", Map)])),
        (br#"{"modules":[{"id":"m","note":{"$serde_json::private::RawValue":"1"}}],"protectedPresetValues":{"a":1,"$serde_json::private::RawValue":null}}"#.to_vec(), Some(vec![("modules", Collection), ("protectedPresetValues", Map)])),
        (br#"{"x":{"$serde_json::private::RawValue":"[1"}}"#.to_vec(), None),
        (br#"{"x":{"$serde_json::private::RawValue":"1","other":2}}"#.to_vec(), None),
        (format!(r#"{{ "note":"{}"}}"#, "한".repeat(24_000)).into_bytes(), None),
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
    let mut staged = split_store();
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

        // Compare both the initial conversion and staged full replacements with a fresh write.
        let tx = staged.transaction().unwrap();
        super::root_store::write_stream(&tx, "g", &mut std::io::Cursor::new(text), text.len() as u64).unwrap();
        tx.commit().unwrap();
        assert_eq!(streamed_root(&staged).unwrap(), *text, "{label}");
        assert_eq!(root_rows(&staged), root_rows(&db), "{label}");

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
    // A field of a root kept whole reads back in its stored spelling.
    assert_eq!(read(br#"{"a" : 1,"a":2,"b":[ 3 ]}"#, "b").unwrap(), RootFieldValue::Json(b"[ 3 ]".to_vec()));
    assert_eq!(read(br#"{ "e":"\u00e9"}"#, "e").unwrap(), RootFieldValue::Json(br#""\u00e9""#.to_vec()));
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

/// The root a renderer builds from the pages read at `budget`, and the value bytes of each page.
fn paged_root(db: &rusqlite::Connection, budget: usize) -> (serde_json::Value, Vec<usize>) {
    use super::root_store::{read_root_page, RootCursor, RootPartKind};
    use serde_json::Value;
    let mut root = serde_json::Map::new();
    let mut whole = None;
    let mut container: Option<String> = None;
    let mut pending = Vec::new();
    let mut sizes = Vec::new();
    let mut cursor = RootCursor::default();
    loop {
        let page = read_root_page(db, "g", &["account"], cursor, budget).unwrap();
        sizes.push(page.body.len());
        let mut offset = 0;
        for part in &page.parts {
            let bytes = &page.body[offset..offset + part.length as usize];
            offset += bytes.len();
            std::str::from_utf8(bytes).expect("a part holds whole characters");
            match part.kind {
                RootPartKind::Map | RootPartKind::Collection => {
                    let empty = if part.kind == RootPartKind::Map { Value::Object(Default::default()) } else { Value::Array(Vec::new()) };
                    root.insert(part.name.clone(), empty);
                    container = Some(part.name.clone());
                }
                kind => {
                    pending.extend_from_slice(bytes);
                    if !part.done {
                        continue;
                    }
                    let value: Value = serde_json::from_slice(&std::mem::take(&mut pending)).unwrap();
                    if kind == RootPartKind::Value {
                        whole = Some(value);
                    } else if kind == RootPartKind::Field {
                        container = None;
                        root.insert(part.name.clone(), value);
                    } else {
                        match root.get_mut(container.as_ref().unwrap()).unwrap() {
                            Value::Object(map) => drop(map.insert(part.name.clone(), value)),
                            Value::Array(items) => items.push(value),
                            _ => unreachable!(),
                        }
                    }
                }
            }
        }
        assert_eq!(offset, page.body.len());
        match page.next {
            Some(next) => cursor = RootCursor::parse(&next.to_string()).unwrap(),
            None => break,
        }
    }
    assert!(pending.is_empty());
    (whole.unwrap_or(Value::Object(root)), sizes)
}

#[test]
fn root_store_reads_a_root_in_bounded_pages() {
    use super::root_store::{read_root_page, RootCursor, ROOT_PAGE_BYTES};
    // Korean and four-byte characters, so most cuts fall inside a character; the member is
    // larger than an inline value and is read through incremental I/O.
    let long = "한국어 텍스트 😀 ".repeat(2_700);
    let member = serde_json::json!({ "id": "모듈-큰", "lore": long }).to_string();
    let text = [
        r#"{"":"","a\"b\\c":1,"\u0001":2,"__proto__":{"x":1},"n":null,"e":[],"o":{},"account":{"token":"synthetic"},"#,
        format!(r#""이름":{},"modules":[{{"id":"m1"}},{member},{{"id":"m3"}}],"#, serde_json::to_string(&long).unwrap()).as_str(),
        r#""explicitGlobalChatVariables":{"변수":"값","2":null,"1":"one"},"personas":[],"protectedPresetValues":{},"last":true}"#,
    ]
    .concat();
    let mut db = split_store();
    assert_eq!(paged_root(&db, 64).0, serde_json::json!({}));
    write_root(&mut db, text.as_bytes()).unwrap();
    assert!(!super::root_store::read_header(&db, "g").unwrap().unwrap().exceptional);
    let mut expected: serde_json::Map<String, serde_json::Value> = serde_json::from_str(&text).unwrap();
    expected.shift_remove("account");
    let expected = serde_json::to_string(&expected).unwrap();
    for budget in [1, 64, 1_000, 70_000, ROOT_PAGE_BYTES] {
        let (root, sizes) = paged_root(&db, budget);
        // The same fields, members and order, without the account.
        assert_eq!(serde_json::to_string(&root).unwrap(), expected, "{budget}");
        assert!(sizes.iter().all(|size| *size <= budget.max(4)), "{budget}: {sizes:?}");
        assert!(sizes.iter().sum::<usize>() < text.len(), "{budget}");
    }
    assert_eq!(paged_root(&db, ROOT_PAGE_BYTES).1.len(), 1);
    assert!(paged_root(&db, 70_000).1.len() > text.len() / 70_000);

    // A cursor names a place a page can end; anything else is refused.
    let page = |cursor: &str| read_root_page(&db, "g", &["account"], RootCursor::parse(cursor)?, 64);
    for cursor in ["1.0", "1.0.0.0", "x.0.0", "1.1.0", "7.0.1", "8.0.2", "10.0.1", "10.4.1", "10.5.0", "13.0.4", "14.0.1", "15.0.0"] {
        assert!(is_validation(page(cursor)), "{cursor}");
    }
    for cursor in ["8.0.1", "10.4.0", "14.0.0"] {
        assert!(page(cursor).is_ok(), "{cursor}");
    }

    // A root kept whole is read from its text, its last duplicate winning in the first place.
    let fields: Vec<String> = (0..30).map(|index| format!(r#""k{index}" : "{}""#, "가".repeat(40 + index))).collect();
    let big = serde_json::to_string(&"한😀 ".repeat(400)).unwrap();
    let text = format!(
        r#"{{"a" : 1,"account":{{"x":1}},"b":[ 3 ],{} ,"big":{big},"a":"한😀","tail" : {{ "c" : [ true , null ] }} }} "#,
        fields.join(" ,"),
    );
    let mut db = split_store();
    write_root(&mut db, text.as_bytes()).unwrap();
    assert!(super::root_store::read_header(&db, "g").unwrap().unwrap().exceptional);
    let mut expected: serde_json::Map<String, serde_json::Value> = serde_json::from_str(&text).unwrap();
    expected.shift_remove("account");
    let expected = serde_json::to_string(&expected).unwrap();
    for budget in [1, 64, 1_000, ROOT_PAGE_BYTES] {
        let (root, sizes) = paged_root(&db, budget);
        assert_eq!(serde_json::to_string(&root).unwrap(), expected, "{budget}");
        assert!(sizes.iter().all(|size| *size <= budget.max(4)), "{budget}: {sizes:?}");
    }
    // More field names still cost a single scan of the one stored text.
    let steps = |names: &[&str]| {
        use std::sync::{Arc, atomic::{AtomicUsize, Ordering}};
        let count = Arc::new(AtomicUsize::new(0));
        let observed = count.clone();
        db.progress_handler(1, Some(move || { observed.fetch_add(1, Ordering::Relaxed); false })).unwrap();
        let result = super::query::read_root_fields(&db, "g", names).unwrap();
        db.progress_handler(0, None::<fn() -> bool>).unwrap();
        assert_eq!(result["a"], "한😀");
        assert_eq!(result.len(), names.len());
        count.load(Ordering::Relaxed)
    };
    let one = steps(&["a"]);
    assert!(steps(&["a", "b", "k1", "k2", "k3", "k4", "k5", "tail"]) < 2 * one);

    let mut pages = vec![(RootCursor::default(), read_root_page(&db, "g", &["account"], RootCursor::default(), 1_000).unwrap())];
    while let Some(next) = pages.last().unwrap().1.next {
        pages.push((next, read_root_page(&db, "g", &["account"], next, 1_000).unwrap()));
    }
    assert!(pages.len() > 5);
    assert!(pages.iter().filter(|(cursor, _)| cursor.offset > 0).count() > 2);
    // Its cursor names places in the text and is refused past them or past the stored length.
    let next = pages[0].1.next.unwrap();
    let past = |cursor: RootCursor| read_root_page(&db, "g", &["account"], cursor, 1_000);
    assert_eq!(past(next).unwrap(), pages[1].1);
    for cursor in [
        RootCursor { field: 0, ..next },
        RootCursor { member: next.field, ..next },
        RootCursor { member: text.len() as u64 + 1, ..next },
        RootCursor { offset: next.member - next.field, ..next },
    ] {
        assert!(is_validation(past(cursor)), "{cursor}");
    }
    // No page reads the text beyond the members it reaches, or again the part of a value that
    // earlier pages sent: each reads the same with the rest of the text overwritten by bytes that
    // are neither JSON nor UTF-8.
    for (cursor, page) in &pages {
        let mut bytes = text.clone().into_bytes();
        bytes[1..(cursor.field as usize).max(1)].fill(0xFF);
        if cursor.offset > 0 {
            let colon = cursor.field as usize + text[cursor.field as usize..].find(':').unwrap() + 1;
            let value = colon + text[colon..].len() - text[colon..].trim_start().len();
            bytes[value..value + cursor.offset as usize].fill(0xFF);
        }
        if let Some(next) = page.next {
            bytes[next.member as usize + 1..].fill(0xFF);
        }
        db.execute("UPDATE library_roots SET raw_value=?1", [&bytes]).unwrap();
        assert_eq!(read_root_page(&db, "g", &["account"], *cursor, 1_000).unwrap(), *page, "{cursor}");
    }

    // A root whose first name is the raw value token comes as stored, as JavaScript parses it.
    let mut db = split_store();
    write_root(&mut db, r#"{"$serde_json::private::RawValue":"{\"x\":1}"}"#.as_bytes()).unwrap();
    let page = read_root_page(&db, "g", &[], RootCursor::default(), ROOT_PAGE_BYTES).unwrap();
    let names: Vec<&str> = page.parts.iter().map(|part| part.name.as_str()).collect();
    assert_eq!((names, page.body.as_slice()), (vec!["$serde_json::private::RawValue"], br#""{\"x\":1}""#.as_slice()));

    // A root kept whole that is not an object is one value, cut on character boundaries.
    let value = serde_json::json!(["한😀".repeat(50), 1, { "a": null }]);
    let mut db = split_store();
    write_root(&mut db, format!(" {value} \n").as_bytes()).unwrap();
    for budget in [1, 64, ROOT_PAGE_BYTES] {
        let (root, sizes) = paged_root(&db, budget);
        assert_eq!(root, value, "{budget}");
        assert!(sizes.iter().all(|size| *size <= budget.max(4)), "{budget}: {sizes:?}");
    }
    assert!(is_validation(read_root_page(&db, "g", &[], RootCursor { field: 2, member: 5, offset: 0 }, 64)));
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
    use super::root_store::{edit_members, read_root_page, set_field, stream_root, validate_root, MemberEdit, RootCursor};
    use super::root_store::ROOT_PAGE_BYTES;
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
        assert!(is_validation(read_root_page(&db, "g", &[], RootCursor::default(), ROOT_PAGE_BYTES)), "{name}");
        assert!(is_validation(validate_root(&db, "g")), "{name}");
        // Refused writes are committed, so an unchanged dump shows the store wrote nothing.
        let tx = db.transaction().unwrap();
        for replacement in [&br#"{"theme":"light"}"#[..], br#"{"theme" :"light"}"#] {
            assert!(is_validation(store_root(&tx, replacement)), "{name}");
            let mut source = std::io::Cursor::new(replacement);
            assert!(is_validation(super::root_store::write_stream(&tx, "g", &mut source, replacement.len() as u64)), "{name}");
        }
        if narrow {
            let edit = MemberEdit { set: &[("m1", &br#"{"id":"m1","v":3}"#[..])], delete: &[], order: None };
            assert!(is_validation(edit_members(&tx, "g", "modules", &edit)), "{name}");
            assert!(is_validation(set_field(&tx, "g", "modules", br#"[{"id":"m1","v":3}]"#)), "{name}");
        }
        tx.commit().unwrap();
        assert_eq!(root_rows(&db), before, "{name}");
    }
    // A same-length substitution must fail the byte comparison before the source can be released.
    let mut db = split_store();
    write_root(&mut db, text).unwrap();
    let before = root_rows(&db);
    db.execute_batch(
        "CREATE TRIGGER tamper AFTER INSERT ON root_fields WHEN NEW.field='theme'
         BEGIN UPDATE root_fields SET value=CAST('false' AS BLOB) WHERE rowid=NEW.rowid; END",
    ).unwrap();
    let replacement = br#"{"theme":12345}"#;
    let tx = db.transaction().unwrap();
    let mut source = std::io::Cursor::new(replacement);
    assert!(is_validation(super::root_store::write_stream(&tx, "g", &mut source, replacement.len() as u64)));
    tx.commit().unwrap();
    assert_eq!(root_rows(&db), before);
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
