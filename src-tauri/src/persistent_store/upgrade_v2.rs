//! Converts a library in the released layout to the split document layout, once, before
//! anything else opens it. The conversion runs in one transaction on a connection that holds the
//! database file exclusively, so the only durable outcomes are the untouched released library and
//! the complete split one. This is the only reader of the released document layout apart from the
//! portable format adapters.

use super::record_fields::{self, RecordFamily, RecordOwner};
use super::{content_change_index, root_store, schema, LogicalTable, StoreError, StoreResult, LOGICAL_V1_TABLES};
use rusqlite::types::Value;
use rusqlite::{params, params_from_iter, Connection, ErrorCode, OptionalExtension, Transaction, TransactionBehavior};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::path::Path;
use std::sync::Mutex;

/// One upgrade at a time in the process. Every opener of a library comes through here first.
static UPGRADE: Mutex<()> = Mutex::new(());

const BUSY_TIMEOUT_MS: u32 = 5_000;
/// Page cache of the upgrade connection in KiB. Tests keep a small one, so that a small library
/// spills uncommitted pages to the log during the conversion as a large one does.
#[cfg(not(test))]
const CACHE_KIB: u32 = 16_000;
#[cfg(test)]
const CACHE_KIB: u32 = 64;
/// Rows the start cleanup deletes per transaction.
const CLEANUP_ROWS: usize = 2_000;
/// Rows read per conversion group, and body bytes converted between two looks at free space.
const GROUP_ROWS: usize = 256;
const GROUP_BYTES: u64 = 32 * 1024 * 1024;
/// Free space kept for finishing, rolling back and reopening.
const SPACE_MARGIN: u64 = 32 * 1024 * 1024;
/// Body bytes read per step, so that progress moves while one large body is read.
const READ_STEP: usize = 1024 * 1024;

/// The renames and appended columns that turn the released record tables into the split ones.
const RECORD_COLUMNS_SQL: &str = "
    ALTER TABLE bot_presets RENAME COLUMN value TO compact_value;
    ALTER TABLE bot_presets ADD COLUMN external_fields TEXT NOT NULL DEFAULT '[]';
    ALTER TABLE characters RENAME COLUMN detail TO compact_detail;
    ALTER TABLE characters ADD COLUMN external_fields TEXT NOT NULL DEFAULT '[]';
    ALTER TABLE conversations RENAME COLUMN detail TO compact_detail;
    ALTER TABLE conversations ADD COLUMN external_fields TEXT NOT NULL DEFAULT '[]';
";

/// Tables the conversion rewrites or creates. Each is checked by `PRAGMA integrity_check`
/// before the commit.
const CHECKED_TABLES: &[&str] = &[
    "library_roots", "root_fields", "root_members", "root_changes", "bot_presets", "characters",
    "conversations", "record_fields", "record_entries", "record_entry_pages",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum UpgradePhase {
    Cleanup,
    Preflight,
    Prepare,
    Converting,
    Verifying,
    Committing,
    /// The split library is committed; the checkpoint follows.
    Committed,
}

/// Work done so far in a phase, out of the work of the phase: rows in the cleanup, body bytes in
/// the conversion and its verification, nothing in the other phases.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpgradeProgress {
    pub(crate) phase: UpgradePhase,
    pub(crate) done: u64,
    pub(crate) total: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Upgrade {
    /// The file is missing, new, already split or of a version this build does not convert.
    NotNeeded,
    Upgraded,
    /// The volume lacks space; the library stays in the released layout. The shortfall is known
    /// only when the estimate before the conversion found it.
    NoSpace { shortfall_bytes: Option<u64> },
}

pub(crate) struct UpgradeContext<'a> {
    /// The generation a native portable restore keeps staged.
    pub(crate) retained_stage: Option<&'a str>,
    pub(crate) available_space: &'a dyn Fn(&Path) -> std::io::Result<u64>,
}

/// Receives every phase change and every step of progress. An error stops the upgrade; before
/// the commit the library stays in the released layout.
pub(crate) type Report<'a> = dyn FnMut(UpgradeProgress) -> StoreResult<()> + 'a;

/// Converts the library at `database_path` when it is in the released layout. Holds the file
/// exclusively from the first read to the end, so it refuses while any other connection, in
/// this process or another, has the library open.
pub(crate) fn upgrade_library(
    database_path: &Path,
    context: &UpgradeContext<'_>,
    report: &mut Report<'_>,
) -> StoreResult<Upgrade> {
    // Only a released library takes the file exclusively.
    let Some(_upgrade) = released(database_path)? else {
        return Ok(Upgrade::NotNeeded);
    };
    let (mut connection, version) = open_exclusive(database_path)?;
    if version != schema::SCHEMA_VERSION {
        return Ok(Upgrade::NotNeeded);
    }
    schema::validate_schema(&connection)?;
    let changing: bool =
        connection.query_row("SELECT EXISTS(SELECT 1 FROM content_change_context)", [], |row| row.get(0))?;
    if changing {
        return Err(StoreError::Validation {
            message: "An unfinished change is recorded in the library, so it was not updated".to_owned(),
        });
    }
    let directory = database_path.parent().unwrap_or(Path::new("."));
    cleanup(&mut connection, directory, context.retained_stage, report)?;
    report(UpgradeProgress { phase: UpgradePhase::Preflight, done: 0, total: 0 })?;
    // The conversion starts with an empty log, so the log holds only what it writes.
    connection.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))?;
    let inventory = Inventory::take(&connection)?;
    let required = inventory.required_space(&connection)?;
    let available = (context.available_space)(directory)?;
    if available < required {
        return Ok(Upgrade::NoSpace { shortfall_bytes: Some(required - available) });
    }
    match convert(&mut connection, &inventory, directory, context, report) {
        Ok(()) => {}
        Err(Stop::NoSpace) => return Ok(Upgrade::NoSpace { shortfall_bytes: None }),
        Err(Stop::Failed(error)) => return Err(error),
    }
    // The split library is durable. A checkpoint that cannot finish leaves it in the log, where
    // the next open finds it.
    match connection.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get::<_, i64>(0)) {
        Ok(0) => {}
        Ok(_) => crate::nlog!("warn", "checkpoint after the library upgrade was busy"),
        Err(error) => crate::nlog!("warn", "checkpoint after the library upgrade failed: {error}"),
    }
    Ok(Upgrade::Upgraded)
}

/// Whether the library at `database_path` is in the released layout, so that only the start may
/// open it, which converts it with progress. Waits for an upgrade that runs in this process and
/// changes nothing in the library.
pub(crate) fn pending(database_path: &Path) -> StoreResult<bool> {
    Ok(released(database_path)?.is_some())
}

/// Holds the upgrade lock when the library at `database_path` is in the released layout.
fn released(database_path: &Path) -> StoreResult<Option<std::sync::MutexGuard<'static, ()>>> {
    if !database_path.try_exists()? || header_version(database_path) == Some(schema::V2_SCHEMA_VERSION) {
        return Ok(None);
    }
    let upgrade = UPGRADE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let db = crate::sqlite_open::open(database_path)?;
    let version = stored_version(&db)?;
    if version == 0 { schema::require_empty(&db)?; }
    Ok((version == schema::SCHEMA_VERSION).then_some(upgrade))
}

/// The schema version in the file header, read without a connection. It trails the log until a
/// checkpoint, and the version only moves from the released one to the split one, so only the
/// split version answers without asking SQLite.
fn header_version(database_path: &Path) -> Option<u32> {
    let mut header = [0u8; 64];
    std::fs::File::open(database_path).ok()?.read_exact(&mut header).ok()?;
    header.starts_with(b"SQLite format 3\0").then(|| u32::from_be_bytes([header[60], header[61], header[62], header[63]]))
}

fn stored_version(connection: &Connection) -> StoreResult<u32> {
    Ok(connection.query_row("PRAGMA user_version", [], |row| row.get(0))?)
}

/// A connection without shared memory that takes the database file exclusively at its first
/// read and keeps it until it closes, with the stored schema version.
fn open_exclusive(database_path: &Path) -> StoreResult<(Connection, u32)> {
    fn owned<T>(result: rusqlite::Result<T>) -> StoreResult<T> {
        match result {
            Err(error) if matches!(error.sqlite_error_code(), Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked)) => {
                Err(StoreError::Store {
                    message: "Another RisuNest window or app has the library open, so it was not updated".to_owned(),
                })
            }
            result => Ok(result?),
        }
    }
    let connection = crate::sqlite_open::open(database_path)?;
    // `cache_size` reads the schema, which is the first read.
    owned(connection.execute_batch(&format!(
        "PRAGMA locking_mode = EXCLUSIVE;
         PRAGMA busy_timeout = {BUSY_TIMEOUT_MS};
         PRAGMA cache_size = -{CACHE_KIB};
         PRAGMA temp_store = MEMORY;
         PRAGMA foreign_keys = OFF;
         PRAGMA journal_size_limit = 67108864;"
    )))?;
    let mode: String = owned(connection.query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0)))?;
    if !mode.eq_ignore_ascii_case("wal") {
        return Err(StoreError::Store { message: format!("The library could not use the write-ahead log ({mode})") });
    }
    let version = owned(connection.query_row("PRAGMA user_version", [], |row| row.get(0)))?;
    connection.execute_batch("PRAGMA synchronous = FULL")?;
    Ok((connection, version))
}

