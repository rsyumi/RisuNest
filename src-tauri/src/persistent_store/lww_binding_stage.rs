use super::{
    error, is_device, parent_status, projection, put_unit, validate_header, verify, wire, Change,
    DecimalU64, Header, PersistentStore, StoreResult, UnitKey, UnitValue,
};
use crate::persistent_store::{
    message_pages, portable::PortableSource, query, record_fields, schema, GenerationRows, GENERATION_STORAGE,
    LOGICAL_V1_TABLES,
};
use risunest_sync_wire::{
    canonical,
    descriptor::{ReferencePage, MAX_DESCRIPTOR_REFERENCES, MAX_TREE_DEPTH},
    MAX_METADATA_BYTES,
};
use rusqlite::{params, types::ValueRef, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{collections::BTreeSet, io::Write, path::Path};

pub(in crate::persistent_store) const BINDING_STAGE_SCHEMA: &str = r#"CREATE TABLE lww_binding_sources(request_id TEXT PRIMARY KEY,staging_id TEXT NOT NULL UNIQUE,authority TEXT NOT NULL,inspection_id TEXT NOT NULL,source_digest TEXT NOT NULL,admitted_upper_ms TEXT NOT NULL,status_digest TEXT NOT NULL,catalog_digest TEXT NOT NULL);
CREATE TABLE lww_binding_source_units(staging_id TEXT NOT NULL,key TEXT NOT NULL,stamp TEXT NOT NULL,value TEXT NOT NULL,status TEXT NOT NULL CHECK(status IN ('ready','held','retired')),PRIMARY KEY(staging_id,key));
"#;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BindingUnitStage {
    pub staging_id: String,
    pub source_digest: String,
}

#[derive(Clone, Debug, serde::Serialize)]
pub(crate) struct StagingProgress {
    pub phase: &'static str,
    pub done: u64,
    pub total: Option<u64>,
}

pub(crate) struct StagingObserver<'a> {
    emit: &'a mut dyn FnMut(StagingProgress) -> StoreResult<()>,
    progress: StagingProgress,
    updated: std::time::Instant,
}

impl<'a> StagingObserver<'a> {
    pub(crate) fn new(emit: &'a mut dyn FnMut(StagingProgress) -> StoreResult<()>) -> Self {
        Self { emit, progress: StagingProgress { phase: "read", done: 0, total: None }, updated: std::time::Instant::now() }
    }
    pub(crate) fn begin(&mut self, phase: &'static str, total: Option<u64>) -> StoreResult<()> {
        self.progress = StagingProgress { phase, done: 0, total };
        self.flush()
    }
    pub(crate) fn advance(&mut self) -> StoreResult<()> {
        self.progress.done += 1;
        if self.progress.total == Some(self.progress.done) { self.flush() } else { self.poll() }
    }
    fn poll(&mut self) -> StoreResult<()> {
        if self.updated.elapsed() >= report_interval() { self.flush()?; }
        Ok(())
    }
    fn flush(&mut self) -> StoreResult<()> {
        (self.emit)(self.progress.clone())?;
        self.updated = std::time::Instant::now();
        Ok(())
    }
}

const STAGING_REPORT_INTERVAL: std::time::Duration = std::time::Duration::from_millis(100);
#[cfg(not(test))]
fn report_interval() -> std::time::Duration { STAGING_REPORT_INTERVAL }
#[cfg(test)]
fn report_interval() -> std::time::Duration { REPORT_INTERVAL.with(std::cell::Cell::get) }

const SCRATCH_BATCH_ROWS: i64 = 4096;
const SCRATCH_BATCH_BYTES: i64 = 16 * 1024 * 1024;
#[cfg(not(test))]
fn scratch_batch_limits() -> (i64, i64) { (SCRATCH_BATCH_ROWS, SCRATCH_BATCH_BYTES) }
#[cfg(test)]
fn scratch_batch_limits() -> (i64, i64) { SCRATCH_BATCH_LIMITS.with(std::cell::Cell::get) }

/// Writes the scratch database in bounded transactions. A failed stage discards the
/// whole scratch file, so only the final copy into the store has to be atomic, and one
/// transaction would keep every written page in the WAL until its closing checkpoint.
struct ScratchBatches<'c> {
    db: &'c Connection,
    tx: Option<Transaction<'c>>,
    page_size: i64,
    pages: i64,
    rows: i64,
    rewritten_bytes: i64,
}

