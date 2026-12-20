//! Per-device state that belongs to this installation. A library snapshot
//! restore replaces `persistent.sqlite` as a whole file, so anything that must
//! survive that replacement lives here instead.
use super::{StoreError, StoreResult};
use crate::server_sync::residency::AssetPolicy;
use risunest_sync_wire::Sequence;
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde_json::Value;
use std::{
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

pub(crate) const DEVICE_SCHEMA_VERSION: u32 = 1;
pub(crate) const DEVICE_DATABASE_FILE: &str = "device.sqlite";

pub(crate) mod claim_sessions;
pub(crate) mod hypa;
pub(crate) mod plugin_permissions;
pub(crate) mod plugin_gc;
pub(crate) mod plugin_values;
pub(crate) mod sections;

/// The complete set of settings this device file holds. A key outside it is a
/// caller mistake, so both directions reject it rather than storing a row no
/// reader will ever ask for.
pub(crate) const DEVICE_SETTING_KEYS: [&str; 23] = [
    "accountst",
    "ignoreRisuAuth",
    "dosync",
    "hub",
    "risunest_tos_v1",
    "risu_service_tos_v1",
    "risu_lastsaved",
    "nightlyWarned",
    "mcpStdioApprovals",
    "risuNestDeviceSettings",
    "risuNestAppLock",
    "risuNestStartupExclusions",
    "risuNestPluginSyncSettings",
    "risuNestDefaultPluginsAttempted",
    "risuNestUpdateSettings",
    "risuNestServerSyncRestoreHold",
    "risuNestDisplayRecovery",
    "official-account.association.v1",
    "official-account.asset-ledger.v1",
    "official-account.pending-assets.v1",
    "official-account.asset-continuation.v1",
    "sync-conflict-backups.index.v1",
    "native-file-restore-receipts.v1",
];

/// The largest batch a single settings read may ask for.
pub(crate) const MAX_SETTING_READ_KEYS: usize = DEVICE_SETTING_KEYS.len();

const SCHEMA: &str = r#"
CREATE TABLE device_meta(
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  writer_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  revision INTEGER NOT NULL CHECK(revision>=0)
);

CREATE TABLE device_sections(
  section TEXT PRIMARY KEY CHECK(section IN ('hypa','local-plugins')),
  max_write_clock TEXT NOT NULL DEFAULT '0',
  gc_floor TEXT NOT NULL DEFAULT '0',
  participating INTEGER NOT NULL CHECK(participating IN (0,1)),
  participation_generation TEXT NOT NULL
);

CREATE TABLE device_settings(
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE plugin_permissions(
  code_hash TEXT NOT NULL,
  permission TEXT NOT NULL,
  granted INTEGER NOT NULL CHECK(granted IN (0,1)),
  PRIMARY KEY (code_hash, permission)
);

CREATE TABLE plugin_permission_grants(
  plugin_name TEXT NOT NULL,
  permission TEXT NOT NULL,
  last_grant_at INTEGER NOT NULL,
  PRIMARY KEY (plugin_name, permission)
);

CREATE TABLE plugin_device_storage(
  owner TEXT NOT NULL,
  space TEXT NOT NULL CHECK(space IN ('string','json')),
  key TEXT NOT NULL,
  value TEXT,
  byte_size INTEGER NOT NULL CHECK(byte_size>=0),
  tombstone INTEGER NOT NULL CHECK(tombstone IN (0,1)),
  write_clock TEXT NOT NULL,
  writer_id TEXT NOT NULL,
  published_clock TEXT,
  first_published_generation TEXT,
  first_published_at_ms INTEGER,
  PRIMARY KEY (owner, space, key),
  CHECK((first_published_generation IS NULL)=(first_published_at_ms IS NULL))
);
CREATE INDEX plugin_device_storage_clock ON plugin_device_storage(write_clock);
CREATE INDEX plugin_device_storage_pending ON plugin_device_storage(owner,space,key) WHERE published_clock IS NULL OR published_clock<>write_clock;

CREATE TABLE plugin_gc_state(
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  instance_id TEXT NOT NULL CHECK(length(instance_id)>0),
  revision INTEGER NOT NULL CHECK(typeof(revision)='integer' AND revision>=0)
);

CREATE TABLE hypa_embeddings(
  cache_key TEXT PRIMARY KEY,
  producer TEXT NOT NULL,
  model TEXT NOT NULL,
  endpoint TEXT,
  preprocess_version INTEGER NOT NULL,
  dimensions INTEGER NOT NULL CHECK(dimensions>0),
  vector BLOB,
  metadata TEXT,
  tombstone INTEGER NOT NULL CHECK(tombstone IN (0,1)),
  write_clock TEXT NOT NULL,
  writer_id TEXT NOT NULL,
  published_clock TEXT,
  first_published_generation TEXT,
  first_published_at_ms INTEGER,
  CHECK((first_published_generation IS NULL)=(first_published_at_ms IS NULL))
);
CREATE INDEX hypa_embeddings_clock ON hypa_embeddings(write_clock);
CREATE INDEX hypa_embeddings_pending ON hypa_embeddings(cache_key) WHERE published_clock IS NULL OR published_clock<>write_clock;

CREATE TABLE device_changes(
  section TEXT NOT NULL,
  key1 TEXT NOT NULL,
  key2 TEXT NOT NULL,
  key3 TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision>=0),
  PRIMARY KEY (section, key1, key2, key3)
);
CREATE INDEX device_changes_revision ON device_changes(section, revision);

CREATE TABLE device_change_context(
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  revision INTEGER NOT NULL CHECK(revision>=0)
);

CREATE TABLE device_change_consumers(
  id TEXT NOT NULL,
  section TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision>=0),
  rebuild_required INTEGER NOT NULL CHECK(rebuild_required IN (0,1)),
  PRIMARY KEY (id, section)
);

