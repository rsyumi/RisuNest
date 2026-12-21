use super::{
    active_generation, archive, asset_object_catalog, current_revision, schema,
    snapshot,
    AnchorOccurrence, AssetAlias, AssetAliasListQuery, AssetOwnerHead, AssetOwnerLocator,
    CharacterQuery, CheckpointMode, ConversationMutation,
    ConversationPage, ConversationQuery, ConversationWindowQuery, PersistentStore,
    PluginStorageMutation, QueryOrder,
    StoreError, Versioned, WorkingSetCommit, ASSET_GC_PRODUCT_MINIMUM_GRACE_MS,
    ASSET_GC_PRODUCT_PAGE_LIMIT, GENERATION_BYTE_COLUMNS, GENERATION_STORAGE,
    JAVASCRIPT_MAX_SAFE_INTEGER,
};
#[cfg(feature = "native-official-publication")]
use super::hash_exact_file;
use rusqlite::{params, Connection, TransactionBehavior};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering as AtomicOrdering},
        Arc,
    },
    thread,
    time::Duration,
};

fn fixture() -> Value {
    serde_json::from_str(include_str!("../../fixtures/persistent-fixture.json"))
        .expect("parse persistent store fixture")
}

fn staged_root(database: &Value) -> Value {
    let mut root = database.clone();
    let root = root.as_object_mut().expect("fixture database object");
    root.remove("characters");
    root.remove("botPresets");
    Value::Object(root.clone())
}

fn root(database: &Value) -> Value {
    let mut root = staged_root(database);
    let root = root.as_object_mut().expect("fixture staged root object");
    root.remove("pluginCustomStorage");
    Value::Object(root.clone())
}

fn open_fixture() -> (tempfile::TempDir, PersistentStore, Value) {
    let directory = tempfile::tempdir().expect("create temporary directory");
    let mut store = PersistentStore::open(directory.path()).expect("open persistent store");
    let database = fixture();
    let staging = store.replace_begin().expect("begin staged replacement");
    let root = staged_root(&database);
    let characters = database["characters"]
        .as_array()
        .expect("fixture characters");
    store
        .replace_put_root(&staging.staging_id, &root)
        .expect("stage fixture root");
    store
        .replace_put_presets(
            &staging.staging_id,
            database["botPresets"].as_array().expect("fixture presets"),
        )
        .expect("stage fixture presets");
    store
        .replace_add_characters(&staging.staging_id, characters)
        .expect("stage fixture characters");
    assert_eq!(
        store
            .replace_commit(&staging.staging_id, Some(0))
            .expect("commit fixture")
            .revision,
        1
    );
    (directory, store, database)
}

// Compare closed files after restart and generation purge. SQLite reuses free
// pages without shrinking the file, so measure both live pages and row counts.
pub(crate) fn ten_run_growth(
    root: &Path,
    scenario: &str,
    receipts: &[&str],
    mut run: impl FnMut(PersistentStore, usize),
) {
    use std::collections::BTreeMap;

    fn folder(path: &Path, databases: &[PathBuf], totals: &mut [u64; 3]) {
        for entry in fs::read_dir(path).unwrap() {
            let entry = entry.unwrap();
            let kind = entry.file_type().unwrap();
            if kind.is_dir() {
                totals[0] += 1;
                folder(&entry.path(), databases, totals);
            } else if !databases.contains(&entry.path().canonicalize().unwrap()) {
                totals[1] += 1;
                totals[2] += entry.metadata().unwrap().len();
            }
        }
    }

    let mut first: Option<(BTreeMap<String, i64>, [u64; 3])> = None;
    for iteration in 1..=10 {
        run(PersistentStore::open(root).unwrap(), iteration);
        let mut store = PersistentStore::open(root).unwrap();
        while store.purge_retired_batch(256).unwrap() {}
        if iteration != 1 && iteration != 10 { continue; }
        let mut databases = Vec::new();
        let mut counts = BTreeMap::new();
        let mut used = Vec::new();
        for (name, db) in [("library", &store.connection), ("device", store.device_store().unwrap().connection())] {
            databases.push(Path::new(db.path().unwrap()).canonicalize().unwrap());
            let bytes: i64 = db.query_row(
                "SELECT (page_count - freelist_count) * page_size FROM pragma_page_count, pragma_freelist_count, pragma_page_size",
                [], |row| row.get(0),
            ).unwrap();
            used.push(bytes);
            let mut tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").unwrap();
            for table in tables.query_map([], |r| r.get::<_,String>(0)).unwrap() {
                let table = table.unwrap();
                let rows: i64 = db.query_row(&format!("SELECT count(*) FROM \"{table}\""), [], |r| r.get(0)).unwrap();
                counts.insert(format!("{name}.{table}"), rows);
            }
        }
        drop(store);
        let sizes: Vec<_> = databases.iter().map(|path| fs::metadata(path).unwrap().len()).collect();
        let mut totals = [0; 3];
        folder(root, &databases, &mut totals);
        eprintln!("{scenario} {iteration}: library/device bytes={sizes:?} used={used:?}, other dirs/files/bytes={totals:?}");
        if let Some((before, prior)) = first.take() {
            let mut increases = BTreeMap::new();
            for (table, count) in counts {
                let delta = count - before.get(&table).copied().unwrap_or(0);
                if delta > 0 { increases.insert(table, delta); }
            }
            eprintln!("{scenario} row increases: {increases:?}");
            for table in receipts {
                assert_eq!(increases.remove(*table), Some(9), "{scenario} {table}");
            }
            assert!(increases.is_empty(), "{scenario} unexpected growth: {increases:?}");
            assert_eq!(totals, prior, "{scenario} folder growth");
        } else {
            first = Some((counts, totals));
        }
    }
}