impl<'c> ScratchBatches<'c> {
    fn begin(db: &'c Connection) -> StoreResult<Self> {
        let page_size: i64 = db.query_row("PRAGMA page_size", [], |row| row.get(0))?;
        // A commit checkpoints once the WAL holds a batch, so later batches reuse its start.
        db.pragma_update(None, "wal_autocheckpoint", (scratch_batch_limits().1 / page_size).max(1))?;
        #[cfg(test)]
        crate::test_process::watch_commits(db);
        let mut batches = Self { db, tx: None, page_size, pages: 0, rows: 0, rewritten_bytes: 0 };
        batches.open()?;
        Ok(batches)
    }
    fn open(&mut self) -> StoreResult<()> {
        self.tx = Some(Transaction::new_unchecked(self.db, TransactionBehavior::Immediate)?);
        self.pages = self.page_count()?;
        self.rows = 0;
        self.rewritten_bytes = 0;
        Ok(())
    }
    fn page_count(&self) -> StoreResult<i64> {
        Ok(self.db.prepare_cached("PRAGMA page_count")?.query_row([], |row| row.get(0))?)
    }
    fn tx(&self) -> &Transaction<'c> { self.tx.as_ref().expect("open scratch batch") }
    /// Commits after a row once the batch reaches either bound.
    fn row(&mut self) -> StoreResult<()> { self.written(0) }
    fn written(&mut self, bytes: i64) -> StoreResult<()> {
        self.rows += 1;
        self.rewritten_bytes = self.rewritten_bytes.saturating_add(bytes);
        let (rows, bytes) = scratch_batch_limits();
        if self.rows >= rows || self.rewritten_bytes.saturating_add((self.page_count()? - self.pages).max(0) * self.page_size) >= bytes {
            if let Some(tx) = self.tx.take() { tx.commit()?; }
            self.open()?;
        }
        Ok(())
    }
    fn commit(mut self) -> StoreResult<()> {
        if let Some(tx) = self.tx.take() { tx.commit()?; }
        Ok(())
    }
}

struct HashWriter(Sha256, #[cfg(test)] &'static str);
impl Write for HashWriter {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.update(bytes);
        #[cfg(test)]
        crate::persistent_store::hash_work::update(self.1, bytes.len());
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[cfg(test)]
fn source_digest(changes: &[&Change]) -> StoreResult<String> {
    let mut writer = HashWriter(Sha256::new(), #[cfg(test)] "binding_source_proof");
    #[cfg(test)]
    crate::persistent_store::hash_work::begin("binding_source_proof");
    writer.0.update(b"risunest.lww-binding-source/v1\0");
    #[cfg(test)]
    crate::persistent_store::hash_work::update("binding_source_proof", b"risunest.lww-binding-source/v1\0".len());
    serde_json::to_writer(&mut writer, changes)?;
    Ok(hex::encode(writer.0.finalize()))
}

#[cfg(test)]
fn sorted_source(changes: &[Change]) -> StoreResult<Vec<&Change>> {
    let mut changes = changes.iter().collect::<Vec<_>>();
    changes.sort_by(|a, b| a.key.cmp(&b.key));
    if changes.windows(2).any(|pair| pair[0].key == pair[1].key) {
        return Err(error("duplicate-unit-key"));
    }
    Ok(changes)
}

#[cfg(test)]
fn status_digest(statuses: &[(&str, &str)]) -> StoreResult<String> {
    let mut writer = HashWriter(Sha256::new(), #[cfg(test)] "binding_status_proof");
    #[cfg(test)]
    crate::persistent_store::hash_work::begin("binding_status_proof");
    writer.0.update(b"risunest.lww-binding-status/v1\0");
    #[cfg(test)]
    crate::persistent_store::hash_work::update("binding_status_proof", b"risunest.lww-binding-status/v1\0".len());
    serde_json::to_writer(&mut writer, statuses)?;
    Ok(hex::encode(writer.0.finalize()))
}

pub(in crate::persistent_store) fn catalog_digest(db: &Connection, staging_id: &str) -> StoreResult<String> {
    catalog_digest_observed(db, staging_id, &mut || Ok(()))
}

/// One stored value in the proof's typed form.
struct CatalogValue<'a>(ValueRef<'a>);

impl Serialize for CatalogValue<'_> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self.0 {
            ValueRef::Null => serializer.serialize_unit(),
            ValueRef::Integer(value) => ("integer", value).serialize(serializer),
            ValueRef::Real(value) => ("real", value).serialize(serializer),
            ValueRef::Text(value) => ("text", std::str::from_utf8(value).map_err(serde::ser::Error::custom)?).serialize(serializer),
            ValueRef::Blob(value) => {
                use base64::Engine;
                ("blob", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(value)).serialize(serializer)
            }
        }
    }
}