CREATE TABLE plugin_claim_sessions(
  session_id TEXT PRIMARY KEY,
  import_batch_id TEXT NOT NULL,
  owner TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  runtime_instance TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  closed INTEGER NOT NULL CHECK(closed IN (0,1))
);

CREATE TABLE asset_residency_policy(
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  policy TEXT NOT NULL
);
"#;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Section {
    Hypa,
    LocalPlugins,
}

impl Section {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Hypa => "hypa",
            Self::LocalPlugins => "local-plugins",
        }
    }
}

/// `participating` defaults follow the shipped selection: embeddings travel,
/// per-device plugin values do not until the user opts in.
const SECTIONS: [(Section, i64); 2] = [(Section::Hypa, 1), (Section::LocalPlugins, 0)];

/// SQL expressions use only schema-owned identifiers, never input values.
fn tracked_tables() -> [(&'static str, Section, &'static str, &'static str, &'static str); 2] {
    [
        ("hypa_embeddings", Section::Hypa, "ROW.cache_key", "''", "''"),
        (
            "plugin_device_storage",
            Section::LocalPlugins,
            "ROW.owner",
            "ROW.space",
            "ROW.key",
        ),
    ]
}

fn invalid(message: &str) -> StoreError {
    StoreError::Validation {
        message: message.to_owned(),
    }
}

fn trigger_sql(
    table: &str,
    event: &str,
    section: Section,
    key1: &str,
    key2: &str,
    key3: &str,
) -> String {
    let row = if event == "DELETE" { "OLD" } else { "NEW" };
    let key1 = key1.replace("ROW", row);
    let key2 = key2.replace("ROW", row);
    let key3 = key3.replace("ROW", row);
    let section = section.as_str();
    format!(
        "CREATE TRIGGER device_change_{table}_{} AFTER {event} ON {table}
        WHEN EXISTS(SELECT 1 FROM device_change_context WHERE singleton=1)
        BEGIN INSERT INTO device_changes(section,key1,key2,key3,revision)
        SELECT '{section}',{key1},{key2},{key3},revision FROM device_change_context WHERE singleton=1
        ON CONFLICT(section,key1,key2,key3) DO UPDATE SET revision=excluded.revision; END",
        event.to_lowercase()
    )
}