fn empty_working_set_commit(expected_revision: i64) -> WorkingSetCommit {
    WorkingSetCommit {
        expected_revision,
        root_mutations: None,
        root: None,
        replace_presets: None,
        character: None,
        character_details: None,
        replace_character: None,
        add_character: None,
        conversations: None,
        delete_character_ids: None,
        plugin_storage: None,
        asset_owner_heads: None,
    ..Default::default()
    }
}

fn table_columns(
    connection: &rusqlite::Connection,
    table: &str,
) -> Vec<(String, String, bool, Option<String>, i64)> {
    let mut statement = connection
        .prepare(&format!("PRAGMA table_info('{table}')"))
        .expect("prepare table column query");
    statement
        .query_map([], |row| {
            Ok((
                row.get(1)?,
                row.get(2)?,
                row.get::<_, i64>(3)? != 0,
                row.get(4)?,
                row.get(5)?,
            ))
        })
        .expect("query table columns")
        .collect::<Result<Vec<_>, _>>()
        .expect("collect table columns")
}

/// Plants a record body in the active generation the way the store writes one, so a test can
/// give a stored record a shape no commit produces.
fn put_record_body(store: &mut PersistentStore, owner: super::record_fields::RecordOwner<'_>, body: &str) {
    let generation = active_generation(&store.connection).expect("read active generation");
    let transaction = store.connection.transaction().expect("begin record write");
    let record = super::commit::write_record_text(&transaction, &generation, owner, body.as_bytes()).expect("write record body");
    let (table, column) = owner.family.parent();
    let key = match owner.family {
        super::record_fields::RecordFamily::Conversation => "character_id = ?4 AND conversation_id = ?5",
        super::record_fields::RecordFamily::Character => "character_id = ?4 AND ?5 = ''",
        super::record_fields::RecordFamily::Preset => "preset_id = ?4 AND ?5 = ''",
    };
    let updated = transaction
        .execute(
            &format!("UPDATE {table} SET {column} = ?2, external_fields = ?3 WHERE generation = ?1 AND {key}"),
            params![generation, record.compact, record.external_fields, owner.key1, owner.key2],
        )
        .expect("update record parent");
    assert_eq!(updated, 1, "the record's parent row exists");
    transaction.commit().expect("commit record write");
}

/// Edits a stored record body of the active generation in place, below the commit checks.
pub(in crate::persistent_store) fn edit_record_body(
    store: &mut PersistentStore,
    owner: super::record_fields::RecordOwner<'_>,
    edit: impl FnOnce(&mut serde_json::Map<String, Value>),
) {
    let generation = active_generation(&store.connection).expect("read active generation");
    let text = super::query::record_text(&store.connection, &generation, owner)
        .expect("read record body")
        .expect("the record exists");
    let mut body: Value = serde_json::from_str(&text).expect("parse record body");
    edit(body.as_object_mut().expect("record body object"));
    put_record_body(store, owner, &serde_json::to_string(&body).expect("encode record body"));
}