/// The proof of a staged generation: each released table with its columns, then its rows in key
/// order, each as an array of typed values. Record and root rows carry their logical bodies.
pub(in crate::persistent_store) fn catalog_digest_observed(db: &Connection, staging_id: &str, observe: &mut dyn FnMut() -> StoreResult<()>) -> StoreResult<String> {
    let mut writer = HashWriter(Sha256::new(), #[cfg(test)] "binding_catalog_proof");
    #[cfg(test)]
    crate::persistent_store::hash_work::begin("binding_catalog_proof");
    writer.0.update(b"risunest.lww-binding-catalog/v1\0");
    #[cfg(test)]
    crate::persistent_store::hash_work::update("binding_catalog_proof", b"risunest.lww-binding-catalog/v1\0".len());
    let source = PortableSource::Generation(db, staging_id);
    for table in LOGICAL_V1_TABLES {
        serde_json::to_writer(&mut writer, &(table.name, table.columns))?;
        source.visit(table.name, table.columns, &table.key.join(","), &mut |values| {
            serde_json::to_writer(&mut writer, &values.iter().map(|value| CatalogValue(*value)).collect::<Vec<_>>())?;
            observe()?;
            Ok(true)
        })?;
    }
    Ok(hex::encode(writer.0.finalize()))
}

/// Columns of the split layout that hold values large enough to copy through incremental I/O.
const LARGE_COLUMNS: &[(&str, &str)] = &[
    ("library_roots", "raw_value"),
    ("root_fields", "value"),
    ("root_members", "value"),
    ("record_fields", "payload"),
    ("record_entries", "value"),
];

/// Values above this many bytes are copied through incremental I/O instead of being bound.
const INLINE_BYTES: i64 = 64 * 1024;

fn catalog_columns(db: &Connection, table: &str) -> StoreResult<Vec<String>> {
    let mut stmt = db.prepare(&format!("PRAGMA table_info({table})"))?;
    let names = stmt.query_map([], |row| row.get::<_, String>(1))?.collect::<Result<Vec<_>, _>>()?;
    Ok(names.into_iter().filter(|name| name != "generation").collect())
}

fn binding_copy_insert_sql(table: &str, columns: &[String]) -> String {
    let placeholders = (0..=columns.len()).map(|_| "?").collect::<Vec<_>>().join(",");
    format!("INSERT INTO {table}(generation,{}) VALUES ({placeholders})", columns.join(","))
}

fn copy_binding_table_observed(tx: &Transaction<'_>, table: &'static str, staging_id: &str, observe: &mut dyn FnMut() -> StoreResult<()>) -> StoreResult<()> {
    let columns = catalog_columns(tx, table)?;
    let large = LARGE_COLUMNS.iter().find(|(name, _)| *name == table).map(|(_, column)| *column);
    let large_index = large.and_then(|large| columns.iter().position(|column| column == large));
    // A large BLOB is left out of the row and copied after it, so no value is read whole.
    let selected = columns.iter().map(|column| match large {
        Some(large) if large == column => format!("CASE WHEN typeof({column})='blob' AND length({column})>{INLINE_BYTES} THEN NULL ELSE {column} END"),
        _ => column.clone(),
    }).collect::<Vec<_>>();
    let large_length = large.map_or("NULL".to_owned(), |column| format!("CASE WHEN typeof({column})='blob' AND length({column})>{INLINE_BYTES} THEN length({column}) END"));
    let mut select = tx.prepare(&format!(
        "SELECT {}, rowid, {large_length} FROM binding_incoming.{table} WHERE generation='incoming'", selected.join(",")
    ))?;
    let mut insert = tx.prepare(&binding_copy_insert_sql(table, &columns))?;
    let mut rows = select.query([])?;
    // INSERT SELECT on a triggered table buffers every source row in a temporary B-tree.
    // Android forces that B-tree into memory; single-row VALUES retains triggers and rollback.
    while let Some(row) = rows.next()? {
        let length: Option<i64> = row.get(columns.len() + 1)?;
        insert.raw_bind_parameter(1, staging_id)?;
        for index in 0..columns.len() {
            match length {
                Some(length) if Some(index) == large_index => {
                    let length = i32::try_from(length).map_err(|_| error("binding-value-too-large"))?;
                    insert.raw_bind_parameter(index + 2, rusqlite::blob::ZeroBlob(length))?
                }
                _ => insert.raw_bind_parameter(index + 2, rusqlite::types::ToSqlOutput::Borrowed(row.get_ref(index)?))?,
            }
        }
        insert.raw_execute()?;
        if let (Some(length), Some(column)) = (length, large) {
            let source_row: i64 = row.get(columns.len())?;
            let mut source = tx.blob_open("binding_incoming", table, column, source_row, true)?;
            record_fields::fill_blob(tx, table, column, tx.last_insert_rowid(), &mut source, length as u64)?;
        }
        observe()?;
    }
    Ok(())
}

fn validate_inspection(store: &PersistentStore, header: &Header, inspection_id: &str) -> StoreResult<()> {
    validate_header(header)?;
    verify(store.device_store()?.connection(), header.binding_authority)?;
    let inspection: Option<(String, String)> = store.connection.query_row(
        "SELECT source_authority,source_epoch FROM lww_binding_inspections WHERE inspection_id=?1",
        [inspection_id], |row| Ok((row.get(0)?, row.get(1)?)),
    ).optional()?;
    if inspection != Some((header.binding_authority.0.to_string(), store.lww_binding_state()?.selection_epoch)) {
        return Err(error("stale-binding-inspection"));
    }
    Ok(())
}

impl PersistentStore {
    // A native transport supplies a complete verified winning map, never a renderer database.
    pub(crate) fn lww_stage_binding_units(
        &mut self, header: &Header, inspection_id: &str, changes: &[Change], admitted_upper_ms: DecimalU64,
    ) -> StoreResult<super::BindingUnitStage> {
        self.lww_stage_binding_units_observed(header, inspection_id, changes, admitted_upper_ms, |_| Ok(()))
    }

    pub(crate) fn lww_stage_binding_units_observed(
        &mut self, header: &Header, inspection_id: &str, changes: &[Change], admitted_upper_ms: DecimalU64,
        observe: impl FnMut(StagingProgress) -> StoreResult<()>,
    ) -> StoreResult<super::BindingUnitStage> {
        self.lww_stage_binding_units_stream_observed(header, inspection_id, admitted_upper_ms, |emit| {
            for change in changes { emit(change.clone())?; }
            Ok(())
        }, observe)
    }

    pub(crate) fn lww_stage_binding_units_stream(
        &mut self,
        header: &Header,
        inspection_id: &str,
        admitted_upper_ms: DecimalU64,
        produce: impl FnOnce(&mut dyn FnMut(Change) -> StoreResult<()>) -> StoreResult<()>,
    ) -> StoreResult<super::BindingUnitStage> {
        self.lww_stage_binding_units_stream_observed(header, inspection_id, admitted_upper_ms, produce, |_| Ok(()))
    }

    pub(crate) fn lww_stage_binding_units_stream_observed(
        &mut self,
        header: &Header,
        inspection_id: &str,
        admitted_upper_ms: DecimalU64,
        produce: impl FnOnce(&mut dyn FnMut(Change) -> StoreResult<()>) -> StoreResult<()>,
        mut observe: impl FnMut(StagingProgress) -> StoreResult<()>,
    ) -> StoreResult<super::BindingUnitStage> {
        validate_inspection(self, header, inspection_id)?;
        let mut progress = StagingObserver::new(&mut observe);
        progress.begin("read", None)?;
        let changes = super::FrozenRows::new(&self.repository_root)?;
        produce(&mut |change| {
            wire(change.stamp.validate())?;
            wire({
                let result = change.value.validate();
                #[cfg(test)]
                crate::persistent_store::hash_work::validation(&change.value);
                result
            })?;
            if change.stamp.physical_ms > admitted_upper_ms { return Err(error("incoming-clock-skew")); }
            if changes.db.query_row("SELECT EXISTS(SELECT 1 FROM rows WHERE key=?1)", [change.key.as_str()], |row| row.get::<_,bool>(0))? {
                return Err(error("duplicate-unit-key"));
            }
            changes.insert(super::intent_rows::target_row(&change)?)?;
            progress.advance()
        })?;
        progress.flush()?;
        let count = progress.progress.done;
        // Each phase reports one bar: validate hashes and then checks every unit, project applies
        // three passes and hashes their statuses, and copy and check cover every copied row.
        progress.begin("validate", Some(count * 2))?;
        let digest = source_digest_rows_observed(&changes, &mut || progress.advance())?;
        let existing: Option<(String,String,String,String,String)> = self.connection.query_row(
            "SELECT staging_id,authority,inspection_id,source_digest,admitted_upper_ms FROM lww_binding_sources WHERE request_id=?1",
            [&header.request_id], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?)),
        ).optional()?;
        if existing.is_none() && self.connection.query_row("SELECT EXISTS(SELECT 1 FROM lww_binding_stages WHERE receive_id=?1)", [&header.request_id], |row| row.get::<_,bool>(0))? {
            return Err(error("binding-source-missing"));
        }
        let staging_id = if let Some((id, authority, inspection, old_digest, upper)) = existing {
            if authority != header.binding_authority.0.to_string() || inspection != inspection_id || old_digest != digest || upper != admitted_upper_ms.0.to_string() {
                return Err(error("request-id-integrity"));
            }
            progress.begin("check", None)?;
            validate_binding_source_rows_observed(&self.connection, &self.repository_root, &id, header, &changes, &mut || progress.advance())?;
            crate::persistent_store::sync_selection::validate_binding_stage_content_observed(&self.connection, &id, &mut || progress.advance())?;
            progress.flush()?;
            id
        } else {
            let temporary = crate::external_storage::leftovers::local_scratch(&self.repository_root, "binding-stage-")?;
            #[cfg(test)]
            STAGE_SCRATCH.with(|scratch| scratch.replace(Some(temporary.path().to_owned())));
            let path = temporary.path().join("incoming.sqlite");
            let mut isolated = crate::sqlite_open::open(&path)?;
            schema::initialize(&mut isolated)?;
            // A failed stage discards the scratch, so its batch commits need no sync.
            isolated.pragma_update(None, "synchronous", "OFF")?;
            isolated.execute_batch("INSERT INTO meta VALUES('activeGeneration','\"incoming\"'),('currentRevision','0');")?;
            let seed = isolated.transaction()?;
            crate::persistent_store::root_store::write_root(&seed, "incoming", b"{}")?;
            seed.commit()?;
            let mut controls = ScratchBatches::begin(&isolated)?;
            changes.visit(false, |key, stamp, value, _| {
                let change = Change { key, stamp: stamp.ok_or_else(|| error("request-id-integrity"))?, value };
                copy_controls(&self.connection, controls.tx(), &change, &mut || progress.poll())?;
                projection::validate_received(controls.tx(), &change.key, &change.value)?;
                controls.row()?;
                progress.advance()
            })?;
            controls.commit()?;
            progress.begin("project", Some(count * 4))?;
            project_source(&isolated, &self.repository_root, &changes, &header.request_id, &mut progress)?;
            let statuses = stored_status_digest_observed(&isolated, "incoming", &mut || progress.advance())?;
            isolated.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")?;
            drop(isolated);
            let id = format!("staging-{}", uuid::Uuid::new_v4());
            let autocheckpoint: i64 = self.connection.query_row("PRAGMA wal_autocheckpoint", [], |row| row.get(0))?;
            self.connection.pragma_update(None, "wal_autocheckpoint", 0)?;
            #[cfg(test)]
            crate::test_process::watch_commits(&self.connection);
            let copied = (|| -> StoreResult<()> {
                self.connection.execute("ATTACH DATABASE ?1 AS binding_incoming", [path.to_string_lossy().as_ref()])?;
                let copied = (|| -> StoreResult<()> {
                    let tx = self.connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
                    super::commit::begin_generation(&tx, &id)?;
                    let mut rows = 0;
                    let copied = || GENERATION_STORAGE.iter().filter(|(_, rows)| *rows != GenerationRows::History);
                    for &(table, _) in copied() {
                        rows += tx.query_row(&format!("SELECT count(*) FROM binding_incoming.{table} WHERE generation='incoming'"), [], |row| row.get::<_,i64>(0))? as u64;
                    }
                    progress.begin("copy", Some(rows))?;
                    for &(table, _) in copied() {
                        copy_binding_table_observed(&tx, table, &id, &mut || progress.advance())?;
                    }
                    // The proof visits one released row per stored root, record and row.
                    let mut checked = 0;
                    for table in LOGICAL_V1_TABLES {
                        let stored = if table.name == "root" { "library_roots" } else { table.name };
                        checked += tx.query_row(&format!("SELECT count(*) FROM {stored} WHERE generation=?1"), [&id], |row| row.get::<_,i64>(0))? as u64;
                    }
                    progress.begin("check", Some(checked))?;
                    let catalog_digest = catalog_digest_observed(&tx, &id, &mut || progress.advance())?;
                    tx.execute("INSERT INTO lww_binding_sources VALUES(?1,?2,?3,?4,?5,?6,?7,?8)", params![header.request_id,id,header.binding_authority.0.to_string(),inspection_id,digest,admitted_upper_ms.0.to_string(),statuses,catalog_digest])?;
                    tx.execute("INSERT INTO lww_binding_source_units SELECT ?1,key,stamp,value,status FROM binding_incoming.lww_binding_source_units WHERE staging_id='incoming'", [&id])?;
                    tx.execute("INSERT INTO lww_binding_stages VALUES(?1,?2,?3,?4,NULL,?5)", params![id,inspection_id,header.request_id,digest,catalog_digest])?;
                    tx.commit()?;
                    Ok(())
                })();
                let detached = self.connection.execute_batch("DETACH DATABASE binding_incoming");
                copied?;
                detached?;
                Ok(())
            })();
            let removed = temporary.close();
            let checkpoint = if removed.is_ok() {
                crate::persistent_store::without_waiting(&self.connection, ||
                    Ok(self.connection.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")?))
            } else { Ok(()) };
            let restored = self.connection.pragma_update(None, "wal_autocheckpoint", autocheckpoint);
            #[cfg(test)]
            crate::test_process::watch_commits(&self.connection);
            copied?;
            removed?;
            checkpoint?;
            restored?;
            id
        };
        #[cfg(test)]
        if FAIL_AFTER_STAGE_COPY.with(|fail| fail.replace(false)) { return Err(error("synthetic-after-binding-copy")); }
        // The stage is durable here, so a cancellation must not turn it into a failure.
        self.prepare_replace_commit(&staging_id, None)?;
        Ok(BindingUnitStage { staging_id, source_digest: digest })
    }
}

fn project_source(db: &Connection, root: &Path, changes: &super::FrozenRows, version: &str, progress: &mut StagingObserver<'_>) -> StoreResult<()> {
    let mut batches = ScratchBatches::begin(db)?;
    changes.visit(false, |key, stamp, value, _| {
        if !is_device(&key) { put_unit(batches.tx(), &key, &stamp.ok_or_else(|| error("request-id-integrity"))?, &value, version, None)?; }
        batches.row()?;
        progress.advance()
    })?;
    let mut statement = changes.db.prepare(&format!("SELECT key,value FROM rows ORDER BY {}", super::intent_rows::BINDING_ORDER))?;
    let mut rows = statement.query([])?;
    let mut pending_detail: Option<(String, serde_json::Value)> = None;
    while let Some(row) = rows.next()? {
        let tx = batches.tx();
        let key = wire(row.get::<_,String>(0)?.try_into())?;
        let value: UnitValue = serde_json::from_str(&row.get::<_,String>(1)?)?;
        let character = projection::character_detail_key(&key);
        if pending_detail.as_ref().map(|(id, _)| id) != character.as_ref() {
            if let Some((_, detail)) = pending_detail.take() {
                super::commit::put_character_detail(tx, "incoming", &detail)?;
                let bytes = query::record_bytes(tx, "incoming", query::character_owner(detail["chaId"].as_str().unwrap()))?;
                batches.written(bytes)?;
            }
        }
        let tx = batches.tx();
        if !is_device(&key) {
            let hard_delete = key.components()[0] == "exists" && matches!(value, UnitValue::Deleted);
            if parent_status(tx, &key)? == "ready" || hard_delete {
                if let Some(id) = character {
                    if pending_detail.is_none() {
                        let detail = projection::character_detail(tx, "incoming", &id)?;
                        pending_detail = Some((id, detail));
                    }
                    if let Some((_, detail)) = pending_detail.as_mut() {
                        projection::patch_character_detail(tx, detail, &key, &value)?;
                    }
                } else {
                    projection::apply(tx, "incoming", &key, &value)?;
                    let p = key.components();
                    if p[0] == "exists" && p[1] == "conversation" {
                        let bytes = query::record_bytes(tx, "incoming", query::character_owner(&p[2]))?;
                        batches.written(bytes)?;
                    }
                }
            }
        }
        batches.row()?;
        progress.advance()?;
    }
    if let Some((_, detail)) = pending_detail {
        super::commit::put_character_detail(batches.tx(), "incoming", &detail)?;
        let bytes = query::record_bytes(batches.tx(), "incoming", query::character_owner(detail["chaId"].as_str().unwrap()))?;
        batches.written(bytes)?;
    }
    let affected = super::FrozenRows::new(root)?;
    changes.visit(false, |key, stamp, value, _| {
        let status = if is_device(&key) { "ready" } else { parent_status(batches.tx(), &key)? };
        if status == "ready" && projection::known(&key) && !is_device(&key) {
            affected.insert(super::intent_rows::replacement_row(&key, &value, false)?)?;
        }
        batches.tx().execute("INSERT INTO lww_binding_source_units VALUES('incoming',?1,?2,?3,?4)", params![key.as_str(),serde_json::to_string(&stamp.ok_or_else(|| error("request-id-integrity"))?)?,serde_json::to_string(&value)?,status])?;
        batches.row()?;
        progress.advance()
    })?;
    // Order scopes are known only after this pass, so it reports time rather than work.
    affected.visit_order_scopes(&mut |key| {
        if let Some(key) = key {
            // Root writes need the batch transaction, so the scope is charged once it is done.
            let mut charged = 0;
            projection::refresh_orders_charged(batches.tx(), "incoming", &[key], Some(&mut |bytes| {
                charged += bytes;
                progress.poll()
            }))?;
            batches.written(charged)?;
        }
        progress.poll()
    })?;
    batches.commit()
}

fn copy_required_object(source: &Connection, target: &Connection, hash: &str) -> StoreResult<Vec<u8>> {
    let bytes = message_pages::object_body(source, hash)?.ok_or_else(|| error("binding-control-missing"))?;
    message_pages::put_object(target, hash, &bytes)?;
    Ok(bytes)
}

fn copy_controls(source: &Connection, target: &Connection, change: &Change, observe: &mut dyn FnMut() -> StoreResult<()>) -> StoreResult<()> {
    let UnitValue::Object { descriptor, .. } = &change.value else { return Ok(()); };
    for (root, relations) in [(&descriptor.dependency_root, false), (&descriptor.relation_root, true)] {
        if let Some(root) = root {
            copy_reference_tree(source, target, root, relations, 0, &mut BTreeSet::new(), observe)?;
        }
    }
    if !projection::known(&change.key) { return Ok(()); }
    match change.key.components()[0].as_str() {
        "messages" => {
            let bytes = copy_required_object(source, target, &descriptor.object_hash)?;
            let manifest = {
                let result = risunest_external_storage_format::message_pages::MessageManifest::decode(&bytes);
                #[cfg(test)]
                crate::persistent_store::hash_work::decoded("native_manifest_decode_identity", &bytes, &result);
                result
            }.map_err(error)?;
            for page in manifest.pages { copy_required_object(source, target, &page.hash)?; observe()?; }
        }
        "archive" => { copy_required_object(source, target, &descriptor.object_hash)?; }
        _ => {
            // Copy exactly the controls the validator reads. A plugin's raw binary
            // parts are admitted later, when its device row is applied.
            crate::persistent_store::value_parts::stream_stored(&change.value, |hash| {
                observe()?;
                copy_required_object(source, target, hash)
            }, &mut std::io::sink())?;
        }
    }
    Ok(())
}

fn copy_reference_tree(
    source: &Connection, target: &Connection, hash: &str, relations: bool, depth: usize,
    seen: &mut BTreeSet<String>, observe: &mut dyn FnMut() -> StoreResult<()>,
) -> StoreResult<(String, String, usize)> {
    if depth >= MAX_TREE_DEPTH || !seen.insert(hash.into()) || seen.len() > MAX_DESCRIPTOR_REFERENCES {
        return Err(error("invalid-reference-tree"));
    }
    let body = copy_required_object(source, target, hash)?;
    let page: ReferencePage = wire(canonical::decode(&body, MAX_METADATA_BYTES))?;
    wire(page.validate())?;
    observe()?;
    match page {
        ReferencePage::Branches { children } => {
            let mut first = None;
            let mut last: Option<String> = None;
            let mut count = 0usize;
            for child in children {
                let (child_first, child_last, child_count) = copy_reference_tree(source, target, &child, relations, depth + 1, seen, observe)?;
                if last.as_ref().is_some_and(|last| last >= &child_first) { return Err(error("unordered-references")); }
                count = count.checked_add(child_count).filter(|count| *count <= MAX_DESCRIPTOR_REFERENCES).ok_or_else(|| error("invalid-reference-tree"))?;
                first.get_or_insert(child_first);
                last = Some(child_last);
            }
            Ok((first.unwrap(), last.unwrap(), count))
        }
        ReferencePage::Objects { hashes } if !relations => Ok((hashes.first().unwrap().clone(), hashes.last().unwrap().clone(), hashes.len())),
        ReferencePage::Relations { keys } if relations => Ok((keys.first().unwrap().clone(), keys.last().unwrap().clone(), keys.len())),
        _ => Err(error("reference-kind-mismatch")),
    }
}

/// A stage that a binding received; only a target replacement may activate it.
pub(in crate::persistent_store) fn is_binding_stage(db: &Connection, staging_id: &str) -> StoreResult<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM lww_binding_stages WHERE staging_id=?1) OR EXISTS(SELECT 1 FROM lww_binding_sources WHERE staging_id=?1)",
        [staging_id], |row| row.get(0),
    )?)
}