fn create_triggers(db: &Connection) -> StoreResult<()> {
    for (table, section, key1, key2, key3) in tracked_tables() {
        for event in ["INSERT", "UPDATE", "DELETE"] {
            db.execute_batch(&trigger_sql(table, event, section, key1, key2, key3))?;
        }
    }
    plugin_gc::create_triggers(db)?;
    Ok(())
}

fn definitions(db: &Connection) -> StoreResult<Vec<(String, String, String)>> {
    let mut statement = db.prepare(
        "SELECT type,name,sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type,name",
    )?;
    let rows = statement
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

fn parse_setting(value: &str) -> StoreResult<Value> {
    serde_json::from_str(value).map_err(|_| invalid("device setting value is not readable"))
}

fn check_setting_key(key: &str) -> StoreResult<()> {
    if DEVICE_SETTING_KEYS.contains(&key) {
        Ok(())
    } else {
        Err(invalid("device setting key is not a device setting"))
    }
}

/// A backed-up setting travels as one section object, so it may not outgrow
/// one.
fn check_setting_size(key: &str, serialized: &str) -> StoreResult<()> {
    if sections::LOCAL_SETTING_KEYS.contains(&key)
        && serialized.len() > risunest_external_storage_format::section::MAX_SECTION_OBJECT_BYTES
    {
        return Err(invalid("device setting value is too large"));
    }
    Ok(())
}

fn sequence(value: &str) -> StoreResult<Sequence> {
    Sequence::try_from(value.to_owned()).map_err(|_| invalid("device write clock is invalid"))
}

pub(crate) struct DeviceStore {
    pub(super) connection: Connection,
    pub(super) plugin_writes: plugin_values::sessions::WriteSessions,
    pub(super) plugin_parts: plugin_values::structure::PartUploads,
    pub(super) plugin_read_epoch: String,
    /// Whether the library was ever connected. The persistent store shares it with every store it
    /// opens; a device store opened alone cannot tell and keeps queueing.
    pub(super) ever_connected: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

impl DeviceStore {
    pub(crate) fn open(persistent_dir: &Path) -> StoreResult<Self> {
        let path = persistent_dir.join(DEVICE_DATABASE_FILE);
        let mut connection = crate::sqlite_open::open(path)?;
        connection.execute_batch(
            "
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            PRAGMA busy_timeout = 5000;
            PRAGMA foreign_keys = OFF;
            ",
        )?;
        let version: u32 = connection.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        match version {
            0 => create_schema(&mut connection)?,
            DEVICE_SCHEMA_VERSION => validate_schema(&connection)?,
            _ => {
                return Err(StoreError::SchemaMismatch {
                    message: format!("unsupported device schema version {version}"),
                })
            }
        }
        connection.execute_batch("CREATE TEMP TABLE plugin_remote_sequences(owner TEXT NOT NULL, space TEXT NOT NULL, key TEXT NOT NULL, sequence INTEGER NOT NULL, PRIMARY KEY(owner,space,key))")?;
        Ok(Self { connection, plugin_writes: Default::default(), plugin_parts: Default::default(), plugin_read_epoch: Uuid::new_v4().to_string(), ever_connected: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true)) })
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn writer_id(&self) -> StoreResult<String> {
        Ok(self.connection.query_row(
            "SELECT writer_id FROM device_meta WHERE singleton=1",
            [],
            |row| row.get(0),
        )?)
    }

    pub(crate) fn read_setting(&self, key: &str) -> StoreResult<Option<Value>> {
        check_setting_key(key)?;
        let stored: Option<String> = self
            .connection
            .query_row(
                "SELECT value FROM device_settings WHERE key=?1",
                [key],
                |row| row.get(0),
            )
            .optional()?;
        stored.map(|value| parse_setting(&value)).transpose()
    }

    /// One call for the whole boot load. Answers in request order so the caller
    /// can build its cache without matching keys back up.
    pub(crate) fn read_settings(&self, keys: &[String]) -> StoreResult<Vec<Option<Value>>> {
        if keys.len() > MAX_SETTING_READ_KEYS {
            return Err(invalid("device setting read batch is too large"));
        }
        for key in keys {
            check_setting_key(key)?;
        }
        let mut statement = self
            .connection
            .prepare("SELECT value FROM device_settings WHERE key=?1")?;
        let mut results = Vec::with_capacity(keys.len());
        for key in keys {
            let stored: Option<String> = statement
                .query_row([key], |row| row.get(0))
                .optional()?;
            results.push(stored.map(|value| parse_setting(&value)).transpose()?);
        }
        Ok(results)
    }

    pub(crate) fn write_setting(&self, key: &str, value: &Value) -> StoreResult<()> {
        check_setting_key(key)?;
        let serialized = serde_json::to_string(value)
            .map_err(|_| invalid("device setting value is not encodable"))?;
        check_setting_size(key, &serialized)?;
        self.connection.execute(
            "INSERT INTO device_settings (key,value) VALUES (?1,?2)
                ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            params![key, serialized],
        )?;
        Ok(())
    }

    pub(crate) fn remove_setting(&self, key: &str) -> StoreResult<()> {
        check_setting_key(key)?;
        self.connection
            .execute("DELETE FROM device_settings WHERE key=?1", [key])?;
        Ok(())
    }

    /// Applies single entries of a stored object. A null entry removes it. The
    /// read, the merge and the write share one transaction so a change to one
    /// entry never rewrites what another writer stored meanwhile.
    pub(crate) fn patch_setting(
        &mut self,
        key: &str,
        entries: &serde_json::Map<String, Value>,
    ) -> StoreResult<()> {
        check_setting_key(key)?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let stored: Option<String> = transaction
            .query_row(
                "SELECT value FROM device_settings WHERE key=?1",
                [key],
                |row| row.get(0),
            )
            .optional()?;
        let mut object = match stored {
            Some(value) => match parse_setting(&value)? {
                Value::Object(object) => object,
                _ => return Err(invalid("device setting does not hold entries")),
            },
            None => serde_json::Map::new(),
        };
        for (entry, value) in entries {
            if value.is_null() {
                object.remove(entry);
            } else {
                object.insert(entry.clone(), value.clone());
            }
        }
        let serialized = serde_json::to_string(&Value::Object(object))
            .map_err(|_| invalid("device setting value is not encodable"))?;
        check_setting_size(key, &serialized)?;
        transaction.execute(
            "INSERT INTO device_settings (key,value) VALUES (?1,?2)
                ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            params![key, serialized],
        )?;
        transaction.commit()?;
        Ok(())
    }


    pub(crate) fn asset_residency_policy(&self) -> StoreResult<AssetPolicy> {
        let value: String = self.connection.query_row(
            "SELECT policy FROM asset_residency_policy WHERE singleton=1",
            [],
            |row| row.get(0),
        )?;
        match value.as_str() {
            "full" => Ok(AssetPolicy::Full),
            "remote" => Ok(AssetPolicy::Remote),
            _ => Err(invalid("asset residency policy is invalid")),
        }
    }

    pub(crate) fn set_asset_residency_policy(&self, policy: AssetPolicy) -> StoreResult<()> {
        self.connection.execute(
            "UPDATE asset_residency_policy SET policy=?1 WHERE singleton=1",
            [match policy {
                AssetPolicy::Full => "full",
                AssetPolicy::Remote => "remote",
            }],
        )?;
        Ok(())
    }

    /// Check after acquiring the write lock: the first binding may have completed while we waited.
    fn local_transaction(&mut self) -> StoreResult<(Transaction<'_>, bool)> {
        let tx = self.connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        Ok((tx, self.ever_connected.load(std::sync::atomic::Ordering::Acquire)))
    }

    pub(crate) fn transaction(&mut self) -> StoreResult<Transaction<'_>> {
        Ok(self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?)
    }

    pub(crate) fn connection(&self) -> &Connection {
        &self.connection
    }

    /// The device counter every tracked mutation advances. Synchronisation
    /// subscribes to it the way it subscribes to the library revision.
    pub(crate) fn revision(&self) -> StoreResult<i64> {
        Ok(self.connection.query_row(
            "SELECT revision FROM device_meta WHERE singleton=1",
            [],
            |row| row.get(0),
        )?)
    }
}