// ---------------------------------------------------------------------------------------------
// Cleanup before the conversion. Each transaction leaves a library that a released app opens, and
// a failure leaves the rest to the conversion.

fn cleanup(
    connection: &mut Connection,
    directory: &Path,
    retained_stage: Option<&str>,
    report: &mut Report<'_>,
) -> StoreResult<()> {
    report(UpgradeProgress { phase: UpgradePhase::Cleanup, done: 0, total: 0 })?;
    if let Err(error) = retire_abandoned_stages(connection, directory, retained_stage) {
        crate::nlog!("warn", "abandoned stages stay for the library upgrade: {error}");
    }
    if let Err(error) = forget_unconnected_queue(connection, directory) {
        crate::nlog!("warn", "the queue of a library that was never connected stays for the library upgrade: {error}");
    }
    let total = match retired_rows(connection) {
        Ok(total) => total,
        Err(error) => {
            crate::nlog!("warn", "retired generations stay for the library upgrade: {error}");
            return Ok(());
        }
    };
    let mut done = 0;
    loop {
        match purge_retired(connection) {
            Ok(0) => return Ok(()),
            Ok(deleted) => {
                done += deleted as u64;
                report(UpgradeProgress { phase: UpgradePhase::Cleanup, done: done, total: total })?;
            }
            Err(error) => {
                crate::nlog!("warn", "retired generations stay for the library upgrade: {error}");
                return Ok(());
            }
        }
    }
}

/// What the device database names, or `None` when it cannot tell.
fn named_stages(directory: &Path) -> Option<super::snapshot::Named> {
    let path = directory.join(super::device_store::DEVICE_DATABASE_FILE);
    if !path.try_exists().ok()? {
        return Some(super::snapshot::Named {
            unfinished: Default::default(), authorized: Default::default(), authority: None, damaged: false,
        });
    }
    let device = crate::sqlite_open::open(&path).ok()?;
    super::snapshot::Named::read(&device).ok()
}

fn forget_unconnected_queue(connection: &Connection, directory: &Path) -> StoreResult<()> {
    let path = directory.join(super::device_store::DEVICE_DATABASE_FILE);
    let device = if path.try_exists()? { Some(crate::sqlite_open::open(&path)?) } else { None };
    super::lww::forget_unconnected_queue(connection, device.as_ref())
}

/// Retires stages that were never activated and that nothing names, deletes their binding and
/// restore rows, and deletes publications and initialized scopes of earlier authorities.
fn retire_abandoned_stages(
    connection: &mut Connection,
    directory: &Path,
    retained_stage: Option<&str>,
) -> StoreResult<()> {
    let Some(named) = named_stages(directory) else {
        crate::nlog!("warn", "unfinished intents could not be read, so stages stay for the library upgrade");
        return Ok(());
    };
    let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let active = meta_value(&transaction, "activeGeneration")?
        .map(|value| serde_json::from_str::<String>(&value))
        .transpose()?;
    let stale = transaction
        .prepare(
            "SELECT id FROM generations WHERE state = 'staging'
             UNION SELECT generation FROM root WHERE generation NOT IN (SELECT id FROM generations)
             UNION SELECT generation FROM snapshot_leases",
        )?
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    transaction.execute("DELETE FROM snapshot_leases", [])?;
    super::snapshot::abandon_stages(&transaction, active.as_deref(), retained_stage, &named)?;
    if let Some(authority) = &named.authority {
        super::lww::forget_other_authorities(&transaction, authority)?;
    }
    for generation in stale {
        let kept: bool = transaction.query_row(
            "SELECT EXISTS(SELECT 1 FROM lww_binding_sources s JOIN lww_binding_stages b
                 ON b.staging_id = s.staging_id AND b.receive_id = s.request_id AND b.inspection_id = s.inspection_id
                 WHERE s.staging_id = ?1)
             OR EXISTS(SELECT 1 FROM snapshot_restore_stages WHERE stage_id = ?1 AND state = 'staged')",
            [&generation],
            |row| row.get(0),
        )?;
        if !kept
            && active.as_deref() != Some(generation.as_str())
            && retained_stage != Some(generation.as_str())
            && !named.contains(&generation)
            && !named.damaged
        {
            super::commit::retire_generation(&transaction, &generation)?;
        }
    }
    transaction.commit()?;
    Ok(())
}

/// Released generation tables in cleanup order, then the replacement sources.
fn purged_tables() -> impl Iterator<Item = &'static str> {
    LOGICAL_V1_TABLES.iter().rev().map(|table| table.name).chain(["replacement_source_units"])
}

fn retired_rows(connection: &Connection) -> StoreResult<u64> {
    let mut rows = 0u64;
    for table in purged_tables() {
        let count: i64 = connection.query_row(
            &format!("SELECT COUNT(*) FROM {table} WHERE generation IN (SELECT id FROM generations WHERE state = 'retired')"),
            [],
            |row| row.get(0),
        )?;
        rows += count as u64;
    }
    Ok(rows)
}

/// Deletes up to `CLEANUP_ROWS` rows of retired generations and forgets each generation whose
/// rows are gone. Returns the rows and generations deleted.
fn purge_retired(connection: &mut Connection) -> StoreResult<usize> {
    let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let retired = transaction
        .prepare("SELECT id FROM generations WHERE state = 'retired' ORDER BY id")?
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut deleted = 0;
    for generation in &retired {
        for table in purged_tables() {
            if deleted >= CLEANUP_ROWS {
                break;
            }
            deleted += transaction.execute(
                &format!("DELETE FROM {table} WHERE rowid IN (SELECT rowid FROM {table} WHERE generation = ?1 LIMIT ?2)"),
                params![generation, (CLEANUP_ROWS - deleted) as i64],
            )?;
        }
        if deleted >= CLEANUP_ROWS {
            break;
        }
        transaction.execute("DELETE FROM snapshot_leases WHERE generation = ?1", [generation])?;
        deleted += transaction.execute("DELETE FROM generations WHERE id = ?1 AND state = 'retired'", [generation])?;
    }
    transaction.commit()?;
    Ok(deleted)
}

// ---------------------------------------------------------------------------------------------
// Preflight.

fn meta_value(connection: &Connection, key: &str) -> StoreResult<Option<String>> {
    Ok(connection
        .query_row("SELECT value FROM meta WHERE key = ?1", [key], |row| row.get(0))
        .optional()?)
}

/// The released record tables, with the column that holds the body.
struct RecordTable {
    family: RecordFamily,
    logical: &'static LogicalTable,
    body: &'static str,
}

fn record_tables() -> [RecordTable; 3] {
    let logical = |name: &str| LOGICAL_V1_TABLES.iter().find(|table| table.name == name).expect("released table");
    [
        RecordTable { family: RecordFamily::Character, logical: logical("characters"), body: "detail" },
        RecordTable { family: RecordFamily::Conversation, logical: logical("conversations"), body: "detail" },
        RecordTable { family: RecordFamily::Preset, logical: logical("bot_presets"), body: "value" },
    ]
}

impl RecordTable {
    fn table(&self) -> &'static str {
        self.logical.name
    }

    fn compact(&self) -> &'static str {
        self.family.parent().1
    }

    /// Columns other than the body, in the released order.
    fn columns(&self) -> Vec<&'static str> {
        self.logical.columns.iter().copied().filter(|column| *column != self.body).collect()
    }

    fn body_position(&self) -> usize {
        self.logical.columns.iter().position(|column| *column == self.body).expect("body column")
    }

    fn owner<'a>(&self, keys: &'a [String]) -> RecordOwner<'a> {
        RecordOwner { family: self.family, key1: &keys[0], key2: keys.get(1).map_or("", String::as_str) }
    }
}

/// What the conversion leaves alone: the active generation, the revision and the rows per
/// generation of the tables it does not write, counted from their keys.
#[derive(Debug, PartialEq, Eq)]
struct LibraryState {
    active_generation: Option<String>,
    revision: Option<String>,
    rows: BTreeMap<(&'static str, String), i64>,
}

impl LibraryState {
    fn take(connection: &Connection) -> StoreResult<Self> {
        let mut rows = BTreeMap::new();
        for table in LOGICAL_V1_TABLES.iter().skip(4).map(|table| table.name) {
            let counts = connection
                .prepare(&format!("SELECT generation, COUNT(*) FROM {table} GROUP BY generation"))?
                .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            rows.extend(counts.into_iter().map(|(generation, count)| ((table, generation), count)));
        }
        Ok(Self {
            active_generation: meta_value(connection, "activeGeneration")?,
            revision: meta_value(connection, "currentRevision")?,
            rows,
        })
    }
}

/// What the conversion reads and leaves alone, taken before it and again in its transaction.
#[derive(Debug, PartialEq, Eq)]
struct Inventory {
    state: LibraryState,
    /// Rows, bytes and the largest body per converted table.
    converted: BTreeMap<&'static str, (u64, u64, u64)>,
    /// Bodies the conversion may extract fields from: every conversation and larger records.
    candidate_rows: u64,
    candidate_bytes: u64,
}

impl Inventory {
    fn take(connection: &Connection) -> StoreResult<Self> {
        let mut converted = BTreeMap::new();
        let bodies = std::iter::once(("root", "value")).chain(record_tables().map(|table| (table.table(), table.body)));
        for (table, column) in bodies {
            let (other, rows, bytes, largest): (i64, i64, i64, i64) = connection.query_row(
                &format!(
                    "SELECT COUNT(*) FILTER (WHERE typeof({column}) <> 'text'), COUNT(*),
                         COALESCE(SUM(octet_length({column})), 0), COALESCE(MAX(octet_length({column})), 0)
                     FROM {table}"
                ),
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )?;
            if other > 0 {
                return Err(StoreError::Validation {
                    message: format!("The library holds a {table} value that is not text, so it was not updated"),
                });
            }
            converted.insert(table, (rows as u64, bytes as u64, largest as u64));
        }
        let (candidate_rows, candidate_bytes): (i64, i64) = connection.query_row(
            "SELECT COUNT(*), COALESCE(SUM(length), 0) FROM (
                 SELECT octet_length(detail) AS length FROM conversations
                 UNION ALL SELECT octet_length(detail) FROM characters WHERE octet_length(detail) > ?1
                 UNION ALL SELECT octet_length(value) FROM bot_presets WHERE octet_length(value) > ?1)",
            [record_fields::EXTRACTION_BYTES as i64],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        Ok(Self {
            state: LibraryState::take(connection)?,
            converted,
            candidate_rows: candidate_rows as u64,
            candidate_bytes: candidate_bytes as u64,
        })
    }