/// Runs a root write on the active generation, below the commit checks.
pub(in crate::persistent_store) fn edit_root(
    store: &mut PersistentStore,
    edit: impl FnOnce(&rusqlite::Transaction<'_>, &str),
) {
    let generation = active_generation(&store.connection).expect("read active generation");
    let transaction = store.connection.transaction().expect("begin root write");
    edit(&transaction, &generation);
    transaction.commit().expect("commit root write");
}

/// Zeroes the overflow pages of the named tables on disk, so a later read of a large value
/// stored in them fails while the rest of each row stays readable. Returns the page count.
pub(in crate::persistent_store) fn zero_overflow_pages(store: &PersistentStore, tables: &[&str]) -> usize {
    use std::io::{Seek, Write};
    let busy: i64 = store.connection.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get(0)).unwrap();
    assert_eq!(busy, 0);
    let page_size: i64 = store.connection.query_row("PRAGMA page_size", [], |row| row.get(0)).unwrap();
    let path: String = store.connection
        .query_row("SELECT file FROM pragma_database_list WHERE name = 'main'", [], |row| row.get(0)).unwrap();
    let pages: Vec<i64> = store.connection
        .prepare(
            "SELECT pageno FROM dbstat('main')
             WHERE name IN (SELECT value FROM json_each(?1)) AND pagetype = 'overflow'",
        ).unwrap()
        .query_map([serde_json::to_string(tables).unwrap()], |row| row.get(0)).unwrap()
        .collect::<Result<_, _>>().unwrap();
    let mut file = fs::OpenOptions::new().write(true).open(path).unwrap();
    for page in &pages {
        file.seek(std::io::SeekFrom::Start(((page - 1) * page_size) as u64)).unwrap();
        file.write_all(&vec![0; page_size as usize]).unwrap();
    }
    drop(file);
    store.connection.release_memory().expect("release page cache");
    pages.len()
}

/// Plants one root field in the active generation, so a test can give the stored root a shape
/// no commit produces.
pub(in crate::persistent_store) fn put_root_field(store: &mut PersistentStore, field: &str, value: &Value) {
    edit_root(store, |transaction, generation| {
        super::root_store::set_field(transaction, generation, field, &serde_json::to_vec(value).expect("encode root field"))
            .expect("write root field");
    });
}

fn stage_root(store: &mut PersistentStore, username: &str) -> String {
    let staging = store.replace_begin().expect("begin staged replacement");
    store
        .replace_put_root(&staging.staging_id, &json!({ "username": username }))
        .expect("stage replacement root");
    staging.staging_id
}

#[path = "tests/activation_golden_tests.rs"]
mod activation_golden_tests;
#[path = "tests/message_staging_tests.rs"]
mod message_staging_tests;
#[path = "tests/archive_tests.rs"]
mod archive_tests;
#[path = "tests/archive_residency_tests.rs"]
mod archive_residency_tests;
#[path = "tests/archive_receive_tests.rs"]
mod archive_receive_tests;
#[path = "tests/asset_alias_tests.rs"]
mod asset_alias_tests;
#[path = "tests/asset_catalog_gc_tests.rs"]
pub(crate) mod asset_catalog_gc_tests;
#[path = "tests/content_change_vocabulary_tests.rs"]
mod content_change_vocabulary_tests;
#[path = "tests/data_health_tests.rs"]
pub(crate) mod data_health_tests;
#[path = "tests/display_name_tests.rs"]
mod display_name_tests;
#[path = "tests/external_content_gc_tests.rs"]
mod external_content_gc_tests;
#[path = "tests/external_storage_tests.rs"]
mod external_storage_tests;
#[path = "tests/generation_state_tests.rs"]
mod generation_state_tests;
#[path = "tests/plugin_owner_tests.rs"]
mod plugin_owner_tests;
#[path = "tests/replacement_tests.rs"]
mod replacement_tests;
#[path = "tests/residency_status_tests.rs"]
mod residency_status_tests;
#[path = "tests/schema_tests.rs"]
mod schema_tests;
#[path = "tests/snapshot_lease_tests.rs"]
mod snapshot_lease_tests;
#[path = "tests/storage_stats_tests.rs"]
mod storage_stats_tests;
#[path = "tests/stored_conversation_read_tests.rs"]
mod stored_conversation_read_tests;
#[path = "tests/vault_boundary_tests.rs"]
mod vault_boundary_tests;
#[path = "tests/working_set_tests.rs"]
mod working_set_tests;
#[path = "tests/write_ahead_log_tests.rs"]
mod write_ahead_log_tests;

fn reconstruct_snapshot(store: &PersistentStore, id: &str) -> (tempfile::TempDir, Connection) {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("reconstructed.db");
    fs::write(&path, []).unwrap();
    super::snapshot_archive::Archive::open(&store.snapshots_dir)
        .unwrap()
        .restore(id, &path)
        .unwrap();
    let connection = Connection::open(path).unwrap();
    (directory, connection)
}