pub(crate) fn now_ms() -> StoreResult<i64> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| invalid("device clock is before the epoch"))?
        .as_millis()
        .try_into()
        .map_err(|_| invalid("device clock is out of range"))
}

fn create_schema(connection: &mut Connection) -> StoreResult<()> {
    let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let objects: i64 = transaction.query_row("SELECT count(*) FROM sqlite_master", [], |row| {
        row.get(0)
    })?;
    if objects != 0 {
        return Err(StoreError::Store {
            message: "device database is not a supported format".to_owned(),
        });
    }
    transaction.execute_batch(SCHEMA)?;
    transaction.execute_batch(super::lww::UNIT_SCHEMA)?;
    transaction.execute_batch(super::lww::DEVICE_SCHEMA)?;
    transaction.execute_batch(super::external_lww::SCHEMA)?;
    transaction.execute_batch(super::message_pages::SCHEMA)?;
    transaction.execute("INSERT INTO lww_clock VALUES(1,NULL,NULL,'0')", [])?;
    create_triggers(&transaction)?;
    transaction.execute(
        "INSERT INTO device_meta (singleton, writer_id, created_at, revision) VALUES (1,?1,?2,0)",
        params![Uuid::new_v4().to_string(), now_ms()?],
    )?;
    transaction.execute("INSERT INTO plugin_gc_state VALUES(1,?1,0)", [Uuid::new_v4().to_string()])?;
    for (section, participating) in SECTIONS {
        transaction.execute(
            "INSERT INTO device_sections
                (section, max_write_clock, gc_floor, participating, participation_generation)
                VALUES (?1,'0','0',?2,'0')",
            params![section.as_str(), participating],
        )?;
    }
    transaction.execute(
        "INSERT INTO asset_residency_policy (singleton, policy) VALUES (1,'full')",
        [],
    )?;
    validate_schema(&transaction)?;
    transaction.pragma_update(None, "user_version", DEVICE_SCHEMA_VERSION)?;
    transaction.commit()?;
    Ok(())
}