    /// Body bytes the conversion reads, which is also what the verification reads.
    fn body_bytes(&self) -> u64 {
        self.converted.values().map(|(_, bytes, _)| bytes).sum()
    }

    /// Additional bytes on the library volume through the commit and the checkpoint. Every root
    /// and every candidate record is counted as rewritten whole, once in the log and once as new
    /// pages of the main file. Pages freed inside the transaction are not credited; free pages of
    /// the file are.
    fn required_space(&self, connection: &Connection) -> StoreResult<u64> {
        let page: u64 = connection.query_row("PRAGMA page_size", [], |row| row.get::<_, i64>(0))? as u64;
        let free: u64 = connection.query_row("PRAGMA freelist_count", [], |row| row.get::<_, i64>(0))? as u64;
        let (roots, root_bytes, _) = self.converted["root"];
        // A rewritten row also rewrites its leaf and index pages.
        let rewritten = root_bytes + self.candidate_bytes + (roots + self.candidate_rows) * page * 2;
        let log = rewritten + rewritten / 32;
        let grown = rewritten.saturating_sub(free * page);
        Ok(log + grown + SPACE_MARGIN)
    }
}

// ---------------------------------------------------------------------------------------------
// The conversion.

enum Stop {
    NoSpace,
    Failed(StoreError),
}

impl From<StoreError> for Stop {
    fn from(error: StoreError) -> Self {
        Self::Failed(error)
    }
}

impl From<std::io::Error> for Stop {
    fn from(error: std::io::Error) -> Self {
        Self::Failed(error.into())
    }
}

impl From<rusqlite::Error> for Stop {
    fn from(error: rusqlite::Error) -> Self {
        if error.sqlite_error_code() == Some(ErrorCode::DiskFull) {
            return Self::NoSpace;
        }
        Self::Failed(error.into())
    }
}

/// The typed released projection of one family of one generation: a digest over the digests
/// of its rows in key order, with their count and body bytes.
#[derive(Debug, Default, PartialEq, Eq)]
struct FamilyDigest {
    digest: [u8; 32],
    rows: u64,
    bytes: u64,
}

#[derive(Default)]
struct FamilyHasher {
    hasher: Sha256,
    rows: u64,
    bytes: u64,
}

impl FamilyHasher {
    fn add(&mut self, row: Sha256, bytes: u64) {
        self.hasher.update(row.finalize());
        self.rows += 1;
        self.bytes += bytes;
    }

    fn finish(self) -> FamilyDigest {
        FamilyDigest { digest: self.hasher.finalize().into(), rows: self.rows, bytes: self.bytes }
    }
}

fn absorb(hasher: &mut Sha256, value: &Value) {
    let mut sized = |tag: &[u8], bytes: &[u8]| {
        hasher.update(tag);
        hasher.update((bytes.len() as u64).to_le_bytes());
        hasher.update(bytes);
    };
    match value {
        Value::Null => sized(b"n", &[]),
        Value::Integer(value) => sized(b"i", &value.to_le_bytes()),
        Value::Real(value) => sized(b"r", &value.to_bits().to_le_bytes()),
        Value::Text(value) => sized(b"t", value.as_bytes()),
        Value::Blob(value) => sized(b"b", value),
    }
}

/// A body is hashed as it streams, so its length follows its bytes.
fn absorb_body_end(hasher: &mut Sha256, length: u64) {
    hasher.update(b"T");
    hasher.update(length.to_le_bytes());
}

struct Progress<'r, 'a> {
    report: &'r mut Report<'a>,
    phase: UpgradePhase,
    done: u64,
    total: u64,
}

impl Progress<'_, '_> {
    fn advance(&mut self, bytes: u64) -> StoreResult<()> {
        self.done += bytes;
        (self.report)(UpgradeProgress { phase: self.phase, done: self.done, total: self.total })
    }

    fn enter(&mut self, phase: UpgradePhase) -> StoreResult<()> {
        self.phase = phase;
        self.done = 0;
        self.advance(0)
    }
}

/// Only the first pass contributes to the released digest and progress. The split writers
/// can then revisit individual spans and verify reconstruction before the caller closes the row.
struct BodyReader<'c, 'p, 'r, 'a> {
    blob: rusqlite::blob::Blob<'c>,
    remaining: u64,
    hasher: Sha256,
    progress: &'p mut Progress<'r, 'a>,
}

impl Read for BodyReader<'_, '_, '_, '_> {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        let step = buffer.len().min(READ_STEP);
        let read = self.blob.read(&mut buffer[..step])?;
        if self.remaining != 0 && step != 0 {
            if read == 0 || read as u64 > self.remaining {
                return Err(std::io::Error::other("Released body length changed"));
            }
            self.remaining -= read as u64;
            self.hasher.update(&buffer[..read]);
            self.progress.advance(read as u64).map_err(std::io::Error::other)?;
        }
        Ok(read)
    }
}

impl std::io::Seek for BodyReader<'_, '_, '_, '_> {
    fn seek(&mut self, from: std::io::SeekFrom) -> std::io::Result<u64> {
        if self.remaining != 0 {
            return Err(std::io::Error::other("Released body was not read completely"));
        }
        self.blob.seek(from)
    }
}

/// Hashes what the split readers stream, reporting progress as it goes.
struct BodyWriter<'p, 'r, 'a> {
    hasher: Sha256,
    progress: &'p mut Progress<'r, 'a>,
}

impl Write for BodyWriter<'_, '_, '_> {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.hasher.update(bytes);
        self.progress.advance(bytes.len() as u64).map_err(std::io::Error::other)?;
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn convert(
    connection: &mut Connection,
    inventory: &Inventory,
    directory: &Path,
    context: &UpgradeContext<'_>,
    report: &mut Report<'_>,
) -> Result<(), Stop> {
    let total = inventory.body_bytes();
    let mut progress = Progress { report, phase: UpgradePhase::Prepare, done: 0, total };
    let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;

    // Freeze the source: it is the one the preflight measured.
    if stored_version(&tx)? != schema::SCHEMA_VERSION || Inventory::take(&tx)? != *inventory {
        return Err(Stop::Failed(StoreError::Validation {
            message: "The library changed while it was being updated".to_owned(),
        }));
    }
    progress.enter(UpgradePhase::Prepare)?;
    prepare_layout(&tx)?;

    progress.enter(UpgradePhase::Converting)?;
    let mut digests = BTreeMap::new();
    let mut since_check = 0u64;
    for generation in generations(&tx)? {
        if let Some(digest) = convert_root(&tx, &generation, &mut progress)? {
            since_check += digest.bytes;
            digests.insert((generation.clone(), "root"), digest);
        }
        for table in record_tables() {
            let digest = walk_records(&tx, &generation, &table, |row| {
                let owner = table.owner(&row.keys);
                let mut body = BodyReader {
                    blob: tx.blob_open(rusqlite::MAIN_DB, table.table(), table.compact(), row.rowid, true)?,
                    remaining: row.length,
                    hasher: row.hasher,
                    progress: &mut progress,
                };
                let compact = record_fields::upgrade_record(&tx, &generation, owner, &mut body, row.length)?;
                let BodyReader { blob, hasher, .. } = body;
                blob.close()?;
                // The field rows are stored; the parent still holds the released body.
                progress.advance(0)?;
                if compact.external_fields != "[]" || compact.compact.len() as u64 != row.length {
                    tx.prepare_cached(&format!(
                        "UPDATE {} SET {} = ?1, external_fields = ?2 WHERE rowid = ?3",
                        table.table(),
                        table.compact()
                    ))?
                    .execute(params![compact.compact, compact.external_fields, row.rowid])?;
                }
                since_check += row.length;
                if since_check >= GROUP_BYTES {
                    since_check = 0;
                    if (context.available_space)(directory)? < SPACE_MARGIN {
                        return Err(Stop::NoSpace);
                    }
                }
                Ok((hasher, row.length))
            })?;
            digests.insert((generation.clone(), table.table()), digest);
        }
        if (context.available_space)(directory)? < SPACE_MARGIN {
            return Err(Stop::NoSpace);
        }
    }

    progress.enter(UpgradePhase::Verifying)?;
    prove(&tx, inventory, &digests, &mut progress)?;

    progress.enter(UpgradePhase::Committing)?;
    tx.pragma_update(None, "user_version", schema::V2_SCHEMA_VERSION)?;
    tx.commit()?;
    progress.enter(UpgradePhase::Committed)?;
    Ok(())
}

