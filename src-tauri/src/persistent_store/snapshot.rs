use super::portable::GenerationReader;
use super::record_fields::{RecordFamily, RecordOwner};
use super::snapshot_archive::Archive;
use super::{
    active_generation, current_revision, CheckpointMode, ReadTarget, SnapshotCreated, SnapshotInfo,
    StoreError, StoreResult, DATABASE_FILE,
};
use crate::asset_repository::migration_gc::AssetRootSet;
use crate::asset_repository::PayloadCas;
use crate::local_backup::CancellationProbe;
use rusqlite::{Connection, OpenFlags, OptionalExtension, Transaction};
use std::{
    collections::{BTreeSet, HashMap},
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use uuid::Uuid;

const MIN_SNAPSHOT_BYTES: u64 = 512 * 1024 * 1024;
/// The most snapshots kept, and the keep count when a caller names none.
const MAX_SNAPSHOTS: usize = 8;
const UNSCANNABLE_BLOCKER: &str = "record-unscannable";
const CAS_PHYSICAL_PREFIX: &str = "assets/objects/";
const URL_SCHEMES: [&str; 3] = ["risuasset:", "http:", "https:"];
const COLD_STORAGE_HEADER: &str = "\u{ef01}COLDSTORAGE\u{ef01}";

#[cfg(test)]
thread_local! {
    pub(super) static ASSET_ROOT_SCANS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[derive(Default)]
pub(crate) struct ActiveReaderRegistry {
    count: AtomicUsize,
    deferred_asset_inventories: AtomicUsize,
    detached_asset_roots: Mutex<HashMap<String, AssetRootSet>>,
}

impl ActiveReaderRegistry {
    /// Short local captures pin their referenced objects incrementally. During
    /// that interval GC/eviction must defer instead of rescanning the full asset
    /// library on every small edit. Register under the repository mutation lock.
    pub(crate) fn defer_asset_inventory(self: &Arc<Self>) -> DeferredAssetInventory {
        self.deferred_asset_inventories
            .fetch_add(1, Ordering::SeqCst);
        DeferredAssetInventory(Arc::clone(self))
    }
    fn register(&self) {
        self.count.fetch_add(1, Ordering::SeqCst);
    }

    fn release(&self) {
        let previous = self.count.fetch_sub(1, Ordering::SeqCst);
        debug_assert!(previous > 0, "active reader registry underflow");
    }

    pub(crate) fn active_count(&self) -> usize {
        self.count.load(Ordering::SeqCst)
    }

    fn publish_detached_asset_roots(&self, lease: &str, roots: AssetRootSet) -> StoreResult<()> {
        self.detached_asset_roots
            .lock()
            .map_err(|error| StoreError::Store {
                message: format!("active reader roots mutex poisoned: {error}"),
            })?
            .insert(lease.to_owned(), roots);
        Ok(())
    }

    fn remove_detached_asset_roots(&self, lease: &str) {
        if let Ok(mut roots) = self.detached_asset_roots.lock() {
            roots.remove(lease);
        }
    }

    /// A local capture is between writing its bodies and registering them.
    pub(crate) fn asset_inventory_deferred(&self) -> bool {
        self.deferred_asset_inventories.load(Ordering::SeqCst) > 0
    }

    pub(crate) fn detached_asset_roots(&self) -> StoreResult<Vec<AssetRootSet>> {
        if self.deferred_asset_inventories.load(Ordering::SeqCst) > 0 {
            return Err(StoreError::AssetInventoryBusy);
        }
        Ok(self
            .detached_asset_roots
            .lock()
            .map_err(|error| StoreError::Store {
                message: format!("active reader roots mutex poisoned: {error}"),
            })?
            .values()
            .cloned()
            .collect())
    }
}

pub(crate) struct DeferredAssetInventory(Arc<ActiveReaderRegistry>);
impl Drop for DeferredAssetInventory {
    fn drop(&mut self) {
        let previous = self
            .0
            .deferred_asset_inventories
            .fetch_sub(1, Ordering::SeqCst);
        debug_assert!(previous > 0);
    }
}

pub(crate) struct RevisionReadLease {
    pub(crate) connection: Connection,
    pub(crate) target: ReadTarget,
    lease: String,
    repository_root: PathBuf,
    active_readers: Arc<ActiveReaderRegistry>,
    transaction_open: bool,
    /// The page document that acquired the lease, when it named one.
    pub(crate) owner: Option<String>,
    #[cfg(test)]
    pub(crate) acquired_at: Instant,
}

impl RevisionReadLease {
    pub(crate) fn active_readers(&self) -> Arc<ActiveReaderRegistry> {
        Arc::clone(&self.active_readers)
    }

    pub(crate) fn publish_detached_asset_roots(&self) -> StoreResult<()> {
        let roots = collect_asset_roots(&self.connection)?;
        self.active_readers
            .publish_detached_asset_roots(&self.lease, roots)
    }

    pub(crate) fn publish_detached_gallery_file_root(&self, kind: &str, key: &str) -> StoreResult<()> {
        let mut roots = AssetRootSet::default();
        if let Some(alias) = super::query::read_asset_alias(&self.connection, kind, key, &self.target)? {
            if let Some(hash) = alias.value.object_hash {
                roots.object_hashes.insert(hash);
            }
        }
        self.active_readers.publish_detached_asset_roots(&self.lease, roots)
    }

    #[cfg(feature = "native-official-publication")]
    pub(crate) fn asset_roots(&self) -> StoreResult<AssetRootSet> {
        collect_asset_roots_for_generation(&self.connection, &self.target.generation)
    }
}

impl Drop for RevisionReadLease {
    fn drop(&mut self) {
        if self.transaction_open {
            let _ = self.connection.execute_batch("ROLLBACK");
        }
        self.active_readers.remove_detached_asset_roots(&self.lease);
        self.active_readers.release();
    }
}

fn prepare_restore_candidate(
    repository_root: &Path,
    persistent_dir: &Path,
    target: &Path,
    probe: &dyn CancellationProbe,
) -> StoreResult<PathBuf> {
    let candidate = persistent_dir.join(format!(
        "{DATABASE_FILE}.restore-candidate-{}",
        Uuid::new_v4()
    ));
    fs::copy(target, &candidate)
        .map_err(|error| path_error("copy restore candidate", &candidate, error))?;

    let result = (|| -> StoreResult<()> {
        convert_released_candidate(&candidate, probe)?;
        let mut connection = crate::sqlite_open::open(&candidate)?;
        super::schema::initialize(&mut connection)?;
        // A snapshot can hold a partly purged retired library, which restore never reads.
        while super::commit::purge_retired_batch(&mut connection, 4096)? {
            cancelled(probe)?;
        }
        let transaction = connection.transaction()?;
        super::message_pages::accept_copied_database(&transaction)?;
        super::lww::repair_character_summaries(&transaction, &active_generation(&transaction)?)?;
        transaction.commit()?;
        let generation = active_generation(&connection)?;
        let reader = open_generation_reader(&candidate, &generation)?;
        super::portable_validation::validate_records(reader.source(), probe)?;
        drop(reader);
        let transaction = connection.transaction()?;
        super::stale_owner_heads::release_stale(&transaction, repository_root, &generation)?;
        transaction.commit()?;
        let integrity: String = interrupt_on_cancel(&connection, probe, || {
            Ok(connection.query_row("PRAGMA integrity_check", [], |row| row.get(0))?)
        })?;
        if integrity != "ok" {
            return Err(validation("migrated snapshot integrity check failed"));
        }
        checkpoint(&connection, CheckpointMode::Truncate)?;
        drop(connection);
        fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&candidate)?
            .sync_all()?;
        Ok(())
    })();

    if result.is_err() {
        if let Err(error) = remove_database_files(&candidate) {
            crate::nlog!(
                "warn",
                "persistent restore candidate cleanup skipped: {error}"
            );
        }
    }
    result?;
    Ok(candidate)
}

/// Brings a snapshot of the released layout to the split layout on its private copy, before
/// anything reads it as a library.
fn convert_released_candidate(candidate: &Path, probe: &dyn CancellationProbe) -> StoreResult<()> {
    let upgrade = super::upgrade_v2::upgrade_library(
        candidate,
        &super::upgrade_v2::UpgradeContext {
            retained_stage: None,
            available_space: &|path| fs2::available_space(path),
        },
        &mut |_| cancelled(probe),
    )?;
    match upgrade {
        super::upgrade_v2::Upgrade::NotNeeded | super::upgrade_v2::Upgrade::Upgraded => Ok(()),
        super::upgrade_v2::Upgrade::NoSpace { .. } => Err(StoreError::Store {
            message: "There is not enough free space to restore the snapshot".to_owned(),
        }),
        super::upgrade_v2::Upgrade::Busy => Err(StoreError::Store {
            message: "Another connection has the snapshot copy open, so it was not restored".to_owned(),
        }),
    }
}

/// What the device database names among the library's temporary rows: the stages, binding
/// inspections and request IDs of unfinished intents, the stages and inspections of new-device
/// authorizations, and the binding authority unless an unfinished intent may be changing it.
pub(super) struct Named {
    pub(super) unfinished: BTreeSet<String>,
    pub(super) authorized: BTreeSet<String>,
    pub(super) authority: Option<String>,
    /// An unfinished intent or an authorization that cannot be read. Its request ID still names
    /// binding and restore stages, but any plain stage or inspection may be its own.
    pub(super) damaged: bool,
}

impl Named {
    pub(super) fn read(device: &Connection) -> StoreResult<Self> {
        let ids = |sql: &str| -> StoreResult<BTreeSet<String>> {
            let named = device.prepare(sql)?.query_map([], |row| row.get::<_, Option<String>>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(named.into_iter().flatten().collect())
        };
        let damaged: bool = device.query_row(
            "SELECT EXISTS(SELECT 1 FROM lww_intents WHERE complete=0 AND NOT json_valid(body))
             OR EXISTS(SELECT 1 FROM lww_new_device_authorizations WHERE NOT json_valid(selection_change))",
            [], |row| row.get(0),
        )?;
        Ok(Self {
            unfinished: ids(
                "SELECT request_id FROM lww_intents WHERE complete=0
                 UNION SELECT json_extract(body,'$.staging_id') FROM lww_intents WHERE complete=0 AND json_valid(body)
                 UNION SELECT json_extract(body,'$.change.inspectionId') FROM lww_intents WHERE complete=0 AND json_valid(body)
                 UNION SELECT json_extract(body,'$.selection_change.inspectionId') FROM lww_intents WHERE complete=0 AND json_valid(body)",
            )?,
            authorized: ids(
                "SELECT staging_id FROM lww_new_device_authorizations
                 UNION SELECT json_extract(selection_change,'$.inspectionId') FROM lww_new_device_authorizations
                 WHERE json_valid(selection_change)",
            )?,
            authority: ids(
                "SELECT binding_authority FROM lww_clock WHERE singleton=1 AND NOT EXISTS(SELECT 1 FROM lww_intents
                 WHERE complete=0 AND (NOT json_valid(body) OR json_extract(body,'$.kind') IN ('switch','newDevice')))",
            )?.pop_first(),
            damaged,
        })
    }

    pub(super) fn contains(&self, id: &str) -> bool {
        self.unfinished.contains(id) || self.authorized.contains(id)
    }
}

/// Deletes the rows of a snapshot restore stage.
pub(super) fn forget_restore_stage(db: &Connection, stage_id: &str) -> StoreResult<()> {
    for table in ["snapshot_restore_payloads", "snapshot_restore_body_jobs", "snapshot_restore_stages"] {
        db.execute(&format!("DELETE FROM {table} WHERE stage_id=?1"), [stage_id])?;
    }
    Ok(())
}

/// The last stage using an inspection releases it when the caller cancels or activates the stage.
pub(super) fn finish_binding_stage(db: &Connection, staging_id: &str) -> StoreResult<()> {
    let inspections = db.prepare(
        "SELECT inspection_id FROM lww_binding_sources WHERE staging_id=?1
         UNION SELECT inspection_id FROM lww_binding_stages WHERE staging_id=?1",
    )?.query_map([staging_id], |row| row.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
    forget_binding_stage(db, staging_id)?;
    for inspection in inspections {
        super::sync_selection::forget_unused_inspection(db, &inspection)?;
    }
    Ok(())
}

fn forget_binding_stage(db: &Connection, staging_id: &str) -> StoreResult<()> {
    for table in ["lww_binding_source_units", "lww_binding_sources", "lww_binding_stages"] {
        db.execute(&format!("DELETE FROM {table} WHERE staging_id=?1"), [staging_id])?;
    }
    Ok(())
}

/// Deletes the binding and snapshot restore rows of stages that no request activated and that
/// nothing names, and retires their generations; then the binding inspections that no stage,
/// switch request or name refers to. Both layouts hold these tables.
pub(super) fn abandon_stages(
    tx: &Transaction<'_>,
    active: Option<&str>,
    retained_stage: Option<&str>,
    named: &Named,
) -> StoreResult<()> {
    let stages = tx
        .prepare(
            "SELECT staging_id,receive_id,inspection_id FROM lww_binding_stages
             UNION SELECT staging_id,request_id,inspection_id FROM lww_binding_sources
             UNION SELECT stage_id,request_id,'' FROM snapshot_restore_stages WHERE state='staged'",
        )?
        .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (stage, request, inspection) in stages {
        let activated: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM lww_requests WHERE request_id=?1)", [&request], |row| row.get(0),
        )?;
        if activated || active == Some(stage.as_str()) || retained_stage == Some(stage.as_str())
            || [&stage, &request, &inspection].into_iter().any(|id| named.contains(id))
        {
            continue;
        }
        forget_binding_stage(tx, &stage)?;
        forget_restore_stage(tx, &stage)?;
        if super::commit::generation_state(tx, &stage)?.as_deref() == Some("staging") {
            super::commit::retire_generation(tx, &stage)?;
        }
    }
    if named.damaged {
        return Ok(());
    }
    let inspections = tx
        .prepare(
            "SELECT inspection_id FROM lww_binding_inspections
             WHERE inspection_id NOT IN (SELECT inspection_id FROM lww_binding_stages)
             AND inspection_id NOT IN (SELECT inspection_id FROM lww_binding_sources)
             AND inspection_id NOT IN (SELECT json_extract(change,'$.inspectionId') FROM lww_binding_switch_requests
                 WHERE json_extract(change,'$.inspectionId') IS NOT NULL)",
        )?
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for inspection in inspections.iter().filter(|inspection| !named.contains(inspection)) {
        tx.execute("DELETE FROM lww_binding_inspections WHERE inspection_id=?1", [inspection])?;
    }
    Ok(())
}