fn validate_schema(db: &Connection) -> StoreResult<()> {
    // Compare the complete definitions, including constraints and tracking expressions.
    let reference = Connection::open_in_memory()?;
    reference.execute_batch(SCHEMA)?;
    reference.execute_batch(super::lww::UNIT_SCHEMA)?;
    reference.execute_batch(super::lww::DEVICE_SCHEMA)?;
    reference.execute_batch(super::external_lww::SCHEMA)?;
    reference.execute_batch(super::message_pages::SCHEMA)?;
    create_triggers(&reference)?;
    if definitions(db)? != definitions(&reference)? {
        return Err(StoreError::SchemaMismatch { message: "Device schema is incompatible".into() });
    }
    let meta: i64 = db.query_row(
        "SELECT count(*) FROM device_meta WHERE singleton=1 AND length(writer_id)>0",
        [],
        |row| row.get(0),
    )?;
    let sections: i64 = db.query_row("SELECT count(*) FROM device_sections", [], |row| row.get(0))?;
    let policy: i64 = db.query_row(
        "SELECT count(*) FROM asset_residency_policy WHERE singleton=1",
        [],
        |row| row.get(0),
    )?;
    let plugin_gc: i64 = db.query_row("SELECT count(*) FROM plugin_gc_state WHERE singleton=1", [], |row| row.get(0))?;
    if meta != 1 || sections != SECTIONS.len() as i64 || policy != 1 || plugin_gc != 1 {
        return Err(invalid("Device control rows are invalid"));
    }
    plugin_gc::validate_state(db)?;
    Ok(())
}