pub(in crate::persistent_store) fn binding_source_rows(db: &Connection, root: &Path, staging_id: &str) -> StoreResult<super::FrozenRows> {
    binding_source_rows_observed(db, root, staging_id, &mut || Ok(()))
}

fn binding_source_rows_observed(db: &Connection, root: &Path, staging_id: &str, observe: &mut dyn FnMut() -> StoreResult<()>) -> StoreResult<super::FrozenRows> {
    let frozen = super::FrozenRows::new(root)?;
    let mut statement = db.prepare("SELECT key,stamp,value FROM lww_binding_source_units WHERE staging_id=?1 ORDER BY key")?;
    let mut rows = statement.query([staging_id])?;
    while let Some(row) = rows.next()? {
        let key: String = row.get(0)?;
        let _: UnitKey = wire(key.clone().try_into())?;
        frozen.insert(super::intent_rows::RowText { key, stamp: Some(row.get(1)?), value: row.get(2)?, source_override: false })?;
        observe()?;
    }
    Ok(frozen)
}

pub(in crate::persistent_store) fn source_digest_rows(changes: &super::FrozenRows) -> StoreResult<String> {
    source_digest_rows_observed(changes, &mut || Ok(()))
}

fn source_digest_rows_observed(changes: &super::FrozenRows, observe: &mut dyn FnMut() -> StoreResult<()>) -> StoreResult<String> {
    let mut writer = HashWriter(Sha256::new(), #[cfg(test)] "binding_source_proof");
    #[cfg(test)]
    crate::persistent_store::hash_work::begin("binding_source_proof");
    writer.write_all(b"risunest.lww-binding-source/v1\0")?;
    writer.write_all(b"[")?;
    let mut first = true;
    changes.visit(false, |key, stamp, value, _| {
        if !first { writer.write_all(b",")?; }
        first = false;
        serde_json::to_writer(&mut writer, &Change { key, stamp: stamp.ok_or_else(|| error("request-id-integrity"))?, value })?;
        observe()
    })?;
    writer.write_all(b"]")?;
    Ok(hex::encode(writer.0.finalize()))
}

fn stored_status_digest_observed(db: &Connection, staging_id: &str, observe: &mut dyn FnMut() -> StoreResult<()>) -> StoreResult<String> {
    let mut writer = HashWriter(Sha256::new(), #[cfg(test)] "binding_status_proof");
    #[cfg(test)]
    crate::persistent_store::hash_work::begin("binding_status_proof");
    writer.write_all(b"risunest.lww-binding-status/v1\0")?;
    writer.write_all(b"[")?;
    let mut first = true;
    let mut statement = db.prepare("SELECT key,status FROM lww_binding_source_units WHERE staging_id=?1 ORDER BY key")?;
    let mut rows = statement.query([staging_id])?;
    while let Some(row) = rows.next()? {
        if !first { writer.write_all(b",")?; }
        first = false;
        serde_json::to_writer(&mut writer, &(row.get::<_,String>(0)?, row.get::<_,String>(1)?))?;
        observe()?;
    }
    writer.write_all(b"]")?;
    Ok(hex::encode(writer.0.finalize()))
}

pub(in crate::persistent_store) fn validate_binding_source(db: &Connection, root: &Path, staging_id: &str, header: &Header, received: &[Change]) -> StoreResult<()> {
    let rows = super::FrozenRows::new(root)?;
    for change in received { rows.insert(super::intent_rows::target_row(change)?)?; }
    validate_binding_source_rows(db, root, staging_id, header, &rows)
}

pub(in crate::persistent_store) fn validate_binding_source_rows(db: &Connection, root: &Path, staging_id: &str, header: &Header, received: &super::FrozenRows) -> StoreResult<()> {
    validate_binding_source_rows_observed(db, root, staging_id, header, received, &mut || Ok(()))
}

fn validate_binding_source_rows_observed(db: &Connection, root: &Path, staging_id: &str, header: &Header, received: &super::FrozenRows, observe: &mut dyn FnMut() -> StoreResult<()>) -> StoreResult<()> {
    let source: Option<(String,String,String,String,String)> = db.query_row("SELECT request_id,source_digest,status_digest,authority,inspection_id FROM lww_binding_sources WHERE staging_id=?1", [staging_id], |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?,row.get(4)?))).optional()?;
    let (request_id,digest,expected_status,authority,inspection) = source.ok_or_else(|| error("binding-source-missing"))?;
    let receipt: Option<(String,String,String,String)> = db.query_row("SELECT s.receive_id,s.inspection_id,i.source_authority,s.changes FROM lww_binding_stages s JOIN lww_binding_inspections i USING(inspection_id) WHERE s.staging_id=?1", [staging_id], |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?))).optional()?;
    let (receive_id,receipt_inspection,source_authority,encoded_digest) = receipt.ok_or_else(|| error("binding-source-association"))?;
    let original_authority: DecimalU64 = wire(authority.clone().try_into())?;
    if receive_id != request_id || receipt_inspection != inspection || source_authority != authority || encoded_digest != digest
        || (header.binding_authority != original_authority && original_authority.0.checked_add(1) != Some(header.binding_authority.0)) {
        return Err(error("binding-source-association"));
    }
    if request_id != header.request_id || source_digest_rows_observed(received, observe)? != digest
        || source_digest_rows_observed(&binding_source_rows_observed(db, root, staging_id, observe)?, observe)? != digest
        || stored_status_digest_observed(db, staging_id, observe)? != expected_status {
        return Err(error("binding-source-integrity"));
    }
    Ok(())
}