/// Closes what a process left between an activation and the step after it: a snapshot restore
/// stage is marked committed and its source units cleared, and the rows of a binding stage are
/// deleted, unless an unfinished intent still names the stage. Older switch requests go as
/// well, unless an unfinished intent names them: a retry is answered for the latest one.
fn close_activated_stages(tx: &Transaction<'_>, named: &Named) -> StoreResult<()> {
    // Older versions left the inventory and completed job behind after releasing the copy.
    tx.execute("DELETE FROM snapshot_restore_payloads WHERE stage_id IN
        (SELECT stage_id FROM snapshot_restore_body_jobs WHERE complete=1)", [])?;
    tx.execute("DELETE FROM snapshot_restore_body_jobs WHERE complete=1", [])?;
    let restores = tx
        .prepare(
            "SELECT s.stage_id,s.request_id,r.revision FROM snapshot_restore_stages s JOIN lww_requests r ON r.request_id=s.request_id
             WHERE s.state='staged'",
        )?
        .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, i64>(2)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let unnamed = |stage: &str, request: &str| !named.unfinished.contains(stage) && !named.unfinished.contains(request);
    for (stage, _, revision) in restores.into_iter().filter(|(stage, request, _)| unnamed(stage, request)) {
        tx.execute("UPDATE snapshot_restore_stages SET state='committed',revision=?2 WHERE stage_id=?1", rusqlite::params![stage, revision])?;
        super::lww::clear_replacement_source(tx, &stage, None)?;
    }
    let bindings = tx
        .prepare("SELECT s.staging_id,s.receive_id FROM lww_binding_stages s JOIN lww_requests r ON r.request_id=s.receive_id")?
        .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (stage, _) in bindings.iter().filter(|(stage, request)| unnamed(stage, request)) {
        forget_binding_stage(tx, stage)?;
    }
    let switches = tx
        .prepare("SELECT request_id FROM lww_binding_switch_requests ORDER BY rowid DESC")?
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for request in switches.iter().skip(1).filter(|request| !named.unfinished.contains(*request)) {
        tx.execute("DELETE FROM lww_binding_switch_requests WHERE request_id=?1", [request])?;
        tx.execute("DELETE FROM lww_binding_switch_retained WHERE request_id=?1", [request])?;
    }
    Ok(())
}

pub(super) fn sweep_temporary_generations(
    connection: &mut Connection,
    retained_stage: Option<&str>,
    named: &Named,
) -> StoreResult<()> {
    let transaction = connection.transaction()?;
    if let Some(retained_stage) = retained_stage {
        let exists: bool = transaction.query_row(
            "SELECT EXISTS(SELECT 1 FROM library_roots WHERE generation=?1)",
            [retained_stage],
            |row| row.get(0),
        )?;
        if !exists {
            return Err(StoreError::Validation {
                message: "Native portable restore stage is missing".into(),
            });
        }
    }
    let legacy_generations = {
        let mut statement = transaction.prepare("SELECT generation FROM snapshot_leases")?;
        let generations = statement
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        generations
    };
    transaction.execute("DELETE FROM snapshot_leases", [])?;
    let active = active_generation(&transaction)?;
    close_activated_stages(&transaction, named)?;
    abandon_stages(&transaction, Some(&active), retained_stage, named)?;
    if let Some(authority) = &named.authority {
        super::lww::forget_other_authorities(&transaction, authority)?;
    }
    let mut statement = transaction.prepare(
        "SELECT id FROM generations WHERE state = 'staging'
         UNION SELECT generation FROM library_roots
         WHERE generation NOT IN (SELECT id FROM generations)",
    )?;
    let mut stale = statement
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    drop(statement);
    stale.extend(legacy_generations);
    stale.sort();
    stale.dedup();
    for generation in stale {
        let binding_stage: bool = transaction.query_row(
            "SELECT EXISTS(SELECT 1 FROM lww_binding_sources s JOIN lww_binding_stages b
             ON b.staging_id=s.staging_id AND b.receive_id=s.request_id AND b.inspection_id=s.inspection_id
             WHERE s.staging_id=?1)",
            [&generation], |row| row.get(0),
        )?;
        let snapshot_stage: bool = transaction.query_row("SELECT EXISTS(SELECT 1 FROM snapshot_restore_stages WHERE stage_id=?1 AND state='staged')",[&generation],|row|row.get(0))?;
        if generation != active && retained_stage != Some(generation.as_str()) && !binding_stage && !snapshot_stage
            && !named.contains(&generation) && !named.damaged
        {
            super::commit::retire_generation(&transaction, &generation)?;
        }
    }
    transaction.commit()?;
    Ok(())
}

pub(super) fn acquire_revision(
    database_path: &Path,
    revision: i64,
    active_readers: Arc<ActiveReaderRegistry>,
) -> StoreResult<(String, RevisionReadLease)> {
    let repository_root = repository_root_from_database_path(database_path)?;
    let connection = open_revision_reader(database_path)?;
    #[cfg(test)]
    let acquired_at = Instant::now();
    let target = (|| -> StoreResult<ReadTarget> {
        let actual = current_revision(&connection)?;
        if actual != revision {
            return Err(StoreError::RevisionConflict {
                expected: revision,
                actual,
            });
        }
        let generation = active_generation(&connection)?;
        let root_exists = connection
            .query_row(
                "SELECT 1 FROM library_roots WHERE generation = ?1",
                [&generation],
                |_| Ok(()),
            )
            .optional()?
            .is_some();
        if !root_exists {
            return Err(StoreError::RevisionConflict {
                expected: revision,
                actual,
            });
        }
        Ok(ReadTarget {
            revision,
            generation,
        })
    })();
    let target = match target {
        Ok(target) => target,
        Err(error) => {
            let _ = connection.execute_batch("ROLLBACK");
            return Err(error);
        }
    };
    let lease = format!("snapshot-{revision}-{}", Uuid::new_v4());
    active_readers.register();
    Ok((
        lease.clone(),
        RevisionReadLease {
            connection,
            target,
            lease,
            repository_root,
            active_readers,
            transaction_open: true,
            owner: None,
            #[cfg(test)]
            acquired_at,
        },
    ))
}

pub(super) fn open_revision_reader(database_path: &Path) -> StoreResult<Connection> {
    open_reader(database_path, &|_| Ok(()))
}

/// A reader that presents one generation under the released table names. The views are temp
/// objects, so they have to exist before the connection becomes read-only.
pub(super) fn open_generation_reader(
    database_path: &Path,
    generation: &str,
) -> StoreResult<GenerationReader> {
    let connection = open_reader(database_path, &|connection| {
        super::portable::install_generation_views(connection, generation)
    })?;
    Ok(GenerationReader::new(connection, generation))
}

fn open_reader(
    database_path: &Path,
    prepare: &dyn Fn(&Connection) -> StoreResult<()>,
) -> StoreResult<Connection> {
    let preferred = revision_reader_open_flags_for_target(cfg!(target_os = "android"));
    if cfg!(target_os = "android") {
        return configure_revision_reader(database_path, preferred, prepare);
    }
    match configure_revision_reader(database_path, preferred, prepare) {
        Ok(connection) => Ok(connection),
        Err(_) => configure_revision_reader(
            database_path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            prepare,
        ),
    }
}

pub(super) fn revision_reader_open_flags_for_target(is_android: bool) -> OpenFlags {
    let access = if is_android {
        OpenFlags::SQLITE_OPEN_READ_WRITE
    } else {
        OpenFlags::SQLITE_OPEN_READ_ONLY
    };
    access | OpenFlags::SQLITE_OPEN_NO_MUTEX
}

fn configure_revision_reader(
    database_path: &Path,
    flags: OpenFlags,
    prepare: &dyn Fn(&Connection) -> StoreResult<()>,
) -> StoreResult<Connection> {
    let connection = crate::sqlite_open::open_with_flags(database_path, flags)?;
    connection.busy_timeout(Duration::ZERO)?;
    connection.execute_batch("PRAGMA cache_size = -2048;")?;
    prepare(&connection)?;
    connection.execute_batch(
        "
        PRAGMA query_only = ON;
        BEGIN DEFERRED;
        ",
    )?;
    Ok(connection)
}

pub(super) fn close_revision(mut lease: RevisionReadLease) -> StoreResult<()> {
    let result = lease
        .connection
        .execute_batch("ROLLBACK")
        .map_err(StoreError::from);
    if result.is_ok() {
        lease.transaction_open = false;
    }
    result
}

pub(super) fn checkpoint(connection: &Connection, mode: CheckpointMode) -> StoreResult<()> {
    let (mode, reject_busy) = match mode {
        CheckpointMode::Passive => ("PASSIVE", false),
        CheckpointMode::Truncate => ("TRUNCATE", true),
    };
    let (busy, _, _): (i64, i64, i64) =
        connection.query_row(&format!("PRAGMA wal_checkpoint({mode})"), [], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })?;
    if reject_busy && busy != 0 {
        return Err(StoreError::Store {
            message: "truncate checkpoint could not complete because the database is busy"
                .to_owned(),
        });
    }
    Ok(())
}

#[cfg(test)]
pub(super) fn create(
    store: &mut super::PersistentStore,
    reason: &str,
    keep: KeepCount,
) -> StoreResult<SnapshotCreated> {
    let mut archive = Archive::open(&store.snapshots_dir)?;
    create_in_archive(store, &mut archive, reason, keep)
}

pub(super) fn create_in_archive(
    store: &mut super::PersistentStore,
    archive: &mut Archive,
    reason: &str,
    keep: KeepCount,
) -> StoreResult<SnapshotCreated> {
    let started = Instant::now();
    let (scratch, retention) = capture_scratch(store, archive, keep)?;
    archive_scratch(archive, scratch, retention, reason, started)
}

/// How many snapshots the rotation after a capture keeps, from 1 to
/// `MAX_SNAPSHOTS`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct KeepCount(usize);

impl KeepCount {
    pub(crate) const MAX: Self = Self(MAX_SNAPSHOTS);

    /// The count the renderer sends with a snapshot request, which is the one
    /// the user sees. A request without one keeps the full count, and a count
    /// out of range is refused before anything is captured.
    pub(crate) fn requested(count: Option<u32>) -> StoreResult<Self> {
        let Some(count) = count else { return Ok(Self::MAX) };
        usize::try_from(count)
            .ok()
            .filter(|count| (1..=MAX_SNAPSHOTS).contains(count))
            .map(Self)
            .ok_or_else(|| validation(format!("snapshot keep count {count} is outside 1 to {MAX_SNAPSHOTS}")))
    }
}

/// What the rotation after a capture keeps: the requested snapshot count, and
/// archive bytes within `byte_budget` of the retention basis.
pub(super) struct Retention {
    pub(super) keep_count: usize,
    pub(super) basis_bytes: u64,
}

pub(super) fn capture_scratch(
    store: &mut super::PersistentStore,
    archive: &Archive,
    keep: KeepCount,
) -> StoreResult<(super::snapshot_archive::Scratch, Retention)> {
    begin_capture(store, archive, keep)?.copy()
}