/// Opens the change context for one mutation and returns the revision the
/// triggers stamp. Staging and copy work runs outside a context and stays
/// invisible to the change index.
pub(crate) fn begin_mutation(tx: &Transaction<'_>) -> StoreResult<i64> {
    let stamp=super::lww::reserve_stamp(tx)?;
    let previous: String=tx.query_row("SELECT max_write_clock FROM device_sections ORDER BY length(max_write_clock) DESC,max_write_clock DESC LIMIT 1",[],|row|row.get(0))?;
    let legacy=sequence(&previous)?.next().map_err(|_| invalid("device write clock is exhausted"))?;
    tx.execute("INSERT INTO lww_device_context VALUES(1,?1,?2)",params![serde_json::to_string(&stamp)?,legacy.as_str()])?;
    begin_mutation_remote(tx)
}

pub(crate) fn begin_mutation_remote(tx: &Transaction<'_>) -> StoreResult<i64> {
    tx.execute(
        "UPDATE device_meta SET revision=revision+1 WHERE singleton=1",
        [],
    )?;
    let revision: i64 = tx.query_row(
        "SELECT revision FROM device_meta WHERE singleton=1",
        [],
        |row| row.get(0),
    )?;
    tx.execute(
        "INSERT INTO device_change_context (singleton, revision) VALUES (1,?1)",
        [revision],
    )?;
    Ok(revision)
}

pub(crate) fn finish_mutation(tx: &Transaction<'_>, publishes: bool) -> StoreResult<()> {
    let stamp: String=tx.query_row("SELECT stamp FROM lww_device_context WHERE singleton=1",[],|row|row.get(0))?;
    super::lww::capture_device_changes(tx,&serde_json::from_str(&stamp)?,publishes)?;
    tx.execute("DELETE FROM lww_device_context",[])?;
    finish_mutation_remote(tx)
}

pub(crate) fn finish_mutation_remote(tx: &Transaction<'_>) -> StoreResult<()> {
    tx.execute("DELETE FROM device_change_context", [])?;
    // Only the mutation that wrote the change rows reads them.
    tx.execute("DELETE FROM device_changes", [])?;
    Ok(())
}

/// Issues the next write clock for a section. The caller commits the value, the
/// writer identity and the change index in this same transaction.
pub(crate) fn issue_write_clock(tx: &Transaction<'_>, section: Section) -> StoreResult<Sequence> {
    let reserved: Option<String>=tx.query_row("SELECT legacy_clock FROM lww_device_context WHERE singleton=1",[],|row|row.get(0)).optional()?;
    if let Some(reserved)=reserved {
        tx.execute("UPDATE device_sections SET max_write_clock=?1 WHERE section=?2",params![reserved,section.as_str()])?;
        return sequence(&reserved);
    }
    let current: String = tx.query_row(
        "SELECT max_write_clock FROM device_sections WHERE section=?1",
        [section.as_str()],
        |row| row.get(0),
    )?;
    let next = sequence(&current)?
        .next()
        .map_err(|_| invalid("device write clock is exhausted"))?;
    tx.execute(
        "UPDATE device_sections SET max_write_clock=?1 WHERE section=?2",
        params![next.as_str(), section.as_str()],
    )?;
    Ok(next)
}

/// Advances the section counter past a clock observed on a remote record.
/// Recovered tombstones are included, so the counter never moves backwards.
pub(crate) fn observe_remote_clock(
    tx: &Transaction<'_>,
    section: Section,
    observed: &Sequence,
) -> StoreResult<Sequence> {
    let current: String = tx.query_row(
        "SELECT max_write_clock FROM device_sections WHERE section=?1",
        [section.as_str()],
        |row| row.get(0),
    )?;
    let current = sequence(&current)?;
    if *observed <= current {
        return Ok(current);
    }
    tx.execute(
        "UPDATE device_sections SET max_write_clock=?1 WHERE section=?2",
        params![observed.as_str(), section.as_str()],
    )?;
    Ok(observed.clone())
}

#[cfg(test)]
mod tests;