/// Moves the record tables to their split definitions and creates the split objects that do not
/// exist yet. Change triggers publish nothing without a change context, so none is open here.
fn prepare_layout(tx: &Transaction<'_>) -> StoreResult<()> {
    tx.execute_batch(RECORD_COLUMNS_SQL)?;
    let exists = |kind: &str, name: &str| -> rusqlite::Result<bool> {
        tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = ?1 AND name = ?2)",
            [kind, name],
            |row| row.get(0),
        )
    };
    for (kind, name, sql) in schema::V2_DOCUMENT_OBJECTS {
        if !exists(kind, name)? {
            tx.execute_batch(sql)?;
        }
    }
    for (name, sql) in content_change_index::v2_triggers() {
        if !exists("trigger", &name)? {
            tx.execute_batch(&sql)?;
        }
    }
    Ok(())
}

/// Generations with converted rows, in order.
fn generations(tx: &Transaction<'_>) -> StoreResult<Vec<String>> {
    Ok(tx
        .prepare(
            "SELECT generation FROM root UNION SELECT generation FROM bot_presets
             UNION SELECT generation FROM characters UNION SELECT generation FROM conversations
             ORDER BY 1",
        )?
        .query_map([], |row| row.get(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?)
}

/// Splits the released root of a generation, verifies the stored rows against it and only then
/// deletes it.
fn convert_root(
    tx: &Transaction<'_>,
    generation: &str,
    progress: &mut Progress<'_, '_>,
) -> Result<Option<FamilyDigest>, Stop> {
    let Some((rowid, length)) = tx
        .query_row(
            "SELECT rowid, octet_length(value) FROM root WHERE generation = ?1",
            [generation],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)? as u64)),
        )
        .optional()?
    else {
        return Ok(None);
    };
    let mut body = BodyReader {
        blob: tx.blob_open(rusqlite::MAIN_DB, "root", "value", rowid, true)?,
        remaining: length,
        hasher: Sha256::new(),
        progress,
    };
    root_store::write_stream(tx, generation, &mut body, length)?;
    let BodyReader { blob, mut hasher, progress, .. } = body;
    blob.close()?;
    absorb_body_end(&mut hasher, length);
    // The split root is stored and verified; the released row is still there.
    progress.advance(0)?;
    tx.execute("DELETE FROM root WHERE rowid = ?1", [rowid])?;
    let mut family = FamilyHasher::default();
    family.add(hasher, length);
    Ok(Some(family.finish()))
}

/// One parent row as the walk reads it: the values before the body are already in `hasher`, and
/// `length` is the length of the stored body column.
struct RecordRow {
    rowid: i64,
    keys: Vec<String>,
    length: u64,
    hasher: Sha256,
}

/// Walks the parent rows of one table and generation in key order, in groups, closing each
/// group's statement before `body` runs. `body` adds the record body to the row's hasher and
/// returns it with the body length; the walk then adds the values after the body.
fn walk_records(
    tx: &Transaction<'_>,
    generation: &str,
    table: &RecordTable,
    mut body: impl FnMut(RecordRow) -> Result<(Sha256, u64), Stop>,
) -> Result<FamilyDigest, Stop> {
    let columns = table.columns();
    let keys = table.logical.key;
    let split = table.body_position();
    let select = format!(
        "SELECT rowid, octet_length({}), {} FROM {} WHERE generation = ?1",
        table.compact(),
        columns.join(", "),
        table.table()
    );
    let order = format!(" ORDER BY {} LIMIT {GROUP_ROWS}", keys.join(", "));
    let after = format!(
        "{select} AND ({}) > ({}){order}",
        keys.join(", "),
        (0..keys.len()).map(|index| format!("?{}", index + 2)).collect::<Vec<_>>().join(", ")
    );
    let first = format!("{select}{order}");
    let key_positions: Vec<usize> =
        keys.iter().map(|key| columns.iter().position(|column| column == key).expect("key column")).collect();
    let mut family = FamilyHasher::default();
    let mut last: Option<Vec<Value>> = None;
    loop {
        let group = {
            let mut statement = match &last {
                None => tx.prepare_cached(&first)?,
                Some(_) => tx.prepare_cached(&after)?,
            };
            let mut bound = vec![Value::Text(generation.to_owned())];
            bound.extend(last.iter().flatten().cloned());
            let rows = statement
                .query_map(params_from_iter(bound), |row| {
                    let values = (0..columns.len()).map(|index| row.get::<_, Value>(index + 2)).collect::<rusqlite::Result<Vec<_>>>()?;
                    Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)? as u64, values))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            rows
        };
        let Some((_, _, final_values)) = group.last() else { break };
        last = Some(key_positions.iter().map(|position| final_values[*position].clone()).collect());
        for (rowid, length, values) in group {
            let keys = key_positions
                .iter()
                .map(|position| match &values[*position] {
                    Value::Text(key) => Ok(key.clone()),
                    _ => Err(StoreError::Validation {
                        message: format!("The library holds a {} key that is not text, so it was not updated", table.table()),
                    }),
                })
                .collect::<StoreResult<Vec<_>>>()?;
            let mut hasher = Sha256::new();
            values[..split].iter().for_each(|value| absorb(&mut hasher, value));
            let (mut hasher, length) = body(RecordRow { rowid, keys, length, hasher })?;
            absorb_body_end(&mut hasher, length);
            values[split..].iter().for_each(|value| absorb(&mut hasher, value));
            family.add(hasher, length);
        }
    }
    Ok(family.finish())
}