/// A capture's leased revision, taken out of the store so that copying it, which
/// takes minutes for a large library, runs while other commands use the store.
pub(super) struct CaptureSource {
    scratch: super::snapshot_archive::Scratch,
    reader: RevisionReadLease,
    repository_root: PathBuf,
    database_path: PathBuf,
    keep: KeepCount,
}

/// Leases the current revision for a capture. The lease's reader leaves the store
/// with the returned source, and the capture's asset inventory deferral keeps
/// what it references.
pub(super) fn begin_capture(
    store: &mut super::PersistentStore,
    archive: &Archive,
    keep: KeepCount,
) -> StoreResult<CaptureSource> {
    let scratch = archive.scratch()?;
    let revision = store.revision()?;
    let lease = store.lww_acquire_library_backup_capture(revision)?;
    let reader = store
        .revision_leases
        .remove(&lease.lease)
        .ok_or(StoreError::SnapshotReleased)?;
    Ok(CaptureSource {
        scratch,
        reader,
        repository_root: store.repository_root.clone(),
        database_path: store.database_path.clone(),
        keep,
    })
}

#[cfg(test)]
thread_local! {
    pub(super) static CAPTURE_COPYING: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = const { std::cell::RefCell::new(None) };
}

impl CaptureSource {
    pub(super) fn copy(self) -> StoreResult<(super::snapshot_archive::Scratch, Retention)> {
        let Self { scratch, reader, repository_root, database_path, keep } = self;
        let active_readers = reader.active_readers();
        let result = (|| {
            let current_bytes = snapshot_retention_basis_bytes(&reader.connection)?;
            let mut output = crate::sqlite_open::open(&scratch.path)?;
            {
                let backup = rusqlite::backup::Backup::new(&reader.connection, &mut output)?;
                #[cfg(test)]
                CAPTURE_COPYING.with(|hook| { if let Some(hook) = hook.borrow_mut().take() { hook(); } });
                loop {
                    match backup.step(128)? {
                        rusqlite::backup::StepResult::Done => break,
                        rusqlite::backup::StepResult::More => (),
                        _ => return Err(validation("snapshot source is busy")),
                    }
                }
            }
            let tx = output.transaction()?;
            tx.execute("DELETE FROM snapshot_original_meta", [])?;
            tx.execute("DELETE FROM snapshot_original_units", [])?;
            tx.execute("INSERT INTO snapshot_original_meta VALUES(1,?1,?2)", rusqlite::params![reader.target.revision,reader.target.generation])?;
            super::lww::visit_backup_units(&reader, &repository_root, &crate::local_backup::NeverCancelled, &mut |key,value| {
                tx.execute("INSERT INTO snapshot_original_units VALUES(?1,?2)", rusqlite::params![key.as_str(),serde_json::to_string(&value)?])?;
                Ok(())
            })?;
            tx.commit()?;
            Ok(current_bytes)
        })();
        let release = close_revision(reader)
            .and_then(|()| super::checkpoint_after_detached_release(&database_path, &active_readers));
        let basis_bytes = result?;
        release?;
        Ok((scratch, Retention { keep_count: keep.0, basis_bytes }))
    }
}

pub(super) fn archive_scratch(
    archive: &mut Archive,
    scratch: super::snapshot_archive::Scratch,
    retention: Retention,
    reason: &str,
    started: Instant,
) -> StoreResult<SnapshotCreated> {
    let captured = crate::sqlite_open::open(&scratch.path)?;
    let revision = current_revision(&captured)?;
    let roots = collect_asset_roots(&captured)?;
    drop(captured);
    let metadata = archive.insert(&scratch.path, revision, reason, roots)?;
    archive.rotate(retention.keep_count, byte_budget(retention.basis_bytes), &metadata.id)?;
    Ok(SnapshotCreated {
        id: metadata.id,
        revision,
        bytes: metadata.bytes,
        duration_ms: started.elapsed().as_millis() as u64,
    })
}

pub(super) fn byte_budget(current_bytes: u64) -> u64 {
    current_bytes.saturating_mul(4).max(MIN_SNAPSHOT_BYTES)
}

/// Lists the snapshots without creating an archive, so a start that failed for lack of space
/// writes nothing here.
pub(super) fn list(snapshots_dir: &Path) -> StoreResult<Vec<SnapshotInfo>> {
    if !super::snapshot_archive::exists(snapshots_dir)? {
        return Ok(Vec::new());
    }
    Archive::open(snapshots_dir)?.list()
}

pub(super) fn snapshot_path_is_link_or_reparse(path: &Path) -> StoreResult<bool> {
    let metadata = fs::symlink_metadata(path)?;
    if metadata.file_type().is_symlink() {
        return Ok(true);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        Ok(metadata.file_attributes()
            & windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT
            != 0)
    }
    #[cfg(not(windows))]
    {
        Ok(false)
    }
}

/// File lengths of the database and its SQLite sidecars. This includes reusable
/// pages and WAL frames, rather than estimating the active library's contents.
pub(super) fn allocated_database_bytes(database_path: &Path) -> StoreResult<u64> {
    let mut bytes = fs::metadata(database_path)?.len();
    for suffix in ["-wal", "-shm"] {
        let mut path = database_path.as_os_str().to_os_string();
        path.push(suffix);
        match fs::metadata(Path::new(&path)) {
            Ok(metadata) => bytes = bytes.saturating_add(metadata.len()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
            Err(error) => return Err(error.into()),
        }
    }
    Ok(bytes)
}

/// Sum the active generation's stored column bytes (UTF-8 bytes for text and
/// SQLite's text representation for numbers). Excludes generation keys, record
/// and index overhead, free pages, staged/retired rows and shared coordination
/// tables. This is a data estimate, not a file size or an archive size guarantee.
pub(super) fn active_database_bytes(connection: &Connection) -> StoreResult<u64> {
    let active = active_generation(connection)?;
    let mut bytes = 0u64;
    for (table, columns, _) in super::GENERATION_BYTE_COLUMNS {
        if columns.is_empty() {
            continue;
        }
        let values = columns
            .iter()
            .map(|column| format!("coalesce(octet_length({column}),0)"))
            .collect::<Vec<_>>()
            .join("+");
        let stored: i64 = connection.query_row(
            &format!("SELECT coalesce(sum({values}),0) FROM {table} WHERE generation=?1"),
            [&active],
            |row| row.get(0),
        )?;
        bytes = bytes.saturating_add(stored.max(0) as u64);
    }
    Ok(bytes)
}

/// Keep the snapshot retention basis unchanged: allocated database pages less
/// retired generation column bytes. This historical policy input is neither an
/// on-disk size nor an active-data estimate and must not feed other consumers.
pub(super) fn snapshot_retention_basis_bytes(connection: &Connection) -> StoreResult<u64> {
    let page_count: i64 = connection.query_row("PRAGMA page_count", [], |row| row.get(0))?;
    let page_size: i64 = connection.query_row("PRAGMA page_size", [], |row| row.get(0))?;
    let pages = (page_count.max(0) as u64).saturating_mul(page_size.max(0) as u64);
    let retired: bool = connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM generations WHERE state = 'retired')",
        [],
        |row| row.get(0),
    )?;
    if !retired {
        return Ok(pages);
    }
    let mut held = 0u64;
    for (table, columns, _) in super::GENERATION_BYTE_COLUMNS {
        if columns.is_empty() {
            continue;
        }
        let values = columns
            .iter()
            .map(|column| format!("coalesce(octet_length({column}),0)"))
            .collect::<Vec<_>>()
            .join("+");
        let bytes: i64 = connection.query_row(
            &format!(
                "SELECT coalesce(sum({values}),0) FROM {table}
                 WHERE generation IN (SELECT id FROM generations WHERE state = 'retired')"
            ),
            [],
            |row| row.get(0),
        )?;
        held = held.saturating_add(bytes.max(0) as u64);
    }
    Ok(pages.saturating_sub(held))
}

pub(super) fn collect_asset_roots(
    connection: &Connection,
) -> StoreResult<AssetRootSet> {
    #[cfg(test)]
    ASSET_ROOT_SCANS.with(|count| count.set(count.get() + 1));
    collect_library_asset_roots(connection, None, None)
}

/// The library's roots without the active generation's `asset` aliases named in `excluded` and
/// their units, so what else holds their objects can be told apart from the aliases themselves.
pub(super) fn collect_asset_roots_without_aliases(
    connection: &Connection,
    excluded: &BTreeSet<String>,
) -> StoreResult<AssetRootSet> {
    #[cfg(test)]
    ASSET_ROOT_SCANS.with(|count| count.set(count.get() + 1));
    collect_library_asset_roots(connection, None, Some(excluded))
}

pub(super) fn collect_plugin_asset_roots(connection: &Connection) -> StoreResult<AssetRootSet> {
    #[cfg(test)] PLUGIN_ROOT_SCANS.with(|count| count.set(count.get()+1));
    let mut roots = AssetRootSet::default();
    scan_json_column(connection, "SELECT value FROM plugin_storage", [], &mut roots)?;
    Ok(roots)
}

#[cfg(test)]
thread_local! { pub(super) static PLUGIN_ROOT_SCANS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) }; }

pub(super) fn collect_device_plugin_asset_roots(store: &super::PersistentStore) -> StoreResult<(super::device_store::plugin_gc::PluginGcFence, AssetRootSet)> {
    use base64::Engine;
    use risunest_sync_wire::unit::UnitValue;
    let roots = std::cell::RefCell::new(AssetRootSet::default());
    let mut units = std::collections::BTreeMap::new();
    let fence = store.device_store()?.visit_plugin_gc_values(|_, _, _, raw| {
        plugin_text::scan(raw, &mut roots.borrow_mut())?;
        Ok(())
    }, |key, value| {
        match value {
            UnitValue::Inline { bytes, .. } => {
                let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(bytes)
                    .map_err(|error| validation(error.to_string()))?;
                let value = serde_json::from_slice(&bytes)?;
                observe_json_value(&value, None, &mut roots.borrow_mut());
            }
            UnitValue::Object { .. } => { units.insert(key.clone(), value.clone()); }
            UnitValue::Deleted => {}
        }
        Ok(())
    })?;
    let mut roots = roots.into_inner();
    // Plugin-local units are device units, so their large bodies live in the device store.
    for value in units.values() {
        let result = scan_plugin_unit(&mut roots, |mut out| {
            super::value_parts::stream_stored_db(store.device_store()?.connection(), value, &mut out)
        });
        if result.is_err() { roots.retain_all_objects = true; roots.blockers.insert("plugin-local-unscannable".into()); }
    }
    Ok((fence, roots))
}

fn scan_plugin_unit(
    roots: &mut AssetRootSet, stream: impl FnOnce(&mut dyn std::io::Write) -> StoreResult<()>,
) -> StoreResult<()> {
    use super::device_store::plugin_values::text_value;
    plugin_text::scan_output(roots, |out| {
        let mut decoder = text_value::Decoder::new(out, text_value::MAX_VALUE_BYTES);
        stream(&mut decoder)?;
        decoder.finish()?;
        Ok(())
    })
}

pub(super) fn observe_plugin_unit(
    value: &risunest_sync_wire::unit::UnitValue,
    load: impl FnMut(&str) -> StoreResult<Vec<u8>>,
    roots: &mut AssetRootSet,
) -> StoreResult<()> {
    scan_plugin_unit(roots, |mut out| super::value_parts::stream_stored(value, load, &mut out))
}

mod plugin_text;

pub(super) fn observe_encoded_text(input: impl std::io::Read, roots: &mut AssetRootSet) -> StoreResult<super::device_store::plugin_values::text_value::TextInfo> {
    plugin_text::scan_encoded(input, roots, u64::MAX)
}

pub(super) fn merge_asset_roots(target: &mut AssetRootSet, source: AssetRootSet) {
    target.manifest_hashes.extend(source.manifest_hashes);
    target.object_hashes.extend(source.object_hashes);
    target.legacy_asset_keys.extend(source.legacy_asset_keys);
    target.inlay_ids.extend(source.inlay_ids);
    target.cold_keys.extend(source.cold_keys);
    target.blockers.extend(source.blockers);
    target.retain_all_objects |= source.retain_all_objects;
}

pub(super) fn collect_asset_roots_with_plugin_cache(connection: &Connection, plugins: &AssetRootSet) -> StoreResult<AssetRootSet> {
    collect_library_asset_roots(connection, Some(plugins), None)
}

