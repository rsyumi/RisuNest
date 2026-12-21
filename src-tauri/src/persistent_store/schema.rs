use super::{StoreError, StoreResult};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior};

pub(crate) const SCHEMA_VERSION: u32 = 1;
/// The split document layout that `create_v2_schema` writes.
pub(crate) const V2_SCHEMA_VERSION: u32 = 2;

const PLUGIN_GC_REVISION_TABLE_SQL: &str = r#"
CREATE TABLE plugin_gc_revision (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    revision INTEGER NOT NULL CHECK (typeof(revision) = 'integer' AND revision >= 0)
)
"#;

fn plugin_gc_revision_trigger_sql(event: &str) -> String {
    // Purging a retired library only removes roots, so cached plugin roots stay a superset.
    let condition = if event == "DELETE" {
        "\n        WHEN NOT EXISTS (SELECT 1 FROM generations WHERE id = OLD.generation AND state = 'retired')"
    } else {
        ""
    };
    format!("CREATE TRIGGER plugin_gc_revision_{} AFTER {event} ON plugin_storage{condition}
        BEGIN
            SELECT CASE WHEN (SELECT COUNT(*) FROM plugin_gc_revision WHERE singleton = 1) != 1
                THEN RAISE(ABORT, 'plugin GC revision is unavailable') END;
            UPDATE plugin_gc_revision SET revision = revision + 1 WHERE singleton = 1;
        END", event.to_ascii_lowercase())
}

// Every library generation has one state. Activation flips states instead of moving rows,
// and a retired generation keeps its rows until the background purge removes them.
const GENERATION_STATE_TABLE_SQL: &str = r#"
CREATE TABLE generations (
    id TEXT PRIMARY KEY CHECK (length(id) > 0),
    state TEXT NOT NULL CHECK (state IN ('staging', 'active', 'retired'))
)
"#;

const GENERATION_ACTIVE_INDEX_SQL: &str = r#"
CREATE UNIQUE INDEX generations_active ON generations (state) WHERE state = 'active'
"#;

const PLUGIN_CLAIM_ELIGIBILITY_TABLE_SQL: &str = r#"
CREATE TABLE plugin_claim_eligibility (
    import_batch_id TEXT NOT NULL,
    owner TEXT NOT NULL,
    code_hash TEXT NOT NULL,
    process_id TEXT NOT NULL,
    PRIMARY KEY (import_batch_id, owner, code_hash)
)
"#;

const ASSET_GC_MAINTENANCE_STATE_TABLE_SQL: &str = r#"
CREATE TABLE asset_gc_maintenance_state (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    catalog_cursor TEXT CHECK (
        catalog_cursor IS NULL OR length(catalog_cursor) BETWEEN 1 AND 512
    )
)
"#;

const ASSET_ALIAS_REPLACEMENT_CANDIDATE_TABLE_SQL: &str = r#"
CREATE TABLE asset_alias_replacement_candidates (
    generation TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('asset', 'inlay')),
    logical_key TEXT NOT NULL CHECK (
        length(logical_key) > 0 AND instr(logical_key, char(0)) = 0
    ),
    object_hash TEXT NOT NULL CHECK (
        length(object_hash) = 64
        AND object_hash NOT GLOB '*[^0-9a-f]*'
    ),
    byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
    PRIMARY KEY (generation, kind, logical_key, object_hash)
)
"#;

const ASSET_OBJECT_DELETION_TABLE_SQL: &str = r#"
CREATE TABLE asset_object_deletions (
    object_hash TEXT PRIMARY KEY CHECK (
        length(object_hash) = 64
        AND object_hash NOT GLOB '*[^0-9a-f]*'
    ),
    byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
    physical_key TEXT NOT NULL UNIQUE CHECK (length(physical_key) = 80),
    state TEXT NOT NULL CHECK (state IN ('pending', 'unlinked')),
    created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0)
)
"#;