#[cfg(test)]
thread_local! { static FAIL_AFTER_STAGE_COPY: std::cell::Cell<bool> = const { std::cell::Cell::new(false) }; }
#[cfg(test)]
thread_local! { static STAGE_SCRATCH: std::cell::RefCell<Option<std::path::PathBuf>> = const { std::cell::RefCell::new(None) }; }
#[cfg(test)]
thread_local! { static REPORT_INTERVAL: std::cell::Cell<std::time::Duration> = const { std::cell::Cell::new(STAGING_REPORT_INTERVAL) }; }
#[cfg(test)]
thread_local! { static SCRATCH_BATCH_LIMITS: std::cell::Cell<(i64, i64)> = const { std::cell::Cell::new((SCRATCH_BATCH_ROWS, SCRATCH_BATCH_BYTES)) }; }

pub(in crate::persistent_store) fn seed_binding_holds(tx: &Transaction<'_>, staging_id: &str, header: &Header) -> StoreResult<()> {
    tx.execute("INSERT INTO lww_receive_rows(request_id,key,stamp,value,status) SELECT ?2,key,stamp,value,'held' FROM lww_binding_source_units WHERE staging_id=?1 AND status='held'", params![staging_id,header.request_id])?;
    Ok(())
}

#[cfg(test)]
#[path = "lww_binding_stage_tests.rs"]
mod tests;

#[cfg(test)]
mod hash_work_tests {
    use super::*;
    use crate::persistent_store::hash_work::{reset_hash_work, take_hash_work, DomainWork};
    #[test]
    fn digest_prefixes_streamed_json_and_repeated_invocations_are_counted() {
        let changes: Vec<&Change> = vec![];
        let statuses = [("key", "held")];
        let source_bytes = b"risunest.lww-binding-source/v1\0".len() + serde_json::to_vec(&changes).unwrap().len();
        let status_bytes = b"risunest.lww-binding-status/v1\0".len() + serde_json::to_vec(&statuses).unwrap().len();
        reset_hash_work();
        source_digest(&changes).unwrap(); source_digest(&changes).unwrap(); status_digest(&statuses).unwrap();
        let work = take_hash_work();
        assert_eq!(work.domains["binding_source_proof"], DomainWork { calls: 2, bytes: 2 * source_bytes as u64 });
        assert_eq!(work.domains["binding_status_proof"], DomainWork { calls: 1, bytes: status_bytes as u64 });
        assert!(work.incomplete.is_empty());
        assert!(take_hash_work().domains.is_empty());
    }
}