pub(super) fn collect_preserved_source_roots(repository:&Path)->AssetRootSet {
    let mut roots=AssetRootSet::default();
    let result=(||->StoreResult<()> {
        let directory=repository.join("source-preservation");
        let metadata=match fs::symlink_metadata(&directory) {Ok(value)=>value,Err(error) if error.kind()==std::io::ErrorKind::NotFound=>return Ok(()),Err(error)=>return Err(error.into())};
        if !metadata.is_dir() || crate::trust_boundary::is_link_like(&metadata) {return Err(validation("invalid source preservation directory"));}
        for entry in fs::read_dir(directory)? {
            let path=entry?.path();
            let metadata=fs::symlink_metadata(&path)?;
            if !metadata.is_dir() || crate::trust_boundary::is_link_like(&metadata) {return Err(validation("invalid source preservation entry"));}
            let path=path.join("index.sqlite");
            let metadata=fs::symlink_metadata(&path)?;
            if !metadata.is_file() || crate::trust_boundary::is_link_like(&metadata) {return Err(validation("invalid source preservation index"));}
            let index=crate::sqlite_open::open_with_flags(path,OpenFlags::SQLITE_OPEN_READ_ONLY|OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
            index.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;")?;
            let mut statement=index.prepare("SELECT object_hash,storage_kind FROM source_files")?;
            let mut rows=statement.query([])?;
            while let Some(row)=rows.next()? {
                let hash:String=row.get(0)?;
                if hash.len()!=64 || !hash.bytes().all(|value|value.is_ascii_hexdigit()&&!value.is_ascii_uppercase()) {return Err(validation("invalid preserved object hash"));}
                match row.get::<_,String>(1)?.as_str() {"cas"=>{roots.object_hashes.insert(hash);},"owned"=>{},_=>return Err(validation("invalid preserved storage kind"))}
            }
        }
        Ok(())
    })();
    if result.is_err() {roots.retain_all_objects=true;roots.blockers.insert("source-preservation-unscannable".into());}
    roots
}

#[cfg(feature = "native-official-publication")]
fn collect_asset_roots_for_generation(
    connection: &Connection,
    generation: &str,
) -> StoreResult<AssetRootSet> {
    collect_generation_asset_roots(connection, generation, None, None)
}

/// Generation tables whose rows can reference a CAS object. The other
/// generation tables hold prune candidates copied from `asset_aliases` and the
/// message page structure, whose objects live outside the CAS.
pub(super) const ROOT_GENERATION_TABLES: [&str; 8] = [
    "library_roots",
    "bot_presets",
    "characters",
    "conversations",
    "messages",
    "plugin_storage",
    "asset_aliases",
    "asset_owner_heads",
];

/// Every generation's roots, including staged and retired ones, and the
/// logical-sync manifests, which are meaningless for a single generation.
fn collect_library_asset_roots(
    connection: &Connection,
    plugins: Option<&AssetRootSet>,
    excluded: Option<&BTreeSet<String>>,
) -> StoreResult<AssetRootSet> {
    let mut roots = AssetRootSet::default();
    let query = ROOT_GENERATION_TABLES
        .map(|table| format!("SELECT generation FROM {table}"))
        .join(" UNION ");
    let mut statement = connection.prepare(&query)?;
    let generations = statement.query_map([], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    let active = excluded.map(|_| active_generation(connection)).transpose()?;
    for generation in generations {
        let excluded = excluded.filter(|_| active.as_deref() == Some(generation.as_str()));
        merge_asset_roots(&mut roots, collect_generation_asset_roots(connection, &generation, plugins, excluded)?);
    }
    if table_exists(connection, "server_sync_objects")? {
        scan_optional_hash_column(connection, "SELECT hash FROM server_sync_objects", [],
            HashTarget::Object, &mut roots)?;
    }
    merge_asset_roots(&mut roots, collect_lww_asset_roots(connection, excluded)?);
    Ok(roots)
}

// One scanner serves both the global GC-root collection and the per-generation
// publication pinning so the two table lists can never drift apart.
fn collect_generation_asset_roots(
    connection: &Connection,
    generation: &str,
    plugins: Option<&AssetRootSet>,
    excluded: Option<&BTreeSet<String>>,
) -> StoreResult<AssetRootSet> {
    let mut roots = AssetRootSet::default();
    let scope_params: &[&dyn rusqlite::ToSql] = &[&generation];

    scan_optional_hash_column(
        connection,
        "SELECT manifest_hash FROM asset_owner_heads
         WHERE generation = ?1 AND present = 1",
        scope_params,
        HashTarget::Manifest,
        &mut roots,
    )?;
    scan_asset_alias_roots(
        connection,
        "SELECT logical_key, object_hash, kind FROM asset_aliases WHERE generation = ?1",
        scope_params,
        excluded,
        &mut roots,
    )?;
    // An archived character keeps no scannable detail, so its payload object and
    // the asset hashes it recorded are the only roots that hold those bytes.
    scan_archived_object_roots(
        connection,
        "SELECT archived_object FROM characters
         WHERE generation = ?1 AND archived_object IS NOT NULL",
        scope_params,
        &mut roots,
    )?;

    scan_generation_documents(connection, generation, &mut roots)?;
    scan_json_column(connection, "SELECT value FROM messages WHERE generation = ?1", scope_params, &mut roots)?;
    if plugins.is_none() {
        scan_json_column(connection, "SELECT value FROM plugin_storage WHERE generation = ?1", scope_params, &mut roots)?;
    }
    if let Some(plugins) = plugins {
        merge_asset_roots(&mut roots, plugins.clone());
    }
    for table in ["bot_presets", "characters"] {
        let query = format!("SELECT image FROM {table} WHERE generation = ?1 AND image IS NOT NULL");
        scan_text_column(connection, &query, scope_params, &mut roots)?;
    }
    let mut aliases = connection.prepare(
        "SELECT logical_key, kind FROM asset_aliases
         WHERE generation = ?1 AND object_hash IS NOT NULL",
    )?;
    let mut rows = aliases.query(scope_params)?;
    while let Some(row) = rows.next()? {
        match (scanned_text(row, 0)?, scanned_text(row, 1)?) {
            (ScannedText::Text(key), ScannedText::Text(kind)) if kind == "asset" => {
                roots.legacy_asset_keys.remove(&key);
            }
            (ScannedText::Text(key), ScannedText::Text(kind)) if kind == "inlay" => {
                roots.inlay_ids.remove(&key);
            }
            _ => retain_unscannable_record(&mut roots),
        }
    }
    // Nothing stores a cold payload any more, so a record that still references
    // one hides an unknowable set of attachments. Keep every object instead.
    if !roots.cold_keys.is_empty() {
        roots.blockers.insert("cold-payload-unscanned".to_owned());
        roots.retain_all_objects = true;
    }
    Ok(roots)
}

fn resolve_alias_roots(connection: &Connection, roots: &mut AssetRootSet) -> StoreResult<()> {
    if roots.legacy_asset_keys.is_empty() && roots.inlay_ids.is_empty() { return Ok(()); }
    let mut statement=connection.prepare("SELECT logical_key,kind FROM asset_aliases WHERE object_hash IS NOT NULL")?;
    let mut rows=statement.query([])?;
    while let Some(row)=rows.next()? {
        let key:String=row.get(0)?;
        match row.get::<_,String>(1)?.as_str() {"asset"=>{roots.legacy_asset_keys.remove(&key);},"inlay"=>{roots.inlay_ids.remove(&key);},_=>{}}
    }
    Ok(())
}

pub(super) fn waiting_asset_roots(store: &super::PersistentStore) -> StoreResult<AssetRootSet> {
    let mut roots = AssetRootSet::default();
    let mut object_units = Vec::new();
    store.visit_waiting_units(|db, key, value| {
        observe_lww_unit(db, key, value, &mut roots, &mut object_units)
    })?;
    if !object_units.is_empty() {
        collect_object_roots(&store.connection, &mut roots, object_units)?;
    }
    resolve_alias_roots(&store.connection, &mut roots)?;
    Ok(roots)
}

type ObjectUnits = Vec<StoreResult<(risunest_sync_wire::unit::UnitKey, risunest_sync_wire::unit::UnitValue)>>;

pub(super) fn observe_text_control(connection: &Connection, value: &risunest_sync_wire::unit::UnitValue, roots: &mut AssetRootSet) {
    scan_streamed_document(connection, roots, |mut out| {
        super::value_parts::stream_stored_db(connection, value, &mut out)
    });
}

fn observe_lww_unit(
    connection: &Connection, key: risunest_sync_wire::unit::UnitKey, value: risunest_sync_wire::unit::UnitValue,
    roots: &mut AssetRootSet, object_units: &mut ObjectUnits,
) -> StoreResult<()> {
    use risunest_sync_wire::unit::UnitValue;
    if let Some((decoded, json)) = value.validated_inline().map_err(|error| validation(error.to_string()))? {
        observe_json_value(&inline_root_json(&decoded, json)?, None, roots);
    } else if matches!(value, UnitValue::Object { .. }) {
        if super::external_capture::has_text_control(&key, &value) {
            observe_text_control(connection, &value, roots);
        } else {
            object_units.push(Ok((key, value)));
        }
    }
    Ok(())
}

fn collect_lww_asset_roots(connection: &Connection, excluded: Option<&BTreeSet<String>>) -> StoreResult<AssetRootSet> {
    use risunest_sync_wire::unit::{UnitKey, UnitValue};
    let mut roots = AssetRootSet::default();
    let mut object_units = Vec::new();
    for table in ["lww_units", "lww_receive_rows", "snapshot_original_units"] {
        let predicate = if table == "lww_receive_rows" { " WHERE status IN ('staged','held','deferred')" } else { "" };
        let mut statement = connection.prepare(&format!("SELECT key,value FROM {table}{predicate}"))?;
        let mut rows = statement.query([])?;
        while let Some(row) = rows.next()? {
            let result = (|| -> StoreResult<()> {
                let key:UnitKey=row.get::<_,String>(0)?.try_into().map_err(|error:risunest_sync_wire::WireError|validation(error.to_string()))?;
                if table == "lww_units" && excluded.is_some_and(|excluded| key.as_str().starts_with("[\"asset\",")
                    && matches!(key.components().as_slice(), [_, logical_key] if excluded.contains(logical_key))) {
                    return Ok(());
                }
                let value:UnitValue=serde_json::from_str(&row.get::<_,String>(1)?)?;
                observe_lww_unit(connection, key, value, &mut roots, &mut object_units)
            })();
            if result.is_err() {roots.retain_all_objects=true;roots.blockers.insert("lww-source-unscannable".into());}
        }
    }
    collect_object_roots(connection, &mut roots, object_units)?;
    resolve_alias_roots(connection, &mut roots)?;
    let mut statement=connection.prepare("SELECT hash FROM snapshot_restore_payloads p WHERE NOT EXISTS(SELECT 1 FROM snapshot_restore_body_jobs j WHERE j.stage_id=p.stage_id AND j.complete=1)")?;
    let hashes=statement.query_map([],|row|row.get::<_,String>(0))?.collect::<Result<Vec<_>,_>>()?;
    roots.object_hashes.extend(hashes);
    Ok(roots)
}

fn collect_object_roots(connection: &Connection, roots: &mut AssetRootSet, object_units: ObjectUnits) -> StoreResult<()> {
    let inventory = super::external_capture::streamed_unit_dependency_inventory(object_units, &|hash| {
        Ok(connection.prepare_cached("SELECT body FROM message_page_objects WHERE hash=?1")?.query_row([hash], |row| row.get(0)).optional()?)
    }, &|hash| {
        let size: Option<i64> = connection.prepare_cached("SELECT byte_size FROM asset_objects WHERE object_hash=?1")?.query_row([hash], |row| row.get(0)).optional()?;
        size.map(|size| u64::try_from(size).map_err(|_| validation("GC payload size is invalid"))).transpose()
    }, &crate::local_backup::NeverCancelled, false, &mut |_, _, _| Ok(()));
    match inventory {
        Ok(inventory) => roots.object_hashes.extend(inventory.payloads.into_keys()),
        Err(_) => { roots.retain_all_objects = true; roots.blockers.insert("lww-source-unscannable".into()); }
    }
    Ok(())
}

/// The first key with which `serde_json::Value` reads a map as embedded JSON text.
const SERDE_JSON_RAW_VALUE_TOKEN: &str = "$serde_json::private::RawValue";

/// `json`, the strict parse of a validated inline value, unless a map in it names the raw
/// value token. The strict parse differs from `serde_json::from_slice` only there and in
/// number representation, which roots never read.
fn inline_root_json(decoded: &[u8], json: serde_json::Value) -> StoreResult<serde_json::Value> {
    fn names_raw_value(value: &serde_json::Value) -> bool {
        match value {
            serde_json::Value::Array(values) => values.iter().any(names_raw_value),
            serde_json::Value::Object(values) => {
                values.contains_key(SERDE_JSON_RAW_VALUE_TOKEN) || values.values().any(names_raw_value)
            }
            _ => false,
        }
    }
    if names_raw_value(&json) {
        return Ok(serde_json::from_slice(decoded)?);
    }
    Ok(json)
}

/// Every CAS object one character's records reach, so archiving can record them
/// and keep them out of the sweep while the character has no scannable detail.
pub(super) fn collect_character_asset_hashes(connection:&Connection,cas:&PayloadCas,generation:&str,character_id:&str)->StoreResult<Vec<String>> {collect_character_asset_hashes_inner(connection,cas,generation,character_id,false)}
pub(super) fn collect_shared_character_asset_hashes(connection:&Connection,cas:&PayloadCas,generation:&str,character_id:&str)->StoreResult<Vec<String>> {collect_character_asset_hashes_inner(connection,cas,generation,character_id,true)}
fn collect_character_asset_hashes_inner(
    connection: &Connection,
    cas: &PayloadCas,
    generation: &str,
    character_id: &str,
    shared: bool,
) -> StoreResult<Vec<String>> {
    let mut roots = AssetRootSet::default();
    // The unused-file cleanup cannot read an archived character's text, so a key inside longer
    // text, such as an `<img src>` in a chat, is recorded too, as a permanent delete finds it.
    let mut candidates = BTreeSet::new();
    let scope: [&dyn rusqlite::ToSql; 2] = [&generation, &character_id];
    let mut observe = |value: serde_json::Value, roots: &mut AssetRootSet| {
        observe_json_value(&value, None, roots);
        super::asset_alias_orphans::collect_value_owned_keys(&value, &mut candidates);
    };
    for family in [RecordFamily::Character, RecordFamily::Conversation] {
        for (key1, key2) in record_keys(connection, generation, family, Some(character_id), &mut roots)? {
            let body = super::query::record_body(connection, generation, RecordOwner { family, key1: &key1, key2: &key2 });
            let value = if shared {
                let value = serde_json::from_str(&body?)?;
                match family {
                    RecordFamily::Character => super::lww::shared_archive_character(value),
                    _ => super::lww::shared_archive_conversation(value),
                }
            } else {
                match body.ok().and_then(|body| serde_json::from_str(&body).ok()) {
                    Some(value) => value,
                    None => {
                        retain_unscannable_record(&mut roots);
                        continue;
                    }
                }
            };
            observe(value, &mut roots);
        }
    }
    let mut statement = connection.prepare("SELECT value FROM messages WHERE generation = ?1 AND character_id = ?2")?;
    let mut rows = statement.query(scope.as_slice())?;
    while let Some(row) = rows.next()? {
        let value = if shared {
            serde_json::from_str(&row.get::<_, String>(0)?)?
        } else {
            let ScannedText::Text(encoded) = scanned_text(row, 0)? else {
                retain_unscannable_record(&mut roots);
                continue;
            };
            match serde_json::from_str(&encoded) {
                Ok(value) => value,
                Err(_) => {
                    retain_unscannable_record(&mut roots);
                    continue;
                }
            }
        };
        observe(value, &mut roots);
    }
    drop(rows);
    drop(statement);
    scan_text_column(
        connection,
        "SELECT image FROM characters
         WHERE generation = ?1 AND character_id = ?2 AND image IS NOT NULL",
        scope.as_slice(),
        &mut roots,
    )?;

    let mut hashes: BTreeSet<String> = std::mem::take(&mut roots.object_hashes);
    let manifest_hash: Option<String> = connection
        .query_row(
            "SELECT manifest_hash FROM asset_owner_heads
             WHERE generation = ?1 AND owner_kind = 'character-additional-assets'
               AND owner_locator = ?2 AND present = 1",
            rusqlite::params![generation, character_id],
            |row| row.get(0),
        )
        .optional()?
        .flatten();
    if let Some(manifest_hash) = manifest_hash {
        // Assets only the manifest lists would be left out, so an absent manifest refuses.
        let canonical = cas.read_object(&manifest_hash)?.ok_or_else(|| StoreError::Validation {
            message: super::archive::ARCHIVE_DATA_MISSING_MESSAGE.to_owned(),
        })?;
        if let Ok(entries) =
            crate::asset_repository::owner_manifest_codec::decode_owner_manifest(&canonical)
        {
            for entry in entries {
                if let Some(payload) = entry.payload_hash {
                    hashes.insert(hex::encode(payload));
                }
            }
        }
        hashes.insert(manifest_hash);
    }

    candidates.extend(roots.legacy_asset_keys.iter().chain(&roots.inlay_ids).cloned());
    collect_alias_key_candidates(connection, generation, character_id, &mut candidates,shared)?;
    for candidate in candidates {
        let mut statement = connection.prepare_cached(
            "SELECT object_hash FROM asset_aliases
             WHERE generation = ?1 AND logical_key = ?2 AND object_hash IS NOT NULL",
        )?;
        let found = statement
            .query_map(rusqlite::params![generation, candidate], |row| {
                row.get::<_, String>(0)
            })?
            .collect::<Result<Vec<_>, _>>()?;
        hashes.extend(found);
    }
    Ok(hashes.into_iter().collect())
}

/// String leaves of the character detail are the only place an alias logical key
/// can appear without a recognizable prefix, so they are looked up directly.
pub(super) fn collect_alias_key_candidates(
    connection: &Connection,
    generation: &str,
    character_id: &str,
    candidates: &mut BTreeSet<String>,
    shared: bool,
) -> StoreResult<()> {
    const MAX_CANDIDATE_BYTES: usize = 512;
    let Some(detail) = super::query::record_text(connection, generation, super::query::character_owner(character_id))? else {
        return Ok(());
    };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(&detail) else {
        return Ok(());
    };
    let value=if shared{super::lww::shared_archive_character(value)}else{value};
    let mut pending = vec![value];
    while let Some(value) = pending.pop() {
        match value {
            serde_json::Value::String(value) => {
                if !value.is_empty()
                    && value.len() <= MAX_CANDIDATE_BYTES
                    && !value.contains(char::is_whitespace)
                {
                    candidates.insert(value);
                }
            }
            serde_json::Value::Array(values) => pending.extend(values),
            serde_json::Value::Object(values) => {
                pending.extend(values.into_iter().map(|(_, value)| value))
            }
            _ => {}
        }
    }
    Ok(())
}

fn repository_root_from_database_path(database_path: &Path) -> StoreResult<PathBuf> {
    database_path
        .parent()
        .and_then(Path::parent)
        .map(Path::to_path_buf)
        .ok_or_else(|| validation("persistent database has no repository root"))
}

fn table_exists(connection: &Connection, table: &str) -> StoreResult<bool> {
    connection
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1",
            [table],
            |_| Ok(true),
        )
        .optional()
        .map(|value| value.unwrap_or(false))
        .map_err(StoreError::from)
}

// A snapshot exists to preserve the rows it captures, so a value whose storage
// class or encoding is damaged widens retention instead of failing the capture.
enum ScannedText {
    Text(String),
    Null,
    Damaged,
}

fn scanned_text(row: &rusqlite::Row<'_>, index: usize) -> StoreResult<ScannedText> {
    Ok(match row.get_ref(index)? {
        rusqlite::types::ValueRef::Null => ScannedText::Null,
        rusqlite::types::ValueRef::Text(bytes) => match std::str::from_utf8(bytes) {
            Ok(value) => ScannedText::Text(value.to_owned()),
            Err(_) => ScannedText::Damaged,
        },
        _ => ScannedText::Damaged,
    })
}

fn retain_unscannable_record(roots: &mut AssetRootSet) {
    roots.blockers.insert(UNSCANNABLE_BLOCKER.to_owned());
    roots.retain_all_objects = true;
}

enum HashTarget {
    Manifest,
    Object,
}

fn scan_optional_hash_column<P: rusqlite::Params>(
    connection: &Connection,
    query: &str,
    params: P,
    target: HashTarget,
    roots: &mut AssetRootSet,
) -> StoreResult<()> {
    let mut statement = connection.prepare(query)?;
    let mut rows = statement.query(params)?;
    while let Some(row) = rows.next()? {
        match scanned_text(row, 0)? {
            ScannedText::Text(value) => {
                match target {
                    HashTarget::Manifest => roots.manifest_hashes.insert(value),
                    HashTarget::Object => roots.object_hashes.insert(value),
                };
            }
            ScannedText::Null => {}
            ScannedText::Damaged => retain_unscannable_record(roots),
        }
    }
    Ok(())
}

fn scan_asset_alias_roots<P: rusqlite::Params>(
    connection: &Connection,
    query: &str,
    params: P,
    excluded: Option<&BTreeSet<String>>,
    roots: &mut AssetRootSet,
) -> StoreResult<()> {
    let mut statement = connection.prepare(query)?;
    let mut rows = statement.query(params)?;
    while let Some(row) = rows.next()? {
        if let (Some(excluded), ScannedText::Text(key), ScannedText::Text(kind)) = (excluded, scanned_text(row, 0)?, scanned_text(row, 2)?) {
            if kind == "asset" && excluded.contains(&key) {
                continue;
            }
        }
        match scanned_text(row, 1)? {
            ScannedText::Text(object_hash) => {
                roots.object_hashes.insert(object_hash);
            }
            ScannedText::Null => match scanned_text(row, 0)? {
                ScannedText::Text(logical_key) => {
                    roots.legacy_asset_keys.insert(logical_key);
                }
                _ => retain_unscannable_record(roots),
            },
            ScannedText::Damaged => retain_unscannable_record(roots),
        }
    }
    Ok(())
}

fn scan_archived_object_roots<P: rusqlite::Params>(
    connection: &Connection,
    query: &str,
    params: P,
    roots: &mut AssetRootSet,
) -> StoreResult<()> {
    let mut statement = connection.prepare(query)?;
    let mut rows = statement.query(params)?;
    while let Some(row) = rows.next()? {
        let ScannedText::Text(encoded) = scanned_text(row, 0)? else {
            retain_unscannable_record(roots);
            continue;
        };
        match serde_json::from_str::<super::archive::ArchivedObject>(&encoded) {
            Ok(archived) => {
                roots.object_hashes.insert(archived.object_hash);
                roots.object_hashes.extend(archived.asset_hashes);
            }
            Err(_) => retain_unscannable_record(roots),
        }
    }
    Ok(())
}

/// Scans the logical bodies of a generation's root and records, all from one state of the
/// database. A body that cannot be read or decoded keeps every object, since the snapshot holds
/// that exact record.
fn scan_generation_documents(connection: &Connection, generation: &str, roots: &mut AssetRootSet) -> StoreResult<()> {
    let snapshot = connection.is_autocommit().then(|| connection.unchecked_transaction()).transpose()?;
    match super::root_store::read_header(connection, generation) {
        Ok(Some(_)) => scan_streamed_document(connection, roots, |out| {
            super::root_store::stream_root(connection, generation, out)
        }),
        Ok(None) => {}
        Err(_) => retain_unscannable_record(roots),
    }
    for family in [RecordFamily::Preset, RecordFamily::Character, RecordFamily::Conversation] {
        for (key1, key2) in record_keys(connection, generation, family, None, roots)? {
            let owner = RecordOwner { family, key1: &key1, key2: &key2 };
            scan_streamed_document(connection, roots, |out| {
                super::record_fields::stream_record(connection, generation, owner, out)
            });
        }
    }
    drop(snapshot);
    Ok(())
}

/// Bytes of a document a scan holds in memory; a larger one spills to a file beside the database.
pub(super) const SCAN_SPOOL_BYTES: usize = 1024 * 1024;

/// Scans one logical document as `write` streams it, without holding a large one in memory. A
/// document that cannot be read or is not JSON keeps every object.
fn scan_streamed_document<T>(
    connection: &Connection,
    roots: &mut AssetRootSet,
    write: impl FnOnce(&mut dyn std::io::Write) -> StoreResult<T>,
) {
    use std::io::{Seek, SeekFrom};
    let directory = connection.path().and_then(|path| Path::new(path).parent()).filter(|path| !path.as_os_str().is_empty());
    let mut spool = match directory {
        Some(directory) => tempfile::SpooledTempFile::new_in(SCAN_SPOOL_BYTES, directory),
        None => tempfile::SpooledTempFile::new(SCAN_SPOOL_BYTES),
    };
    let scanned = write(&mut spool).is_ok()
        && spool.seek(SeekFrom::Start(0)).is_ok()
        && plugin_text::scan_json_document(&mut spool, roots).unwrap_or(false);
    if !scanned {
        retain_unscannable_record(roots);
    }
}

/// The keys of a family's records in a generation, optionally of one character. A key that is
/// not text cannot name its record's rows, so it keeps every object instead.
fn record_keys(
    connection: &Connection,
    generation: &str,
    family: RecordFamily,
    character_id: Option<&str>,
    roots: &mut AssetRootSet,
) -> StoreResult<Vec<(String, String)>> {
    let query = match family {
        RecordFamily::Preset => "SELECT preset_id, '' FROM bot_presets WHERE generation = ?1 AND ?2 IS NULL",
        RecordFamily::Character => "SELECT character_id, '' FROM characters WHERE generation = ?1 AND (?2 IS NULL OR character_id = ?2)",
        RecordFamily::Conversation => "SELECT character_id, conversation_id FROM conversations WHERE generation = ?1 AND (?2 IS NULL OR character_id = ?2)",
    };
    let mut statement = connection.prepare_cached(query)?;
    let mut rows = statement.query(rusqlite::params![generation, character_id])?;
    let mut keys = Vec::new();
    while let Some(row) = rows.next()? {
        match (scanned_text(row, 0)?, scanned_text(row, 1)?) {
            (ScannedText::Text(key1), ScannedText::Text(key2)) => keys.push((key1, key2)),
            _ => retain_unscannable_record(roots),
        }
    }
    Ok(keys)
}

fn scan_json_text(text: &str, roots: &mut AssetRootSet) {
    match serde_json::from_str(text) {
        Ok(value) => observe_json_value(&value, None, roots),
        Err(_) => retain_unscannable_record(roots),
    }
}

fn scan_json_column<P: rusqlite::Params>(
    connection: &Connection,
    query: &str,
    params: P,
    roots: &mut AssetRootSet,
) -> StoreResult<()> {
    let mut statement = connection.prepare(query)?;
    let mut rows = statement.query(params)?;
    while let Some(row) = rows.next()? {
        // The snapshot contains this exact record. If its references cannot
        // be decoded, retain objects instead of discarding the raw backup.
        match scanned_text(row, 0)? {
            ScannedText::Text(encoded) => scan_json_text(&encoded, roots),
            _ => retain_unscannable_record(roots),
        }
    }
    Ok(())
}

fn scan_text_column<P: rusqlite::Params>(
    connection: &Connection,
    query: &str,
    params: P,
    roots: &mut AssetRootSet,
) -> StoreResult<()> {
    let mut statement = connection.prepare(query)?;
    let mut rows = statement.query(params)?;
    while let Some(row) = rows.next()? {
        match scanned_text(row, 0)? {
            ScannedText::Text(value) => observe_text(&value, roots),
            _ => retain_unscannable_record(roots),
        }
    }
    Ok(())
}

pub(super) fn observe_json_bytes(bytes: &[u8], roots: &mut AssetRootSet) -> StoreResult<()> {
    if bytes.len() <= SCAN_SPOOL_BYTES {
        observe_json_value(&serde_json::from_slice(bytes)?, None, roots);
    } else if !plugin_text::scan_json_document(std::io::Cursor::new(bytes), roots)? {
        return Err(validation("Invalid JSON asset document"));
    }
    Ok(())
}

pub(super) fn observe_json_value(
    value: &serde_json::Value,
    parent_key: Option<&str>,
    roots: &mut AssetRootSet,
) {
    match value {
        serde_json::Value::String(value) => {
            observe_text(value, roots);
            if crate::trust_boundary::is_lower_hex_256(value) {
                roots.object_hashes.insert(value.clone());
            }
            if parent_key == Some("coldstorage") && !value.is_empty() {
                roots.cold_keys.insert(value.clone());
            } else if parent_key == Some("coldStoragedChats") {
                roots.cold_keys.insert(value.clone());
            }
        }
        serde_json::Value::Array(values) => {
            for value in values {
                observe_json_value(value, parent_key, roots);
            }
        }
        serde_json::Value::Object(values) => {
            for (key, value) in values {
                observe_json_value(value, Some(key), roots);
            }
        }
        _ => {}
    }
}

fn observe_text(value: &str, roots: &mut AssetRootSet) {
    if value.starts_with("assets/") {
        roots.legacy_asset_keys.insert(value.to_owned());
    }
    if let Some(cold_key) = value.strip_prefix(COLD_STORAGE_HEADER) {
        if !cold_key.is_empty() {
            roots.cold_keys.insert(cold_key.to_owned());
        }
    }
    observe_native_cas_paths(value, roots);
    for prefix in ["{{inlay::", "{{inlayed::", "{{inlayeddata::"] {
        let mut remainder = value;
        while let Some(start) = remainder.find(prefix) {
            remainder = &remainder[start + prefix.len()..];
            let Some(end) = remainder.find("}}") else {
                break;
            };
            roots.inlay_ids.insert(remainder[..end].to_owned());
            remainder = &remainder[end + 2..];
        }
    }
}

fn observe_native_cas_paths(value: &str, roots: &mut AssetRootSet) {
    let bytes = value.as_bytes();
    let physical_len = CAS_PHYSICAL_PREFIX.len() + 65;
    // No occurrence of the prefix can overlap another, so the search finds every start.
    for (start, _) in value.match_indices(CAS_PHYSICAL_PREFIX) {
        let Some(candidate) = bytes.get(start..start + physical_len) else {
            break;
        };
        if let Some(hash) = cas_hash_from_physical_key(candidate) {
            if bytes
                .get(start + physical_len)
                .is_none_or(|next| !next.is_ascii_hexdigit() && *next != b'/')
            {
                roots.object_hashes.insert(hash);
            }
        }
    }

    // Each scheme is ASCII and ends in its only colon, so every URL start is found from a colon
    // and is a character boundary, and no start matches two schemes.
    for (colon, _) in value.match_indices(':') {
        for scheme in URL_SCHEMES {
            let Some(start) = (colon + 1).checked_sub(scheme.len()) else {
                continue;
            };
            if !bytes[start..=colon].eq_ignore_ascii_case(scheme.as_bytes()) {
                continue;
            }
            observe_native_url(&value[start..], roots);
        }
    }
}

fn observe_native_url(remainder: &str, roots: &mut AssetRootSet) {
    let end = remainder.find(is_url_delimiter).unwrap_or(remainder.len());
    let candidate = &remainder[..end];
    let native_marker = candidate.to_ascii_lowercase().contains("risuasset");
    let Some(physical_key) = crate::native_media::decode_physical_key(candidate) else {
        if native_marker {
            retain_unknown_native_url(roots);
        }
        return;
    };
    if let Some(hash) = cas_hash_from_physical_key(physical_key.as_bytes()) {
        roots.object_hashes.insert(hash);
    } else {
        retain_unknown_native_url(roots);
    }
}

fn is_url_delimiter(character: char) -> bool {
    character.is_whitespace()
        || matches!(
            character,
            '"' | '\'' | '<' | '>' | '(' | ')' | '[' | ']' | '{' | '}'
        )
}

fn retain_unknown_native_url(roots: &mut AssetRootSet) {
    roots.retain_all_objects = true;
    roots
        .blockers
        .insert("native-asset-url-unresolved".to_owned());
}

fn cas_hash_from_physical_key(value: &[u8]) -> Option<String> {
    if value.len() != CAS_PHYSICAL_PREFIX.len() + 65 || !value.starts_with(CAS_PHYSICAL_PREFIX.as_bytes()) {
        return None;
    }
    let suffix = &value[CAS_PHYSICAL_PREFIX.len()..];
    if suffix[2] != b'/'
        || !suffix[..2]
            .iter()
            .chain(&suffix[3..])
            .all(|byte| crate::trust_boundary::is_lower_hex_byte(*byte))
    {
        return None;
    }
    let mut hash = Vec::with_capacity(64);
    hash.extend_from_slice(&suffix[..2]);
    hash.extend_from_slice(&suffix[3..]);
    String::from_utf8(hash).ok()
}

fn validate_restore_database(path: &Path, probe: &dyn CancellationProbe) -> StoreResult<()> {
    let connection = crate::sqlite_open::open(path)?;
    let integrity: String = interrupt_on_cancel(&connection, probe, || {
        Ok(connection.query_row("PRAGMA integrity_check", [], |row| row.get(0))?)
    })?;
    if integrity != "ok" {
        return Err(validation("snapshot integrity check failed"));
    }
    let version: i64 = connection.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if version != i64::from(super::schema::SCHEMA_VERSION) && version != i64::from(super::schema::V2_SCHEMA_VERSION) {
        return Err(validation("snapshot schema version is not supported"));
    }
    Ok(())
}

fn cancelled(probe: &dyn CancellationProbe) -> StoreResult<()> {
    if probe.is_cancelled() {
        return Err(validation("snapshot restore cancelled"));
    }
    Ok(())
}

/// Runs `work` on `connection`, interrupting its statement when `probe` cancels.
fn interrupt_on_cancel<T>(
    connection: &Connection,
    probe: &dyn CancellationProbe,
    work: impl FnOnce() -> StoreResult<T>,
) -> StoreResult<T> {
    cancelled(probe)?;
    let Some(flag) = probe.cancellation_flag() else {
        return work();
    };
    let interrupt = connection.get_interrupt_handle();
    let finished = std::sync::atomic::AtomicBool::new(false);
    let outcome = std::thread::scope(|scope| {
        let watcher = scope.spawn(|| {
            while !finished.load(Ordering::Acquire) {
                if flag.load(Ordering::Acquire) {
                    interrupt.interrupt();
                    return;
                }
                std::thread::park_timeout(Duration::from_millis(50));
            }
        });
        let outcome = work();
        finished.store(true, Ordering::Release);
        watcher.thread().unpark();
        outcome
    });
    cancelled(probe)?;
    outcome
}

fn remove_database_files(database_path: &Path) -> StoreResult<()> {
    for path in [
        database_path.to_path_buf(),
        PathBuf::from(format!("{}-wal", database_path.display())),
        PathBuf::from(format!("{}-shm", database_path.display())),
    ] {
        remove_file_if_exists(&path)?;
    }
    Ok(())
}

fn path_error(context: &str, path: &Path, error: std::io::Error) -> StoreError {
    StoreError::Store {
        message: format!("{context} at {}: {error}", path.display()),
    }
}

fn remove_file_if_exists(path: &Path) -> StoreResult<()> {
    if path.exists() {
        fs::remove_file(path)?;
    }
    Ok(())
}

fn validation(message: impl Into<String>) -> StoreError {
    StoreError::Validation {
        message: message.into(),
    }
}

/// What a snapshot restore reports while it stages.
pub(crate) enum SnapshotRestoreStep {
    /// The snapshot file of `bytes` bytes with whole-file hash `sha256` is being read and checked.
    Reading { bytes: u64, sha256: String },
    /// The snapshot is checked and its records are being staged.
    Staging,
}

impl super::PersistentStore {
    fn snapshot_activation(&self, stage_id: &str) -> StoreResult<(String, String, String, Option<i64>)> {
        if let Some(row) = self.connection.query_row(
            "SELECT request_id,authority,state,revision FROM snapshot_restore_stages WHERE stage_id=?1",
            [stage_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        ).optional()? {
            return Ok(row);
        }
        let (request, authority, _, revision) = self.completed_snapshot(stage_id)?;
        Ok((request, authority, "committed".into(), Some(revision)))
    }

    pub(crate) fn validate_snapshot_body_receipt(&self, stage_id: &str, revision: i64, authority: &str) -> StoreResult<()> {
        let (request, stored_authority, state, committed) = self.snapshot_activation(stage_id)?;
        let request_revision:Option<i64> = self.connection.query_row("SELECT revision FROM lww_requests WHERE request_id=?1",[request],|row|row.get(0)).optional()?;
        if state != "committed" || committed != Some(revision) || request_revision != Some(revision)
            || stored_authority != authority || self.lww_binding_authority()?.0.to_string() != authority {
            return Err(validation("snapshot body job activation receipt differs"));
        }
        Ok(())
    }

    pub(crate) fn snapshot_restore_body_plan(&mut self, stage_id: &str, revision: i64, authority: &str) -> StoreResult<crate::native_file_jobs::snapshot_bodies::BodyPlan> {
        self.validate_snapshot_body_receipt(stage_id, revision, authority)?;
        let protection:Option<String>=self.connection.query_row("SELECT protection_job_id FROM snapshot_restore_body_jobs WHERE stage_id=?1",[stage_id],|row|row.get(0)).optional()?;
        let protection_id=match protection {
            Some(id)=>id,
            None=>{
                let id=Uuid::new_v4().to_string();
                self.connection.execute("INSERT INTO snapshot_restore_body_jobs SELECT stage_id,?2,0 FROM snapshot_restore_stages WHERE stage_id=?1",rusqlite::params![stage_id,id])?;
                id
            }
        };
        let mut statement=self.connection.prepare("SELECT hash,byte_size,owner,cached FROM snapshot_restore_payloads WHERE stage_id=?1 ORDER BY hash")?;
        let mut rows=statement.query([stage_id])?;
        let mut objects=Vec::new();
        while let Some(row)=rows.next()? {
            objects.push(crate::native_file_jobs::snapshot_bodies::BodyObject {
                hash:row.get(0)?, size:u64::try_from(row.get::<_,i64>(1)?).map_err(|_|validation("snapshot body size is invalid"))?, owner:row.get(2)?, cached:row.get(3)?,
            });
        }
        Ok(crate::native_file_jobs::snapshot_bodies::BodyPlan {
            stage_id:stage_id.to_owned(),revision,authority:authority.to_owned(),protection_id,objects,
            source:self.snapshot_restore_source_path(stage_id)?,policy:self.server_asset_policy().map_err(|error|validation(&error.code))?,
        })
    }

    /// A process may have stopped before starting the copy, or after reserving its protection ID.
    pub(crate) fn snapshot_restores_awaiting_bodies(&self) -> StoreResult<Vec<(String, i64, String)>> {
        let mut statement = self.connection.prepare(
            "SELECT stage_id,revision,authority FROM snapshot_restore_stages s WHERE state='committed' AND revision IS NOT NULL
             AND (EXISTS(SELECT 1 FROM snapshot_restore_payloads p WHERE p.stage_id=s.stage_id)
               OR EXISTS(SELECT 1 FROM snapshot_restore_body_jobs j WHERE j.stage_id=s.stage_id AND j.complete=0))",
        )?;
        let pending = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?.collect::<Result<Vec<_>, _>>()?;
        Ok(pending)
    }

    /// Upgrade a released app's completed stages, and finish a deletion interrupted between stores.
    pub(super) fn release_copied_snapshot_stages(&self) -> StoreResult<()> {
        let stages = self.connection.prepare(
            "SELECT stage_id FROM snapshot_restore_stages s WHERE state='committed'
             AND NOT EXISTS(SELECT 1 FROM snapshot_restore_payloads p WHERE p.stage_id=s.stage_id)
             AND NOT EXISTS(SELECT 1 FROM snapshot_restore_body_jobs j WHERE j.stage_id=s.stage_id)",
        )?.query_map([], |row| row.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
        for stage in stages {
            if self.snapshot_receipt_ready(&stage) {
                self.connection.execute("DELETE FROM snapshot_restore_stages WHERE stage_id=?1", [stage])?;
            }
        }
        Ok(())
    }

    fn snapshot_receipt_ready(&self, stage_id: &str) -> bool {
        self.keep_snapshot_identity(stage_id).unwrap_or_else(|error| {
            crate::nlog!("warn", "The snapshot activation keeps its stage until the next start: {error}");
            false
        })
    }

    pub(crate) fn snapshot_restore_bodies_completed(&mut self,stage_id:&str)->StoreResult<()> {
        let release_stage = self.snapshot_receipt_ready(stage_id);
        let tx=self.connection.transaction()?;
        tx.execute("DELETE FROM snapshot_restore_payloads WHERE stage_id=?1",[stage_id])?;
        tx.execute("DELETE FROM snapshot_restore_body_jobs WHERE stage_id=?1",[stage_id])?;
        if release_stage {
            tx.execute("DELETE FROM snapshot_restore_stages WHERE stage_id=?1", [stage_id])?;
        }
        tx.commit()?;
        remove_database_files(&self.snapshot_restore_source_path(stage_id)?)?;
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn snapshot_restore_stage(&mut self, id: &str, request_id: &str) -> StoreResult<super::StagingResult> {
        self.snapshot_restore_stage_observed(id,request_id,&crate::local_backup::NeverCancelled,&mut |_|Ok(()))
    }

    /// Stages snapshot `id` for activation under `request_id`, reporting each step to `observe`
    /// and stopping when `probe` cancels.
    pub(crate) fn snapshot_restore_stage_observed(&mut self, id: &str, request_id: &str, probe: &dyn CancellationProbe, observe: &mut dyn FnMut(SnapshotRestoreStep)->StoreResult<()>) -> StoreResult<super::StagingResult> {
        if request_id.is_empty() || request_id.len()>256 { return Err(validation("invalid snapshot restore request identity")); }
        let mut existing:Option<(String,String,String)> = self.connection.query_row("SELECT stage_id,snapshot_id,authority FROM snapshot_restore_stages WHERE request_id=?1",[request_id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional()?;
        if existing.is_none() {
            if let Some((_, stage)) = self.lww_activated_receipt(request_id)? {
                let (request, authority, snapshot, _) = self.completed_snapshot(&stage)?;
                if request != request_id { return Err(validation("snapshot restore request identity mismatch")); }
                existing = Some((stage, snapshot, authority));
            }
        }
        if let Some((staging_id,snapshot_id,authority)) = existing {
            if snapshot_id!=id || authority!=self.lww_binding_authority()?.0.to_string() { return Err(validation("snapshot restore request identity mismatch")); }
            return Ok(super::StagingResult {staging_id});
        }
        let archive = Archive::open(&self.snapshots_dir)?;
        let metadata = archive.metadata(id)?;
        observe(SnapshotRestoreStep::Reading {bytes:metadata.bytes,sha256:hex::encode(&metadata.file_hash)})?;
        let scratch = archive.scratch()?;
        archive.restore_observed(id,&scratch.path,probe)?;
        validate_restore_database(&scratch.path,probe)?;
        let candidate = prepare_restore_candidate(&self.repository_root,&self.snapshots_dir,&scratch.path,probe)?;
        let outcome = (|| {
            observe(SnapshotRestoreStep::Staging)?;
            let source = crate::sqlite_open::open(&candidate)?;
            let generation = active_generation(&source)?;
            let (source_revision, source_generation): (i64,String) = source.query_row("SELECT revision,generation FROM snapshot_original_meta WHERE singleton=1", [], |row|Ok((row.get(0)?,row.get(1)?)))?;
            if source_revision != current_revision(&source)? || source_generation != generation { return Err(validation("snapshot original source identity differs")); }
            let reader = open_generation_reader(&candidate,&generation)?;
            let stage = self.stage_portable_records(reader.source(),probe)?;
            let result = (|| {
                // The original units are read from the snapshot twice, to verify them and then to stage them, instead of being held in memory.
                let mut rows=source.prepare("SELECT key,value FROM snapshot_original_units ORDER BY key")?;
                let original_units=rows.query_map([],|row|Ok((row.get::<_,String>(0)?,row.get::<_,String>(1)?)))?.map(|row| -> StoreResult<(risunest_sync_wire::unit::UnitKey,risunest_sync_wire::unit::UnitValue)> {
                    cancelled(probe)?;
                    let (key,value)=row?;
                    let key:risunest_sync_wire::unit::UnitKey=key.try_into().map_err(|error:risunest_sync_wire::WireError|validation(error.to_string()))?;
                    let value:risunest_sync_wire::unit::UnitValue=serde_json::from_str(&value)?;
                    value.validate().map_err(|error|validation(error.to_string()))?;
                    if matches!(key.components().first().map(String::as_str),Some("hypa"|"plugin-local")) {return Err(validation("snapshot source contains device units"));}
                    super::lww::validate_received(&source,&key,&value)?;
                    Ok((key,value))
                });
                let inventory=super::external_capture::streamed_unit_dependency_inventory(original_units,&|hash| {
                    // Content bodies may exceed the Sync reference-page bound; the inventory validates each format.
                    Ok(source.query_row("SELECT body FROM message_page_objects WHERE hash=?1",[hash],|row|row.get(0)).optional()?)
                },&|hash| {
                    let size:Option<i64>=source.query_row("SELECT byte_size FROM asset_objects WHERE object_hash=?1 UNION ALL SELECT length(body) FROM message_page_objects WHERE hash=?1 LIMIT 1",[hash],|row|row.get(0)).optional()?;
                    size.map(|size|u64::try_from(size).map_err(|_|validation("snapshot payload size is invalid"))).transpose()
                },probe,false,&mut |_,_,_|Ok(()))?;
                let authority = self.lww_binding_authority()?;
                let tx = self.connection.transaction()?;
                tx.execute("INSERT INTO snapshot_restore_stages VALUES(?1,?2,?3,?4,'staged',NULL)",rusqlite::params![stage.staging_id,request_id,id,authority.0.to_string()])?;
                let mut payloads=source.prepare("SELECT object_hash,byte_size FROM asset_objects ORDER BY object_hash")?;
                let mut payload_rows=payloads.query([])?;
                while let Some(row)=payload_rows.next()? {
                    cancelled(probe)?;
                    let hash:String=row.get(0)?;
                    let size:i64=row.get(1)?;
                    let owner:bool=source.query_row("SELECT EXISTS(SELECT 1 FROM asset_owner_heads WHERE manifest_hash=?1 AND present=1)",[&hash],|row|row.get(0))?;
                    tx.execute("INSERT INTO snapshot_restore_payloads VALUES(?1,?2,?3,?4,0)",rusqlite::params![stage.staging_id,hash,size,owner])?;
                }
                for (hash,size) in inventory.payloads {
                    let size=size.ok_or_else(||validation("snapshot payload metadata is unavailable"))?;
                    let previous:Option<i64>=tx.query_row("SELECT byte_size FROM snapshot_restore_payloads WHERE stage_id=?1 AND hash=?2",rusqlite::params![stage.staging_id,hash],|row|row.get(0)).optional()?;
                    if previous.is_some_and(|previous|previous as u64!=size) {return Err(validation("snapshot payload metadata differs"));}
                    let cached:bool=source.query_row("SELECT EXISTS(SELECT 1 FROM message_page_objects WHERE hash=?1)",[&hash],|row|row.get(0))?;
                    tx.execute("INSERT OR IGNORE INTO snapshot_restore_payloads VALUES(?1,?2,?3,0,?4)",rusqlite::params![stage.staging_id,hash,i64::try_from(size).map_err(|_|validation("snapshot payload size exceeds SQLite range"))?,cached])?;
                    if cached {tx.execute("UPDATE snapshot_restore_payloads SET cached=1 WHERE stage_id=?1 AND hash=?2",rusqlite::params![stage.staging_id,hash])?;}
                }
                let mut cursor=rows.query([])?;
                while let Some(row)=cursor.next()? {
                    cancelled(probe)?;
                    let key:risunest_sync_wire::unit::UnitKey=row.get::<_,String>(0)?.try_into().map_err(|error:risunest_sync_wire::WireError|validation(error.to_string()))?;
                    let value:risunest_sync_wire::unit::UnitValue=serde_json::from_str(&row.get::<_,String>(1)?)?;
                    super::lww::insert_replacement_source(&tx,&stage.staging_id,super::lww::STAGED_SOURCE,&key,&value)?;
                }
                drop(cursor);
                // Inventory validation includes controls that do not receive message-page verification marks.
                let mut controls=source.prepare("SELECT body FROM message_page_objects WHERE hash=?1")?;
                for hash in inventory.controls.keys() {
                    cancelled(probe)?;
                    let body:Option<Vec<u8>>=controls.query_row([hash],|row|row.get(0)).optional()?;
                    if let Some(body)=body {super::message_pages::put_object(&tx,hash,&body)?;}
                }
                let mut statement = source.prepare("SELECT o.hash,o.body FROM message_page_objects o JOIN message_page_verified_objects v ON v.hash=o.hash")?;
                let mut rows = statement.query([])?;
                while let Some(row) = rows.next()? {
                    cancelled(probe)?;
                    let hash:String=row.get(0)?;
                    if inventory.controls.contains_key(&hash) {continue;}
                    super::message_pages::put_object(&tx,&hash,&row.get::<_,Vec<u8>>(1)?)?;
                }
                cancelled(probe)?;
                tx.commit()?;
                Ok(super::StagingResult {staging_id:stage.staging_id.clone()})
            })();
            if result.is_err() { self.replace_abort(&stage.staging_id)?; }
            result
        })();
        if let Ok(stage)=&outcome {
            if let Err(failure)=fs::rename(&candidate,self.snapshot_restore_source_path(&stage.staging_id)?) {
                self.snapshot_restore_abort(&stage.staging_id)?;
                remove_database_files(&candidate)?;
                return Err(failure.into());
            }
        } else { remove_database_files(&candidate)?; }
        outcome
    }

    pub(crate) fn snapshot_restore_activate(&mut self,stage_id:&str,expected_revision:i64,binding_authority:risunest_sync_wire::stamp::DecimalU64) -> StoreResult<super::RevisionResult> {
        let (request_id,authority,state,revision) = self.snapshot_activation(stage_id)?;
        if authority != binding_authority.0.to_string() || self.lww_binding_authority()? != binding_authority { return Err(validation("snapshot replacement authority changed")); }
        if state == "committed" { return Ok(super::RevisionResult {revision:revision.ok_or_else(||validation("snapshot commit receipt missing"))?}); }
        let request_completed:bool = self.connection.query_row("SELECT EXISTS(SELECT 1 FROM lww_requests WHERE request_id=?1)",[&request_id],|r|r.get(0))?;
        if !request_completed && self.revision()? != expected_revision { return Err(super::StoreError::RevisionConflict {expected:expected_revision,actual:self.revision()?}); }
        let header = super::lww::Header {binding_authority,request_id};
        let result = self.lww_commit_staged_replacement(&header,stage_id)?;
        // A committed stage returns its receipt above, so its source units are no longer read.
        let tx = self.connection.transaction()?;
        tx.execute("UPDATE snapshot_restore_stages SET state='committed',revision=?2 WHERE stage_id=?1",rusqlite::params![stage_id,result.revision])?;
        super::lww::clear_replacement_source(&tx,stage_id,None)?;
        // The files of the restored library arrive after this, and its owner manifests with them.
        super::stale_owner_heads::check_all_at_next_open(&tx)?;
        tx.commit()?;
        Ok(result)
    }

    pub(crate) fn snapshot_restore_abort(&mut self,stage_id:&str) -> StoreResult<()> {
        let request:Option<String> = self.connection.query_row("SELECT request_id FROM snapshot_restore_stages WHERE stage_id=?1 AND state='staged'",[stage_id],|r|r.get(0)).optional()?;
        if let Some(request) = request {
            let issued:bool = self.device_store()?.connection().query_row("SELECT EXISTS(SELECT 1 FROM lww_intents WHERE request_id=?1)",[request],|r|r.get(0))?;
            if issued { return Err(validation("snapshot activation has already been submitted")); }
            self.replace_abort(stage_id)?;
            let tx=self.connection.transaction()?;
            forget_restore_stage(&tx,stage_id)?;
            tx.commit()?;
            remove_database_files(&self.snapshot_restore_source_path(stage_id)?)?;
        }
        Ok(())
    }

    /// The snapshot restore stages, as `stage:state`, and the restore files beside the snapshots.
    #[cfg(test)]
    pub(crate) fn snapshot_restore_leftovers(&self)->StoreResult<(Vec<String>,Vec<String>)> {
        let mut statement=self.connection.prepare("SELECT stage_id||':'||state FROM snapshot_restore_stages ORDER BY stage_id")?;
        let stages=statement.query_map([],|row|row.get(0))?.collect::<Result<Vec<String>,_>>()?;
        let mut files=Vec::new();
        for entry in fs::read_dir(&self.snapshots_dir)? {
            let name=entry?.file_name().to_string_lossy().into_owned();
            if name.starts_with("restore-source-") || name.starts_with("capture-") || name.contains(".restore-candidate-") {files.push(name);}
        }
        files.sort();
        Ok((stages,files))
    }

    pub(crate) fn snapshot_restore_source_path(&self,stage_id:&str)->StoreResult<PathBuf> {
        let id=stage_id.strip_prefix("staging-").ok_or_else(||validation("invalid snapshot stage identity"))?;
        let parsed=Uuid::parse_str(id).map_err(|_|validation("invalid snapshot stage identity"))?;
        if parsed.to_string()!=id {return Err(validation("invalid snapshot stage identity"));}
        Ok(self.snapshots_dir.join(format!("restore-source-{stage_id}.sqlite")))
    }
}

#[cfg(test)]
mod native_path_scan_tests {
    use super::*;

    /// The scan that tried every byte and character position, kept to check the searched one.
    fn observe_every_position(value: &str, roots: &mut AssetRootSet) {
        let bytes = value.as_bytes();
        let physical_len = CAS_PHYSICAL_PREFIX.len() + 65;
        if bytes.len() >= physical_len {
            for start in 0..=bytes.len() - physical_len {
                if let Some(hash) = cas_hash_from_physical_key(&bytes[start..start + physical_len]) {
                    if bytes.get(start + physical_len).is_none_or(|next| !next.is_ascii_hexdigit() && *next != b'/') {
                        roots.object_hashes.insert(hash);
                    }
                }
            }
        }
        for (start, _) in value.char_indices() {
            let remainder = &value[start..];
            let scheme = ["risuasset:", "http:", "https:"].iter()
                .any(|prefix| remainder.get(..prefix.len()).is_some_and(|value| value.eq_ignore_ascii_case(prefix)));
            if scheme {
                observe_native_url(remainder, roots);
            }
        }
    }

    #[test]
    fn the_searched_scan_finds_what_trying_every_position_finds() {
        let keys = ["0f".repeat(32), "a1".repeat(32)].map(|hash| format!("assets/objects/{}/{}", &hash[..2], &hash[2..]));
        let urls = keys.iter().flat_map(|key| {
            let encoded = hex::encode(key);
            [format!("http://risuasset.localhost/{encoded}"), format!("risuasset://localhost/{encoded}"),
                format!("HTTPS://RISUASSET.LOCALHOST/{encoded}?size=1"), format!("risuasset://localhost/{}", &encoded[2..])]
        }).collect::<Vec<_>>();
        let mut fragments = vec![
            "assets/objects/", "assets/objects/assets/objects/", "assets/objects/0f/", "http:", "HTTP:", "https:", "HtTpS:",
            "risuasset:", "RISUASSET:", "risuasset", "risuasset://localhost/zz", "http://example.invalid/x", ":", "::", "/", "//",
            "a", "0", "f", "h", "ttp:", "s:", " ", "\"", "<", ")", "\u{d55c}", "\u{e9}", "\u{1f600}", "\u{ef01}",
        ];
        fragments.extend(keys.iter().map(String::as_str));
        let suffixed = keys.iter().flat_map(|key| [format!("{key}/"), format!("{key}a"), format!("{key}G"), format!("x{key}")]).collect::<Vec<_>>();
        fragments.extend(suffixed.iter().map(String::as_str));
        fragments.extend(urls.iter().map(String::as_str));
        let mut state = 0x9e37_79b9_7f4a_7c15_u64;
        let mut next = move || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state
        };
        let mut found = (0, 0);
        for _ in 0..20_000 {
            let mut value = String::new();
            for _ in 0..next() % 9 {
                value.push_str(fragments[(next() % fragments.len() as u64) as usize]);
            }
            let (mut searched, mut every) = (AssetRootSet::default(), AssetRootSet::default());
            observe_native_cas_paths(&value, &mut searched);
            observe_every_position(&value, &mut every);
            assert_eq!(searched, every, "{value:?}");
            found.0 += usize::from(!every.object_hashes.is_empty());
            found.1 += usize::from(every.retain_all_objects);
        }
        assert!(found.0 > 1_000 && found.1 > 1_000, "the inputs must reach both outcomes: {found:?}");
    }
}

#[cfg(test)]
mod lww_inline_root_tests {
    use super::*;
    use base64::Engine;
    use risunest_sync_wire::unit::UnitValue;

    fn library() -> Connection {
        let connection = Connection::open_in_memory().unwrap();
        connection
            .execute_batch(
                "CREATE TABLE lww_units (key TEXT, value TEXT);
                 CREATE TABLE lww_receive_rows (key TEXT, value TEXT, status TEXT);
                 CREATE TABLE snapshot_original_units (key TEXT, value TEXT);
                 CREATE TABLE asset_aliases (logical_key TEXT, kind TEXT, object_hash TEXT);
                 CREATE TABLE snapshot_restore_payloads (hash TEXT, stage_id TEXT);
                 CREATE TABLE snapshot_restore_body_jobs (stage_id TEXT, complete INTEGER);",
            )
            .unwrap();
        connection
    }

    /// The roots of one inline row when its bytes are decoded again and parsed into a `serde_json::Value`.
    fn decoded_value_roots(value: &UnitValue) -> AssetRootSet {
        let mut roots = AssetRootSet::default();
        let observed = (|| -> StoreResult<()> {
            value.validate().map_err(|error| validation(error.to_string()))?;
            let UnitValue::Inline { bytes } = value else { unreachable!() };
            let decoded = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(bytes).unwrap();
            observe_json_value(&serde_json::from_slice(&decoded)?, None, &mut roots);
            Ok(())
        })();
        if observed.is_err() {
            roots.retain_all_objects = true;
            roots.blockers.insert("lww-source-unscannable".into());
        }
        roots
    }

    #[test]
    fn shared_object_dependencies_are_looked_up_once_across_all_retained_versions() {
        use rusqlite::ffi;
        struct Trace { database: *mut ffi::sqlite3, queries: Box<usize> }
        impl Drop for Trace {
            fn drop(&mut self) { unsafe { ffi::sqlite3_trace_v2(self.database, 0, None, std::ptr::null_mut()); } }
        }
        unsafe extern "C" fn count(_: u32, context: *mut std::ffi::c_void, statement: *mut std::ffi::c_void, _: *mut std::ffi::c_void) -> i32 {
            let sql = unsafe { ffi::sqlite3_sql(statement.cast()) };
            if !sql.is_null() && unsafe { std::ffi::CStr::from_ptr(sql) }.to_bytes().starts_with(b"SELECT byte_size FROM asset_objects") {
                unsafe { *context.cast::<usize>() += 1; }
            }
            0
        }
        for units in [16, 64] {
            let connection = library();
            connection.execute_batch("CREATE TABLE asset_objects (object_hash TEXT PRIMARY KEY,byte_size INTEGER)").unwrap();
            let body = "11".repeat(32);
            let dependency = "22".repeat(32);
            for hash in [&body, &dependency] { connection.execute("INSERT INTO asset_objects VALUES(?1,1)", [hash]).unwrap(); }
            let mut descriptor = risunest_sync_wire::descriptor::RecordDescriptor::content(body.clone());
            descriptor.dependencies.push(dependency.clone());
            let value = serde_json::to_string(&UnitValue::object(descriptor).unwrap()).unwrap();
            for index in 0..units {
                let key = serde_json::to_string(&vec!["future".to_owned(), format!("synthetic-{index}")]).unwrap();
                for table in ["lww_units", "snapshot_original_units"] {
                    connection.execute(&format!("INSERT INTO {table} VALUES(?1,?2)"), [&key, &value]).unwrap();
                }
            }
            let mut trace = Trace { database: unsafe { connection.handle() }, queries: Box::new(0) };
            assert_eq!(unsafe { ffi::sqlite3_trace_v2(trace.database, ffi::SQLITE_TRACE_STMT as u32, Some(count), (&mut *trace.queries as *mut usize).cast()) }, ffi::SQLITE_OK);
            let steps = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let observed = steps.clone();
            connection.progress_handler(1, Some(move || { observed.fetch_add(1, std::sync::atomic::Ordering::Relaxed); false })).unwrap();
            let roots = collect_lww_asset_roots(&connection, None).unwrap();
            connection.progress_handler(0, None::<fn() -> bool>).unwrap();
            assert!(!roots.retain_all_objects);
            assert_eq!(roots.object_hashes, [body, dependency].into_iter().collect());
            assert_eq!(*trace.queries, 2, "shared payloads are resolved once for {units} units and their retained versions");
            let steps = steps.load(std::sync::atomic::Ordering::Relaxed);
            assert!(steps > 0 && steps <= units * 2 * 6 + 100, "shared dependency scans used {steps} SQLite steps for {} retained versions", units * 2);
            eprintln!("dependency_inventory units={} payload_queries={} sqlite_steps={steps}", units * 2, trace.queries);
        }
    }

    #[test]
    fn inline_roots_are_those_of_a_value_parse_of_the_decoded_bytes() {
        let hash = "0f".repeat(32);
        let inline = |json: &str| UnitValue::inline(json.as_bytes()).unwrap();
        let token = SERDE_JSON_RAW_VALUE_TOKEN;
        let cases = [
            inline(&serde_json::json!({
                "image": "assets/one.png", "n": 1, "f": 1.5,
                "nested": { "coldstorage": "cold-key", "object": hash, "list": [hash, "assets/two.png", 3] },
            }).to_string()),
            inline(&format!(r#"{{"{token}":"{{\"x\":\"assets/raw.png\"}}"}}"#)),
            inline(&format!(r#"{{"{token}":"not json"}}"#)),
            inline(&format!(r#"{{"0":"assets/index.png","{token}":"{{\"y\":\"assets/second.png\"}}"}}"#)),
            inline(&format!(r#"{{"outer":[{{"{token}":"[\"assets/deep.png\"]"}}]}}"#)),
            UnitValue::Inline { bytes: base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(br#"{"b":"assets/b.png","a":1}"#) },
        ];
        let mut reached = (0, 0);
        for value in cases {
            let connection = library();
            connection
                .execute(
                    "INSERT INTO lww_units (key, value) VALUES ('[\"root\",\"synthetic\"]', ?1)",
                    [serde_json::to_string(&value).unwrap()],
                )
                .unwrap();
            let expected = decoded_value_roots(&value);
            reached.0 += usize::from(!expected.legacy_asset_keys.is_empty());
            reached.1 += usize::from(expected.retain_all_objects);
            assert_eq!(collect_lww_asset_roots(&connection, None).unwrap(), expected, "{value:?}");
        }
        assert_eq!(reached, (4, 2), "the cases must reach both outcomes");
    }
}