const ASSET_OBJECT_DELETION_INDEX_SQL: &str = r#"
CREATE INDEX asset_object_deletions_state
    ON asset_object_deletions (state, created_at_ms, object_hash)
"#;

/// The document tables as the released layout creates them.
const V1_DOCUMENT_TABLES_SQL: &str = r#"
        CREATE TABLE root (generation TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE bot_presets (
            generation TEXT NOT NULL,
            preset_id TEXT NOT NULL,
            configured_index INTEGER NOT NULL,
            name TEXT NOT NULL,
            image TEXT,
            value TEXT NOT NULL,
            PRIMARY KEY (generation, preset_id)
        );
        CREATE TABLE characters (
            generation TEXT NOT NULL,
            character_id TEXT NOT NULL,
            configured_index INTEGER NOT NULL,
            recent_at INTEGER NOT NULL,
            trashed INTEGER NOT NULL,
            name TEXT NOT NULL,
            image TEXT,
            conversation_count INTEGER NOT NULL,
            type TEXT NOT NULL,
            creator_notes TEXT,
            trash_time INTEGER,
            detail TEXT NOT NULL,
            archived_object TEXT,
            PRIMARY KEY (generation, character_id)
        );
        CREATE TABLE conversations (
            generation TEXT NOT NULL,
            character_id TEXT NOT NULL,
            conversation_id TEXT NOT NULL,
            configured_index INTEGER NOT NULL,
            recent_at INTEGER NOT NULL,
            name TEXT NOT NULL,
            message_count INTEGER NOT NULL,
            detail TEXT NOT NULL,
            PRIMARY KEY (generation, character_id, conversation_id)
        );
"#;

/// Document objects whose definitions both layouts share.
pub(super) const SHARED_DOCUMENT_OBJECTS: &[(&str, &str, &str)] = &[
    ("table", "plugin_storage", r#"
        CREATE TABLE plugin_storage (
            generation TEXT NOT NULL,
            owner TEXT NOT NULL,
            storage_key TEXT NOT NULL,
            byte_size INTEGER NOT NULL,
            ordinal INTEGER NOT NULL,
            value TEXT NOT NULL,
            claimed_from TEXT,
            import_batch_id TEXT,
            assigned_at INTEGER,
            PRIMARY KEY (generation, owner, storage_key)
        )"#),
    ("index", "plugin_storage_owner",
        "CREATE INDEX plugin_storage_owner ON plugin_storage (generation, owner, ordinal, storage_key)"),
    ("index", "bot_presets_configured",
        "CREATE INDEX bot_presets_configured ON bot_presets (generation, configured_index)"),
    ("index", "characters_configured",
        "CREATE INDEX characters_configured ON characters (generation, configured_index)"),
    ("index", "characters_catalog", r#"
        CREATE INDEX characters_catalog
            ON characters (generation, trashed, configured_index, character_id)"#),
    ("index", "characters_recent",
        "CREATE INDEX characters_recent ON characters (generation, recent_at DESC, configured_index)"),
    ("index", "conversations_configured", r#"
        CREATE INDEX conversations_configured
            ON conversations (generation, character_id, configured_index)"#),
    ("index", "conversations_recent", r#"
        CREATE INDEX conversations_recent
            ON conversations (generation, character_id, recent_at DESC, configured_index)"#),
];

// The split layout. The three record tables keep the released column order: renaming the
// body column in place and appending `external_fields` gives the same definitions. Payloads
// are BLOBs for incremental I/O, keys are text compared bytewise, and every table keeps its
// rowid. A stored JSON null is the four bytes `null`, never SQL NULL.
pub(super) const V2_DOCUMENT_OBJECTS: &[(&str, &str, &str)] = &[
    ("table", "library_roots", r#"
        CREATE TABLE library_roots (
            generation TEXT NOT NULL PRIMARY KEY,
            byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
            raw_value BLOB CHECK (
                raw_value IS NULL OR (typeof(raw_value) = 'blob' AND byte_size = length(raw_value))
            )
        )"#),
    ("table", "root_fields", r#"
        CREATE TABLE root_fields (
            generation TEXT NOT NULL,
            field TEXT NOT NULL CHECK (typeof(field) = 'text'),
            position INTEGER NOT NULL CHECK (typeof(position) = 'integer' AND position >= 0),
            kind INTEGER NOT NULL CHECK (kind IN (0, 1, 2)),
            byte_size INTEGER NOT NULL CHECK (byte_size = length(value)),
            value BLOB NOT NULL CHECK (typeof(value) = 'blob'),
            PRIMARY KEY (generation, field)
        )"#),
    ("index", "root_fields_position",
        "CREATE UNIQUE INDEX root_fields_position ON root_fields (generation, position)"),
    ("table", "root_members", r#"
        CREATE TABLE root_members (
            generation TEXT NOT NULL,
            field TEXT NOT NULL CHECK (typeof(field) = 'text'),
            member TEXT NOT NULL CHECK (typeof(member) = 'text'),
            byte_size INTEGER NOT NULL CHECK (byte_size = length(value)),
            value BLOB NOT NULL CHECK (typeof(value) = 'blob'),
            PRIMARY KEY (generation, field, member)
        )"#),
    ("table", "root_changes", r#"
        CREATE TABLE root_changes (
            generation TEXT NOT NULL,
            selector TEXT NOT NULL CHECK (typeof(selector) = 'text'),
            revision INTEGER NOT NULL CHECK (revision >= 0),
            PRIMARY KEY (generation, selector)
        )"#),
    ("index", "root_changes_revision",
        "CREATE INDEX root_changes_revision ON root_changes (generation, revision, selector)"),
    ("table", "bot_presets", r#"
        CREATE TABLE bot_presets (
            generation TEXT NOT NULL,
            preset_id TEXT NOT NULL,
            configured_index INTEGER NOT NULL,
            name TEXT NOT NULL,
            image TEXT,
            compact_value TEXT NOT NULL,
            external_fields TEXT NOT NULL DEFAULT '[]',
            PRIMARY KEY (generation, preset_id)
        )"#),
    ("table", "characters", r#"
        CREATE TABLE characters (
            generation TEXT NOT NULL,
            character_id TEXT NOT NULL,
            configured_index INTEGER NOT NULL,
            recent_at INTEGER NOT NULL,
            trashed INTEGER NOT NULL,
            name TEXT NOT NULL,
            image TEXT,
            conversation_count INTEGER NOT NULL,
            type TEXT NOT NULL,
            creator_notes TEXT,
            trash_time INTEGER,
            compact_detail TEXT NOT NULL,
            archived_object TEXT,
            external_fields TEXT NOT NULL DEFAULT '[]',
            PRIMARY KEY (generation, character_id)
        )"#),
    ("table", "conversations", r#"
        CREATE TABLE conversations (
            generation TEXT NOT NULL,
            character_id TEXT NOT NULL,
            conversation_id TEXT NOT NULL,
            configured_index INTEGER NOT NULL,
            recent_at INTEGER NOT NULL,
            name TEXT NOT NULL,
            message_count INTEGER NOT NULL,
            compact_detail TEXT NOT NULL,
            external_fields TEXT NOT NULL DEFAULT '[]',
            PRIMARY KEY (generation, character_id, conversation_id)
        )"#),
    ("table", "record_fields", r#"
        CREATE TABLE record_fields (
            generation TEXT NOT NULL,
            field_id INTEGER NOT NULL CHECK (typeof(field_id) = 'integer' AND field_id > 0),
            family TEXT NOT NULL CHECK (family IN ('character', 'conversation', 'preset')),
            key1 TEXT NOT NULL CHECK (typeof(key1) = 'text'),
            key2 TEXT NOT NULL CHECK (typeof(key2) = 'text' AND (family = 'conversation' OR key2 = '')),
            field TEXT NOT NULL CHECK (typeof(field) = 'text'),
            kind INTEGER NOT NULL CHECK (kind IN (0, 1)),
            byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
            payload BLOB,
            entry_count INTEGER,
            next_position INTEGER,
            CHECK (
                (kind = 0 AND typeof(payload) = 'blob' AND byte_size = length(payload)
                    AND entry_count IS NULL AND next_position IS NULL)
                OR (kind = 1 AND payload IS NULL AND byte_size >= 2
                    AND typeof(entry_count) = 'integer' AND entry_count >= 0
                    AND typeof(next_position) = 'integer' AND next_position >= entry_count)
            ),
            PRIMARY KEY (generation, field_id)
        )"#),
    ("index", "record_fields_owner",
        "CREATE UNIQUE INDEX record_fields_owner ON record_fields (generation, family, key1, key2, field)"),
    ("table", "record_entries", r#"
        CREATE TABLE record_entries (
            generation TEXT NOT NULL,
            field_id INTEGER NOT NULL,
            entry_key TEXT NOT NULL CHECK (typeof(entry_key) = 'text'),
            position INTEGER NOT NULL CHECK (typeof(position) = 'integer' AND position >= 0),
            byte_size INTEGER NOT NULL CHECK (byte_size = length(value)),
            value BLOB NOT NULL CHECK (typeof(value) = 'blob'),
            PRIMARY KEY (generation, field_id, entry_key)
        )"#),
    ("table", "record_entry_pages", r#"
        CREATE TABLE record_entry_pages (
            generation TEXT NOT NULL,
            field_id INTEGER NOT NULL,
            first_key TEXT NOT NULL CHECK (typeof(first_key) = 'text'),
            entry_count INTEGER NOT NULL CHECK (entry_count > 0),
            byte_length INTEGER NOT NULL CHECK (byte_length > 0),
            parts BLOB NOT NULL CHECK (
                typeof(parts) = 'blob' AND length(parts) > 0 AND length(parts) % 40 = 0
            ),
            PRIMARY KEY (generation, field_id, first_key)
        )"#),
];

pub(super) fn require_empty(connection: &Connection) -> StoreResult<()> {
    if connection.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master)", [], |row| row.get::<_, bool>(0))? {
        return Err(StoreError::SchemaMismatch { message: "nonempty unversioned persistent store".into() });
    }
    Ok(())
}

pub(super) fn initialize(connection: &mut Connection) -> StoreResult<()> {
    connection.execute_batch(
        "
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA busy_timeout = 5000;
        PRAGMA cache_size = -16000;
        PRAGMA temp_store = MEMORY;
        PRAGMA journal_size_limit = 67108864;
        PRAGMA foreign_keys = OFF;
        ",
    )?;

    let version: u32 = connection.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    match version {
        0 => create_v2_schema(connection),
        SCHEMA_VERSION => validate_schema(connection),
        V2_SCHEMA_VERSION => validate_v2_schema(connection),
        _ => Err(StoreError::SchemaMismatch {
            message: format!("unsupported persistent schema version {version}"),
        }),
    }
}

/// Creates an empty library in the released layout, at `SCHEMA_VERSION`.
#[cfg(test)]
pub(super) fn create_schema(connection: &mut Connection) -> StoreResult<()> {
    create_layout(connection, false)
}

/// Creates an empty library in the split document layout, at `V2_SCHEMA_VERSION`.
pub(super) fn create_v2_schema(connection: &mut Connection) -> StoreResult<()> {
    create_layout(connection, true)
}

fn create_layout(connection: &mut Connection, split: bool) -> StoreResult<()> {
    let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    require_empty(&transaction)?;
    transaction.execute_batch(
        "
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE app_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE snapshot_leases (
            lease TEXT PRIMARY KEY,
            generation TEXT NOT NULL,
            revision INTEGER NOT NULL,
            created_at INTEGER NOT NULL
        );
        CREATE INDEX snapshot_leases_generation ON snapshot_leases (generation);
        CREATE TABLE messages (
            generation TEXT NOT NULL,
            character_id TEXT NOT NULL,
            conversation_id TEXT NOT NULL,
            message_index INTEGER NOT NULL,
            message_id TEXT,
            value TEXT NOT NULL,
            canonical_hash TEXT NOT NULL DEFAULT '',
            canonical_size INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (generation, character_id, conversation_id, message_index)
        );
        CREATE INDEX messages_by_id
            ON messages (generation, character_id, conversation_id, message_id);
        CREATE TABLE asset_aliases (
            generation TEXT NOT NULL,
            logical_key TEXT NOT NULL,
            object_hash TEXT CHECK (
                object_hash IS NULL OR (
                    length(object_hash) = 64
                    AND object_hash NOT GLOB '*[^0-9a-f]*'
                )
            ),
            kind TEXT NOT NULL CHECK (kind IN ('asset', 'inlay')),
            size INTEGER NOT NULL CHECK (size >= 0),
            mime TEXT NOT NULL,
            name TEXT NOT NULL,
            ext TEXT NOT NULL,
            inlay_type TEXT CHECK (
                inlay_type IS NULL OR inlay_type IN ('image', 'video', 'audio', 'signature')
            ),
            width INTEGER CHECK (width IS NULL OR width >= 0),
            height INTEGER CHECK (height IS NULL OR height >= 0),
            metadata TEXT NOT NULL DEFAULT '{}',
            CHECK (
                (kind = 'asset' AND inlay_type IS NULL AND width IS NULL AND height IS NULL)
                OR (kind = 'inlay' AND inlay_type IS NOT NULL)
            ),
            PRIMARY KEY (generation, kind, logical_key)
        );
        CREATE INDEX asset_aliases_generation ON asset_aliases (generation);
        CREATE TABLE asset_owner_heads (
            generation TEXT NOT NULL,
            owner_kind TEXT NOT NULL CHECK (owner_kind IN (
                'character-additional-assets',
                'root-module-assets',
                'persona-embedded-module-assets'
            )),
            owner_locator TEXT NOT NULL,
            present INTEGER NOT NULL CHECK (present IN (0, 1)),
            manifest_hash TEXT CHECK (
                manifest_hash IS NULL OR (
                    length(manifest_hash) = 64
                    AND manifest_hash NOT GLOB '*[^0-9a-f]*'
                )
            ),
            entry_count INTEGER NOT NULL CHECK (entry_count >= 0),
            CHECK (
                (present = 0 AND manifest_hash IS NULL AND entry_count = 0)
                OR (present = 1 AND manifest_hash IS NOT NULL)
            ),
            PRIMARY KEY (generation, owner_kind, owner_locator)
        );
        CREATE INDEX asset_owner_heads_generation ON asset_owner_heads (generation);
        CREATE TABLE snapshot_restore_stages (stage_id TEXT PRIMARY KEY,request_id TEXT NOT NULL UNIQUE,snapshot_id TEXT NOT NULL,authority TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('staged','committed')),revision INTEGER);
        CREATE TABLE snapshot_original_meta (singleton INTEGER PRIMARY KEY CHECK(singleton=1),revision INTEGER NOT NULL CHECK(revision>=0),generation TEXT NOT NULL);
        CREATE TABLE snapshot_original_units (key TEXT PRIMARY KEY,value TEXT NOT NULL);
        CREATE TABLE replacement_source_units (generation TEXT NOT NULL,layer INTEGER NOT NULL CHECK(layer IN (0,1)),key TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(generation,layer,key));
        CREATE TABLE snapshot_restore_payloads (stage_id TEXT NOT NULL REFERENCES snapshot_restore_stages(stage_id) ON DELETE CASCADE,hash TEXT NOT NULL,byte_size INTEGER NOT NULL CHECK(byte_size>=0),owner INTEGER NOT NULL CHECK(owner IN (0,1)),cached INTEGER NOT NULL CHECK(cached IN (0,1)),PRIMARY KEY(stage_id,hash));
        CREATE TABLE snapshot_restore_body_jobs (stage_id TEXT PRIMARY KEY REFERENCES snapshot_restore_stages(stage_id) ON DELETE CASCADE,protection_job_id TEXT NOT NULL,complete INTEGER NOT NULL CHECK(complete IN (0,1)));
        CREATE TABLE asset_objects (
            object_hash TEXT PRIMARY KEY CHECK (
                length(object_hash) = 64
                AND object_hash NOT GLOB '*[^0-9a-f]*'
            ),
            byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
            created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0)
        );
        CREATE INDEX asset_objects_created
            ON asset_objects (created_at_ms, object_hash);
        ",
    )?;
    if split {
        for (_, _, sql) in V2_DOCUMENT_OBJECTS {
            transaction.execute_batch(sql)?;
        }
    } else {
        transaction.execute_batch(V1_DOCUMENT_TABLES_SQL)?;
    }
    for (_, _, sql) in SHARED_DOCUMENT_OBJECTS {
        transaction.execute_batch(sql)?;
    }
    transaction.execute_batch(ASSET_OBJECT_DELETION_TABLE_SQL)?;
    transaction.execute_batch(ASSET_OBJECT_DELETION_INDEX_SQL)?;
    transaction.execute_batch(ASSET_ALIAS_REPLACEMENT_CANDIDATE_TABLE_SQL)?;
    transaction.execute_batch(ASSET_GC_MAINTENANCE_STATE_TABLE_SQL)?;
    transaction.execute_batch(GENERATION_STATE_TABLE_SQL)?;
    transaction.execute_batch(GENERATION_ACTIVE_INDEX_SQL)?;
    transaction.execute_batch(PLUGIN_GC_REVISION_TABLE_SQL)?;
    transaction.execute("INSERT INTO plugin_gc_revision (singleton, revision) VALUES (1, 0)", [])?;
    for event in ["INSERT", "UPDATE", "DELETE"] {
        transaction.execute_batch(&plugin_gc_revision_trigger_sql(event))?;
    }
    transaction.execute(
        "INSERT INTO asset_gc_maintenance_state (singleton, catalog_cursor) VALUES (1, NULL)",
        [],
    )?;
    super::server_sync_journal::create_schema(&transaction)?;
    if split {
        super::content_change_index::create_v2_schema(&transaction)?;
    } else {
        super::content_change_index::create_schema(&transaction)?;
    }
    super::sync_selection::create_schema(&transaction)?;
    super::external_storage_state::create_schema(&transaction)?;
    transaction.execute_batch(super::lww::UNIT_SCHEMA)?;
    transaction.execute_batch(super::lww::BINDING_STAGE_SCHEMA)?;
    transaction.execute_batch(super::message_pages::SCHEMA)?;
    transaction.execute_batch(PLUGIN_CLAIM_ELIGIBILITY_TABLE_SQL)?;
    if split {
        validate_v2_schema(&transaction)?;
        transaction.pragma_update(None, "user_version", V2_SCHEMA_VERSION)?;
    } else {
        validate_schema(&transaction)?;
        transaction.pragma_update(None, "user_version", SCHEMA_VERSION)?;
    }
    transaction.commit()?;
    Ok(())
}

pub(super) fn validate_schema(connection: &Connection) -> StoreResult<()> {
    validate_common_schema(connection)?;
    super::content_change_index::validate_schema(connection)
}

/// Checks a library in the split document layout. Definitions are compared after the
/// production whitespace normalization, so an upgraded library and a fresh one pass alike.
pub(super) fn validate_v2_schema(connection: &Connection) -> StoreResult<()> {
    validate_common_schema(connection)?;
    for (kind, name, sql) in V2_DOCUMENT_OBJECTS.iter().chain(SHARED_DOCUMENT_OBJECTS) {
        validate_object_sql(connection, kind, name, sql, "library document schema is incompatible")?;
    }
    let released_root: bool = connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name = 'root')",
        [],
        |row| row.get(0),
    )?;
    if released_root {
        return Err(StoreError::SchemaMismatch {
            message: "library document schema is incompatible".to_owned(),
        });
    }
    super::content_change_index::validate_v2_schema(connection)
}

fn validate_common_schema(connection: &Connection) -> StoreResult<()> {
    validate_object_sql(connection, "table", "plugin_gc_revision", PLUGIN_GC_REVISION_TABLE_SQL,
        "plugin GC revision table definition is invalid")?;
    for event in ["INSERT", "UPDATE", "DELETE"] {
        validate_object_sql(connection, "trigger", &format!("plugin_gc_revision_{}", event.to_ascii_lowercase()),
            &plugin_gc_revision_trigger_sql(event), "plugin GC revision trigger definition is invalid")?;
    }
    let rows: i64 = connection.query_row("SELECT COUNT(*) FROM plugin_gc_revision WHERE singleton = 1 AND typeof(revision) = 'integer' AND revision >= 0", [], |row| row.get(0))?;
    if rows != 1 {
        return Err(StoreError::Validation { message: "plugin GC revision row is invalid".to_owned() });
    }
    super::lww::validate_schema(connection)?;
    validate_object_sql(connection, "table", "generations", GENERATION_STATE_TABLE_SQL,
        "generation state table definition is invalid")?;
    validate_object_sql(connection, "index", "generations_active", GENERATION_ACTIVE_INDEX_SQL,
        "generation state index definition is invalid")?;
    validate_object_sql(connection, "table", "plugin_claim_eligibility",
        PLUGIN_CLAIM_ELIGIBILITY_TABLE_SQL, "plugin claim eligibility table definition is invalid")?;
    super::server_sync_journal::validate_schema(connection)?;
    super::external_storage_state::validate_schema(connection)?;
    validate_object_sql(
        connection,
        "table",
        "asset_object_deletions",
        ASSET_OBJECT_DELETION_TABLE_SQL,
        "asset object deletion tombstone table definition is invalid",
    )?;
    validate_object_sql(
        connection,
        "index",
        "asset_object_deletions_state",
        ASSET_OBJECT_DELETION_INDEX_SQL,
        "asset object deletion tombstone index definition is invalid",
    )?;
    validate_object_sql(
        connection,
        "table",
        "asset_alias_replacement_candidates",
        ASSET_ALIAS_REPLACEMENT_CANDIDATE_TABLE_SQL,
        "asset alias replacement provenance table definition is invalid",
    )?;
    validate_object_sql(
        connection,
        "table",
        "asset_gc_maintenance_state",
        ASSET_GC_MAINTENANCE_STATE_TABLE_SQL,
        "asset GC maintenance state table definition is invalid",
    )?;
    let rows: i64 = connection.query_row(
        "SELECT COUNT(*) FROM asset_gc_maintenance_state WHERE singleton = 1",
        [],
        |row| row.get(0),
    )?;
    let total_rows: i64 = connection.query_row(
        "SELECT COUNT(*) FROM asset_gc_maintenance_state",
        [],
        |row| row.get(0),
    )?;
    if rows != 1 || total_rows != 1 {
        return Err(StoreError::Validation {
            message: "asset GC maintenance state row is invalid".to_owned(),
        });
    }
    Ok(())
}

fn validate_object_sql(
    connection: &Connection,
    kind: &str,
    name: &str,
    expected: &str,
    message: &str,
) -> StoreResult<()> {
    let object_sql: Option<String> = connection
        .query_row(
            "SELECT sql FROM sqlite_master WHERE type = ?1 AND name = ?2",
            [kind, name],
            |row| row.get(0),
        )
        .optional()?;
    if object_sql.as_deref().map(normalize_schema_sql) != Some(normalize_schema_sql(expected)) {
        return Err(StoreError::SchemaMismatch {
            message: message.to_owned(),
        });
    }
    Ok(())
}

pub(super) fn normalize_schema_sql(value: &str) -> String {
    value
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .trim_end_matches(';')
        .to_owned()
}
