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