/// Compares the released projection of the split result with the digests taken while converting,
/// checks what the conversion left alone, drops the released root and checks the schema and the
/// rewritten tables.
fn prove(
    tx: &Transaction<'_>,
    inventory: &Inventory,
    digests: &BTreeMap<(String, &'static str), FamilyDigest>,
    progress: &mut Progress<'_, '_>,
) -> Result<(), Stop> {
    let mismatch = |what: &str| {
        Stop::Failed(StoreError::Store { message: format!("The updated library does not match the original ({what})") })
    };
    let mut roots = 0;
    let mut converted = generations_after(tx)?;
    converted.extend(digests.keys().map(|(generation, _)| generation.clone()));
    for generation in converted {
        if let Some(expected) = digests.get(&(generation.clone(), "root")) {
            let mut out = BodyWriter { hasher: Sha256::new(), progress: &mut *progress };
            let length = root_store::stream_root(tx, &generation, &mut out)?;
            let mut hasher = out.hasher;
            absorb_body_end(&mut hasher, length);
            let mut family = FamilyHasher::default();
            family.add(hasher, length);
            if family.finish() != *expected {
                return Err(mismatch("root"));
            }
            roots += 1;
        }
        for table in record_tables() {
            let digest = walk_records(tx, &generation, &table, |row| {
                let mut out = BodyWriter { hasher: row.hasher, progress: &mut *progress };
                let length = record_fields::stream_record(tx, &generation, table.owner(&row.keys), &mut out)?;
                Ok((out.hasher, length))
            });
            let digest = match digest {
                Ok(digest) => digest,
                Err(Stop::Failed(StoreError::Validation { .. })) => return Err(mismatch(table.table())),
                Err(stop) => return Err(stop),
            };
            let expected = digests.get(&(generation.clone(), table.table()));
            if expected.map_or(digest.rows != 0, |expected| *expected != digest) {
                return Err(mismatch(table.table()));
            }
        }
    }
    let library_roots: i64 = tx.query_row("SELECT COUNT(*) FROM library_roots", [], |row| row.get(0))?;
    if library_roots != roots || roots != inventory.converted["root"].0 as i64 {
        return Err(mismatch("root rows"));
    }
    // Every field row belongs to a listed field of an existing parent, every entry to a map
    // field, and the part index stays empty until the first edit builds it.
    let covered: bool = tx.query_row(
        "SELECT (SELECT COUNT(*) FROM record_fields) =
                (SELECT COALESCE(SUM(json_array_length(external_fields)), 0) FROM characters)
              + (SELECT COALESCE(SUM(json_array_length(external_fields)), 0) FROM conversations)
              + (SELECT COALESCE(SUM(json_array_length(external_fields)), 0) FROM bot_presets)
            AND (SELECT COUNT(*) FROM record_entries) =
                (SELECT COALESCE(SUM(entry_count), 0) FROM record_fields WHERE kind = 1)
            AND NOT EXISTS(SELECT 1 FROM record_entry_pages)
            AND NOT EXISTS(SELECT 1 FROM root_changes)",
        [],
        |row| row.get(0),
    )?;
    if !covered {
        return Err(mismatch("field rows"));
    }
    let remaining: i64 = tx.query_row("SELECT COUNT(*) FROM root", [], |row| row.get(0))?;
    if remaining != 0 {
        return Err(mismatch("released root rows"));
    }
    tx.execute_batch("DROP TABLE root")?;
    if LibraryState::take(tx)? != inventory.state {
        return Err(mismatch("library state"));
    }
    // The working copy reads the split root from its own feed, so it starts from a full read.
    content_change_index::require_rebuild(tx, content_change_index::WORKING_SET_CONSUMER)?;
    schema::validate_v2_schema(tx).map_err(|error| match error {
        StoreError::SchemaMismatch { message } => StoreError::Store { message },
        error => error,
    })?;
    for table in CHECKED_TABLES {
        let result = tx
            .prepare(&format!("PRAGMA integrity_check({table})"))?
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        if result != ["ok"] {
            return Err(mismatch(table));
        }
    }
    Ok(())
}

/// Generations with split rows.
fn generations_after(tx: &Transaction<'_>) -> StoreResult<std::collections::BTreeSet<String>> {
    Ok(tx
        .prepare(
            "SELECT generation FROM library_roots UNION SELECT generation FROM bot_presets
             UNION SELECT generation FROM characters UNION SELECT generation FROM conversations",
        )?
        .query_map([], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    const ACTIVE: &str = "revision-7";
    const NAMED_STAGE: &str = "stage-named";
    const PORTABLE_STAGE: &str = "stage-portable";
    const ABANDONED_STAGE: &str = "stage-abandoned";
    const BINDING_STAGE: &str = "stage-binding";
    const RESTORE_STAGE: &str = "stage-restore";
    const AUTHORIZED_STAGE: &str = "stage-authorized";
    /// A binding stage and a snapshot restore stage that nothing names or activated.
    const ABANDONED_BINDING: &str = "stage-binding-abandoned";
    const ABANDONED_RESTORE: &str = "stage-restore-abandoned";
    const RETIRED: &str = "revision-3";
    /// Rows of a generation that the generation table does not name.
    const ORPHAN: &str = "revision-orphan";
    /// The generations the cleanup keeps.
    const KEPT: [&str; 6] = [ACTIVE, AUTHORIZED_STAGE, BINDING_STAGE, NAMED_STAGE, PORTABLE_STAGE, RESTORE_STAGE];

    fn filler(bytes: usize) -> String {
        "abcdefghij".repeat(bytes / 10)
    }

    fn root_text(label: &str, large: usize) -> String {
        format!(
            r#"{{"label":"{label}","modules":[{{"id":"m1","text":"{}"}},{{"id":"m2","text":"short"}}],"explicitGlobalChatVariables":{{"a":"1","b":[1,2]}},"notes":"{}","flag":null}}"#,
            filler(large),
            filler(1024)
        )
    }

    fn character_detail(name: &str, large: usize) -> String {
        format!(r#"{{"name":"{name}","description":"{}","chats":[],"empty":"","n":1.5}}"#, filler(large))
    }

    fn conversation_detail(name: &str) -> String {
        format!(
            r#"{{"name":"{name}","hypaV3Data":{{"summaries":["{}"]}},"scriptstate":{{"x":"1","y":{{"z":[true,null]}}}},"note":""}}"#,
            filler(2048)
        )
    }

    /// A library as the released schema code creates it, filled through raw SQL with synthetic
    /// rows in the active generation, stages that must stay (named by an unfinished intent or a
    /// new-device authorization, or retained by a portable restore, among them a binding stage
    /// and a snapshot restore stage), abandoned and leased stages, rows of an unknown generation,
    /// a retired generation and publications of an earlier authority. Returns the database path.
    fn released_library(root: &Path) -> PathBuf {
        let persistent = root.join("persistent");
        std::fs::create_dir_all(&persistent).unwrap();
        let path = persistent.join(super::super::DATABASE_FILE);
        let mut db = Connection::open(&path).unwrap();
        db.query_row("PRAGMA journal_mode = WAL", [], |_| Ok(())).unwrap();
        schema::create_schema(&mut db).unwrap();
        db.execute_batch(&format!(
            "INSERT INTO meta VALUES ('currentRevision', '7'), ('activeGeneration', '\"{ACTIVE}\"');
             INSERT INTO app_kv VALUES ('synthetic', '{{\"kept\":true}}');
             INSERT INTO generations VALUES ('{ACTIVE}', 'active'), ('{NAMED_STAGE}', 'staging'),
                 ('{PORTABLE_STAGE}', 'staging'), ('{ABANDONED_STAGE}', 'staging'), ('{RETIRED}', 'retired'),
                 ('{BINDING_STAGE}', 'staging'), ('{RESTORE_STAGE}', 'staging'), ('{AUTHORIZED_STAGE}', 'staging'),
                 ('{ABANDONED_BINDING}', 'staging'), ('{ABANDONED_RESTORE}', 'staging');
             INSERT INTO lww_binding_inspections VALUES ('inspection', '\"server\"', 't', 'l', '1', 'e'),
                 ('inspection-abandoned', '\"server\"', 't', 'l', '1', 'e'), ('inspection-orphan', '\"server\"', 't', 'l', '1', 'e');
             INSERT INTO lww_binding_sources VALUES ('request', '{BINDING_STAGE}', '1', 'inspection', 'd', '0', 'd', 'd'),
                 ('receive-abandoned', '{ABANDONED_BINDING}', '1', 'inspection-abandoned', 'd', '0', 'd', 'd');
             INSERT INTO lww_binding_stages VALUES ('{BINDING_STAGE}', 'inspection', 'request', '[]', NULL, 'd'),
                 ('{ABANDONED_BINDING}', 'inspection-abandoned', 'receive-abandoned', '[]', NULL, 'd');
             INSERT INTO lww_binding_source_units VALUES ('{ABANDONED_BINDING}', 'k', 's', 'v', 'ready');
             INSERT INTO snapshot_restore_stages VALUES ('{RESTORE_STAGE}', 'restore', 'snapshot', '1', 'staged', NULL),
                 ('{ABANDONED_RESTORE}', 'restore-abandoned', 'snapshot', '1', 'staged', NULL);
             INSERT INTO snapshot_restore_payloads VALUES ('{ABANDONED_RESTORE}', 'h', 1, 0, 0);
             INSERT INTO lww_publications VALUES ('k', '0', 'v', 's', 'i', NULL), ('k', '1', 'v', 's', 'i', NULL);
             INSERT INTO lww_initialization_scopes VALUES ('scope', '0'), ('scope', '1');
             INSERT INTO snapshot_leases VALUES ('lease-active', '{ACTIVE}', 7, 0), ('lease-abandoned', '{ABANDONED_STAGE}', 0, 0);
             INSERT INTO content_change_consumers VALUES ('ui-working-set', '{ACTIVE}', 7, 0);"
        ))
        .unwrap();
        for generation in KEPT.into_iter().chain([ABANDONED_STAGE, ABANDONED_BINDING, ABANDONED_RESTORE, RETIRED, ORPHAN]) {
            // Values past the inline and extraction sizes in the active generation only keep the
            // number of progress steps small.
            let large = |bytes: usize| if generation == ACTIVE { bytes } else { 100 };
            db.execute("INSERT INTO root VALUES (?1, ?2)", params![generation, root_text(generation, large(80 * 1024))]).unwrap();
            db.execute(
                "INSERT INTO characters VALUES (?1, 'c1', 0, 10, 0, 'One', NULL, 1, 'character', NULL, NULL, ?2, NULL)",
                params![generation, character_detail("One", large(40 * 1024))],
            )
            .unwrap();
            db.execute(
                "INSERT INTO characters VALUES (?1, 'c2', 1, 11, 1, 'Two', 'img', 0, 'group', 'notes', 99, ?2, '{\"archived\":1}')",
                params![generation, character_detail("Two", 100)],
            )
            .unwrap();
            // Repeated names keep the body whole.
            db.execute(
                "INSERT INTO characters VALUES (?1, 'c3', 2, 12, 0, 'Three', NULL, 0, 'character', NULL, NULL, ?2, NULL)",
                params![generation, format!(r#"{{"a":"{}","a":1}}"#, filler(large(20 * 1024)))],
            )
            .unwrap();
            db.execute(
                "INSERT INTO conversations VALUES (?1, 'c1', 'chat1', 0, 5, 'Chat', 2, ?2)",
                params![generation, conversation_detail("Chat")],
            )
            .unwrap();
            db.execute(
                "INSERT INTO conversations VALUES (?1, 'c1', 'chat2', 1, 6, 'Plain', 0, 'not json at all')",
                params![generation],
            )
            .unwrap();
            db.execute(
                "INSERT INTO bot_presets VALUES (?1, 'p1', 0, 'Preset', NULL, ?2)",
                params![generation, format!(r#"{{"name":"Preset","mainPrompt":"{}"}}"#, filler(large(30 * 1024)))],
            )
            .unwrap();
            db.execute(
                "INSERT INTO messages VALUES (?1, 'c1', 'chat1', 0, 'm0', '{\"data\":\"hi\"}', 'h', 14)",
                params![generation],
            )
            .unwrap();
            db.execute(
                "INSERT INTO plugin_storage VALUES (?1, 'plugin', 'key', 3, 0, '\"v\"', NULL, NULL, NULL)",
                params![generation],
            )
            .unwrap();
        }
        drop(db);
        let device = Connection::open(persistent.join(super::super::device_store::DEVICE_DATABASE_FILE)).unwrap();
        device.execute_batch(super::super::lww::DEVICE_SCHEMA).unwrap();
        device.execute_batch(super::super::lww::UNIT_SCHEMA).unwrap();
        device.execute("INSERT INTO lww_clock VALUES (1, NULL, NULL, '1')", []).unwrap();
        for (request, kind, stage, complete) in
            [("request", "target", BINDING_STAGE, 0), ("named", "replacement", NAMED_STAGE, 0), ("restore", "replacement", RESTORE_STAGE, 0)]
        {
            device
                .execute(
                    "INSERT INTO lww_intents VALUES (?1, '1', '\"0\"', ?2, 'digest', ?3)",
                    params![request, format!(r#"{{"kind":"{kind}","device_revision":1,"staging_id":"{stage}","changes":[]}}"#), complete],
                )
                .unwrap();
        }
        device
            .execute(
                "INSERT INTO lww_new_device_authorizations VALUES ('authorization', 'authorize', '1', ?1, 'old', 'new', '{}', 0)",
                [AUTHORIZED_STAGE],
            )
            .unwrap();
        path
    }

    fn unlimited(_: &Path) -> std::io::Result<u64> {
        Ok(u64::MAX)
    }

    fn context(available_space: &dyn Fn(&Path) -> std::io::Result<u64>) -> UpgradeContext<'_> {
        UpgradeContext { retained_stage: Some(PORTABLE_STAGE), available_space }
    }

    fn upgrade(path: &Path, report: &mut Report<'_>) -> StoreResult<Upgrade> {
        upgrade_library(path, &context(&unlimited), report)
    }

    /// Every table by type and stored bytes, row order ignored, and the schema and version.
    fn dump(path: &Path) -> Vec<String> {
        let db = Connection::open(path).unwrap();
        let mut out: Vec<String> = db
            .prepare("SELECT type || ' ' || name || ' ' || tbl_name || ' ' || COALESCE(sql, '') FROM sqlite_master")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        let tables: Vec<String> = db
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        for table in tables {
            let mut statement = db.prepare(&format!("SELECT * FROM \"{table}\"")).unwrap();
            let columns = statement.column_count();
            let mut rows = statement.query([]).unwrap();
            while let Some(row) = rows.next().unwrap() {
                let mut line = format!("{table}:");
                for index in 0..columns {
                    use rusqlite::types::ValueRef;
                    line += &match row.get_ref(index).unwrap() {
                        ValueRef::Null => "|n".to_owned(),
                        ValueRef::Integer(value) => format!("|i{value}"),
                        ValueRef::Real(value) => format!("|r{}", value.to_bits()),
                        ValueRef::Text(bytes) => format!("|t{}", hex::encode(bytes)),
                        ValueRef::Blob(bytes) => format!("|b{}", hex::encode(bytes)),
                    };
                }
                out.push(line);
            }
        }
        out.push(format!("version {}", stored_version(&db).unwrap()));
        out.sort();
        out
    }

    fn copy_library(from: &Path, to: &Path) -> PathBuf {
        std::fs::create_dir_all(to).unwrap();
        for entry in std::fs::read_dir(from.parent().unwrap()).unwrap() {
            let entry = entry.unwrap();
            if entry.file_type().unwrap().is_file() {
                std::fs::copy(entry.path(), to.join(entry.file_name())).unwrap();
            }
        }
        to.join(from.file_name().unwrap())
    }

    /// The released projection of every converted row, read back from the split library.
    fn split_projection(path: &Path) -> Vec<(String, String, Vec<u8>)> {
        let db = Connection::open(path).unwrap();
        let mut out = Vec::new();
        let roots: Vec<String> = db
            .prepare("SELECT generation FROM library_roots ORDER BY generation")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        for generation in roots {
            let mut body = Vec::new();
            root_store::stream_root(&db, &generation, &mut body).unwrap();
            out.push((generation, "root".to_owned(), body));
        }
        for table in record_tables() {
            let keys = table.logical.key.join(", ");
            let rows: Vec<(String, Vec<String>)> = db
                .prepare(&format!("SELECT generation, {keys} FROM {} ORDER BY generation, {keys}", table.table()))
                .unwrap()
                .query_map([], |row| {
                    Ok((row.get(0)?, (1..=table.logical.key.len()).map(|index| row.get(index)).collect::<rusqlite::Result<_>>()?))
                })
                .unwrap()
                .collect::<rusqlite::Result<_>>()
                .unwrap();
            for (generation, keys) in rows {
                let mut body = Vec::new();
                record_fields::stream_record(&db, &generation, table.owner(&keys), &mut body).unwrap();
                out.push((generation, format!("{}/{}", table.table(), keys.join("/")), body));
            }
        }
        out
    }

    /// The same projection read from the released library.
    fn released_projection(path: &Path, generations: &[&str]) -> Vec<(String, String, Vec<u8>)> {
        let db = Connection::open(path).unwrap();
        let mut out = Vec::new();
        for generation in generations {
            let body: String = db.query_row("SELECT value FROM root WHERE generation = ?1", [generation], |row| row.get(0)).unwrap();
            out.push((generation.to_string(), "root".to_owned(), body.into_bytes()));
        }
        for table in record_tables() {
            let keys = table.logical.key.join(", ");
            let rows: Vec<(String, Vec<String>, Vec<u8>)> = db
                .prepare(&format!(
                    "SELECT generation, CAST({} AS BLOB), {keys} FROM {} ORDER BY generation, {keys}",
                    table.body,
                    table.table()
                ))
                .unwrap()
                .query_map([], |row| {
                    Ok((
                        row.get(0)?,
                        (2..2 + table.logical.key.len()).map(|index| row.get(index)).collect::<rusqlite::Result<_>>()?,
                        row.get(1)?,
                    ))
                })
                .unwrap()
                .collect::<rusqlite::Result<_>>()
                .unwrap();
            for (generation, keys, body) in rows {
                if generations.contains(&generation.as_str()) {
                    out.push((generation, format!("{}/{}", table.table(), keys.join("/")), body));
                }
            }
        }
        out
    }

    #[test]
    fn upgrade_converts_a_released_library_and_keeps_every_logical_row() {
        let directory = tempfile::tempdir().unwrap();
        let path = released_library(directory.path());
        let original = released_projection(&path, &KEPT);
        let device_path = path.parent().unwrap().join(super::super::device_store::DEVICE_DATABASE_FILE);
        for database in [&path, &device_path] {
            Connection::open(database).unwrap().execute("INSERT INTO lww_outbox VALUES ('k','s','v','version','identity','1')", []).unwrap();
        }
        // Released tables the conversion does not write keep their bytes; the cleanup before it
        // already ran.
        let released_tables: Vec<String> = dump(&path)
            .iter()
            .filter_map(|line| line.strip_prefix("table ")?.split(' ').next().map(str::to_owned))
            .filter(|table| !["root", "characters", "conversations", "bot_presets", "content_change_consumers"].contains(&table.as_str()))
            .collect();
        let untouched = |path: &Path| {
            dump(path)
                .into_iter()
                .filter(|line| line.split_once(':').is_some_and(|(table, _)| released_tables.iter().any(|name| name == table)))
                .collect::<Vec<_>>()
        };
        let cleaned = upgrade(&path, &mut |progress| match progress.phase {
            UpgradePhase::Preflight => Err(StoreError::Store { message: "stop".to_owned() }),
            _ => Ok(()),
        });
        assert!(cleaned.is_err());
        for database in [&path, &device_path] {
            assert_eq!(Connection::open(database).unwrap().query_row(
                "SELECT COUNT(*) FROM lww_outbox", [], |row| row.get::<_, i64>(0),
            ).unwrap(), 0);
        }
        let before = untouched(&path);
        assert!(before.iter().any(|line| line.starts_with("messages:")) && before.iter().any(|line| line.starts_with("meta:")));
        let mut phases = Vec::new();
        let outcome = upgrade(&path, &mut |progress| {
            if phases.last() != Some(&progress.phase) {
                phases.push(progress.phase);
            }
            Ok(())
        })
        .unwrap();
        assert_eq!(outcome, Upgrade::Upgraded);
        assert_eq!(
            phases,
            [
                UpgradePhase::Cleanup, UpgradePhase::Preflight, UpgradePhase::Prepare, UpgradePhase::Converting,
                UpgradePhase::Verifying, UpgradePhase::Committing, UpgradePhase::Committed,
            ]
        );

        let db = Connection::open(&path).unwrap();
        assert_eq!(stored_version(&db).unwrap(), schema::V2_SCHEMA_VERSION);
        schema::validate_v2_schema(&db).unwrap();
        // The cleanup purged the retired generation, the stages nothing keeps and the rows of the
        // unknown generation, and ended every lease.
        let listing = |sql: &str| -> Vec<String> {
            db.prepare(sql).unwrap().query_map([], |row| row.get(0)).unwrap().collect::<rusqlite::Result<_>>().unwrap()
        };
        assert_eq!(listing("SELECT id || ' ' || state FROM generations ORDER BY id"), KEPT.map(|id| {
            format!("{id} {}", if id == ACTIVE { "active" } else { "staging" })
        }));
        assert_eq!(listing("SELECT generation FROM library_roots ORDER BY generation"), KEPT);
        assert_eq!(listing("SELECT DISTINCT generation FROM messages ORDER BY generation"), KEPT);
        assert!(listing("SELECT lease FROM snapshot_leases").is_empty());
        // The rows of the abandoned binding and restore stages, inspections that nothing refers
        // to, and publications and scopes of the earlier authority went with them.
        assert_eq!(
            listing(
                "SELECT staging_id FROM lww_binding_stages UNION ALL SELECT staging_id FROM lww_binding_sources
                 UNION ALL SELECT staging_id FROM lww_binding_source_units"
            ),
            [BINDING_STAGE, BINDING_STAGE]
        );
        assert_eq!(listing("SELECT inspection_id FROM lww_binding_inspections"), ["inspection"]);
        assert_eq!(
            listing("SELECT stage_id FROM snapshot_restore_stages UNION ALL SELECT stage_id FROM snapshot_restore_payloads"),
            [RESTORE_STAGE]
        );
        assert_eq!(
            listing("SELECT authority FROM lww_publications UNION ALL SELECT authority FROM lww_initialization_scopes"),
            ["1", "1"]
        );
        for generation in KEPT {
            root_store::validate_root(&db, generation).unwrap();
            record_fields::validate_generation(&db, generation).unwrap();
        }
        assert_eq!(split_projection(&path), original);
        // Large fields and the conversation fields that are always extracted became field rows;
        // the map is kept by key, and bodies that do not split stay whole.
        let body = |sql: &str| -> String { db.query_row(sql, [ACTIVE], |row| row.get(0)).unwrap() };
        assert_eq!(body("SELECT external_fields FROM characters WHERE generation = ?1 AND character_id = 'c1'"), r#"["description"]"#);
        assert_eq!(body("SELECT external_fields FROM characters WHERE generation = ?1 AND character_id = 'c3'"), "[]");
        assert_eq!(
            body("SELECT external_fields FROM conversations WHERE generation = ?1 AND conversation_id = 'chat1'"),
            r#"["hypaV3Data","scriptstate"]"#
        );
        let entries: i64 =
            db.query_row("SELECT COUNT(*) FROM record_entries WHERE generation = ?1", [ACTIVE], |row| row.get(0)).unwrap();
        assert_eq!(entries, 2);
        let rebuild: bool = db
            .query_row("SELECT rebuild_required FROM content_change_consumers WHERE id = 'ui-working-set'", [], |row| row.get(0))
            .unwrap();
        assert!(rebuild);
        drop(db);
        assert_eq!(untouched(&path), before);
        // A second start finds the split library from the file header alone, so it needs no
        // connection, even while another one holds the file.
        let holder = Connection::open(&path).unwrap();
        holder.execute_batch("PRAGMA locking_mode = EXCLUSIVE").unwrap();
        holder.query_row("SELECT COUNT(*) FROM meta", [], |_| Ok(())).unwrap();
        assert_eq!(upgrade(&path, &mut |_| panic!("no progress")).unwrap(), Upgrade::NotNeeded);
    }

    /// Fails or takes a crash image at every progress step, then opens the result twice: before
    /// the commit the released library is byte-identical to the one the conversion started from,
    /// and after it the split library is complete and is not converted again.
    #[test]
    fn interrupted_upgrade_leaves_the_released_library_or_the_complete_split_one() {
        let directory = tempfile::tempdir().unwrap();
        let fixture = released_library(&directory.path().join("fixture"));
        // The cleanup commits on its own, so the reference is the library after it.
        let reference = copy_library(&fixture, &directory.path().join("reference").join("persistent"));
        let error = upgrade(&reference, &mut |progress| match progress.phase {
            UpgradePhase::Preflight => Err(StoreError::Store { message: "stop".to_owned() }),
            _ => Ok(()),
        });
        assert!(error.is_err());
        let released = dump(&reference);
        schema::validate_schema(&Connection::open(&reference).unwrap()).unwrap();

        let mut steps = 0;
        let mut committed_at = None;
        let counted = copy_library(&reference, &directory.path().join("counted").join("persistent"));
        upgrade(&counted, &mut |progress| {
            steps += 1;
            if progress.phase == UpgradePhase::Committed {
                committed_at.get_or_insert(steps);
            }
            Ok(())
        })
        .unwrap();
        let committed_at = committed_at.unwrap();
        let converted = dump(&counted);
        assert!(steps > 20, "{steps} steps");

        let finished = |path: &Path| {
            let db = Connection::open(path).unwrap();
            assert_eq!(stored_version(&db).unwrap(), schema::V2_SCHEMA_VERSION);
            schema::validate_v2_schema(&db).unwrap();
            drop(db);
            assert_eq!(dump(path), converted);
            assert_eq!(upgrade(path, &mut |_| Ok(())).unwrap(), Upgrade::NotNeeded);
        };
        let reopen = |path: &Path| {
            // The next start converts what is left in the released layout, the one after it
            // nothing.
            assert_eq!(upgrade(path, &mut |_| Ok(())).unwrap(), Upgrade::Upgraded);
            finished(path);
        };
        let mut spilled = 0;
        for step in 1..=steps {
            let failed = copy_library(&reference, &directory.path().join(format!("failed-{step}")).join("persistent"));
            let crashed = directory.path().join(format!("crashed-{step}")).join("persistent");
            let mut seen = 0;
            let result = upgrade(&failed, &mut |_| {
                seen += 1;
                if seen == step {
                    // A kill: the files as they are on disk, without the unwritten cache.
                    copy_library(&failed, &crashed);
                    return Err(StoreError::Store { message: format!("injected at step {step}") });
                }
                Ok(())
            });
            assert!(result.is_err(), "step {step}");
            let crashed = crashed.join(super::super::DATABASE_FILE);
            if step < committed_at {
                let log = crashed.with_file_name(format!("{}-wal", super::super::DATABASE_FILE));
                spilled = spilled.max(std::fs::metadata(log).map(|metadata| metadata.len()).unwrap_or(0));
                assert_eq!(dump(&failed), released, "rolled back at step {step}");
                assert_eq!(dump(&crashed), released, "killed at step {step}");
                reopen(&failed);
                reopen(&crashed);
            } else {
                finished(&failed);
                finished(&crashed);
            }
        }
        // Some images hold uncommitted pages in the log, which the next open must ignore.
        assert!(spilled > 0, "no image held uncommitted pages");
    }

    #[test]
    fn process_kill_during_cleanup_or_conversion_resumes_the_released_library() {
        let mut saw_released = false;
        let mut saw_converted = false;
        let path = |root: &Path| root.join("persistent").join(super::super::DATABASE_FILE);
        crate::test_process::kill_after_each_commit(
            concat!(module_path!(), "::process_kill_during_cleanup_or_conversion_resumes_the_released_library"),
            |root| {
                let library = released_library(root);
                copy_library(&library, &root.join("uninterrupted").join("persistent"));
            },
            |root| assert_eq!(upgrade(&path(root), &mut |_| Ok(())).unwrap(), Upgrade::Upgraded),
            |root, killed| {
                let library = path(root);
                let db = Connection::open(&library).unwrap();
                if stored_version(&db).unwrap() == schema::SCHEMA_VERSION {
                    schema::validate_schema(&db).unwrap();
                    saw_released |= killed;
                } else {
                    schema::validate_v2_schema(&db).unwrap();
                    saw_converted |= killed;
                }
                drop(db);
                upgrade(&library, &mut |_| Ok(())).unwrap();
                let reference = path(&root.join("uninterrupted"));
                upgrade(&reference, &mut |_| Ok(())).unwrap();
                assert_eq!(dump(&library), dump(&reference));
                if !killed {
                    assert!(saw_released && saw_converted);
                }
            },
        );
    }

    /// Only the start converts a released library. An open before it, such as the recovery
    /// screen's, refuses and leaves the library as it is; after the start converted it, the store
    /// opens.
    #[test]
    fn opening_a_released_library_waits_for_the_start_to_convert_it() {
        let directory = tempfile::tempdir().unwrap();
        let path = released_library(directory.path());
        // The released device database of a real library holds more than this fixture's tables.
        std::fs::remove_file(path.with_file_name(super::super::device_store::DEVICE_DATABASE_FILE)).unwrap();
        let original = released_projection(&path, &[ACTIVE]);
        let (released, bytes) = (dump(&path), std::fs::read(&path).unwrap());
        let refused = super::super::PersistentStore::open(directory.path()).map(drop);
        assert_eq!(refused, Err(StoreError::UpgradePending));
        assert_eq!((dump(&path), std::fs::read(&path).unwrap()), (released, bytes));
        assert_eq!(upgrade(&path, &mut |_| Ok(())).unwrap(), Upgrade::Upgraded);
        let store = super::super::PersistentStore::open(directory.path()).unwrap();
        assert_eq!(stored_version(&store.connection).unwrap(), schema::V2_SCHEMA_VERSION);
        assert_eq!(store.revision().unwrap(), 7);
        drop(store);
        let converted = split_projection(&path);
        assert!(original.iter().all(|row| converted.contains(row)));
    }

    #[test]
    fn upgrade_refuses_while_another_connection_has_the_library_open() {
        let directory = tempfile::tempdir().unwrap();
        let path = released_library(directory.path());
        let other = Connection::open(&path).unwrap();
        let _: i64 = other.query_row("SELECT COUNT(*) FROM characters", [], |row| row.get(0)).unwrap();
        let before = dump(&path);
        let error = upgrade(&path, &mut |_| Ok(())).unwrap_err();
        assert!(error.to_string().contains("has the library open"), "{error}");
        assert_eq!(dump(&path), before);
        drop(other);
        assert_eq!(upgrade(&path, &mut |_| Ok(())).unwrap(), Upgrade::Upgraded);
    }

    #[test]
    fn upgrade_without_space_keeps_the_released_library() {
        let directory = tempfile::tempdir().unwrap();
        let path = released_library(directory.path());
        let estimate = upgrade_library(&path, &context(&|_| Ok(SPACE_MARGIN)), &mut |_| Ok(())).unwrap();
        let Upgrade::NoSpace { shortfall_bytes: Some(shortfall) } = estimate else { panic!("{estimate:?}") };
        assert!(shortfall > 0);
        let released = dump(&path);
        assert_eq!(stored_version(&Connection::open(&path).unwrap()).unwrap(), schema::SCHEMA_VERSION);
        // Space that runs out while converting, after the estimate admitted the conversion.
        let looks = std::cell::Cell::new(0);
        let shrinking = |_: &Path| {
            looks.set(looks.get() + 1);
            Ok(if looks.get() == 1 { u64::MAX } else { 0 })
        };
        let outcome = upgrade_library(&path, &context(&shrinking), &mut |_| Ok(())).unwrap();
        assert_eq!(outcome, Upgrade::NoSpace { shortfall_bytes: None });
        assert!(looks.get() > 1);
        assert_eq!(dump(&path), released);
    }

    #[test]
    fn upgrade_refuses_a_released_body_that_is_not_text() {
        for (statement, refusal) in [
            ("UPDATE root SET value = CAST(value AS BLOB) WHERE generation = ?1", "root value that is not text"),
            ("UPDATE characters SET detail = CAST(detail AS BLOB) WHERE generation = ?1 AND character_id = 'c2'", "characters value that is not text"),
            ("UPDATE conversations SET detail = CAST(x'7b2261223a2280227d' AS TEXT) WHERE generation = ?1 AND conversation_id = 'chat2'", "not UTF-8"),
            ("INSERT INTO content_change_context VALUES (1, ?1, 7, 'local')", "unfinished change"),
        ] {
            let directory = tempfile::tempdir().unwrap();
            let path = released_library(directory.path());
            Connection::open(&path).unwrap().execute(statement, [ACTIVE]).unwrap();
            let failed = upgrade(&path, &mut |_| Ok(()));
            let released = dump(&path);
            let error = failed.unwrap_err();
            assert!(error.to_string().contains(refusal), "{error}");
            assert_eq!(stored_version(&Connection::open(&path).unwrap()).unwrap(), schema::SCHEMA_VERSION);
            // Nothing of a refused conversion stays behind.
            assert!(released.iter().all(|line| !line.starts_with("table library_roots")), "{statement}");
        }
    }

    /// A converted row that differs from the released one fails the proof and rolls back.
    #[test]
    fn upgrade_rolls_back_when_the_result_does_not_match_the_released_rows() {
        for tamper in [
            "CREATE TRIGGER tamper AFTER UPDATE ON characters WHEN NEW.name <> 'tampered'
             BEGIN UPDATE characters SET name = 'tampered' WHERE rowid = NEW.rowid; END",
            "CREATE TRIGGER tamper AFTER DELETE ON root
             BEGIN UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'currentRevision'; END",
        ] {
            let directory = tempfile::tempdir().unwrap();
            let path = released_library(directory.path());
            let device = path.with_file_name(super::super::device_store::DEVICE_DATABASE_FILE);
            let body = r#"{"kind":"repair","entries":[]}"#;
            let digest = risunest_sync_wire::hash(body.as_bytes());
            Connection::open(&device).unwrap().execute(
                "INSERT INTO lww_intents VALUES ('completed','1','0',?1,?2,1)", params![body, digest],
            ).unwrap();
            Connection::open(&path).unwrap().execute_batch(tamper).unwrap();
            let cleaned = upgrade(&path, &mut |progress| match progress.phase {
                UpgradePhase::Preflight => Err(StoreError::Store { message: "stop".to_owned() }),
                _ => Ok(()),
            });
            assert!(cleaned.is_err());
            let released = dump(&path);
            let error = upgrade(&path, &mut |_| Ok(())).unwrap_err();
            assert!(error.to_string().contains("does not match the original"), "{error}");
            assert_eq!(dump(&path), released);
            let kept: (String, String) = Connection::open(&device).unwrap().query_row(
                "SELECT body,digest FROM lww_intents WHERE request_id='completed' AND complete=1",
                [], |row| Ok((row.get(0)?, row.get(1)?)),
            ).unwrap();
            assert_eq!(kept, (body.to_owned(), digest));
        }
    }

    #[test]
    fn cleanup_keeps_stages_when_unfinished_intents_cannot_be_read() {
        let directory = tempfile::tempdir().unwrap();
        let path = released_library(directory.path());
        let device = path.with_file_name(super::super::device_store::DEVICE_DATABASE_FILE);
        std::fs::write(&device, b"not a database").unwrap();
        assert_eq!(upgrade(&path, &mut |_| Ok(())).unwrap(), Upgrade::Upgraded);
        let db = Connection::open(&path).unwrap();
        let stages: Vec<String> = db
            .prepare("SELECT generation FROM library_roots ORDER BY generation")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(
            stages,
            [
                ACTIVE, ORPHAN, ABANDONED_STAGE, AUTHORIZED_STAGE, BINDING_STAGE, ABANDONED_BINDING, NAMED_STAGE,
                PORTABLE_STAGE, RESTORE_STAGE, ABANDONED_RESTORE,
            ]
        );
        let publications: i64 = db.query_row("SELECT COUNT(*) FROM lww_publications", [], |row| row.get(0)).unwrap();
        assert_eq!(publications, 2);
        record_fields::validate_generation(&db, ABANDONED_STAGE).unwrap();
    }

    /// The working set and disk use of one upgrade of a library with values of tens of MiB,
    /// against the preflight estimate.
    #[test]
    #[ignore = "measurement: upgrade peak working set and disk use"]
    fn upgrade_peak_of_a_large_synthetic_library() {
        const LARGE: usize = 48 * 1024 * 1024;
        const SMALL_ROWS: usize = 2_000;
        let directory = tempfile::tempdir().unwrap();
        let path = released_library(directory.path());
        {
            let db = Connection::open(&path).unwrap();
            let large = filler(LARGE);
            db.execute(
                "UPDATE root SET value = ?2 WHERE generation = ?1",
                params![ACTIVE, format!(r#"{{"modules":[{{"id":"big","text":"{large}"}}],"plain":"{large}"}}"#)],
            )
            .unwrap();
            db.execute(
                "UPDATE characters SET detail = ?2 WHERE generation = ?1 AND character_id = 'c1'",
                params![ACTIVE, character_detail("One", LARGE)],
            )
            .unwrap();
            db.execute(
                "UPDATE conversations SET detail = ?2 WHERE generation = ?1 AND conversation_id = 'chat1'",
                params![ACTIVE, format!(r#"{{"name":"Chat","hypaV3Data":"{large}"}}"#)],
            )
            .unwrap();
            db.execute(
                "UPDATE bot_presets SET value = ?2 WHERE generation = ?1",
                params![ACTIVE, format!(r#"{{"name":"Preset","whole":"{large}","whole":1}}"#)],
            )
            .unwrap();
            let transaction = db.unchecked_transaction().unwrap();
            for index in 0..SMALL_ROWS {
                transaction
                    .execute(
                        "INSERT INTO characters VALUES (?1, ?2, ?3, 1, 0, 'Small', NULL, 0, 'character', NULL, NULL, ?4, NULL)",
                        params![ACTIVE, format!("s{index}"), 10 + index as i64, character_detail("Small", 1024)],
                    )
                    .unwrap();
                transaction
                    .execute(
                        "INSERT INTO conversations VALUES (?1, 'c1', ?2, ?3, 1, 'Small', 0, ?4)",
                        params![ACTIVE, format!("small{index}"), 10 + index as i64, conversation_detail("Small")],
                    )
                    .unwrap();
            }
            transaction.commit().unwrap();
            db.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(())).unwrap();
        }
        let log = path.with_file_name(format!("{}-wal", super::super::DATABASE_FILE));
        let length = |path: &Path| std::fs::metadata(path).map(|metadata| metadata.len()).unwrap_or(0);
        let before = length(&path) + length(&log);
        let estimate = {
            let db = Connection::open(&path).unwrap();
            Inventory::take(&db).unwrap().required_space(&db).unwrap()
        };
        // The log is largest at the commit. The checkpoint after it grows the main file to its
        // final length before it truncates the log.
        let mut largest_log = 0;
        let measurement = crate::test_memory::measure_working_set(|| {
            upgrade(&path, &mut |_| {
                largest_log = largest_log.max(length(&log));
                Ok(())
            })
            .unwrap()
        });
        assert_eq!(measurement.value, Upgrade::Upgraded);
        let after = length(&path) + length(&log);
        let peak = length(&path) + largest_log;
        println!(
            "UPGRADE_PEAK {{\"cacheKib\":{CACHE_KIB},\"largestValueBytes\":{},\"smallRows\":{},\"filesBeforeBytes\":{before},\"filesPeakBytes\":{peak},\"filesAfterBytes\":{after},\"estimateBytes\":{estimate},\"baselineWorkingSetBytes\":{:?},\"peakWorkingSetBytes\":{:?},\"retainedWorkingSetBytes\":{:?}}}",
            2 * LARGE,
            SMALL_ROWS * 2,
            measurement.baseline_working_set_bytes,
            measurement.peak_working_set_bytes,
            measurement.retained_working_set_bytes
        );
        assert!(peak - before <= estimate, "the estimate is below the disk the upgrade used");
    }
}
