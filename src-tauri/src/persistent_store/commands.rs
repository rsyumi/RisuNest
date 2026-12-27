mod archive_names;
pub(crate) mod data_health;
pub(crate) mod gallery;
pub(crate) mod image_geometry;
pub(crate) mod hypa;

use super::archive::ArchivePreview;
use super::asset_alias_orphans::{OrphanAliasScope, OWNED_ASSET_KEY_PREFIX};
use super::device_store::plugin_values::{
    PluginDeviceHydration, PluginDeviceListItem, PluginDeviceMutation, PluginDeviceRead, PluginDeviceRange,
};
use super::device_store::sections::{section_from_id, CHOOSABLE_SECTIONS};
use super::export::ExportedRisuSave;
#[cfg(feature = "native-kei-upload-pilot")]
use super::kei::KeiUploadResult;
use super::content_change_index::{ContentChangeWindow, ContentKey};
use super::{
    AssetAlias, AssetAliasListQuery, AssetAliasPage, AssetOwnerHead, AssetOwnerLocator,
    AssignedPluginStorage, CharacterPage, CharacterQuery,
    CharacterSummary, CheckpointMode, ClaimedPluginValue, ConversationPage, ConversationQuery,
    ConversationWindow, ConversationWindowQuery, LeaseResult, PersistentStorageStats,
    PersistentStore, PluginStorageCatalog, PluginStorageListItem, PresetCatalog, RevisionResult,
    RootSelection, RootSelectionResult, SnapshotCreated, SnapshotInfo, StagingResult, StoreError, StoreResult,
    Versioned, WorkingSetCommit,
};
use serde_json::Value;
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager, State};
use crate::native_log::logged;
use crate::native_file_jobs::admission::Admission;

#[cfg(feature = "official-publication-upload-pilot")]
use crate::publication_upload::{
    upload_open_file_attempt, OfficialPublicationUploadError, OfficialPublicationUploadRequest,
    OfficialPublicationUploadResult,
};

pub(crate) struct PersistentStoreState {
    store: Mutex<Option<PersistentStore>>,
    status_store: Mutex<Option<(String, PersistentStore)>>,
    snapshot_operations: Mutex<()>,
    renderer_gate: Arc<RendererGate>,
    archive_operations: Mutex<HashMap<String, Arc<AtomicBool>>>,
    opened_once: AtomicBool,
    upgrade_listener: Mutex<Option<std::sync::Weak<UpgradeListener>>>,
    retired_purge_started: AtomicBool,
    renderer_documents: Mutex<RendererDocuments>,
}

/// Page documents name themselves when they open sessions that outlive a
/// command. A document that a later one replaced in `pds_open` gets no new
/// session, even when its command reaches the store after the page reset.
#[derive(Default)]
struct RendererDocuments {
    current: Option<String>,
    replaced: VecDeque<String>,
    /// A page started after `current` opened the store.
    page_started: bool,
}

impl RendererDocuments {
    fn replace(&mut self, document: String) {
        self.replaced.push_back(document);
        if self.replaced.len() > REPLACED_RENDERER_DOCUMENTS {
            self.replaced.pop_front();
        }
    }
}

/// The creation time a page document puts before the first `-` of its name.
fn renderer_document_created(document: &str) -> Option<u64> {
    document.split_once('-')?.0.parse().ok()
}

/// Earlier documents have no command left to send long before this many reloads.
const REPLACED_RENDERER_DOCUMENTS: usize = 64;

struct ArchiveOperationGuard<'a> {
    state: &'a PersistentStoreState,
    operation_id: String,
    cancelled: Arc<AtomicBool>,
}

impl ArchiveOperationGuard<'_> {
    fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }
}

impl Drop for ArchiveOperationGuard<'_> {
    fn drop(&mut self) {
        self.state
            .archive_operations
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .remove(&self.operation_id);
    }
}

/// How long an operation waits for a page reset before it is refused like any
/// other maintenance, so a wait that the reset itself depends on still ends.
const RENDERER_RESET_WAIT: std::time::Duration = std::time::Duration::from_secs(300);

#[cfg(test)]
thread_local! {
    /// Runs while the gate is still locked, just before this thread waits out a page reset.
    static RESET_WAIT_ENTERED: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = const { std::cell::RefCell::new(None) };
}

struct RendererGate {
    state: Mutex<RendererGateState>,
    drained: Condvar,
    /// Wakes operations that wait out a page reset.
    reopened: Condvar,
    reset_wait: std::time::Duration,
}

impl Default for RendererGate {
    fn default() -> Self {
        Self {
            state: Mutex::default(),
            drained: Condvar::new(),
            reopened: Condvar::new(),
            reset_wait: RENDERER_RESET_WAIT,
        }
    }
}

impl RendererGate {
    /// Waits, without occupying an async worker, until a page reset ends or `deadline` passes.
    fn wait_out_reset<'a>(
        &'a self,
        state: std::sync::MutexGuard<'a, RendererGateState>,
        deadline: std::time::Instant,
    ) -> StoreResult<std::sync::MutexGuard<'a, RendererGateState>> {
        if !state.resetting {
            return Ok(state);
        }
        #[cfg(test)]
        RESET_WAIT_ENTERED.with(|hook| { if let Some(hook) = hook.borrow_mut().take() { hook(); } });
        crate::async_worker::blocking(|| {
            let mut state = state;
            while state.resetting {
                let remaining = deadline.saturating_duration_since(std::time::Instant::now());
                if remaining.is_zero() {
                    break;
                }
                state = self
                    .reopened
                    .wait_timeout(state, remaining)
                    .map_err(|error| StoreError::Store {
                        message: format!("persistent renderer reset mutex poisoned: {error}"),
                    })?
                    .0;
            }
            Ok(state)
        })
    }
}

#[derive(Default)]
struct RendererGateState {
    maintenance_active: bool,
    /// The maintenance is a page reset, which operations wait out instead of failing.
    resetting: bool,
    /// A page started during other maintenance. When that maintenance ends,
    /// admission passes to the page's reset instead of reopening.
    reset_after_maintenance: bool,
    operations: usize,
    /// Advances whenever renderer maintenance starts.
    epoch: u64,
    /// Long operations that stop when maintenance starts instead of delaying it.
    cancellations: Vec<std::sync::Weak<AtomicBool>>,
}

impl RendererGateState {
    fn begin_maintenance(&mut self) {
        self.maintenance_active = true;
        for cancel in self.cancellations.drain(..) {
            if let Some(cancel) = cancel.upgrade() { cancel.store(true, Ordering::Release); }
        }
    }
}

/// Covers the entire native side effect, including work outside the SQLite lock.
/// Maintenance closes admission first, then waits for these permits to drain.
pub(crate) struct RendererOperationGuard {
    gate: Arc<RendererGate>,
}

impl Drop for RendererOperationGuard {
    fn drop(&mut self) {
        let mut state = self
            .gate
            .state
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        state.operations -= 1;
        if state.operations == 0 {
            self.gate.drained.notify_all();
        }
    }
}

/// Native ownership survives renderer reloads. The device coordinator must retain
/// this guard until its durable session is resolved, including after errors.
/// Independent native job stores are excluded by the native job admission permit
/// that the caller must acquire before this guard.
pub(crate) struct DeviceMaintenanceGuard {
    gate: Arc<RendererGate>,
}

impl Drop for DeviceMaintenanceGuard {
    fn drop(&mut self) {
        let mut state = self
            .gate
            .state
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if std::mem::take(&mut state.reset_after_maintenance) {
            state.resetting = true;
        } else {
            state.maintenance_active = false;
            state.resetting = false;
        }
        self.gate.reopened.notify_all();
    }
}

fn replaced_document_error() -> StoreError {
    StoreError::Validation {
        message: "a later page replaced the page that sent this request".to_owned(),
    }
}

fn renderer_gate_error() -> StoreError {
    StoreError::Validation {
        message: "persistent storage is unavailable during device backup maintenance".to_owned(),
    }
}

impl PersistentStoreState {
    fn begin_archive_operation(
        &self,
        operation_id: String,
    ) -> StoreResult<ArchiveOperationGuard<'_>> {
        if operation_id.is_empty() || operation_id.len() > 128 {
            return Err(StoreError::Validation {
                message: "character archive operation id is invalid".to_owned(),
            });
        }
        let mut operations = self.archive_operations.lock().map_err(|error| StoreError::Store {
            message: format!("character archive operation mutex poisoned: {error}"),
        })?;
        if operations.contains_key(&operation_id) {
            return Err(StoreError::Validation {
                message: "character archive operation id is already active".to_owned(),
            });
        }
        let cancelled = Arc::new(AtomicBool::new(false));
        operations.insert(operation_id.clone(), Arc::clone(&cancelled));
        Ok(ArchiveOperationGuard {
            state: self,
            operation_id,
            cancelled,
        })
    }

    fn cancel_archive_operation(&self, operation_id: &str) -> StoreResult<bool> {
        let operations = self.archive_operations.lock().map_err(|error| StoreError::Store {
            message: format!("character archive operation mutex poisoned: {error}"),
        })?;
        let Some(cancelled) = operations.get(operation_id) else {
            return Ok(false);
        };
        cancelled.store(true, Ordering::Release);
        Ok(true)
    }

    /// Runs a write to a store file that does not go through the store, such as
    /// the recovery shell's app lock record, after any store open under way.
    pub(crate) fn outside_store_open<T>(&self, operation: impl FnOnce() -> T) -> StoreResult<T> {
        let _store = lock_store(&self.store).map_err(|error| StoreError::Store {
            message: format!("persistent store mutex poisoned: {error}"),
        })?;
        Ok(operation())
    }

    /// Makes `document` the page document that opened the store. Returns
    /// whether that replaced another, whose sessions the caller then releases.
    /// A replaced document's late open is refused. Takes no other lock, since
    /// session opens check it under their own.
    pub(crate) fn claim_renderer_document(&self, document: &str) -> StoreResult<bool> {
        let mut documents = self.renderer_documents.lock().map_err(|error| StoreError::Store {
            message: format!("renderer document mutex poisoned: {error}"),
        })?;
        if documents.current.as_deref() == Some(document) {
            return Ok(false);
        }
        if documents.replaced.iter().any(|replaced| replaced == document) {
            return Err(replaced_document_error());
        }
        // The first open of an outgoing page can run after the open of the page
        // that replaced it. With no page start since the current document opened,
        // an earlier creation time marks such a page.
        let created = renderer_document_created(document);
        if !documents.page_started
            && created.is_some_and(|created| {
                documents.current.as_deref().and_then(renderer_document_created).is_some_and(|current| created < current)
            })
        {
            documents.replace(document.to_owned());
            return Err(replaced_document_error());
        }
        documents.page_started = false;
        if let Some(previous) = documents.current.replace(document.to_owned()) {
            documents.replace(previous);
        }
        Ok(true)
    }

    /// Whether a later page document replaced `document` in `pds_open`.
    pub(crate) fn is_replaced_document(&self, document: &str) -> bool {
        self.renderer_documents
            .lock()
            .is_ok_and(|documents| documents.replaced.iter().any(|replaced| replaced == document))
    }

    /// Refuses a session for a page document that a later one replaced. Callers
    /// hold the lock of the sessions they add to, which the release also takes.
    pub(crate) fn refuse_replaced_document(&self, document: Option<&str>) -> StoreResult<()> {
        let Some(document) = document else { return Ok(()) };
        let documents = self.renderer_documents.lock().map_err(|error| StoreError::Store {
            message: format!("renderer document mutex poisoned: {error}"),
        })?;
        if documents.replaced.iter().any(|replaced| replaced == document) {
            return Err(replaced_document_error());
        }
        Ok(())
    }

    pub(crate) fn maintenance_active(&self) -> bool {
        self.renderer_gate
            .state
            .lock()
            .is_ok_and(|state| state.maintenance_active)
    }

    /// Admits an operation, waiting out a page reset of the main document.
    pub(crate) fn admit_renderer_operation(&self) -> StoreResult<RendererOperationGuard> {
        self.try_admit_renderer_operation_at(None, true)?
            .ok_or_else(renderer_gate_error)
    }

    /// Sets `cancel` when renderer maintenance starts, so an admitted operation
    /// that may run for minutes does not hold maintenance until it finishes.
    pub(crate) fn cancel_on_renderer_maintenance(&self, cancel: &Arc<AtomicBool>) -> StoreResult<()> {
        let mut state = self.renderer_gate.state.lock().map_err(|_| renderer_gate_error())?;
        if state.maintenance_active {
            cancel.store(true, Ordering::Release);
            return Ok(());
        }
        state.cancellations.retain(|registered| registered.strong_count() > 0);
        state.cancellations.push(Arc::downgrade(cancel));
        Ok(())
    }

    /// The maintenance epoch a command records when it is dispatched, before it
    /// waits for a blocking thread.
    pub(crate) fn renderer_dispatch_epoch(&self) -> StoreResult<u64> {
        self.renderer_gate
            .state
            .lock()
            .map(|state| state.epoch)
            .map_err(|_| renderer_gate_error())
    }

    /// Admits an operation dispatched at `epoch` only if no renderer maintenance
    /// or reset has started since, so a request queued before it never runs after it.
    pub(crate) fn admit_renderer_operation_dispatched_at(&self, epoch: u64) -> StoreResult<RendererOperationGuard> {
        self.try_admit_renderer_operation_at(Some(epoch), true)?
            .ok_or_else(renderer_gate_error)
    }

    /// Admits an operation unless maintenance or a page reset holds the gate, without waiting.
    fn try_admit_renderer_operation(&self) -> StoreResult<Option<RendererOperationGuard>> {
        self.try_admit_renderer_operation_at(None, false)
    }

    fn try_admit_renderer_operation_at(
        &self,
        dispatched: Option<u64>,
        wait_for_reset: bool,
    ) -> StoreResult<Option<RendererOperationGuard>> {
        let mut state = self
            .renderer_gate
            .state
            .lock()
            .map_err(|error| StoreError::Store {
                message: format!("persistent renderer admission mutex poisoned: {error}"),
            })?;
        if wait_for_reset && state.resetting && dispatched.is_none_or(|epoch| epoch == state.epoch) {
            let entered = state.epoch;
            let deadline = std::time::Instant::now() + self.renderer_gate.reset_wait;
            state = self.renderer_gate.wait_out_reset(state, deadline)?;
            // A later page start or maintenance refuses what waited for this reset.
            if state.epoch != entered {
                return Ok(None);
            }
        }
        if state.maintenance_active || dispatched.is_some_and(|epoch| epoch != state.epoch) {
            return Ok(None);
        }
        state.operations += 1;
        Ok(Some(RendererOperationGuard {
            gate: Arc::clone(&self.renderer_gate),
        }))
    }

    #[track_caller]
    pub(crate) fn open_admitted_native_job_store(
        &self,
        operation: &RendererOperationGuard,
    ) -> StoreResult<PersistentStore> {
        with_store_mutex_admitted(self, operation, PersistentStore::open_native_job_store)
    }

    #[track_caller]
    pub(crate) fn with_status_job_store<T>(&self, operation: impl FnOnce(&PersistentStore) -> T) -> StoreResult<T> {
        let permit = self.admit_renderer_operation()?;
        let mut cached = self.status_store.lock().map_err(|_| renderer_gate_error())?;
        with_store_mutex_admitted(self, &permit, |store| {
            if cached.as_ref().is_none_or(|(instance, _)| instance != &store.gc_instance) {
                *cached = Some((store.gc_instance.clone(), store.open_native_job_store()?));
            }
            Ok(())
        })?;
        Ok(operation(&cached.as_ref().unwrap().1))
    }

    pub(crate) fn acquire_cleanup_maintenance(&self, timeout: std::time::Duration) -> StoreResult<DeviceMaintenanceGuard> {
        let deadline = std::time::Instant::now() + timeout;
        let state = self.renderer_gate.state.lock().map_err(|_| renderer_gate_error())?;
        let mut state = self.renderer_gate.wait_out_reset(state, deadline)?;
        if state.maintenance_active { return Err(renderer_gate_error()); }
        state.epoch += 1;
        state.begin_maintenance();
        let maintenance = DeviceMaintenanceGuard { gate: Arc::clone(&self.renderer_gate) };
        while state.operations != 0 {
            let remaining = deadline.saturating_duration_since(std::time::Instant::now());
            if remaining.is_zero() {
                drop(state);
                drop(maintenance);
                return Err(renderer_gate_error());
            }
            let waited = self.renderer_gate.drained.wait_timeout(state, remaining)
                .map_err(|_| renderer_gate_error())?;
            state = waited.0;
        }
        drop(state);
        super::storage_breakdown::stop();
        self.status_store.lock().map_err(|_| renderer_gate_error())?.take();
        lock_store(&self.store).map_err(|_| renderer_gate_error())?.take();
        Ok(maintenance)
    }

    pub(crate) fn acquire_device_maintenance(&self) -> StoreResult<DeviceMaintenanceGuard> {
        let maintenance = self
            .try_acquire_renderer_maintenance()?
            .ok_or_else(renderer_gate_error)?;
        super::storage_breakdown::stop();
        self.status_store.lock().map_err(|_| renderer_gate_error())?.take();
        // No new operation can enter between draining and closing the store.
        // Reopening after the guard is released refreshes the connection after
        // native restore and discards leases owned by the previous renderer.
        lock_store(&self.store)
            .map_err(|error| StoreError::Store {
                message: format!("persistent store mutex poisoned: {error}"),
            })?
            .take();
        Ok(maintenance)
    }

    /// Prevents application writes while raw files are copied without changing
    /// the lifetime or state of an already-open SQLite connection.
    pub(crate) fn acquire_raw_capture(&self) -> StoreResult<DeviceMaintenanceGuard> {
        self.try_acquire_renderer_maintenance()?
            .ok_or_else(renderer_gate_error)
    }

    fn try_acquire_renderer_maintenance(&self) -> StoreResult<Option<DeviceMaintenanceGuard>> {
        let state = self
            .renderer_gate
            .state
            .lock()
            .map_err(|error| StoreError::Store {
                message: format!("persistent renderer admission mutex poisoned: {error}"),
            })?;
        let deadline = std::time::Instant::now() + self.renderer_gate.reset_wait;
        let mut state = self.renderer_gate.wait_out_reset(state, deadline)?;
        state.epoch += 1;
        if state.maintenance_active {
            return Ok(None);
        }
        state.begin_maintenance();
        let maintenance = DeviceMaintenanceGuard {
            gate: Arc::clone(&self.renderer_gate),
        };
        while state.operations != 0 {
            state = self
                .renderer_gate
                .drained
                .wait(state)
                .map_err(|error| StoreError::Store {
                    message: format!("persistent renderer drain mutex poisoned: {error}"),
                })?;
        }
        Ok(Some(maintenance))
    }

    /// Opens the renderer store again while `maintenance` still keeps renderer
    /// operations out, for a native commit that the renderer adopts in place.
    pub(crate) fn reopen_under_maintenance(
        &self,
        maintenance: &DeviceMaintenanceGuard,
        app_data_dir: &Path,
    ) -> StoreResult<()> {
        if !Arc::ptr_eq(&maintenance.gate, &self.renderer_gate) {
            return Err(StoreError::Validation {
                message: "device maintenance guard belongs to another persistent store".to_owned(),
            });
        }
        let mut store = lock_store(&self.store).map_err(|error| StoreError::Store {
            message: format!("persistent store mutex poisoned: {error}"),
        })?;
        open_persistent_store(self, app_data_dir, &mut store).map(|_| ())
    }

    /// Starts the reset for a new main document without waiting, since a page
    /// start arrives on the main thread. From here the outgoing document's
    /// dispatched operations are refused and new operations wait until
    /// `finish_renderer_reset` drops the returned guard. During other
    /// maintenance, the reset starts when that maintenance ends.
    pub(crate) fn begin_renderer_reset(&self) -> StoreResult<RendererReset> {
        if let Ok(mut documents) = self.renderer_documents.lock() {
            documents.page_started = true;
        }
        let mut state = self
            .renderer_gate
            .state
            .lock()
            .map_err(|error| StoreError::Store {
                message: format!("persistent renderer admission mutex poisoned: {error}"),
            })?;
        // Advanced even when maintenance is already active, so the reset still
        // refuses what the outgoing document dispatched.
        state.epoch += 1;
        if state.resetting || state.reset_after_maintenance {
            return Ok(RendererReset::Pending);
        }
        if state.maintenance_active {
            state.reset_after_maintenance = true;
            return Ok(RendererReset::AfterMaintenance(ResetAfterMaintenance {
                gate: Some(Arc::clone(&self.renderer_gate)),
            }));
        }
        state.begin_maintenance();
        state.resetting = true;
        Ok(RendererReset::Started(DeviceMaintenanceGuard {
            gate: Arc::clone(&self.renderer_gate),
        }))
    }

    /// Waits for the outgoing document's operations, releases its revision
    /// leases and runs `after_drain` before new operations are admitted.
    pub(crate) fn finish_renderer_reset(
        &self,
        maintenance: DeviceMaintenanceGuard,
        after_drain: impl FnOnce(),
    ) -> StoreResult<()> {
        if !Arc::ptr_eq(&maintenance.gate, &self.renderer_gate) {
            return Err(StoreError::Validation {
                message: "renderer reset guard belongs to another persistent store".to_owned(),
            });
        }
        let released = (|| {
            let mut state = self
                .renderer_gate
                .state
                .lock()
                .map_err(|error| StoreError::Store {
                    message: format!("persistent renderer admission mutex poisoned: {error}"),
                })?;
            while state.operations != 0 {
                state = self
                    .renderer_gate
                    .drained
                    .wait(state)
                    .map_err(|error| StoreError::Store {
                        message: format!("persistent renderer drain mutex poisoned: {error}"),
                    })?;
            }
            drop(state);
            let mut store = lock_store(&self.store).map_err(|error| StoreError::Store {
                message: format!("persistent store mutex poisoned: {error}"),
            })?;
            match store.as_mut() {
                Some(store) => store.release_all_revision_leases(),
                None => Ok(()),
            }
        })();
        after_drain();
        drop(maintenance);
        released
    }

    #[cfg(test)]
    pub(crate) fn reset_renderer_session(&self) -> StoreResult<()> {
        match self.begin_renderer_reset()? {
            RendererReset::Started(maintenance) => self.finish_renderer_reset(maintenance, || {}),
            RendererReset::Pending => Ok(()),
            RendererReset::AfterMaintenance(_) => panic!("a page start during maintenance resets after it ends"),
        }
    }
}

/// What a page start did to renderer admission.
pub(crate) enum RendererReset {
    /// This start closed admission; `finish_renderer_reset` reopens it.
    Started(DeviceMaintenanceGuard),
    /// Other maintenance holds admission and passes it to this start's reset when it ends.
    AfterMaintenance(ResetAfterMaintenance),
    /// An earlier start's reset has not finished and covers this start too.
    Pending,
}

/// The reset of a page that started during other maintenance.
pub(crate) struct ResetAfterMaintenance {
    gate: Option<Arc<RendererGate>>,
}

impl ResetAfterMaintenance {
    /// Waits, however long the maintenance lasts, until it ends, and returns
    /// the guard that `finish_renderer_reset` takes.
    pub(crate) fn wait_for_gate(mut self) -> DeviceMaintenanceGuard {
        let gate = self.gate.take().expect("the reset holds its gate until it waits");
        let mut state = gate.state.lock().unwrap_or_else(|error| error.into_inner());
        while state.reset_after_maintenance {
            state = gate.reopened.wait(state).unwrap_or_else(|error| error.into_inner());
        }
        drop(state);
        DeviceMaintenanceGuard { gate }
    }
}

impl Drop for ResetAfterMaintenance {
    /// A reset dropped without running must not keep admission closed.
    fn drop(&mut self) {
        let Some(gate) = self.gate.take() else { return };
        let mut state = gate.state.lock().unwrap_or_else(|error| error.into_inner());
        // Before the maintenance ends, it reopens admission itself.
        if std::mem::take(&mut state.reset_after_maintenance) {
            return;
        }
        drop(state);
        drop(DeviceMaintenanceGuard { gate });
    }
}

impl Default for PersistentStoreState {
    fn default() -> Self {
        Self {
            store: Mutex::new(None),
            status_store: Mutex::new(None),
            snapshot_operations: Mutex::new(()),
            renderer_gate: Arc::new(RendererGate::default()),
            archive_operations: Mutex::new(HashMap::new()),
            opened_once: AtomicBool::new(false),
            upgrade_listener: Mutex::new(None),
            retired_purge_started: AtomicBool::new(false),
            renderer_documents: Mutex::new(RendererDocuments::default()),
        }
    }
}

const RETIRED_PURGE_BATCH_ROWS: usize = 512;
/// Completed intents whose whole body one idle step replaces with its receipt.
const RETIRED_PURGE_BATCH_INTENTS: usize = 16;
const RETIRED_PURGE_PAUSE: std::time::Duration = std::time::Duration::from_millis(50);
const RETIRED_PURGE_BUSY: std::time::Duration = std::time::Duration::from_secs(1);
const RETIRED_PURGE_IDLE: std::time::Duration = std::time::Duration::from_secs(30);

impl PersistentStoreState {
    /// One bounded purge step that never waits for the store. Returns whether
    /// purge or receipt work remains and whether a purge just finished. While the
    /// store is busy, closed or under device maintenance it returns nothing.
    fn purge_retired_step(&self, limit_rows: usize) -> StoreResult<Option<(bool, bool)>> {
        let Some(_operation) = self.try_admit_renderer_operation()? else {
            return Ok(None);
        };
        let mut store = match self.store.try_lock() {
            Ok(store) => store,
            Err(std::sync::TryLockError::WouldBlock) => return Ok(None),
            Err(std::sync::TryLockError::Poisoned(error)) => {
                return Err(StoreError::Store {
                    message: format!("persistent store mutex poisoned: {error}"),
                })
            }
        };
        let Some(store) = store.as_mut() else {
            return Ok(None);
        };
        if let Ok(device) = store.device_store_mut() { device.plugin_writes.expire(); }
        let before = store.connection.total_changes();
        if store.purge_retired_batch(limit_rows)? { return Ok(Some((true, false))); }
        if before != store.connection.total_changes() { return Ok(Some((false, true))); }
        let pending = store.lww_keep_receipts(RETIRED_PURGE_BATCH_INTENTS)?;
        Ok(Some((pending, false)))
    }
}

/// Deletes retired libraries in the background for the life of the process,
/// starting with whatever an earlier run left behind.
fn start_retired_purge<R: tauri::Runtime>(app: &AppHandle<R>, state: &PersistentStoreState) {
    if state.retired_purge_started.swap(true, Ordering::AcqRel) {
        return;
    }
    let app = app.clone();
    let spawned = std::thread::Builder::new()
        .name("pds-retired-purge".to_owned())
        .spawn(move || {
            let state = app.state::<PersistentStoreState>();
            archive_names::record_held(&state);
            loop {
                let pause = match logged(
                    "pds_retired_purge",
                    state.purge_retired_step(RETIRED_PURGE_BATCH_ROWS),
                ) {
                    Ok(None) => RETIRED_PURGE_BUSY,
                    Ok(Some((pending, finished))) => {
                        if finished {
                            let _ = tauri::Emitter::emit(&app, "pds-retired-purge-complete", ());
                        }
                        if pending || finished { RETIRED_PURGE_PAUSE } else { RETIRED_PURGE_IDLE }
                    }
                    Err(_) => RETIRED_PURGE_IDLE,
                };
                std::thread::sleep(pause);
            }
        });
    if spawned.is_err() {
        state.retired_purge_started.store(false, Ordering::Release);
    }
}

#[cfg(test)]
impl PersistentStoreState {
    pub(crate) fn with_test_store(store: PersistentStore) -> Self {
        Self { store: Mutex::new(Some(store)), opened_once: AtomicBool::new(true), ..Self::default() }
    }

    pub(crate) fn take_test_store(&self) -> PersistentStore {
        lock_store(&self.store).unwrap().take().unwrap()
    }

    /// Closes both stores, as device maintenance does, without its admission
    /// drain, for a test whose mock app never drops its managed state.
    pub(crate) fn close_for_test(&self) {
        self.status_store.lock().unwrap_or_else(std::sync::PoisonError::into_inner).take();
        lock_store(&self.store).unwrap_or_else(std::sync::PoisonError::into_inner).take();
    }

    /// A store the renderer has not opened yet, whose opening starts no purge.
    pub(crate) fn unopened_without_purge() -> Self {
        Self { retired_purge_started: AtomicBool::new(true), ..Self::default() }
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PersistentStoreOpenResult {
    revision: i64,
}

pub(super) fn current_time_ms() -> StoreResult<i64> {
    let duration = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|error| StoreError::Store {
            message: format!("system clock is before the Unix epoch: {error}"),
        })?;
    i64::try_from(duration.as_millis()).map_err(|_| StoreError::Store {
        message: "system time exceeds the persistent asset maintenance range".to_owned(),
    })
}

/// Locks the renderer store. A wait or hold long enough to hold up other
/// commands is recorded with the command that called the store helper.
#[track_caller]
fn lock_store(store: &Mutex<Option<PersistentStore>>) -> std::sync::LockResult<crate::slow_log::TimedGuard<'_, Option<PersistentStore>>> {
    crate::slow_log::lock(store, "persistent store")
}

#[track_caller]
pub(crate) fn with_store<T>(
    state: State<'_, PersistentStoreState>,
    operation: impl FnOnce(&PersistentStore) -> StoreResult<T>,
) -> StoreResult<T> {
    with_store_mutex(&state, operation)
}

#[track_caller]
pub(crate) fn with_store_if_ready<T>(
    state: &PersistentStoreState,
    operation: impl FnOnce(&PersistentStore) -> StoreResult<T>,
) -> StoreResult<Option<T>> {
    let Some(_guard) = state.try_admit_renderer_operation()? else { return Ok(None); };
    let store = lock_store(&state.store).map_err(|error| StoreError::Store {
        message: format!("persistent store mutex poisoned: {error}"),
    })?;
    store.as_ref().map(operation).transpose()
}

#[track_caller]
fn with_store_mutex<T>(
    state: &PersistentStoreState,
    operation: impl FnOnce(&PersistentStore) -> StoreResult<T>,
) -> StoreResult<T> {
    let operation_guard = state.admit_renderer_operation()?;
    with_store_mutex_admitted(state, &operation_guard, operation)
}

#[track_caller]
fn with_store_mutex_admitted<T>(
    state: &PersistentStoreState,
    operation_guard: &RendererOperationGuard,
    operation: impl FnOnce(&PersistentStore) -> StoreResult<T>,
) -> StoreResult<T> {
    if !operation_guard.belongs_to(state) {
        return Err(StoreError::Validation {
            message: "renderer operation permit belongs to another persistent store".to_owned(),
        });
    }
    let store = lock_store(&state.store).map_err(|error| StoreError::Store {
        message: format!("persistent store mutex poisoned: {error}"),
    })?;
    let store = store.as_ref().ok_or_else(|| StoreError::Validation {
        message: "persistent store has not been opened".to_owned(),
    })?;
    operation(store)
}

impl RendererOperationGuard {
    fn belongs_to(&self, state: &PersistentStoreState) -> bool {
        Arc::ptr_eq(&self.gate, &state.renderer_gate)
    }
}

/// Runs `operation` on the snapshot directory. Before the store opens, as on the panel of a
/// start that failed, the directory is found under the app's data root.
fn with_snapshot_directory<T>(
    state: &PersistentStoreState,
    data_root: impl FnOnce() -> StoreResult<PathBuf>,
    operation: impl FnOnce(&Path) -> StoreResult<T>,
) -> StoreResult<T> {
    let _operation = state.admit_renderer_operation()?;
    let directory = {
        let store = lock_store(&state.store).map_err(|error| StoreError::Store {
            message: format!("persistent store mutex poisoned: {error}"),
        })?;
        match store.as_ref() {
            Some(store) => store.snapshots_dir.clone(),
            None => super::snapshots_directory(&data_root()?),
        }
    };
    // The archive owns its cross-process lock; a snapshot list or delete does not need the live database.
    operation(&directory)
}

/// Runs `operation` on the library's data root under the store mutex: the open store's, or the
/// app's data root while no store is open, which keeps a start from opening it meanwhile.
fn with_library_root<T>(
    state: &PersistentStoreState,
    data_root: impl FnOnce() -> StoreResult<PathBuf>,
    operation: impl FnOnce(&Path) -> StoreResult<T>,
) -> StoreResult<T> {
    let _operation = state.admit_renderer_operation()?;
    let store = lock_store(&state.store).map_err(|error| StoreError::Store {
        message: format!("persistent store mutex poisoned: {error}"),
    })?;
    match store.as_ref() {
        Some(store) => operation(store.repository_root()),
        None => operation(&data_root()?),
    }
}

fn app_data_root<R: tauri::Runtime>(app: &AppHandle<R>) -> StoreResult<PathBuf> {
    crate::app_paths::data_root(app).map_err(|message| StoreError::Store { message })
}

#[track_caller]
pub(crate) fn with_store_mut<T>(
    state: State<'_, PersistentStoreState>,
    operation: impl FnOnce(&mut PersistentStore) -> StoreResult<T>,
) -> StoreResult<T> {
    with_store_mutex_mut(&state, operation)
}

#[track_caller]
fn with_store_mutex_mut<T>(
    state: &PersistentStoreState,
    operation: impl FnOnce(&mut PersistentStore) -> StoreResult<T>,
) -> StoreResult<T> {
    let operation_guard = state.admit_renderer_operation()?;
    with_store_mutex_mut_admitted(state, &operation_guard, operation)
}

#[track_caller]
pub(crate) fn with_store_mut_admitted<T>(
    state: State<'_, PersistentStoreState>,
    operation_guard: &RendererOperationGuard,
    operation: impl FnOnce(&mut PersistentStore) -> StoreResult<T>,
) -> StoreResult<T> {
    with_store_mutex_mut_admitted(&state, operation_guard, operation)
}

#[track_caller]
fn with_store_mutex_mut_admitted<T>(
    state: &PersistentStoreState,
    operation_guard: &RendererOperationGuard,
    operation: impl FnOnce(&mut PersistentStore) -> StoreResult<T>,
) -> StoreResult<T> {
    if !operation_guard.belongs_to(state) {
        return Err(StoreError::Validation {
            message: "renderer operation permit belongs to another persistent store".to_owned(),
        });
    }
    let mut store = lock_store(&state.store).map_err(|error| StoreError::Store {
        message: format!("persistent store mutex poisoned: {error}"),
    })?;
    let store = store.as_mut().ok_or_else(|| StoreError::Validation {
        message: "persistent store has not been opened".to_owned(),
    })?;
    let changes = store.connection.total_changes();
    store.lww_recover_intents()?;
    let result = operation(store);
    if store.connection.total_changes() != changes {
        crate::generation_diagnostics::root_bytes_observed(store.logical_root_bytes());
    }
    result
}

#[track_caller]
pub(crate) fn commit_staged_replacement<R: tauri::Runtime>(
    app: &AppHandle<R>,
    staging_id: &str,
    expected_revision: Option<i64>,
    binding_authority: Option<&str>,
) -> StoreResult<RevisionResult> {
    let state = app.state::<PersistentStoreState>();
    let operation_guard = state.admit_renderer_operation()?;
    let prepared = with_store_mutex_mut_admitted(&state, &operation_guard, |store| {
        store.prepare_replace_commit(staging_id, expected_revision)
    })?;
    with_store_mutex_mut_admitted(&state, &operation_guard, |store| {
        store.finish_prepared_replace_under(prepared, binding_authority)
    })
}

#[tauri::command(async)]
pub(crate) fn pds_open<R: tauri::Runtime>(
    app: AppHandle<R>,
    state: State<'_, PersistentStoreState>,
    document: Option<String>,
) -> Result<PersistentStoreOpenResult, StoreError> {
    logged("pds_open", open_for_renderer(&app, &state, document.as_deref()))
}

/// Opens the store the renderer works through and starts the work that waits for it.
/// A page `document` that replaces another releases the sessions the other left open.
pub(crate) fn open_for_renderer<R: tauri::Runtime>(
    app: &AppHandle<R>,
    state: &PersistentStoreState,
    document: Option<&str>,
) -> StoreResult<PersistentStoreOpenResult> {
    let operation_guard = state.admit_renderer_operation()?;
    let app_data_dir = crate::app_paths::data_root(app).map_err(|message| StoreError::Store { message })?;
    let (opened, first_open) = open_renderer_persistent_store_admitted(state, &operation_guard, &app_data_dir)?;
    if let Some(document) = document {
        if state.claim_renderer_document(document)? {
            release_replaced_document_sessions(app, state, &operation_guard);
        }
    }
    start_retired_purge(app, state);
    // A page that starts before the store opens cannot judge the asset journals
    // whose owners only the store records, so they are judged again now.
    if first_open {
        if let Some(cas) = app.try_state::<crate::asset_repository::commands::DurableCasJobState>() {
            if let Err(error) = cas.sweep_settled_jobs(app) {
                crate::nlog!("warn", "Asset journals await cleanup after the store opened: {error}");
            }
        }
        crate::external_storage::leftovers::collect_released_content_later(app);
        crate::external_storage::runtime::abort_left_uploads_later(app);
        crate::native_file_jobs::resume_snapshot_bodies_later(app);
        // Jobs whose process ended before their spool was released.
        crate::external_storage::leftovers::reclaim_terminal_spools_later(app, None);
    }
    Ok(opened)
}

/// Releases what earlier page documents left open. The page reset clears all
/// of it too, but an outgoing document's request can open a session after it.
/// Each release asks under its own lock which documents were replaced, so one
/// that runs late leaves the sessions of the current document alone.
fn release_replaced_document_sessions<R: tauri::Runtime>(
    app: &AppHandle<R>,
    state: &PersistentStoreState,
    operation_guard: &RendererOperationGuard,
) {
    let replaced = |document: &str| state.is_replaced_document(document);
    if let Err(error) = with_store_mutex_mut_admitted(state, operation_guard, |store| {
        store.release_revision_leases_of(&replaced)
    }) {
        crate::nlog!("warn", "Revision leases of a replaced page await the next page start: {error}");
    }
    if let Some(cas) = app.try_state::<crate::asset_repository::commands::DurableCasJobState>() {
        if let Err(error) = cas.release_replaced_documents(app, &replaced) {
            crate::nlog!("warn", "Asset uploads of a replaced page await the next page start: {error}");
        }
    }
    if let Some(media) = app.try_state::<crate::native_media::ipc::NativeMediaIpcState>() {
        if let Err(error) = media.release_replaced_documents(&replaced) {
            crate::nlog!("warn", "Media transfers of a replaced page await the next page start: {error}");
        }
    }
}

#[cfg(test)]
pub(crate) fn open_renderer_persistent_store(
    state: &PersistentStoreState,
    app_data_dir: &Path,
) -> StoreResult<PersistentStoreOpenResult> {
    let operation_guard = state.admit_renderer_operation()?;
    open_renderer_persistent_store_admitted(state, &operation_guard, app_data_dir).map(|(opened, _)| opened)
}

/// Also returns whether this was the first open of the process.
fn open_renderer_persistent_store_admitted(
    state: &PersistentStoreState,
    operation_guard: &RendererOperationGuard,
    app_data_dir: &Path,
) -> StoreResult<(PersistentStoreOpenResult, bool)> {
    if !operation_guard.belongs_to(state) {
        return Err(StoreError::Validation {
            message: "renderer operation permit belongs to another persistent store".to_owned(),
        });
    }
    let mut store = lock_store(&state.store).map_err(|error| StoreError::Store {
        message: format!("persistent store mutex poisoned: {error}"),
    })?;
    let first_open = store.is_none() && !state.opened_once.load(Ordering::Acquire);
    open_persistent_store(state, app_data_dir, &mut store).map(|opened| (opened, first_open))
}

/// Compacts the store files before the renderer opens the store when the
/// previous start requested it, reporting the bytes copied through `progress`.
/// Returns `None` when nothing was requested.
#[tauri::command(async)]
pub(crate) fn pds_store_compaction_at_start(
    app: AppHandle,
    state: State<'_, PersistentStoreState>,
    progress: tauri::ipc::Channel<super::compaction::CompactionProgress>,
) -> Result<Option<super::compaction::StartCompaction>, StoreError> {
    logged("pds_store_compaction_at_start", (|| {
        let operation_guard = state.admit_renderer_operation()?;
        let app_data_dir = crate::app_paths::data_root(&app).map_err(|message| StoreError::Store { message })?;
        let admission = app.try_state::<crate::native_file_jobs::NativeFileJobState>()
            .map(|jobs| Arc::clone(&jobs.admission))
            .ok_or_else(|| StoreError::Store { message: "native file admission is unavailable".to_owned() })?;
        compact_requested_store(&state, &operation_guard, &app_data_dir, RequestedCompaction {
            admission: &admission,
            repository_lock: crate::asset_repository::coordinator::try_lock_repository_mutation,
            available_space: |path: &Path| fs2::available_space(path),
            progress_interval: super::compaction::PROGRESS_INTERVAL,
        }, move |value| { let _ = progress.send(value); })
    })())
}

struct RequestedCompaction<'a, S> {
    admission: &'a Arc<crate::native_file_jobs::admission::Admission>,
    /// Returns `None` when the repository mutation lock is busy.
    repository_lock: fn() -> std::io::Result<Option<std::sync::MutexGuard<'static, ()>>>,
    available_space: S,
    progress_interval: std::time::Duration,
}

/// Compaction puts a copy in place of each store file, so a commit by another
/// connection to the old file would be lost. Before the renderer opens the
/// store nothing else holds the files: job and status stores open from the
/// store, native jobs and server sync need the file admission taken here, asset
/// job releases need the repository lock, and the recovery shell's app lock
/// writer waits for the store mutex. A busy holder fails the compaction.
fn compact_requested_store<S: Fn(&Path) -> std::io::Result<u64>>(
    state: &PersistentStoreState,
    operation_guard: &RendererOperationGuard,
    app_data_dir: &Path,
    compaction: RequestedCompaction<'_, S>,
    report: impl Fn(super::compaction::CompactionProgress) + Clone + Send + 'static,
) -> StoreResult<Option<super::compaction::StartCompaction>> {
    if !operation_guard.belongs_to(state) {
        return Err(StoreError::Validation {
            message: "renderer operation permit belongs to another persistent store".to_owned(),
        });
    }
    if !super::compaction::requested(app_data_dir)? {
        return Ok(None);
    }
    let store = lock_store(&state.store).map_err(|error| StoreError::Store {
        message: format!("persistent store mutex poisoned: {error}"),
    })?;
    // A renderer reload within the process finds the store open, and the
    // request waits for the next start.
    if store.is_some() {
        return Ok(None);
    }
    // Recovery finishes on the files before they are copied.
    let files = PersistentStore::open(app_data_dir)?.database_pages()?;
    let permit = compaction.admission.file(true).ok();
    let repository = (compaction.repository_lock)().ok().flatten();
    let compacted = super::compaction::compact_requested(
        app_data_dir,
        files,
        permit.is_some() && repository.is_some(),
        compaction.available_space,
        compaction.progress_interval,
        report,
    );
    drop((permit, repository, store));
    Ok(Some(compacted))
}

/// Converts a released library before the renderer opens the store, reporting through
/// `progress`. Returns `None` when the library needs no upgrade. A renderer that replaces one
/// whose upgrade still runs shows that upgrade's progress and then finds the library converted.
/// With `device_recovery` it converts only when device recovery is about to resume a restore on
/// the library; that recovery's maintenance keeps renderer operations out instead of a permit.
#[tauri::command(async)]
pub(crate) fn pds_store_upgrade_at_start(
    app: AppHandle,
    state: State<'_, PersistentStoreState>,
    progress: tauri::ipc::Channel<super::upgrade_v2::UpgradeProgress>,
    device_recovery: Option<bool>,
) -> Result<Option<StartUpgrade>, StoreError> {
    logged("pds_store_upgrade_at_start", (|| {
        let operation_guard = if device_recovery == Some(true) {
            let resumes = app.try_state::<crate::device_backup::DeviceBackupState>()
                .map(|device| device.resumes_library())
                .transpose()
                .map_err(|failure| StoreError::Store { message: failure.to_string() })?;
            if resumes != Some(true) {
                return Ok(None);
            }
            None
        } else {
            Some(state.admit_renderer_operation()?)
        };
        let app_data_dir = crate::app_paths::data_root(&app).map_err(|message| StoreError::Store { message })?;
        let admission = app.try_state::<crate::native_file_jobs::NativeFileJobState>()
            .map(|jobs| Arc::clone(&jobs.admission))
            .ok_or_else(|| StoreError::Store { message: "native file admission is unavailable".to_owned() })?;
        upgrade_store_at_start(&state, operation_guard.as_ref(), &app_data_dir, StoreUpgrade {
            admission: &admission,
            repository_lock: crate::asset_repository::coordinator::try_lock_repository_mutation,
            available_space: |path: &Path| fs2::available_space(path),
            progress_interval: super::compaction::PROGRESS_INTERVAL,
        }, move |value| { let _ = progress.send(value); })
    })())
}

/// How an upgrading start ended.
#[derive(Debug, PartialEq, Eq, serde::Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub(crate) enum StartUpgrade {
    Upgraded,
    /// The library stays in the released layout. The shortfall is known only when the
    /// estimate before the conversion found it.
    NoSpace { shortfall_bytes: Option<u64> },
    /// Another window or app has the library open; the library stays in the released layout.
    Busy,
    /// The conversion failed and the library stays in the released layout.
    Failed { message: String },
}

struct StoreUpgrade<'a, S> {
    admission: &'a Arc<crate::native_file_jobs::admission::Admission>,
    /// Returns `None` when the repository mutation lock is busy.
    repository_lock: fn() -> std::io::Result<Option<std::sync::MutexGuard<'static, ()>>>,
    available_space: S,
    progress_interval: std::time::Duration,
}

type UpgradeListener = dyn Fn(super::upgrade_v2::UpgradeProgress) + Send + Sync;

/// Runs the upgrade while the store is not open, holding the file admission and the repository
/// lock when they are free so native jobs, server sync and asset job releases wait. The upgrade
/// itself takes the database file exclusively and refuses while anything has it open. Without
/// `operation_guard`, device maintenance holds the renderer gate.
fn upgrade_store_at_start<S: Fn(&Path) -> std::io::Result<u64>>(
    state: &PersistentStoreState,
    operation_guard: Option<&RendererOperationGuard>,
    app_data_dir: &Path,
    upgrade: StoreUpgrade<'_, S>,
    report: impl Fn(super::upgrade_v2::UpgradeProgress) + Send + Sync + 'static,
) -> StoreResult<Option<StartUpgrade>> {
    use super::upgrade_v2::{upgrade_library, Upgrade, UpgradeContext, UpgradePhase};
    if operation_guard.is_some_and(|guard| !guard.belongs_to(state)) {
        return Err(StoreError::Validation {
            message: "renderer operation permit belongs to another persistent store".to_owned(),
        });
    }
    // A waiting renderer takes over progress. Only its command owns the channel.
    let report: Arc<UpgradeListener> = Arc::new(report);
    *state.upgrade_listener.lock().unwrap_or_else(|e| e.into_inner()) = Some(Arc::downgrade(&report));
    let store = lock_store(&state.store).map_err(|error| StoreError::Store {
        message: format!("persistent store mutex poisoned: {error}"),
    })?;
    if store.is_some() {
        return Ok(None);
    }
    let database = app_data_dir.join("persistent").join(super::DATABASE_FILE);
    if !super::upgrade_v2::pending(&database)? { return Ok(None); }
    // Device recovery already holds exclusive file admission for its entire session.
    let permit = operation_guard.map(|_| upgrade.admission.file(true))
        .transpose().map_err(|_| StoreError::AssetInventoryBusy)?;
    let repository = (upgrade.repository_lock)()?.ok_or(StoreError::AssetInventoryBusy)?;
    let retained_stage = crate::device_backup::active_native_portable_stage(app_data_dir)
        .map_err(|failure| StoreError::Validation { message: failure.to_string() })?;
    // A phase change goes out at once, progress within a phase at the interval.
    let mut sent: Option<(UpgradePhase, std::time::Instant)> = None;
    let upgraded = upgrade_library(
        &database,
        &UpgradeContext { retained_stage: retained_stage.as_deref(), available_space: &upgrade.available_space },
        &mut |value| {
            let now = std::time::Instant::now();
            if sent.is_some_and(|(phase, at)| phase == value.phase && now.duration_since(at) < upgrade.progress_interval) {
                return Ok(());
            }
            sent = Some((value.phase, now));
            let listener = state.upgrade_listener.lock().unwrap_or_else(|e| e.into_inner())
                .as_ref().and_then(std::sync::Weak::upgrade);
            if let Some(listener) = listener {
                listener(value);
            }
            Ok(())
        },
    );
    drop((permit, repository, store));
    Ok(match upgraded {
        Ok(Upgrade::NotNeeded) => None,
        Ok(Upgrade::Upgraded) => Some(StartUpgrade::Upgraded),
        Ok(Upgrade::NoSpace { shortfall_bytes }) => Some(StartUpgrade::NoSpace { shortfall_bytes }),
        Err(StoreError::DiskFull { .. }) => Some(StartUpgrade::NoSpace { shortfall_bytes: None }),
        Ok(Upgrade::Busy) => Some(StartUpgrade::Busy),
        // Every failure leaves the released library as it was, so the start reports it instead of
        // counting it as a start that stopped.
        Err(error) => {
            crate::nlog!("error", "library upgrade failed: {error}");
            Some(StartUpgrade::Failed { message: error.to_string() })
        }
    })
}

#[tauri::command(async)]
pub(crate) fn pds_store_compaction_request(
    state: State<'_, PersistentStoreState>,
) -> Result<StoreCompactionRequest, StoreError> {
    logged(
        "pds_store_compaction_request",
        with_store(state, |store| Ok(match store.request_compaction(|path| fs2::available_space(path))? {
            Some(shortfall_bytes) => StoreCompactionRequest::NoSpace { shortfall_bytes },
            None => StoreCompactionRequest::Requested,
        })),
    )
}

#[derive(Debug, PartialEq, Eq, serde::Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub(crate) enum StoreCompactionRequest {
    Requested,
    NoSpace { shortfall_bytes: u64 },
}

/// The reclaimable bytes the start notice offers, or `None` when it offers nothing.
#[tauri::command(async)]
pub(crate) fn pds_store_compaction_offer(
    state: State<'_, PersistentStoreState>,
) -> Result<Option<u64>, StoreError> {
    logged("pds_store_compaction_offer", with_store(state, PersistentStore::compaction_offer))
}

fn open_persistent_store(
    state: &PersistentStoreState,
    app_data_dir: &Path,
    store: &mut Option<PersistentStore>,
) -> StoreResult<PersistentStoreOpenResult> {
    if let Some(store) = store.as_mut() {
        let revision = store.revision()?;
        return Ok(PersistentStoreOpenResult {
            revision,
        });
    }

    let first_open = !state.opened_once.load(Ordering::Acquire);
    let mut persistent_store = PersistentStore::open_at_start_or_reopen(app_data_dir, first_open)?;
    let revision = persistent_store.revision()?;
    crate::generation_diagnostics::root_bytes_observed(persistent_store.logical_root_bytes());
    // The first open of the process lists what ended processes left while it still holds the
    // store, so no work of this run can have created such a name yet.
    if first_open {
        if let Err(error) = persistent_store.cleanup_image_geometry() {
            crate::nlog!("warn", "Orphaned image geometry awaits cleanup: {error}");
        }
        if let Ok(device) = persistent_store.device_store() {
            if let Err(error) = super::device_store::now_ms().and_then(|now| super::external_lww::expire_proofs(device.connection(), now)) {
                crate::nlog!("warn", "Expired external proofs await cleanup: {error}");
            }
        }
        persistent_store.cleanup_external_jobs();
        crate::trust_boundary::remove_owned_entries_later(persistent_store.start_leftovers(), "Persistent store");
        match crate::server_sync::credentials::unnamed(&persistent_store) {
            Ok(ids) => crate::server_sync::credentials::remove_unnamed_later(app_data_dir, ids),
            Err(error) => crate::nlog!("warn", "Server credentials were not examined: {}", error.code),
        }
    }
    *store = Some(persistent_store);
    state.opened_once.store(true, Ordering::Release);

    Ok(PersistentStoreOpenResult {
        revision,
    })
}

#[tauri::command(async)]
pub(crate) fn pds_asset_gc_maintenance(
    jobs: State<'_, crate::native_file_jobs::NativeFileJobState>,
    state: State<'_, PersistentStoreState>,
) -> Result<crate::asset_repository::migration_gc::AssetGcDryRunPage, StoreError> {
    logged("pds_asset_gc_maintenance", with_store_mut(state, |store| {
        store.asset_gc_product_maintenance_page(current_time_ms()?, jobs.admission.external_active())
    }))
}

/// True requests another idle slice for expired marks. False waits for the
/// next scheduled sweep. Only a busy library before a batch needs a short retry.
#[tauri::command(async)]
pub(crate) fn pds_message_object_sweep(
    app: AppHandle,
    state: State<'_, PersistentStoreState>,
) -> Result<Option<bool>, StoreError> {
    let Some(operation_guard) = state.try_admit_renderer_operation()? else {
        return Ok(None);
    };
    logged(
        "pds_message_object_sweep",
        sweep_message_pages(
            file_admission(&app).as_ref(), &state, &operation_guard, current_time_ms()?, SweepBudget::For(PERIODIC_MESSAGE_SWEEP_BUDGET),
        ),
    )
}

fn file_admission(app: &AppHandle) -> Option<Arc<crate::native_file_jobs::admission::Admission>> {
    app.try_state::<crate::native_file_jobs::NativeFileJobState>()
        .map(|jobs| Arc::clone(&jobs.admission))
}

/// One page of the root a revision lease pins, as a binary frame; see `RootPage::into_frame`.
/// Pass back the `next` cursor of a page to read the one after it.
#[tauri::command(async)]
pub(crate) fn pds_read_root_page(
    state: State<'_, PersistentStoreState>,
    lease: String,
    cursor: Option<String>,
) -> Result<tauri::ipc::Response, StoreError> {
    logged(
        "pds_read_root_page",
        with_store(state, |store| store.read_root_page(&lease, cursor.as_deref(), super::root_store::ROOT_PAGE_BYTES)),
    )
    .map(tauri::ipc::Response::new)
}

/// Named root fields, member orders and members from one revision, without the rest of the root.
#[tauri::command(async)]
pub(crate) fn pds_read_root_selection(
    state: State<'_, PersistentStoreState>,
    selection: RootSelection,
    lease: Option<String>,
) -> Result<RootSelectionResult, StoreError> {
    logged("pds_read_root_selection", with_store(state, |store| store.read_root_selection(&selection, lease.as_deref())))
}

/// The current revision, for callers that would otherwise read the whole root for it.
#[tauri::command(async)]
pub(crate) fn pds_read_revision(state: State<'_, PersistentStoreState>) -> Result<i64, StoreError> {
    logged("pds_read_revision", with_store(state, |store| store.revision()))
}

#[tauri::command(async)]
pub(crate) fn pds_read_library_identity(state: State<'_, PersistentStoreState>) -> Result<String, StoreError> {
    logged("pds_read_library_identity", with_store(state, |store| super::active_generation(&store.connection)))
}

#[tauri::command(async)]
pub(crate) fn pds_query_presets(
    state: State<'_, PersistentStoreState>,
    lease: Option<String>,
) -> Result<PresetCatalog, StoreError> {
    logged("pds_query_presets", with_store(state, |store| store.query_presets(lease.as_deref())))
}

#[tauri::command(async)]
pub(crate) fn pds_read_preset(
    state: State<'_, PersistentStoreState>,
    id: String,
    lease: Option<String>,
) -> Result<Option<Versioned<Value>>, StoreError> {
    logged("pds_read_preset", with_store(state, |store| store.read_preset(&id, lease.as_deref())))
}

#[tauri::command(async)]
pub(crate) fn pds_query_characters(
    state: State<'_, PersistentStoreState>,
    query: CharacterQuery,
    lease: Option<String>,
) -> Result<CharacterPage, StoreError> {
    logged("pds_query_characters", with_store(state, |store| {
        store.query_characters(&query, lease.as_deref())
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_read_character(
    state: State<'_, PersistentStoreState>,
    id: String,
    lease: Option<String>,
) -> Result<Option<Versioned<Value>>, StoreError> {
    logged("pds_read_character", with_store(state, |store| store.read_character(&id, lease.as_deref())))
}

#[tauri::command(async)]
pub(crate) fn pds_read_character_summary(
    state: State<'_, PersistentStoreState>,
    id: String,
    lease: Option<String>,
) -> Result<Option<CharacterSummary>, StoreError> {
    logged("pds_read_character_summary", with_store(state, |store| {
        store.read_character_summary(&id, lease.as_deref())
    }))
}

/// Reading the window and the records it names through one lease is what keeps
/// a targeted pass equivalent to a reprojection.
#[tauri::command(async)]
pub(crate) fn pds_working_set_change_window(
    state: State<'_, PersistentStoreState>,
    lease: String,
) -> Result<ContentChangeWindow, StoreError> {
    logged("pds_working_set_change_window", with_store(state, |store| store.working_set_change_window(&lease)))
}

#[tauri::command(async)]
pub(crate) fn pds_working_set_change_page(
    state: State<'_, PersistentStoreState>,
    lease: String,
    after_revision: i64,
    after_key: Option<ContentKey>,
    limit: usize,
) -> Result<Vec<ContentKey>, StoreError> {
    logged("pds_working_set_change_page", with_store(state, |store| {
        store.working_set_change_page(&lease, after_revision, after_key, limit)
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_working_set_root_changes(
    state: State<'_, PersistentStoreState>,
    lease: String,
    after_revision: i64,
    limit: usize,
) -> Result<Option<Vec<Vec<String>>>, StoreError> {
    logged("pds_working_set_root_changes", with_store(state, |store| {
        store.working_set_root_changes(&lease, after_revision, limit)
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_commit_working_set_change_cursor(
    state: State<'_, PersistentStoreState>,
    revision: i64,
) -> Result<(), StoreError> {
    logged("pds_commit_working_set_change_cursor", with_store_mut(state, |store| {
        store.commit_working_set_change_cursor(revision)
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_query_conversations(
    state: State<'_, PersistentStoreState>,
    query: ConversationQuery,
    lease: Option<String>,
) -> Result<ConversationPage, StoreError> {
    logged("pds_query_conversations", with_store(state, |store| {
        store.query_conversations(&query, lease.as_deref())
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_query_author_note_preset_usage(
    state: State<'_, PersistentStoreState>,
    preset_id: String,
) -> Result<Vec<super::AuthorNotePresetUsage>, StoreError> {
    logged("pds_query_author_note_preset_usage", with_store(state, |store| {
        store.query_author_note_preset_usage(&preset_id)
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_read_conversation(
    state: State<'_, PersistentStoreState>,
    character_id: String,
    conversation_id: String,
    lease: Option<String>,
) -> Result<Option<Versioned<super::StoredConversation>>, StoreError> {
    logged("pds_read_conversation", with_store(state, |store| {
        store.read_stored_conversation(&character_id, &conversation_id, lease.as_deref())
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_read_conversation_selection(
    state: State<'_, PersistentStoreState>,
    character_id: String,
    conversation_id: String,
    fields: Vec<String>,
    scriptstate_keys: Vec<String>,
    lease: Option<String>,
) -> Result<Option<super::ConversationSelection>, StoreError> {
    logged("pds_read_conversation_selection", with_store(state, |store| {
        store.read_conversation_selection(&character_id, &conversation_id, &fields, &scriptstate_keys, lease.as_deref())
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_read_conversation_metadata(
    state: State<'_, PersistentStoreState>,
    character_id: String,
    conversation_id: String,
    lease: Option<String>,
) -> Result<Option<Versioned<super::PersistentConversationMetadata>>, StoreError> {
    logged("pds_read_conversation_metadata", with_store(state, |store| {
        store.read_conversation_metadata(&character_id, &conversation_id, lease.as_deref())
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_read_conversation_window(
    state: State<'_, PersistentStoreState>,
    query: ConversationWindowQuery,
    lease: Option<String>,
) -> Result<Option<Versioned<ConversationWindow<super::StoredJson>>>, StoreError> {
    logged("pds_read_conversation_window", with_store(state, |store| {
        store.read_stored_conversation_window(&query, lease.as_deref())
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_read_conversation_message_metadata_window(
    state: State<'_, PersistentStoreState>,
    query: ConversationWindowQuery,
    lease: Option<String>,
) -> Result<Option<Versioned<super::ConversationMessageMetadataWindow>>, StoreError> {
    logged("pds_read_conversation_message_metadata_window", with_store(state, |store| {
        store.read_conversation_message_metadata_window(&query, lease.as_deref())
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_query_plugin_storage(
    state: State<'_, PersistentStoreState>,
    lease: Option<String>,
    owner: Option<String>,
) -> Result<PluginStorageCatalog, StoreError> {
    logged("pds_query_plugin_storage", with_store(state, |store| store.query_plugin_storage_for_owner(lease.as_deref(), owner.as_deref())))
}

#[tauri::command(async)]
pub(crate) fn pds_read_plugin_storage_page(
    state: State<'_, PersistentStoreState>,
    query: super::PluginStorageValueQuery,
    lease: Option<String>,
) -> Result<super::PluginStorageValuePage, StoreError> {
    logged("pds_read_plugin_storage_page", with_store(state, |store| store.read_plugin_storage_page(&query, lease.as_deref())))
}

#[tauri::command(async)]
pub(crate) fn pds_list_plugin_storage(
    state: State<'_, PersistentStoreState>,
    lease: Option<String>,
) -> Result<Vec<PluginStorageListItem>, StoreError> {
    logged("pds_list_plugin_storage", with_store(state, |store| store.list_plugin_storage(lease.as_deref())))
}

#[tauri::command(async)]
pub(crate) fn pds_read_plugin_storage(
    state: State<'_, PersistentStoreState>,
    owner: String,
    key: String,
    lease: Option<String>,
) -> Result<Option<Versioned<Value>>, StoreError> {
    logged("pds_read_plugin_storage", with_store(state, |store| {
        store.read_plugin_storage(&owner, &key, lease.as_deref())
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_read_asset_alias(
    state: State<'_, PersistentStoreState>,
    kind: String,
    key: String,
    lease: Option<String>,
) -> Result<Option<Versioned<AssetAlias>>, StoreError> {
    logged("pds_read_asset_alias", with_store(state, |store| {
        store.read_asset_alias(&kind, &key, lease.as_deref())
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_read_asset_aliases_by_keys(
    state: State<'_, PersistentStoreState>,
    kind: String,
    keys: Vec<String>,
    lease: Option<String>,
) -> Result<Versioned<Vec<AssetAlias>>, StoreError> {
    logged("pds_read_asset_aliases_by_keys", with_store(state, |store| {
        store.read_asset_aliases_by_keys(&kind, &keys, lease.as_deref())
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_list_asset_aliases(
    state: State<'_, PersistentStoreState>,
    query: AssetAliasListQuery,
    lease: Option<String>,
) -> Result<AssetAliasPage, StoreError> {
    logged("pds_list_asset_aliases", with_store(state, |store| {
        store.list_asset_alias_page(&query, lease.as_deref())
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_read_asset_owner_head(
    state: State<'_, PersistentStoreState>,
    owner: AssetOwnerLocator,
    lease: Option<String>,
) -> Result<Option<Versioned<AssetOwnerHead>>, StoreError> {
    logged("pds_read_asset_owner_head", with_store(state, |store| {
        store.read_asset_owner_head(&owner, lease.as_deref())
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_commit_asset_alias(
    state: State<'_, PersistentStoreState>,
    alias: AssetAlias,
    expected_revision: i64,
    expected_library: Option<String>,
) -> Result<RevisionResult, StoreError> {
    logged("pds_commit_asset_alias", with_store_mut(state, |store| {
        if let Some(expected) = expected_library {
            if super::active_generation(&store.connection)? != expected {
                return Err(StoreError::Validation { message: "Official asset library changed".into() });
            }
        }
        store.commit_asset_alias(&alias, expected_revision)
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_delete_asset_alias(
    state: State<'_, PersistentStoreState>,
    kind: String,
    key: String,
    expected_revision: i64,
) -> Result<RevisionResult, StoreError> {
    logged("pds_delete_asset_alias", with_store_mut(state, |store| {
        store.delete_asset_alias(&kind, &key, expected_revision)
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_commit(
    state: State<'_, PersistentStoreState>,
    commit: WorkingSetCommit,
    asset_aliases: Vec<AssetAlias>,
) -> Result<RevisionResult, StoreError> {
    logged("pds_commit", with_store_mut(state, |store| {
        store.commit_with_asset_aliases(&commit, &asset_aliases)
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_archive_preview(
    state: State<'_, PersistentStoreState>,
    character_id: String,
    lease: Option<String>,
) -> Result<ArchivePreview, StoreError> {
    logged("pds_archive_preview", with_store(state, |store| {
        store.archive_preview(&character_id, lease.as_deref())
    }))
}

/// Archiving and restoring may fetch a body another storage holds, through clients that block
/// and so cannot run on the async runtime.
async fn archive_operation<R: tauri::Runtime, T: Send + 'static>(
    app: AppHandle<R>,
    command: &'static str,
    operation: impl FnOnce(&PersistentStoreState) -> StoreResult<T> + Send + 'static,
) -> Result<T, StoreError> {
    let joined = tauri::async_runtime::spawn_blocking(move || operation(&app.state::<PersistentStoreState>())).await;
    logged(command, joined.unwrap_or_else(|error| Err(StoreError::Store {
        message: format!("character archive worker stopped: {error}"),
    })))
}

#[tauri::command(async)]
pub(crate) async fn pds_archive_character(
    app: AppHandle,
    character_id: String,
    expected_revision: i64,
    operation_id: String,
) -> Result<RevisionResult, StoreError> {
    archive_character(app, character_id, expected_revision, operation_id).await
}

async fn archive_character<R: tauri::Runtime>(
    app: AppHandle<R>,
    character_id: String,
    expected_revision: i64,
    operation_id: String,
) -> Result<RevisionResult, StoreError> {
    archive_operation(app, "pds_archive_character", move |state| {
        let now_ms = current_time_ms()?;
        let operation = state.begin_archive_operation(operation_id)?;
        with_store_mutex_mut(state, |store| {
            store.archive_character_with_cancellation(
                &character_id,
                expected_revision,
                now_ms,
                &|| operation.is_cancelled(),
                Some(operation.cancelled.clone()),
            )
        })
    })
    .await
}

#[tauri::command(async)]
pub(crate) async fn pds_restore_character(
    app: AppHandle,
    character_id: String,
    expected_revision: i64,
    operation_id: String,
) -> Result<RevisionResult, StoreError> {
    restore_character(app, character_id, expected_revision, operation_id).await
}

pub(super) async fn restore_character<R: tauri::Runtime>(
    app: AppHandle<R>,
    character_id: String,
    expected_revision: i64,
    operation_id: String,
) -> Result<RevisionResult, StoreError> {
    archive_operation(app, "pds_restore_character", move |state| {
        let operation = state.begin_archive_operation(operation_id)?;
        with_store_mutex_mut(state, |store| {
            store.restore_character_with_cancellation(
                &character_id,
                expected_revision,
                &|| operation.is_cancelled(),
                Some(operation.cancelled.clone()),
            )
        })
    })
    .await
}

#[tauri::command(async)]
pub(crate) fn pds_cancel_character_archive_operation(
    state: State<'_, PersistentStoreState>,
    operation_id: String,
) -> Result<bool, StoreError> {
    logged("pds_cancel_character_archive_operation", state.cancel_archive_operation(&operation_id))
}

#[tauri::command(async)]
pub(crate) fn pds_replace_begin(
    state: State<'_, PersistentStoreState>,
) -> Result<StagingResult, StoreError> {
    logged("pds_replace_begin", with_store_mut(state, PersistentStore::replace_begin))
}

#[tauri::command(async)]
pub(crate) fn pds_replace_put_root(
    state: State<'_, PersistentStoreState>,
    staging_id: String,
    root: Value,
    plugin_storage_values: Option<Vec<super::PluginStorageValue>>,
) -> Result<(), StoreError> {
    logged("pds_replace_put_root", with_store_mut(state, |store| {
        store.replace_put_root_with_plugin_storage(
            &staging_id,
            &root,
            plugin_storage_values.as_deref(),
        )
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_replace_add_characters(
    state: State<'_, PersistentStoreState>,
    staging_id: String,
    characters: Vec<Value>,
) -> Result<(), StoreError> {
    logged("pds_replace_add_characters", with_store_mut(state, |store| {
        store.replace_add_characters(&staging_id, &characters)
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_replace_put_presets(
    state: State<'_, PersistentStoreState>,
    staging_id: String,
    presets: Vec<Value>,
) -> Result<(), StoreError> {
    logged("pds_replace_put_presets", with_store_mut(state, |store| {
        store.replace_put_presets(&staging_id, &presets)
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_replace_add_presets(
    state: State<'_, PersistentStoreState>,
    staging_id: String,
    presets: Vec<Value>,
) -> Result<(), StoreError> {
    logged("pds_replace_add_presets", with_store_mut(state, |store| {
        store.replace_add_presets(&staging_id, &presets)
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_replace_add_plugin_storage_values(
    state: State<'_, PersistentStoreState>,
    staging_id: String,
    values: Vec<super::PluginStorageValue>,
) -> Result<(), StoreError> {
    logged("pds_replace_add_plugin_storage_values", with_store_mut(state, |store| {
        store.replace_add_plugin_storage_values(&staging_id, &values)
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_replace_add_plugin_storage(
    state: State<'_, PersistentStoreState>,
    staging_id: String,
    storage: serde_json::Map<String, Value>,
    meta: Option<serde_json::Map<String, Value>>,
) -> Result<(), StoreError> {
    logged("pds_replace_add_plugin_storage", with_store_mut(state, |store| {
        store.replace_add_plugin_storage(&staging_id, &storage, meta.as_ref())
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_replace_put_character_detail(
    state: State<'_, PersistentStoreState>,
    staging_id: String,
    detail: Value,
    conversation_count: i64,
) -> Result<(), StoreError> {
    logged("pds_replace_put_character_detail", with_store_mut(state, |store| {
        store.replace_put_character_detail(&staging_id, &detail, conversation_count)
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_replace_put_conversation(
    state: State<'_, PersistentStoreState>,
    staging_id: String,
    character_id: String,
    configured_index: i64,
    conversation: Value,
    message_count: i64,
    last_message_time: Option<Value>,
) -> Result<(), StoreError> {
    logged("pds_replace_put_conversation", with_store_mut(state, |store| {
        store.replace_put_conversation(
            &staging_id,
            &character_id,
            configured_index,
            &conversation,
            message_count,
            last_message_time.as_ref(),
        )
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_replace_add_conversation_messages(
    state: State<'_, PersistentStoreState>,
    staging_id: String,
    character_id: String,
    conversation_id: String,
    start: i64,
    messages: Vec<Value>,
) -> Result<(), StoreError> {
    logged("pds_replace_add_conversation_messages", with_store_mut(state, |store| {
        store.replace_add_conversation_messages(
            &staging_id,
            &character_id,
            &conversation_id,
            start,
            &messages,
        )
    }))
}

/// A staged replace request assembled by the Android chunked transport. The
/// tag names the command whose arguments it carries.
#[cfg(any(test, target_os = "android"))]
#[derive(serde::Deserialize)]
#[serde(tag = "command", content = "args")]
pub(crate) enum StagedReplaceRequest {
    #[serde(rename = "pds_replace_put_root", rename_all = "camelCase")]
    PutRoot {
        staging_id: String,
        root: Value,
        plugin_storage_values: Option<Vec<super::PluginStorageValue>>,
    },
    #[serde(rename = "pds_replace_put_presets", rename_all = "camelCase")]
    PutPresets { staging_id: String, presets: Vec<Value> },
    #[serde(rename = "pds_replace_add_presets", rename_all = "camelCase")]
    AddPresets { staging_id: String, presets: Vec<Value> },
    #[serde(rename = "pds_replace_add_characters", rename_all = "camelCase")]
    AddCharacters { staging_id: String, characters: Vec<Value> },
    #[serde(rename = "pds_replace_put_character_detail", rename_all = "camelCase")]
    PutCharacterDetail {
        staging_id: String,
        detail: Value,
        conversation_count: i64,
    },
    #[serde(rename = "pds_replace_put_conversation", rename_all = "camelCase")]
    PutConversation {
        staging_id: String,
        character_id: String,
        configured_index: i64,
        conversation: Value,
        message_count: i64,
        last_message_time: Option<Value>,
    },
    #[serde(rename = "pds_replace_add_conversation_messages", rename_all = "camelCase")]
    AddConversationMessages {
        staging_id: String,
        character_id: String,
        conversation_id: String,
        start: i64,
        messages: Vec<Value>,
    },
    #[serde(rename = "pds_replace_add_plugin_storage_values", rename_all = "camelCase")]
    AddPluginStorageValues {
        staging_id: String,
        values: Vec<super::PluginStorageValue>,
    },
    #[serde(rename = "pds_replace_add_plugin_storage", rename_all = "camelCase")]
    AddPluginStorage {
        staging_id: String,
        storage: serde_json::Map<String, Value>,
        meta: Option<serde_json::Map<String, Value>>,
    },
}

#[cfg(any(test, target_os = "android"))]
impl StagedReplaceRequest {
    pub(crate) fn apply(self, store: &mut PersistentStore) -> StoreResult<()> {
        match self {
            Self::PutRoot { staging_id, root, plugin_storage_values } => store
                .replace_put_root_with_plugin_storage(
                    &staging_id,
                    &root,
                    plugin_storage_values.as_deref(),
                ),
            Self::PutPresets { staging_id, presets } => {
                store.replace_put_presets(&staging_id, &presets)
            }
            Self::AddPresets { staging_id, presets } => {
                store.replace_add_presets(&staging_id, &presets)
            }
            Self::AddCharacters { staging_id, characters } => {
                store.replace_add_characters(&staging_id, &characters)
            }
            Self::PutCharacterDetail { staging_id, detail, conversation_count } => {
                store.replace_put_character_detail(&staging_id, &detail, conversation_count)
            }
            Self::PutConversation {
                staging_id,
                character_id,
                configured_index,
                conversation,
                message_count,
                last_message_time,
            } => store.replace_put_conversation(
                &staging_id,
                &character_id,
                configured_index,
                &conversation,
                message_count,
                last_message_time.as_ref(),
            ),
            Self::AddConversationMessages {
                staging_id,
                character_id,
                conversation_id,
                start,
                messages,
            } => store.replace_add_conversation_messages(
                &staging_id,
                &character_id,
                &conversation_id,
                start,
                &messages,
            ),
            Self::AddPluginStorageValues { staging_id, values } => {
                store.replace_add_plugin_storage_values(&staging_id, &values)
            }
            Self::AddPluginStorage { staging_id, storage, meta } => {
                store.replace_add_plugin_storage(&staging_id, &storage, meta.as_ref())
            }
        }
    }
}

#[tauri::command(async)]
pub(crate) fn pds_replace_put_asset_aliases(
    state: State<'_, PersistentStoreState>,
    staging_id: String,
    aliases: Vec<AssetAlias>,
) -> Result<(), StoreError> {
    logged("pds_replace_put_asset_aliases", with_store_mut(state, |store| {
        store.replace_put_asset_aliases(&staging_id, &aliases)
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_replace_put_asset_owner_heads(
    state: State<'_, PersistentStoreState>,
    staging_id: String,
    heads: Vec<AssetOwnerHead>,
) -> Result<(), StoreError> {
    logged("pds_replace_put_asset_owner_heads", with_store_mut(state, |store| {
        store.replace_put_asset_owner_heads(&staging_id, &heads)
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_replace_preserve_repositories(
    state: State<'_, PersistentStoreState>,
    staging_id: String,
    expected_revision: Option<i64>,
) -> Result<RevisionResult, StoreError> {
    logged("pds_replace_preserve_repositories", with_store_mut(state, |store| {
        store.replace_preserve_repositories(&staging_id, expected_revision)
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_replace_commit(
    app: AppHandle,
    staging_id: String,
    expected_revision: Option<i64>,
) -> Result<RevisionResult, StoreError> {
    logged("pds_replace_commit", commit_staged_replacement(&app, &staging_id, expected_revision, None))
}

#[tauri::command(async)]
pub(crate) fn pds_replace_abort(
    state: State<'_, PersistentStoreState>,
    staging_id: String,
) -> Result<(), StoreError> {
    logged("pds_replace_abort", with_store_mut(state, |store| store.replace_abort(&staging_id)))
}

#[tauri::command(async)]
pub(crate) fn pds_materialize(
    state: State<'_, PersistentStoreState>,
    revision: Option<i64>,
) -> Result<Value, StoreError> {
    logged("pds_materialize", with_store(state, |store| store.materialize(revision)))
}

#[tauri::command(async)]
pub(crate) fn pds_acquire_revision(
    state: State<'_, PersistentStoreState>,
    revision: i64,
    document: Option<String>,
) -> Result<LeaseResult, StoreError> {
    logged("pds_acquire_revision", with_store_mutex_mut(&state, |store| {
        // Under the store lock, which the release of a replaced page's leases also takes.
        state.refuse_replaced_document(document.as_deref())?;
        let acquired = store.acquire_revision(revision)?;
        store.set_revision_owner(&acquired.lease, document);
        Ok(acquired)
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_release_revision(
    state: State<'_, PersistentStoreState>,
    lease: String,
) -> Result<(), StoreError> {
    logged("pds_release_revision", with_store_mut(state, |store| store.release_revision(&lease)))
}

#[tauri::command(async)]
pub(crate) fn pds_export_risu_save(
    app: AppHandle,
    state: State<'_, PersistentStoreState>,
    lease: String,
    omit_account: bool,
) -> Result<ExportedRisuSave, StoreError> {
    logged("pds_export_risu_save", (|| {
        let account = crate::account_credential::export_account(&app, omit_account)
            .map_err(|message| StoreError::Validation { message })?;
        let operation_guard = state.admit_renderer_operation()?;
        let prepared = with_store_mutex_mut_admitted(&state, &operation_guard, |store| {
            store.detach_risu_save_export(&lease)
        })?;
        let outcome = prepared.create_attached_export(omit_account, account.as_ref());
        let reattach = with_store_mutex_mut_admitted(&state, &operation_guard, |store| {
            reattach_export_lease(&state, store, prepared)
        });
        match (outcome, reattach) {
            (Ok(exported), Ok(())) => Ok(exported),
            (Err(error), Ok(())) => Err(error),
            (Ok(_), Err(error)) => Err(error),
            (Err(error), Err(reattach_error)) => Err(StoreError::Store {
                message: format!(
                    "{error}; failed to reattach revision lease after native export: {reattach_error}"
                ),
            }),
        }
    })())
}

/// Puts an exported lease back, or releases it when a later page replaced the
/// page that holds it, which released that page's other leases meanwhile.
fn reattach_export_lease(
    state: &PersistentStoreState,
    store: &mut PersistentStore,
    mut prepared: crate::persistent_store::PreparedRisuSaveExport,
) -> StoreResult<()> {
    if state.refuse_replaced_document(prepared.owner()).is_err() {
        return prepared.release_reader();
    }
    store.reattach_risu_save_export(prepared)
}

#[tauri::command(async)]
pub(crate) fn pds_export_risu_save_cleanup(
    state: State<'_, PersistentStoreState>,
    path: String,
) -> Result<(), StoreError> {
    logged("pds_export_risu_save_cleanup", with_store(state, |store| {
        store.cleanup_risu_save_export(Path::new(&path))
    }))
}

#[cfg(feature = "official-publication-upload-pilot")]
#[tauri::command]
pub(crate) async fn official_publication_upload_file(
    state: State<'_, PersistentStoreState>,
    request: OfficialPublicationUploadRequest,
) -> Result<OfficialPublicationUploadResult, OfficialPublicationUploadError> {
    crate::publication_upload::logged_upload_outcome("official_publication_upload_file", async {
        let (source, bytes) = with_store(state, |store| {
            store.open_risu_save_export_for_upload(Path::new(&request.path))
        })
        .map_err(|error| OfficialPublicationUploadError::Source {
            message: error.to_string(),
        })?;
        upload_open_file_attempt(request, source, bytes).await
    }.await)
}

#[cfg(feature = "native-kei-upload-pilot")]
#[tauri::command(async)]
pub(crate) async fn pds_kei_backup_upload(
    app: AppHandle,
    state: State<'_, PersistentStoreState>,
    lease: String,
    url: String,
    expected_account_id: String,
    token: String,
) -> Result<KeiUploadResult, StoreError> {
    logged("pds_kei_backup_upload", async move {
        let account = crate::account_credential::export_account(&app, false)
            .map_err(|message| StoreError::Validation { message })?
            .ok_or_else(|| StoreError::Validation { message: "KEI account credential is unavailable".to_owned() })?;
        let operation = state.admit_renderer_operation()?;
        let prepared = with_store_mutex_mut_admitted(&state, &operation, |store| {
            store.prepare_kei_upload(&lease, &url, &expected_account_id, &token, &account)
        })?;
        // Keep admission with the native task even if its invoking renderer goes
        // away while serialization or detached-reader checkpointing is running.
        tauri::async_runtime::spawn(async move {
            let _operation = operation;
            prepared.upload().await
        })
        .await
        .map_err(|error| StoreError::Store {
            message: format!("failed to join KEI upload operation: {error}"),
        })?
    }.await)
}

#[tauri::command(async)]
pub(crate) fn pds_checkpoint(
    state: State<'_, PersistentStoreState>,
    mode: CheckpointMode,
) -> Result<(), StoreError> {
    logged("pds_checkpoint", with_store(state, |store| store.checkpoint_or_passive(mode)))
}

#[cfg(test)]
thread_local! {
    static SNAPSHOT_ARCHIVE_BUSY: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = const { std::cell::RefCell::new(None) };
}

/// Runs `operation` with the store and its snapshot archive. A snapshot list or delete holds the
/// archive without the store, so a busy archive is waited for after the store is released.
fn with_store_and_snapshot_archive<T>(
    state: &PersistentStoreState,
    operation_guard: &RendererOperationGuard,
    operation: impl FnOnce(&mut PersistentStore, super::snapshot_archive::Archive) -> StoreResult<T>,
) -> StoreResult<T> {
    if !operation_guard.belongs_to(state) {
        return Err(StoreError::Validation {
            message: "renderer operation permit belongs to another persistent store".to_owned(),
        });
    }
    loop {
        let directory = {
            let mut store = lock_store(&state.store).map_err(|error| StoreError::Store {
                message: format!("persistent store mutex poisoned: {error}"),
            })?;
            let store = store.as_mut().ok_or_else(|| StoreError::Validation {
                message: "persistent store has not been opened".to_owned(),
            })?;
            match super::snapshot_archive::Archive::try_open(&store.snapshots_dir)? {
                Some(archive) => return operation(store, archive),
                None => store.snapshots_dir.clone(),
            }
        };
        #[cfg(test)]
        SNAPSHOT_ARCHIVE_BUSY.with(|hook| { if let Some(hook) = hook.borrow_mut().take() { hook(); } });
        drop(super::snapshot_archive::Archive::open(&directory)?);
    }
}

#[tauri::command(async)]
pub(crate) fn pds_snapshot_create(
    state: State<'_, PersistentStoreState>,
    reason: String,
    keep_count: Option<u32>,
) -> Result<SnapshotCreated, StoreError> {
    // A capture of a large library runs for minutes, so it leaves the async worker to other commands.
    logged("pds_snapshot_create", crate::async_worker::blocking(|| {
        let keep = super::snapshot::KeepCount::requested(keep_count)?;
        let operation = state.admit_renderer_operation()?;
        let snapshot_operation =
            state
                .snapshot_operations
                .lock()
                .map_err(|error| StoreError::Store {
                    message: format!("persistent snapshot mutex poisoned: {error}"),
                })?;
        let started = std::time::Instant::now();
        let (mut archive, source, inventory) =
            with_store_and_snapshot_archive(&state, &operation, |store, archive| {
                let inventory = store.active_readers.defer_asset_inventory();
                let source = super::snapshot::begin_capture(store, &archive, keep)?;
                Ok((archive, source, inventory))
            })?;
        // The store is free again while the leased revision is copied and archived.
        let result = source.copy().and_then(|(scratch, retention)| {
            super::snapshot::archive_scratch(&mut archive, scratch, retention, &reason, started)
        });
        drop(inventory);
        drop(archive);
        drop(snapshot_operation);
        drop(operation);
        result
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_snapshot_list<R: tauri::Runtime>(
    app: AppHandle<R>,
    state: State<'_, PersistentStoreState>,
) -> Result<Vec<SnapshotInfo>, StoreError> {
    logged("pds_snapshot_list", with_snapshot_directory(&state, || app_data_root(&app), super::snapshot::list))
}

#[tauri::command(async)]
pub(crate) fn pds_snapshot_delete<R: tauri::Runtime>(
    app: AppHandle<R>,
    state: State<'_, PersistentStoreState>,
    id: String,
) -> Result<(), StoreError> {
    // Removing a snapshot's unshared pages scans the whole archive.
    logged(
        "pds_snapshot_delete",
        crate::async_worker::blocking(|| {
            with_snapshot_directory(&state, || app_data_root(&app), |directory| {
                super::snapshot_archive::Archive::open(directory)?.delete(&id)
            })
        }),
    )
}

#[tauri::command(async)]
pub(crate) fn pds_storage_stats(
    state: State<'_, PersistentStoreState>,
) -> Result<PersistentStorageStats, StoreError> {
    logged(
        "pds_storage_stats",
        with_store(state, |store| {
            let stats = store.storage_stats()?;
            super::storage_breakdown::log_once(vec![
                store.database_path.clone(),
                store.database_path.with_file_name(super::device_store::DEVICE_DATABASE_FILE),
            ]);
            Ok(stats)
        }),
    )
}

#[tauri::command(async)]
pub(crate) fn pds_preserved_sources_usage(app: AppHandle, state: State<'_, PersistentStoreState>) -> StoreResult<u64> {
    logged(
        "pds_preserved_sources_usage",
        crate::async_worker::blocking(|| preserved_sources_usage(&state, || app_data_root(&app))),
    )
}

// The walk runs outside the store lock, so a large area does not hold up saves.
fn preserved_sources_usage(state: &PersistentStoreState, data_root: impl FnOnce() -> StoreResult<PathBuf>) -> StoreResult<u64> {
    let repository = with_library_root(state, data_root, |root| Ok(root.to_path_buf()))?;
    Ok(crate::portable_backup::preserved_source_bytes(&repository)?)
}

#[tauri::command(async)]
pub(crate) fn pds_preserved_sources_delete(app: AppHandle, state: State<'_, PersistentStoreState>) -> StoreResult<()> {
    logged(
        "pds_preserved_sources_delete",
        crate::async_worker::blocking(|| {
            delete_preserved_sources(file_admission(&app).as_ref(), &state, || app_data_root(&app))
        }),
    )
}

fn delete_preserved_sources(
    admission: Option<&Arc<crate::native_file_jobs::admission::Admission>>,
    state: &PersistentStoreState,
    data_root: impl Fn() -> StoreResult<PathBuf>,
) -> StoreResult<()> {
    // Backups read the preserved sources and restores write them while they hold the library.
    let _permit = admission
        .map(|admission| admission.file(true).map_err(|_| StoreError::AssetInventoryBusy))
        .transpose()?;
    let repository = with_library_root(state, &data_root, |root| Ok(root.to_path_buf()))?;
    crate::portable_backup::remove_set_aside_preserved_sources(&repository)?;
    // The file cleanup reads them under the store lock.
    with_library_root(state, &data_root, |root| Ok(crate::portable_backup::set_aside_preserved_sources(root)?))?;
    Ok(crate::portable_backup::remove_set_aside_preserved_sources(&repository)?)
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AssetGcMaintenanceResult {
    candidate_count: u64,
    candidate_bytes: u64,
    deleted_count: u64,
    deleted_bytes: u64,
    blockers: Vec<String>,
    /// What the cleanup looked at and decided, so a preview can be argued with rather than
    /// only believed. Bounded, because a large library holds more objects than a list can show.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    candidates: Vec<super::AssetGcCandidateDetail>,
    /// Rows past the bound, counted rather than listed.
    #[serde(default, skip_serializing_if = "is_zero")]
    omitted: u64,
}

fn is_zero(value: &u64) -> bool {
    *value == 0
}

/// Rows one preview lists before it counts the rest.
const GC_DETAIL_LIMIT: usize = 500;

fn asset_gc_result(
    report: crate::asset_repository::migration_gc::AssetGcDryRunReport,
) -> AssetGcMaintenanceResult {
    AssetGcMaintenanceResult {
        candidate_count: report.potential_delete_hashes.len() as u64,
        candidate_bytes: report.potential_delete_bytes,
        deleted_count: report.deleted_hashes.len() as u64,
        deleted_bytes: report.deleted_bytes,
        blockers: report.blockers,
        candidates: Vec::new(),
        omitted: 0,
    }
}

#[tauri::command(async)]
pub(crate) fn pds_asset_gc_preview(
    jobs: State<'_, crate::native_file_jobs::NativeFileJobState>,
    state: State<'_, PersistentStoreState>,
) -> Result<AssetGcMaintenanceResult, StoreError> {
    let operation_guard = state.admit_renderer_operation()?;
    logged(
        "pds_asset_gc_preview",
        pds_asset_gc_preview_all(&jobs.admission, &state, &operation_guard),
    )
}

fn pds_asset_gc_preview_all(
    admission: &Admission,
    state: &PersistentStoreState,
    operation_guard: &RendererOperationGuard,
) -> Result<AssetGcMaintenanceResult, StoreError> {
    archive_names::record_before_cleanup(state, operation_guard);
    let now = current_time_ms()?;
    // Preview roots are scoped to this invocation. Deletion always collects fresh roots.
    let preview = with_store_mutex_admitted(state, operation_guard, |store| {
        store.prepare_asset_gc_preview(now)
    })?;
    let mut cursor = None;
    let mut result = AssetGcMaintenanceResult {
        candidate_count: 0,
        candidate_bytes: 0,
        deleted_count: 0,
        deleted_bytes: 0,
        blockers: Vec::new(),
        candidates: Vec::new(),
        omitted: 0,
    };
    loop {
        let (page, details) = with_store_mutex_admitted(state, operation_guard, |store| {
            store.asset_gc_preview_page_detail(
                &preview,
                128,
                cursor.as_deref(),
                now,
                store.asset_file_grace(now, admission.external_active())?,
            )
        })?;
        let page_result = asset_gc_result(page.report);
        result.candidate_count += page_result.candidate_count;
        result.candidate_bytes += page_result.candidate_bytes;
        result.blockers.extend(page_result.blockers);
        for detail in details {
            if result.candidates.len() < GC_DETAIL_LIMIT {
                result.candidates.push(detail);
            } else {
                result.omitted += 1;
            }
        }
        match page.next_cursor {
            Some(next) => cursor = Some(next),
            None => break,
        }
    }
    Ok(result)
}

#[tauri::command(async)]
pub(crate) fn pds_asset_gc_execute(
    app: AppHandle,
    state: State<'_, PersistentStoreState>,
) -> Result<AssetGcMaintenanceResult, StoreError> {
    let operation_guard = state.admit_renderer_operation()?;
    let admission = file_admission(&app).ok_or(StoreError::CommitBusy)?;
    logged(
        "pds_asset_gc_execute",
        pds_asset_gc_execute_all(&admission, &state, &operation_guard).and_then(|result| {
            sweep_message_pages(
                Some(&admission), &state, &operation_guard, current_time_ms()?, SweepBudget::UntilWrapped,
            )?;
            Ok(result)
        }),
    )
}

/// How long a periodic sweep keeps taking batches across both stores. A batch takes
/// the store between saves, so one call stops early instead of finishing a
/// pass over a large store.
const PERIODIC_MESSAGE_SWEEP_BUDGET: std::time::Duration = std::time::Duration::from_secs(2);
/// The pause between periodic batches, so a save waiting for the store takes
/// it before the next batch does.
const PERIODIC_MESSAGE_SWEEP_PAUSE: std::time::Duration = std::time::Duration::from_millis(10);

#[cfg(test)]
thread_local! {
    static AFTER_MESSAGE_SCAN: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = const { std::cell::RefCell::new(None) };
}

/// How many batches each store gets in one sweep call.
#[derive(Clone, Copy, PartialEq, Eq)]
enum SweepBudget {
    /// Batches until this much time has passed, at least one per store.
    For(std::time::Duration),
    UntilWrapped,
}

/// Message objects are swept only while no replacement or server sync holds
/// the library, so a refused or missing permit ends the pass until next time.
fn sweep_message_pages(
    admission: Option<&Arc<crate::native_file_jobs::admission::Admission>>,
    state: &PersistentStoreState,
    operation_guard: &RendererOperationGuard,
    now: i64,
    budget: SweepBudget,
) -> StoreResult<Option<bool>> {
    use super::{MessageSweepPlan, SweepRoots};
    let Some(admission) = admission else {
        return Ok(None);
    };
    let started = std::time::Instant::now();
    let mut more_due = false;
    for target in [super::MessageObjectStore::Library, super::MessageObjectStore::Device] {
        let mut expired_marks = true;
        loop {
            let Ok(permit) = admission.file(false) else {
                return Ok(None);
            };
            // Retain file admission across the scan, but let foreground reads and
            // saves use the store.
            let scan = with_store_mutex_mut_admitted(state, operation_guard, |store| {
                if admission.external_active() { return Ok(None); }
                // A separate reader cannot reconstruct pinned revisions. Only
                // explicit cleanup should wait for an inline scan of those.
                if !store.revision_leases.is_empty() {
                    return Ok((budget == SweepBudget::UntilWrapped).then_some(MessageSweepPlan::Inline));
                }
                store.message_root_scan(target, now, expired_marks).map(Some)
            })?;
            let prepared = match scan {
                None => return Ok(None),
                Some(MessageSweepPlan::Empty) => break,
                Some(MessageSweepPlan::Scan(scan)) => {
                    let roots = scan.run()?;
                    #[cfg(test)]
                    AFTER_MESSAGE_SCAN.with(|hook| { if let Some(hook) = hook.borrow_mut().take() { hook(); } });
                    roots
                }
                Some(MessageSweepPlan::Inline) => SweepRoots::Inline,
                Some(MessageSweepPlan::Cached) => SweepRoots::Cached,
            };
            let Some(sweep) = with_store_mutex_mut_admitted(state, operation_guard, |store| {
                if admission.external_active() { return Ok(None); }
                let batch = store.sweep_message_page_batch(target, now, super::MESSAGE_PAGE_SWEEP_LIMIT, expired_marks, prepared)?;
                if batch.is_none() && budget == SweepBudget::UntilWrapped {
                    return store.sweep_message_page_batch(target, now, super::MESSAGE_PAGE_SWEEP_LIMIT, expired_marks, SweepRoots::Inline);
                }
                Ok(batch)
            })? else {
                // A save or external transfer invalidated the prepared batch.
                // A short retry could repeat the entire scan on every save.
                return Ok(Some(false));
            };
            drop(permit);
            expired_marks = sweep.more_due;
            if sweep.wrapped {
                break;
            }
            if let SweepBudget::For(limit) = budget {
                if started.elapsed() >= limit {
                    more_due |= sweep.more_due;
                    break;
                }
                std::thread::sleep(PERIODIC_MESSAGE_SWEEP_PAUSE);
            }
        }
    }
    Ok(Some(more_due))
}

fn pds_asset_gc_execute_all(
    admission: &Admission,
    state: &PersistentStoreState,
    operation_guard: &RendererOperationGuard,
) -> Result<AssetGcMaintenanceResult, StoreError> {
    let now = current_time_ms()?;
    // This fresh command-local mark only filters candidates; deletion rechecks current roots.
    let marks = with_store_mutex_admitted(state, operation_guard, |store| {
        store.prepare_asset_gc_delete_marks()
    })?;
    let mut cursor = None;
    let mut library = None;
    let mut result = AssetGcMaintenanceResult {
        candidate_count: 0,
        candidate_bytes: 0,
        deleted_count: 0,
        deleted_bytes: 0,
        blockers: Vec::new(),
        candidates: Vec::new(),
        omitted: 0,
    };
    loop {
        let page = pds_asset_gc_execute_page(admission, state, operation_guard, &marks, &mut library, cursor.as_deref(), now)?;
        let page_result = asset_gc_result(page.report);
        result.candidate_count += page_result.candidate_count;
        result.candidate_bytes += page_result.candidate_bytes;
        result.deleted_count += page_result.deleted_count;
        result.deleted_bytes += page_result.deleted_bytes;
        result.blockers.extend(page_result.blockers);
        match page.next_cursor {
            Some(next) => cursor = Some(next),
            None => break,
        }
    }
    Ok(result)
}

/// Keys one permanent-delete cleanup accepts, and the longest key it accepts.
const DELETED_OWNER_CLEANUP_MAX_KEYS: usize = 100_000;
const DELETED_OWNER_CLEANUP_MAX_KEY_BYTES: usize = 4096;

/// The asset keys a permanently deleted character, module or persona named, and the wall-clock
/// time its delete began, so an alias written since is kept.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DeletedOwnerAssets {
    keys: Vec<String>,
    started_at_ms: i64,
}

/// Deletes the asset aliases nothing references, or with `owner` only those the deleted owner
/// alone used, while the library is still at `expected_revision`. An owner's files are then
/// deleted in the background with no grace for new files; the unused-file cleanup deletes the
/// files of other aliases.
#[tauri::command(async)]
pub(crate) fn pds_asset_delete_orphaned_aliases(
    app: AppHandle,
    state: State<'_, PersistentStoreState>,
    expected_revision: i64,
    owner: Option<DeletedOwnerAssets>,
) -> Result<RevisionResult, StoreError> {
    logged(
        "pds_asset_delete_orphaned_aliases",
        delete_orphaned_aliases(&app, &state, expected_revision, owner),
    )
}

fn delete_orphaned_aliases<R: tauri::Runtime>(
    app: &AppHandle<R>,
    state: &PersistentStoreState,
    expected_revision: i64,
    owner: Option<DeletedOwnerAssets>,
) -> StoreResult<RevisionResult> {
    let operation_guard = state.admit_renderer_operation()?;
    let owner = owner.map(|owner| {
        if owner.keys.len() > DELETED_OWNER_CLEANUP_MAX_KEYS
            || owner.keys.iter().any(|key| key.len() > DELETED_OWNER_CLEANUP_MAX_KEY_BYTES)
            || owner.started_at_ms < 0
        {
            return Err(StoreError::Validation { message: "deleted owner cleanup input is out of bounds".into() });
        }
        let keys = owner.keys.into_iter()
            .filter(|key| key.starts_with(OWNED_ASSET_KEY_PREFIX))
            .collect::<std::collections::BTreeSet<_>>();
        Ok((keys, owner.started_at_ms))
    }).transpose()?;
    let now = current_time_ms()?;
    let (revision, deleted) = with_store_mutex_mut_admitted(state, &operation_guard, |store| {
        let actual = store.revision()?;
        if actual != expected_revision {
            return Err(StoreError::RevisionConflict { expected: expected_revision, actual });
        }
        let deleted = match &owner {
            Some((keys, _)) if keys.is_empty() => Vec::new(),
            Some((keys, started_at_ms)) => store.delete_orphaned_asset_aliases(
                &OrphanAliasScope::DeletedOwner { keys, started_at_ms: *started_at_ms },
            )?,
            None => store.delete_orphaned_asset_aliases(&OrphanAliasScope::Cleanup { now_ms: now })?,
        };
        Ok((store.revision()?, deleted))
    })?;
    if owner.is_some() && !deleted.is_empty() {
        let objects = deleted.into_iter().map(|alias| alias.object_hash).collect();
        let app = app.clone();
        // The renderer adopts the revision before the files are gone, so its saves do not wait.
        tauri::async_runtime::spawn_blocking(move || {
            let state = app.state::<PersistentStoreState>();
            let _ = logged(
                "pds_asset_delete_deleted_owner_files",
                delete_deleted_owner_files(&state, &operation_guard, objects),
            );
        });
    }
    Ok(RevisionResult { revision })
}

/// Deletes the files of a deleted owner's aliases, skipping the grace for new files since the
/// owner is gone by the user's choice. Pages hold the store no longer than an unused-file cleanup
/// page does.
fn delete_deleted_owner_files(
    state: &PersistentStoreState,
    operation_guard: &RendererOperationGuard,
    objects: std::collections::BTreeSet<String>,
) -> StoreResult<()> {
    let now = current_time_ms()?;
    let marks = with_store_mutex_admitted(state, operation_guard, |store| {
        store.prepare_asset_gc_delete_marks()
    })?;
    let objects = objects.into_iter().collect::<Vec<_>>();
    let mut library = None;
    for page in objects.chunks(asset_gc_execute_page() as usize) {
        let page = page.iter().cloned().collect();
        with_store_mutex_mut_admitted(state, operation_guard, |store| {
            store.asset_gc_delete_exact_objects(&marks, &page, &mut library, now, 0)
        })?;
    }
    Ok(())
}

/// Characters one permanent delete removes at most.
const DELETED_CHARACTERS_MAX: usize = 128;

/// The owned asset keys the conversations of characters about to be permanently deleted name,
/// which a read of their details leaves out, and the keys of archived characters, whose details
/// cannot be read.
#[tauri::command(async)]
pub(crate) fn pds_character_asset_keys(
    state: State<'_, PersistentStoreState>,
    character_ids: Vec<String>,
) -> Result<Vec<String>, StoreError> {
    let operation_guard = state.admit_renderer_operation()?;
    if character_ids.len() > DELETED_CHARACTERS_MAX {
        return Err(StoreError::Validation { message: "too many characters for one asset key read".into() });
    }
    logged(
        "pds_character_asset_keys",
        with_store_mutex_admitted(&state, &operation_guard, |store| {
            store.character_conversation_asset_keys(&character_ids, DELETED_OWNER_CLEANUP_MAX_KEYS)
        })
        .map(|keys| keys.into_iter().collect()),
    )
}

/// Candidates one cleanup page deletes.
const ASSET_GC_EXECUTE_PAGE: i64 = 1024;
#[cfg(test)]
thread_local! {
    static TEST_ASSET_GC_EXECUTE_PAGE: std::cell::Cell<i64> = const { std::cell::Cell::new(ASSET_GC_EXECUTE_PAGE) };
}
fn asset_gc_execute_page() -> i64 {
    #[cfg(test)]
    return TEST_ASSET_GC_EXECUTE_PAGE.with(std::cell::Cell::get);
    #[cfg(not(test))]
    ASSET_GC_EXECUTE_PAGE
}

fn pds_asset_gc_execute_page(
    admission: &Admission,
    state: &PersistentStoreState,
    operation_guard: &RendererOperationGuard,
    marks: &crate::asset_repository::migration_gc::AssetGcMarks,
    library: &mut Option<super::AssetGcLibraryRoots>,
    cursor: Option<&str>,
    now: i64,
) -> StoreResult<crate::asset_repository::migration_gc::AssetGcDryRunPage> {
    with_store_mutex_mut_admitted(state, operation_guard, |store| {
        let grace = store.asset_file_grace(now, admission.external_active())?;
        store.asset_gc_delete_marked_page_reusing_library(marks, library, asset_gc_execute_page(), cursor, now, grace, |_| Ok(()))
    })
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PluginStorageSource {
    owner: String,
    key: String,
}

#[tauri::command(async)]
pub(crate) fn pds_colliding_plugin_storage_keys(
    state: State<'_, PersistentStoreState>,
    owner: String,
    keys: Vec<String>,
) -> Result<Vec<String>, StoreError> {
    logged("pds_colliding_plugin_storage_keys", with_store(state, |store| {
        store.colliding_plugin_storage_keys(&owner, &keys)
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_assign_plugin_storage(
    state: State<'_, PersistentStoreState>,
    owner: String,
    sources: Vec<PluginStorageSource>,
    collision: super::commit::AssignCollision,
    expected_revision: i64,
) -> Result<AssignedPluginStorage, StoreError> {
    logged("pds_assign_plugin_storage", (|| {
        let sources: Vec<(String, String)> = sources
            .into_iter()
            .map(|source| (source.owner, source.key))
            .collect();
        with_store_mut(state, |store| {
            store.assign_plugin_storage(&sources, &owner, collision, expected_revision)
        })
    })())
}

#[tauri::command(async)]
pub(crate) fn pds_begin_plugin_claim_session(
    state: State<'_, PersistentStoreState>,
    owner: String,
    code_hash: String,
    runtime_instance: String,
) -> Result<Option<String>, StoreError> {
    logged("pds_begin_plugin_claim_session", with_store(state, |store| {
        store.begin_plugin_claim_session(&owner, &code_hash, &runtime_instance)
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_claim_plugin_storage_value(
    state: State<'_, PersistentStoreState>,
    session_id: String,
    owner: String,
    code_hash: String,
    runtime_instance: String,
    key: String,
    expected_revision: i64,
) -> Result<ClaimedPluginValue, StoreError> {
    logged("pds_claim_plugin_storage_value", with_store_mut(state, |store| {
        store.claim_plugin_storage_value(
            &session_id,
            &owner,
            &code_hash,
            &runtime_instance,
            &key,
            expected_revision,
        )
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_close_plugin_claim_eligibility(
    state: State<'_, PersistentStoreState>,
) -> Result<(), StoreError> {
    logged("pds_close_plugin_claim_eligibility", with_store(state, |store| store.close_plugin_claim_eligibility()))
}

#[tauri::command(async)]
pub(crate) fn pds_close_plugin_claim_session(
    state: State<'_, PersistentStoreState>,
    session_id: String,
) -> Result<(), StoreError> {
    logged("pds_close_plugin_claim_session", with_store(state, |store| store.close_plugin_claim_session(&session_id)))
}

#[tauri::command(async)]
pub(crate) fn pds_hydrate_plugin_device_storage(
    state: State<'_, PersistentStoreState>,
    owner: String,
) -> Result<PluginDeviceHydration, StoreError> {
    logged("pds_hydrate_plugin_device_storage", with_store(state, |store| {
        store.device_store()?.hydrate_plugin_device_storage(&owner)
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_read_plugin_device_value(
    state: State<'_, PersistentStoreState>,
    owner: String,
    space: String,
    key: String,
) -> Result<Option<PluginDeviceRead>, StoreError> {
    logged("pds_read_plugin_device_value", with_store(state, |store| {
        store
            .device_store()?
            .read_plugin_device_transfer(&owner, &space, &key)
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_read_plugin_device_range(
    state: State<'_, PersistentStoreState>, owner: String, space: String, key: String, version: String, offset: u64,
) -> Result<PluginDeviceRange, StoreError> {
    logged("pds_read_plugin_device_range", with_store(state, |store| {
        store.device_store()?.read_plugin_device_range(&owner, &space, &key, &version, offset)
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_open_plugin_device_write(
    state: State<'_, PersistentStoreState>, owner: String, space: String, key: String, encoded_length: u64,
) -> Result<super::device_store::plugin_values::sessions::OpenedWrite, StoreError> {
    logged("pds_open_plugin_device_write", with_store_mut(state, |store| {
        store.device_store_mut()?.open_plugin_device_write(&owner, &space, &key, encoded_length)
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_append_plugin_device_write(
    state: State<'_, PersistentStoreState>, owner: String, session_id: String, offset: u64, part: String,
) -> Result<u64, StoreError> {
    logged("pds_append_plugin_device_write", with_store_mut(state, |store| {
        store.device_store_mut()?.append_plugin_device_write(&owner, &session_id, offset, &part)
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_abort_plugin_device_write(
    state: State<'_, PersistentStoreState>, owner: String, session_id: String,
) -> Result<(), StoreError> {
    logged("pds_abort_plugin_device_write", with_store_mut(state, |store| {
        store.device_store_mut()?.abort_plugin_device_write(&owner, &session_id);
        Ok(())
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_open_plugin_device_part(
    app: AppHandle, state: State<'_, PersistentStoreState>, owner: String, byte_length: u64,
) -> Result<String, StoreError> {
    logged("pds_open_plugin_device_part", with_store_mut(state, |store| {
        let device = store.device_store_mut()?;
        let id = device.open_plugin_device_part(&owner, byte_length)?;
        #[cfg(target_os = "android")]
        {
            let receiver_id = id.clone();
            let receiver: Arc<crate::asset_byte_transport::AndroidReceiver> = Arc::new(move |offset, bytes| {
                with_store_mut(app.state::<PersistentStoreState>(), |store| {
                    store.device_store_mut()?.append_plugin_device_part(&receiver_id, offset, bytes)
                }).map_err(|error| error.to_string())
            });
            let receiver = crate::asset_byte_transport::register_android_receiver(&id, receiver).map_err(|error| {
                device.abort_plugin_device_part(&owner, &id);
                StoreError::Validation { message: error }
            })?;
            device.attach_plugin_device_part_receiver(&id, receiver)?;
        }
        #[cfg(not(target_os = "android"))]
        let _ = app;
        Ok(id)
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_append_plugin_device_part(
    state: State<'_, PersistentStoreState>, upload_id: String, offset: u64, data: Vec<u8>,
) -> Result<u64, StoreError> {
    logged("pds_append_plugin_device_part", with_store_mut(state, |store| {
        store.device_store_mut()?.append_plugin_device_part(&upload_id, offset, &data)
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_append_plugin_device_part_raw(
    state: State<'_, PersistentStoreState>, request: tauri::ipc::Request<'_>,
) -> Result<u64, crate::asset_byte_transport::ByteTransferError> {
    logged("pds_append_plugin_device_part_raw", crate::asset_byte_transport::raw_part(&request).and_then(|(id, offset, bytes)| {
        with_store_mut(state, |store| store.device_store_mut()?.append_plugin_device_part(&id, offset, bytes))
            .map_err(|error| error.to_string().into())
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_finish_plugin_device_part(
    state: State<'_, PersistentStoreState>, owner: String, upload_id: String,
) -> Result<String, StoreError> {
    logged("pds_finish_plugin_device_part", with_store_mut(state, |store| {
        store.device_store_mut()?.finish_plugin_device_part(&owner, &upload_id)
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_abort_plugin_device_part(
    state: State<'_, PersistentStoreState>, owner: String, upload_id: String,
) -> Result<(), StoreError> {
    logged("pds_abort_plugin_device_part", with_store_mut(state, |store| {
        store.device_store_mut()?.abort_plugin_device_part(&owner, &upload_id);
        Ok(())
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_read_plugin_device_part(
    state: State<'_, PersistentStoreState>, hash: String, offset: u64,
) -> Result<tauri::ipc::Response, StoreError> {
    logged("pds_read_plugin_device_part", with_store(state, |store| {
        store.device_store()?.read_plugin_device_part(&hash, offset)
    }).map(tauri::ipc::Response::new))
}

#[tauri::command(async)]
pub(crate) fn pds_list_plugin_device_keys(
    state: State<'_, PersistentStoreState>,
    owner: String,
    space: String,
) -> Result<Vec<String>, StoreError> {
    logged("pds_list_plugin_device_keys", with_store(state, |store| {
        store.device_store()?.list_plugin_device_keys(&owner, &space)
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_list_plugin_device_storage(
    state: State<'_, PersistentStoreState>,
) -> Result<Vec<PluginDeviceListItem>, StoreError> {
    logged("pds_list_plugin_device_storage", with_store(state, |store| {
        store.device_store()?.list_plugin_device_storage()
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_plugin_device_sequence(
    state: State<'_, PersistentStoreState>, owner: String, space: String, key: String,
) -> Result<String, StoreError> {
    logged("pds_plugin_device_sequence", with_store(state, |store| store.device_store()?.plugin_device_sequence(&owner, &space, &key)))
}

#[tauri::command(async)]
pub(crate) fn pds_write_plugin_device_values(
    app: AppHandle,
    state: State<'_, PersistentStoreState>,
    owner: String,
    mutations: Vec<PluginDeviceMutation>,
    observations: Option<Vec<super::device_store::plugin_values::PluginDeviceObservation>>,
) -> Result<Vec<super::device_store::plugin_values::PluginDeviceObservation>, StoreError> {
    logged("pds_write_plugin_device_values", (|| {
        let (changed, observed) = with_store_mut(state, |store| {
            let device = store.device_store_mut()?;
            let before = device.revision()?;
            let observed = device.write_plugin_device_values_observed(&owner, &mutations, &observations.unwrap_or_default(), super::device_store::plugin_values::text_value::PART_BYTES as u64, super::device_store::plugin_values::text_value::REQUEST_BYTES)?;
            Ok((device.revision()? != before, observed))
        })?;
        if changed {
            crate::server_sync::events::notify_device_changed(&app);
        }
        Ok(observed)
    })())
}

#[tauri::command(async)]
pub(crate) fn pds_get_device_setting(
    state: State<'_, PersistentStoreState>,
    key: String,
) -> Result<Option<Value>, StoreError> {
    logged("pds_get_device_setting", with_store(state, |store| store.device_store()?.read_setting(&key)))
}

/// A null value removes the setting.
#[tauri::command(async)]
pub(crate) fn pds_set_device_setting(
    state: State<'_, PersistentStoreState>,
    key: String,
    value: Option<Value>,
) -> Result<(), StoreError> {
    logged("pds_set_device_setting", with_store(state, |store| {
        let device = store.device_store()?;
        match value {
            Some(value) => device.write_setting(&key, &value),
            None => device.remove_setting(&key),
        }
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_patch_device_setting(
    state: State<'_, PersistentStoreState>,
    key: String,
    entries: serde_json::Map<String, Value>,
) -> Result<(), StoreError> {
    logged("pds_patch_device_setting", with_store_mut(state, |store| {
        store.device_store_mut()?.patch_setting(&key, &entries)
    }))
}

/// Answers in request order so one call can fill the whole boot cache.
#[tauri::command(async)]
pub(crate) fn pds_read_device_settings(
    state: State<'_, PersistentStoreState>,
    keys: Vec<String>,
) -> Result<Vec<Option<Value>>, StoreError> {
    logged("pds_read_device_settings", with_store(state, |store| store.device_store()?.read_settings(&keys)))
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PluginPermissionRow {
    code_hash: String,
    permission: String,
    granted: bool,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PluginPermissionGrantRow {
    plugin_name: String,
    permission: String,
    last_grant_at: i64,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PluginPermissionState {
    permissions: Vec<PluginPermissionRow>,
    grants: Vec<PluginPermissionGrantRow>,
}

#[tauri::command(async)]
pub(crate) fn pds_read_plugin_permissions(
    state: State<'_, PersistentStoreState>,
) -> Result<PluginPermissionState, StoreError> {
    logged("pds_read_plugin_permissions", with_store(state, |store| {
        let device = store.device_store()?;
        Ok(PluginPermissionState {
            permissions: device
                .read_plugin_permissions()?
                .into_iter()
                .map(|row| PluginPermissionRow {
                    code_hash: row.code_hash,
                    permission: row.permission,
                    granted: row.granted,
                })
                .collect(),
            grants: device
                .read_plugin_permission_grants()?
                .into_iter()
                .map(|row| PluginPermissionGrantRow {
                    plugin_name: row.plugin_name,
                    permission: row.permission,
                    last_grant_at: row.last_grant_at,
                })
                .collect(),
        })
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_write_plugin_permission(
    state: State<'_, PersistentStoreState>,
    code_hash: String,
    permission: String,
    granted: bool,
) -> Result<(), StoreError> {
    logged("pds_write_plugin_permission", with_store(state, |store| {
        store
            .device_store()?
            .write_plugin_permission(&code_hash, &permission, granted)
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_write_plugin_permission_grant(
    state: State<'_, PersistentStoreState>,
    plugin_name: String,
    permission: String,
    last_grant_at: i64,
) -> Result<(), StoreError> {
    logged("pds_write_plugin_permission_grant", with_store(state, |store| {
        store.device_store()?.write_plugin_permission_grant(
            &plugin_name,
            &permission,
            last_grant_at,
        )
    }))
}

#[tauri::command(async)]
pub(crate) fn pds_clear_plugin_permissions(
    state: State<'_, PersistentStoreState>,
) -> Result<(), StoreError> {
    logged("pds_clear_plugin_permissions", with_store_mut(state, |store| {
        store.device_store_mut()?.clear_plugin_permissions()
    }))
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SectionParticipationRow {
    section: String,
    participating: bool,
}

fn read_section_participation(
    state: &PersistentStoreState,
) -> Result<Vec<SectionParticipationRow>, StoreError> {
    with_store_mutex(state, |store| {
        let device = store.device_store()?;
        CHOOSABLE_SECTIONS
            .into_iter()
            .map(|section| {
                Ok(SectionParticipationRow {
                    section: section.as_str().to_owned(),
                    participating: device.section_state(section)?.participating,
                })
            })
            .collect()
    })
}

fn set_section_participation<R: tauri::Runtime>(
    app: &AppHandle<R>,
    state: &PersistentStoreState,
    section: &str,
    participating: bool,
) -> Result<(), StoreError> {
    let Some(section) = section_from_id(section) else {
        return Err(StoreError::Validation {
            message: "unknown device section".to_owned(),
        });
    };
    let changed = with_store_mutex_mut(state, |store| {
        let device = store.device_store_mut()?;
        let before = device.section_state(section)?.participating;
        device.set_section_participating(section, participating)?;
        Ok(before != participating)
    })?;
    if changed { crate::server_sync::events::notify_device_changed(app); }
    Ok(())
}

/// Which sections this device currently exchanges with a remote.
#[tauri::command(async)]
pub(crate) fn pds_read_section_participation(
    state: State<'_, PersistentStoreState>,
) -> Result<Vec<SectionParticipationRow>, StoreError> {
    logged("pds_read_section_participation", read_section_participation(&state))
}

#[tauri::command(async)]
pub(crate) fn pds_set_section_participating(
    app: AppHandle,
    state: State<'_, PersistentStoreState>,
    section: String,
    participating: bool,
) -> Result<(), StoreError> {
    logged("pds_set_section_participating", set_section_participation(&app, &state, &section, participating))
}

#[cfg(test)]
mod tests {
    mod asset_gc_performance;
    mod snapshot_lock;

    use super::*;
    #[test]
    fn admitted_external_asset_publication_allows_global_commits_and_rechecks_ack_authority() {
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
            use crate::external_storage::{contract::*, lww_tests::{CycleFixture, HeldAssetTransfer, small_asset}};
            for switch_authority in [false, true] {
                let mut fixture = CycleFixture::new();
                let original_hash = small_asset(&mut fixture.a, "synthetic-overlap", &[51; 64 * 1024]);
                let state = PersistentStoreState::with_test_store(fixture.a);
                let operation = state.admit_renderer_operation().unwrap();
                let mut job_store = state.open_admitted_native_job_store(&operation).unwrap();
                let writer = job_store.lww_clock_state().unwrap().writer_id;
                let original = job_store.lww_read_outbox(0.into(), 100).unwrap().entries;
                let held = HeldAssetTransfer::new(fixture.provider.clone());
                fixture.sender.provider = held.clone();
                let target = fixture.sender.target_scope();
                let cancel = Cancellation::default();
                let ordinary_ran = std::cell::Cell::new(false);
                let publication = async {
                    let result = fixture.sender.publish(&mut job_store, 0.into(), &[], &cancel).await;
                    if !ordinary_ran.get() {
                        return Err(result.err().unwrap_or_else(|| ProviderError::new(ErrorKind::Corrupt)));
                    }
                    Ok(result)
                };
                let ordinary_write = async {
                    held.entered.notified().await;
                    let local_operation = state.admit_renderer_operation().unwrap();
                    with_store_mutex_mut_admitted(&state, &local_operation, |store| {
                        if switch_authority {
                            let current = store.lww_binding_state()?;
                            let next = super::super::sync_selection::SyncTarget::External("synthetic-other".into());
                            let inspection = store.register_lww_binding_inspection(current.target_authority,
                                &next, "synthetic-other-target", "synthetic-other-library")?;
                            store.switch_lww_binding(&super::super::sync_selection::SwitchBindingRequest {
                                initial_publication: false,
                                header: super::super::lww::Header { binding_authority: current.target_authority, request_id: "overlap-switch".into() },
                                expected_selection_epoch: current.selection_epoch, target: next, inspection_id: Some(inspection),
                            })?;
                        } else {
                            small_asset(store, "synthetic-overlap", &[52; 64 * 1024]);
                            held.fail_pack_after.store(2, std::sync::atomic::Ordering::SeqCst);
                        }
                        Ok(())
                    }).unwrap();
                    {
                        let gate = state.renderer_gate.state.lock().unwrap();
                        assert!(!gate.maintenance_active);
                        assert_eq!(gate.operations, 2);
                    }
                    let captured = state.open_admitted_native_job_store(&operation).unwrap();
                    assert!(crate::asset_repository::job_pins::collect_durable_cas_job_roots(captured.repository_root())
                        .object_hashes.contains(&original_hash));
                    ordinary_ran.set(true);
                    held.resume.notify_one();
                    Ok::<_, ProviderError>(())
                };
                let (result, ()) = tokio::try_join!(publication, ordinary_write).unwrap();
                assert!(ordinary_ran.get());
                assert!(result.is_err());
                let current = state.open_admitted_native_job_store(&operation).unwrap();
                if switch_authority {
                    assert_eq!(current.external_lww_next_sequence(&target, &writer).unwrap(), 1);
                    assert_eq!(fixture.provider.uploaded_ids().iter().filter(|id| parse_segment_object_id(id).is_ok()).count(), 0);
                    assert_eq!(current.external_lww_pending(&target, &writer).unwrap().unwrap().0.entries, original);
                } else {
                    assert_eq!(current.external_lww_next_sequence(&target, &writer).unwrap(), 2);
                    let remaining = current.lww_read_outbox(0.into(), 100).unwrap().entries;
                    assert_eq!(remaining.len(), 1);
                    assert_eq!(remaining[0].key, original[0].key);
                    assert_ne!(remaining[0].version, original[0].version);
                    assert_ne!(remaining[0].stamp, original[0].stamp);
                    assert_eq!(fixture.provider.uploaded_ids().iter().filter(|id| parse_segment_object_id(id).is_ok()).count(), 1);
                }
                drop(job_store); drop(current); drop(operation);
                assert!(state.try_acquire_renderer_maintenance().unwrap().is_some());
            }
        });
    }
    use serde_json::json;
    use std::fs;
    use tempfile::tempdir;

    /// The lifecycle, exit and macOS save paths request a truncate through this command.
    /// A reader outside the lease registry keeps it busy, and the commits stay in the WAL.
    #[test]
    fn checkpoint_command_checkpoints_passively_when_an_unregistered_reader_keeps_truncate_busy() {
        let directory = tempdir().unwrap();
        let store = PersistentStore::open(directory.path()).unwrap();
        store.connection
            .execute_batch("PRAGMA wal_autocheckpoint = 0; INSERT INTO app_kv VALUES ('first', '1');")
            .unwrap();
        store.connection.busy_timeout(std::time::Duration::ZERO).unwrap();
        let database_path = directory.path().join("persistent/persistent.sqlite");
        let wal_path = std::path::PathBuf::from(format!("{}-wal", database_path.display()));
        let reader = rusqlite::Connection::open(&database_path).unwrap();
        reader.execute_batch("BEGIN; SELECT value FROM app_kv WHERE key = 'first';").unwrap();
        store.connection.execute("INSERT INTO app_kv VALUES ('second', '2')", []).unwrap();
        let app = crate::test_app::mock_app();
        app.manage(PersistentStoreState::with_test_store(store));

        pds_checkpoint(app.state(), CheckpointMode::Truncate)
            .expect("busy truncate request checkpoints passively");
        assert!(fs::metadata(&wal_path).unwrap().len() > 0);

        reader.execute_batch("ROLLBACK").unwrap();
        pds_checkpoint(app.state(), CheckpointMode::Truncate).expect("unblocked truncate");
        assert_eq!(fs::metadata(&wal_path).unwrap().len(), 0);
    }

    /// The intent recovery every mutable command runs first takes no device-store
    /// write when nothing settled, so another connection's long write does not fail it.
    #[test]
    fn a_held_device_store_write_does_not_fail_a_change_cursor_commit() {
        let directory = tempdir().unwrap();
        let state = PersistentStoreState::with_test_store(PersistentStore::open(directory.path()).unwrap());
        let holder = rusqlite::Connection::open(directory.path().join("persistent").join("device.sqlite")).unwrap();
        holder.execute_batch("BEGIN IMMEDIATE").unwrap();
        let committed = with_store_mutex_mut(&state, |store| {
            let revision = store.revision()?;
            store.commit_working_set_change_cursor(revision)
        });
        holder.execute_batch("ROLLBACK").unwrap();
        committed.unwrap();
    }

    #[test]
    fn cleanup_maintenance_timeout_preserves_admission_for_retry() {
        let state = PersistentStoreState::default();
        let operation = state.admit_renderer_operation().unwrap();
        assert!(state.acquire_cleanup_maintenance(std::time::Duration::from_millis(1)).is_err());
        assert!(state.admit_renderer_operation().is_ok());
        drop(operation);
        let maintenance = state.acquire_cleanup_maintenance(std::time::Duration::from_secs(1)).unwrap();
        assert!(state.admit_renderer_operation().is_err());
        drop(maintenance);
        assert!(state.admit_renderer_operation().is_ok());
    }

    #[test]
    fn an_operation_dispatched_before_maintenance_or_a_reset_is_refused_after_it() {
        let state = PersistentStoreState::default();
        let dispatched = state.renderer_dispatch_epoch().unwrap();
        assert!(state.admit_renderer_operation_dispatched_at(dispatched).is_ok());

        drop(state.acquire_raw_capture().unwrap());
        assert!(state.admit_renderer_operation_dispatched_at(dispatched).is_err());
        let after_capture = state.renderer_dispatch_epoch().unwrap();
        assert!(state.admit_renderer_operation_dispatched_at(after_capture).is_ok());

        drop(state.acquire_cleanup_maintenance(std::time::Duration::from_secs(1)).unwrap());
        assert!(state.admit_renderer_operation_dispatched_at(after_capture).is_err());

        let before_reset = state.renderer_dispatch_epoch().unwrap();
        state.reset_renderer_session().unwrap();
        assert!(state.admit_renderer_operation_dispatched_at(before_reset).is_err());

        let maintenance = state.acquire_raw_capture().unwrap();
        let during = state.renderer_dispatch_epoch().unwrap();
        assert!(state.admit_renderer_operation_dispatched_at(during).is_err());
        let reset = reset_after_maintenance(state.begin_renderer_reset());
        drop(maintenance);
        state.finish_renderer_reset(reset.wait_for_gate(), || {}).unwrap();
        assert!(state.admit_renderer_operation_dispatched_at(during).is_err());
        assert!(state.admit_renderer_operation_dispatched_at(state.renderer_dispatch_epoch().unwrap()).is_ok());
        assert!(state.admit_renderer_operation().is_ok());
    }

    #[test]
    fn message_object_sweep_waits_for_file_admission_and_covers_both_stores() {
        use crate::native_file_jobs::admission::Admission;
        let directory = tempdir().unwrap();
        let store = PersistentStore::open(directory.path()).unwrap();
        let orphan = b"synthetic-orphan-object".to_vec();
        let hash = risunest_sync_wire::hash(&orphan);
        store.lww_put_object(&hash, &orphan).unwrap();
        super::super::message_pages::put_object(store.device_store().unwrap().connection(), &hash, &orphan).unwrap();
        let state = PersistentStoreState::with_test_store(store);
        let marks = || -> (i64, i64) {
            let guard = state.store.lock().unwrap();
            let store = guard.as_ref().unwrap();
            let count = "SELECT count(*) FROM message_page_object_marks";
            (
                store.connection.query_row(count, [], |row| row.get(0)).unwrap(),
                store.device_store().unwrap().connection().query_row(count, [], |row| row.get(0)).unwrap(),
            )
        };
        let operation = state.admit_renderer_operation().unwrap();
        let admission = Arc::new(Admission::default());
        sweep_message_pages(None, &state, &operation, 1_000, SweepBudget::UntilWrapped).unwrap();
        assert_eq!(marks(), (0, 0));
        let exclusive = admission.file(true).unwrap();
        sweep_message_pages(Some(&admission), &state, &operation, 1_000, SweepBudget::UntilWrapped).unwrap();
        assert_eq!(marks(), (0, 0));
        drop(exclusive);
        let server = admission.server().unwrap();
        sweep_message_pages(Some(&admission), &state, &operation, 1_000, SweepBudget::UntilWrapped).unwrap();
        assert_eq!(marks(), (0, 0));
        drop(server);
        let first = admission.external().unwrap();
        let second = admission.external().unwrap();
        drop(first);
        assert_eq!(sweep_message_pages(Some(&admission), &state, &operation, 20 * 60_000, SweepBudget::UntilWrapped).unwrap(), None);
        assert_eq!(marks(), (0, 0));
        drop(second);
        sweep_message_pages(Some(&admission), &state, &operation, 1_000, SweepBudget::UntilWrapped).unwrap();
        assert_eq!(marks(), (1, 1));
        drop(operation);
        let maintenance = state.acquire_cleanup_maintenance(std::time::Duration::from_secs(1)).unwrap();
        assert!(state.try_admit_renderer_operation().unwrap().is_none());
        drop(maintenance);
        assert!(state.try_admit_renderer_operation().unwrap().is_some());
    }

    #[test]
    fn periodic_sweep_drops_a_scan_if_a_read_lease_or_new_reference_arrived() {
        use super::super::MessageObjectStore::Library;
        let directory = tempdir().unwrap();
        let mut store = PersistentStore::open(directory.path()).unwrap();
        let body = b"synthetic-orphan";
        let hash = risunest_sync_wire::hash(body);
        store.lww_put_object(&hash, body).unwrap();
        store.sweep_message_page_objects(Library, 1, 1).unwrap();
        store.invalidate_message_object_roots();
        let due = store.opened_at_ms + super::super::SUPERSEDED_OBJECT_GRACE_MS;
        let super::super::MessageSweepPlan::Scan(scan) = store.message_root_scan(Library, due, true).unwrap() else { panic!("expected library scan") };
        let lease = store.acquire_revision(store.revision().unwrap()).unwrap();
        assert!(store.sweep_message_page_batch(Library, due, 1, true, scan.run().unwrap()).unwrap().is_none());
        store.release_revision(&lease.lease).unwrap();

        let writer = rusqlite::Connection::open(&store.database_path).unwrap();
        let observer = rusqlite::Connection::open(&store.database_path).unwrap();
        let reference = hash.clone();
        AFTER_MESSAGE_SCAN.with(|hook| {
            *hook.borrow_mut() = Some(Box::new(move || {
                writer.execute("INSERT INTO external_storage_capture_files VALUES('keep','synthetic-catalog',?1)", [&reference]).unwrap();
            }));
        });
        let state = PersistentStoreState::with_test_store(store);
        let operation = state.admit_renderer_operation().unwrap();
        let admission = Arc::new(crate::native_file_jobs::admission::Admission::default());
        let sweep = || sweep_message_pages(Some(&admission), &state, &operation, due, SweepBudget::For(std::time::Duration::ZERO)).unwrap();
        let marks = || observer.query_row("SELECT count(*) FROM message_page_object_marks", [], |r| r.get::<_, i64>(0)).unwrap();
        assert_eq!(sweep(), Some(false), "a stale scan must not request a short retry");
        assert_eq!(marks(), 1, "the discarded scan must leave the mark alone");
        assert!(admission.server().is_ok());
        assert_eq!(sweep(), Some(false));
        assert_eq!(marks(), 0);
        assert_eq!(observer.query_row("SELECT body FROM message_page_objects WHERE hash=?1", [&hash], |r| r.get::<_, Vec<u8>>(0)).unwrap(), body);
    }

    #[test]
    fn a_periodic_sweep_stops_at_its_budget_and_resumes_from_the_cursor() {
        use crate::native_file_jobs::admission::Admission;
        let limit = super::super::MESSAGE_PAGE_SWEEP_LIMIT;
        let open = || {
            let directory = tempdir().unwrap();
            let mut store = PersistentStore::open(directory.path()).unwrap();
            store.opened_at_ms = 1_000;
            for db in [&store.connection, store.device_store().unwrap().connection()] {
                let tx = db.unchecked_transaction().unwrap();
                for index in 0..=limit {
                    let body = format!("synthetic-orphan-object-{index}").into_bytes();
                    super::super::message_pages::put_object(&tx, &risunest_sync_wire::hash(&body), &body).unwrap();
                }
                tx.commit().unwrap();
            }
            (directory, PersistentStoreState::with_test_store(store))
        };
        let count = |state: &PersistentStoreState, table: &str| -> (usize, usize) {
            let guard = state.store.lock().unwrap();
            let store = guard.as_ref().unwrap();
            let sql = format!("SELECT count(*) FROM {table}");
            let read = |db: &rusqlite::Connection| db.query_row(&sql, [], |row| row.get::<_, i64>(0)).unwrap() as usize;
            (read(&store.connection), read(store.device_store().unwrap().connection()))
        };
        let admission = Arc::new(Admission::default());
        let spent = SweepBudget::For(std::time::Duration::ZERO);

        let (_periodic_directory, periodic) = open();
        assert_eq!(count(&periodic, "message_page_objects"), (limit + 1, limit + 1));
        let operation = periodic.admit_renderer_operation().unwrap();
        sweep_message_pages(Some(&admission), &periodic, &operation, 1_000, spent).unwrap();
        assert_eq!(count(&periodic, "message_page_object_marks"), (limit, limit), "a sweep past its budget took another batch");
        assert_eq!(count(&periodic, "message_page_sweep_cursor"), (1, 1));
        sweep_message_pages(Some(&admission), &periodic, &operation, 1_000, spent).unwrap();
        assert_eq!(
            count(&periodic, "message_page_object_marks"),
            (limit + 1, limit + 1),
            "the next periodic sweep did not continue from the cursor",
        );
        assert_eq!(count(&periodic, "message_page_sweep_cursor"), (0, 0));

        for budget in [SweepBudget::For(std::time::Duration::from_secs(600)), SweepBudget::UntilWrapped] {
            let (_cleanup_directory, cleanup) = open();
            let operation = cleanup.admit_renderer_operation().unwrap();
            sweep_message_pages(Some(&admission), &cleanup, &operation, 1_000, budget).unwrap();
            assert_eq!(count(&cleanup, "message_page_object_marks"), (limit + 1, limit + 1), "a sweep within its budget left the pass unfinished");
            assert_eq!(count(&cleanup, "message_page_sweep_cursor"), (0, 0));
        }

        // Marks past their grace go first, though the cursor has passed them,
        // and count toward the same batch.
        let grace = super::super::SUPERSEDED_OBJECT_GRACE_MS;
        let (_expired_directory, expired) = open();
        let operation = expired.admit_renderer_operation().unwrap();
        sweep_message_pages(Some(&admission), &expired, &operation, 1_000, SweepBudget::UntilWrapped).unwrap();
        assert_eq!(sweep_message_pages(Some(&admission), &expired, &operation, 1_000 + grace, spent).unwrap(), Some(true));
        assert_eq!(count(&expired, "message_page_objects"), (1, 1), "expired marks waited for the cursor");
        assert_eq!(count(&expired, "message_page_object_marks"), (1, 1), "the batch went past its limit");
        assert_eq!(sweep_message_pages(Some(&admission), &expired, &operation, 1_000 + grace, spent).unwrap(), Some(false));
        assert_eq!(count(&expired, "message_page_objects"), (0, 0));
        assert_eq!(count(&expired, "message_page_sweep_cursor"), (0, 0));
    }

    #[test]
    fn a_cleanup_pass_reads_the_marks_once_however_many_batches_it_takes() {
        use crate::native_file_jobs::admission::Admission;
        use std::sync::atomic::{AtomicUsize, Ordering};
        let limit = super::super::MESSAGE_PAGE_SWEEP_LIMIT;
        let admission = Arc::new(Admission::default());
        // The first pass marks every object and none waits out its grace in the
        // second, so reading the marks finds nothing to delete there.
        let steps = |batches: usize| {
            let directory = tempdir().unwrap();
            let mut store = PersistentStore::open(directory.path()).unwrap();
            store.opened_at_ms = 1_000;
            let tx = store.connection.unchecked_transaction().unwrap();
            for index in 0..batches * limit {
                let body = format!("synthetic-orphan-object-{index}").into_bytes();
                super::super::message_pages::put_object(&tx, &risunest_sync_wire::hash(&body), &body).unwrap();
            }
            tx.commit().unwrap();
            let state = PersistentStoreState::with_test_store(store);
            let operation = state.admit_renderer_operation().unwrap();
            sweep_message_pages(Some(&admission), &state, &operation, 1_000, SweepBudget::UntilWrapped).unwrap();
            let counted = Arc::new(AtomicUsize::new(0));
            let counter = Arc::clone(&counted);
            let count = move || {
                counter.fetch_add(1, Ordering::Relaxed);
                false
            };
            state.store.lock().unwrap().as_ref().unwrap().connection.progress_handler(64, Some(count)).unwrap();
            sweep_message_pages(Some(&admission), &state, &operation, 2_000, SweepBudget::UntilWrapped).unwrap();
            state.store.lock().unwrap().as_ref().unwrap().connection.progress_handler(64, None::<fn() -> bool>).unwrap();
            counted.load(Ordering::Relaxed)
        };
        // Batches of equal cost make 16 about 8 times 2; reading every mark or
        // every object before the cursor in each batch grows faster than that.
        let (fewer, more) = (steps(2), steps(16));
        assert!(more <= fewer * 12, "{fewer} steps for 2 batches of marked objects, {more} for 16");
    }

    #[test]
    fn a_requested_start_compacts_the_closed_store_files_once() {
        use super::super::compaction::{CompactionProgress, StartCompaction};
        use crate::native_file_jobs::admission::Admission;
        type Lock = fn() -> std::io::Result<Option<std::sync::MutexGuard<'static, ()>>>;
        type Space = fn(&Path) -> std::io::Result<u64>;
        let directory = tempdir().unwrap();
        let persistent = directory.path().join("persistent");
        let files = [super::super::DATABASE_FILE, super::super::device_store::DEVICE_DATABASE_FILE]
            .map(|file| persistent.join(file));
        let lengths = || files.clone().map(|file| std::fs::metadata(file).unwrap().len());
        let request = persistent.join("store-compaction-requested");
        drop(PersistentStore::open(directory.path()).unwrap());
        for file in &files {
            crate::sqlite_open::open(file).unwrap().execute_batch("CREATE TABLE synthetic_filler(body BLOB NOT NULL);
                INSERT INTO synthetic_filler WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1024)
                    SELECT randomblob(4096) FROM n;
                DROP TABLE synthetic_filler; PRAGMA wal_checkpoint(TRUNCATE);").unwrap();
        }
        let reclaimable = PersistentStore::open(directory.path()).unwrap().storage_stats().unwrap().database_reclaimable_bytes;
        assert!(reclaimable >= 8 << 20, "{reclaimable}");
        let grown = lengths();
        let admission = Arc::new(Admission::default());
        let reports = Arc::new(Mutex::new(Vec::new()));
        let compact = |state: &PersistentStoreState, repository_lock: Lock, available_space: Space| {
            let operation = state.admit_renderer_operation().unwrap();
            let sink = Arc::clone(&reports);
            compact_requested_store(state, &operation, directory.path(), RequestedCompaction {
                admission: &admission, repository_lock, available_space, progress_interval: std::time::Duration::ZERO,
            }, move |value: CompactionProgress| sink.lock().unwrap().push(value)).unwrap()
        };
        let request_compaction = |available: u64| PersistentStore::open(directory.path()).unwrap()
            .request_compaction(|_| Ok(available)).unwrap();
        // Other tests take the repository lock, so the start that must compact waits for it.
        let waiting: Lock = || crate::asset_repository::coordinator::lock_repository_mutation().map(Some);
        let room: Space = |_| Ok(u64::MAX);
        let state = PersistentStoreState::default();

        assert_eq!(compact(&state, waiting, room), None, "a start without a request compacted");
        let shortfall = request_compaction(0);
        assert!(shortfall.is_some_and(|bytes| bytes > 64 << 20) && !request.exists(), "{shortfall:?}");
        assert_eq!(request_compaction(u64::MAX), None);
        let held = admission.file(false).unwrap();
        assert_eq!(compact(&state, waiting, room), Some(StartCompaction::Failed));
        drop(held);
        assert!(!request.exists(), "a start that could not compact kept the request");
        request_compaction(u64::MAX);
        assert_eq!(compact(&state, || Ok(None), room), Some(StartCompaction::Failed));
        request_compaction(u64::MAX);
        assert!(matches!(compact(&state, waiting, |_| Ok(0)), Some(StartCompaction::NoSpace { shortfall_bytes }) if shortfall_bytes > 64 << 20));
        request_compaction(u64::MAX);
        assert_eq!(compact(&state, waiting, |_| Err(std::io::Error::other("synthetic"))), Some(StartCompaction::Failed));
        assert!(!request.exists());
        assert_eq!(lengths(), grown, "a start that did not compact changed the files");

        request_compaction(u64::MAX);
        let operation = state.admit_renderer_operation().unwrap();
        open_renderer_persistent_store_admitted(&state, &operation, directory.path()).unwrap();
        drop(operation);
        assert_eq!(compact(&state, waiting, room), None, "a reload within the process compacted the open store");
        state.store.lock().unwrap().take();
        assert_eq!(lengths(), grown, "an open other than the start compacted");
        assert!(request.exists());

        reports.lock().unwrap().clear();
        let Some(StartCompaction::Compacted { reclaimed_bytes }) = compact(&state, waiting, room) else {
            panic!("the requested start did not compact");
        };
        let compacted = lengths();
        assert!(compacted[0] < grown[0] / 2 && compacted[1] < grown[1] / 2, "{compacted:?} of {grown:?}");
        assert_eq!(reclaimed_bytes, grown.iter().sum::<u64>() - compacted.iter().sum::<u64>());
        assert!(!request.exists());
        let reports = reports.lock().unwrap().clone();
        let total = reports[0].total_bytes;
        assert!(reports.iter().all(|report| report.total_bytes == total)
            && reports.windows(2).all(|pair| pair[0].done_bytes <= pair[1].done_bytes), "{reports:?}");
        assert_eq!(reports.last().map(|report| report.done_bytes), Some(total));
        let store = PersistentStore::open(directory.path()).unwrap();
        assert!(store.revision().is_ok() && store.device_store().unwrap().revision().is_ok());
        for connection in [&store.connection, store.device_store().unwrap().connection()] {
            assert_eq!(connection.query_row("PRAGMA journal_mode", [], |row| row.get::<_, String>(0)).unwrap(), "wal");
        }
        assert_eq!(store.storage_stats().unwrap().database_reclaimable_bytes, 0);
        drop(store);
        assert_eq!(compact(&state, waiting, room), None, "the next start compacted again");
    }

    #[test]
    fn a_start_upgrades_a_released_library_once_and_reports_to_the_latest_renderer() {
        use super::super::upgrade_v2::{UpgradePhase, UpgradeProgress};
        use crate::native_file_jobs::admission::Admission;
        let directory = tempdir().unwrap();
        let persistent = directory.path().join("persistent");
        std::fs::create_dir_all(&persistent).unwrap();
        let database = persistent.join(super::super::DATABASE_FILE);
        let mut released = rusqlite::Connection::open(&database).unwrap();
        released.query_row("PRAGMA journal_mode = WAL", [], |_| Ok(())).unwrap();
        super::super::schema::create_schema(&mut released).unwrap();
        released.execute_batch(&format!(
            "INSERT INTO meta VALUES ('currentRevision', '0'), ('activeGeneration', '\"revision-0\"');
             INSERT INTO generations VALUES ('revision-0', 'active');
             INSERT INTO root VALUES ('revision-0', '{{\"notes\":\"{}\"}}');",
            "synthetic ".repeat(64 * 1024)
        )).unwrap();
        drop(released);
        let version = || rusqlite::Connection::open(&database).unwrap()
            .query_row("PRAGMA user_version", [], |row| row.get::<_, u32>(0)).unwrap();
        let admission = Arc::new(Admission::default());
        // Other tests mutate independent repositories in the same process.
        static REPOSITORY: Mutex<()> = Mutex::new(());
        let upgrade = |state: &PersistentStoreState, available_space: &(dyn Fn(&Path) -> std::io::Result<u64> + Sync),
                       progress_interval: std::time::Duration, sink: &Arc<Mutex<Vec<UpgradeProgress>>>| {
            // Device maintenance refuses the permit and keeps renderer operations out itself.
            let operation = state.admit_renderer_operation().ok();
            let sink = Arc::clone(sink);
            upgrade_store_at_start(state, operation.as_ref(), directory.path(), StoreUpgrade {
                admission: &admission,
                repository_lock: || Ok(REPOSITORY.try_lock().ok()),
                available_space,
                progress_interval,
            }, move |value| sink.lock().unwrap().push(value)).unwrap()
        };
        let hour = std::time::Duration::from_secs(3600);
        let room = |_: &Path| -> std::io::Result<u64> { Ok(u64::MAX) };
        let state = PersistentStoreState::default();
        let ignored = Arc::new(Mutex::new(Vec::new()));

        assert!(matches!(upgrade_store_at_start(&state, None, directory.path(), StoreUpgrade {
            admission: &admission, repository_lock: || Ok(None), available_space: room, progress_interval: hour,
        }, |_| {}), Err(StoreError::AssetInventoryBusy)));

        // The recovery screen's data check opens the store before the start runs. It neither
        // converts nor opens a released library.
        let bytes = std::fs::read(&database).unwrap();
        let refused = open_renderer_persistent_store(&state, directory.path()).map(drop);
        assert_eq!(refused, Err(StoreError::UpgradePending));
        assert!(state.store.lock().unwrap().is_none());
        assert_eq!((version(), std::fs::read(&database).unwrap()), (super::super::schema::SCHEMA_VERSION, bytes));

        // A reload within the process finds the store open and leaves the file alone.
        let other = tempdir().unwrap();
        let open = PersistentStoreState::with_test_store(PersistentStore::open(other.path()).unwrap());
        assert_eq!(upgrade(&open, &room, hour, &ignored), None);
        assert_eq!(Arc::strong_count(&ignored), 1, "a no-op open retained the renderer");
        assert_eq!(version(), super::super::schema::SCHEMA_VERSION);
        // Device recovery runs it while its maintenance holds the renderer gate.
        let maintenance = state.acquire_device_maintenance().unwrap();
        let startup = admission.file(true).unwrap();
        assert!(matches!(upgrade(&state, &|_| Ok(0), hour, &ignored), Some(StartUpgrade::NoSpace { shortfall_bytes: Some(bytes) }) if bytes > 0));
        drop(startup);
        drop(maintenance);
        assert_eq!(version(), super::super::schema::SCHEMA_VERSION);

        // Another connection holding the library, or a conversion that fails, is the start's
        // outcome, and the library stays in the released layout.
        let other = rusqlite::Connection::open(&database).unwrap();
        let _: i64 = other.query_row("SELECT COUNT(*) FROM characters", [], |row| row.get(0)).unwrap();
        assert_eq!(upgrade(&state, &room, hour, &ignored), Some(StartUpgrade::Busy));
        other.execute("INSERT INTO content_change_context VALUES (1, 'revision-0', 7, 'local')", []).unwrap();
        drop(other);
        assert!(matches!(
            upgrade(&state, &room, hour, &ignored),
            Some(StartUpgrade::Failed { message }) if message.contains("unfinished change")
        ));
        assert_eq!(version(), super::super::schema::SCHEMA_VERSION);
        rusqlite::Connection::open(&database).unwrap().execute("DELETE FROM content_change_context", []).unwrap();

        // A second renderer asks while the first one's upgrade runs: it shows the rest of that
        // upgrade's progress, one report per phase at this interval, and then finds nothing to do.
        let (first, second) = (Arc::new(Mutex::new(Vec::new())), Arc::new(Mutex::new(Vec::new())));
        let (reached, at_preflight) = std::sync::mpsc::channel::<()>();
        let (resume, resumed) = std::sync::mpsc::channel::<()>();
        let (reached, resumed) = (Mutex::new(reached), Mutex::new(resumed));
        let first_look = std::sync::atomic::AtomicBool::new(true);
        // The upgrade waits at its first look at the free space, after the preflight report.
        let paused = move |_: &Path| -> std::io::Result<u64> {
            if first_look.swap(false, std::sync::atomic::Ordering::SeqCst) {
                reached.lock().unwrap().send(()).unwrap();
                resumed.lock().unwrap().recv().unwrap();
            }
            Ok(u64::MAX)
        };
        let marker = UpgradeProgress { phase: UpgradePhase::Cleanup, done: u64::MAX, total: 0 };
        let (upgraded, replaced) = std::thread::scope(|scope| {
            let running = scope.spawn({
                let (state, first) = (&state, &first);
                move || upgrade(state, &paused, hour, first)
            });
            at_preflight.recv().unwrap();
            let admitted = admission.file(false).is_ok();
            let replacing = scope.spawn(|| upgrade(&state, &room, hour, &second));
            // The paused upgrade holds the upgrade lock, so it resumes before anything is asserted.
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
            let mut took_over = true;
            while !second.lock().unwrap().contains(&marker) {
                if std::time::Instant::now() >= deadline {
                    took_over = false;
                    break;
                }
                if let Some(listener) = state.upgrade_listener.lock().unwrap().as_ref().and_then(std::sync::Weak::upgrade) {
                    listener(marker);
                }
                std::thread::sleep(std::time::Duration::from_millis(1));
            }
            resume.send(()).unwrap();
            assert!(!admitted, "native file jobs ran during the upgrade");
            assert!(took_over, "the second renderer never took over the progress");
            (running.join().unwrap(), replacing.join().unwrap())
        });
        assert_eq!((upgraded, replaced), (Some(StartUpgrade::Upgraded), None));
        assert_eq!(version(), super::super::schema::V2_SCHEMA_VERSION);
        let phases = |sink: &Arc<Mutex<Vec<UpgradeProgress>>>| -> Vec<UpgradePhase> {
            sink.lock().unwrap().iter().filter(|value| **value != marker).map(|value| value.phase).collect()
        };
        use UpgradePhase::*;
        assert_eq!(phases(&first), [Cleanup, Preflight]);
        assert_eq!(phases(&second), [Prepare, Converting, Verifying, Committing, Committed]);
        assert_eq!(upgrade(&state, &room, hour, &ignored), None, "the next start upgraded again");
        open_renderer_persistent_store(&state, directory.path()).unwrap();
    }

    #[test]
    fn a_sweep_pass_reads_message_object_roots_once_until_a_reference_changes() {
        use super::super::MessageObjectStore::{Device, Library};
        let directory = tempdir().unwrap();
        let mut store = PersistentStore::open(directory.path()).unwrap();
        store.opened_at_ms = 1_000;
        let mut hashes = Vec::new();
        for db in [&store.connection, store.device_store().unwrap().connection()] {
            let tx = db.unchecked_transaction().unwrap();
            for index in 0..6 {
                let body = format!("synthetic-orphan-object-{index}").into_bytes();
                let hash = risunest_sync_wire::hash(&body);
                super::super::message_pages::put_object(&tx, &hash, &body).unwrap();
                hashes.push(hash);
            }
            tx.commit().unwrap();
        }
        hashes.sort();
        hashes.dedup();
        let marked = |store: &PersistentStore, hash: &str| -> bool {
            store.connection.query_row(
                "SELECT EXISTS(SELECT 1 FROM message_page_object_marks WHERE hash=?1)", [hash], |row| row.get(0),
            ).unwrap()
        };
        let batch = |store: &mut PersistentStore, target| store.sweep_message_page_objects(target, 1_000, 2).unwrap().wrapped;
        let pass = |store: &mut PersistentStore, target| {
            let mut batches = 1;
            while !batch(store, target) { batches += 1; }
            batches
        };
        let reference = |db: &rusqlite::Connection, capture: &str, hash: &str| {
            db.execute("INSERT INTO external_storage_capture_files VALUES(?1,'synthetic-catalog',?2)", [capture, hash]).unwrap();
        };

        for target in [Library, Device] {
            let computed = store.message_object_roots_computed();
            assert!(pass(&mut store, target) >= 2);
            assert_eq!(store.message_object_roots_computed() - computed, 1, "one pass read the roots more than once");
        }
        assert!(hashes.iter().all(|hash| marked(&store, hash)));
        let computed = store.message_object_roots_computed();
        assert!(!batch(&mut store, Library));
        assert!(!batch(&mut store, Device));
        assert_eq!(store.message_object_roots_computed(), computed, "the next single batch read the roots again");

        reference(&store.connection, "synthetic-capture-own", &hashes[5]);
        pass(&mut store, Library);
        assert_eq!(store.message_object_roots_computed() - computed, 1);
        assert!(!marked(&store, &hashes[5]), "a reference added between batches was not seen");

        let computed = store.message_object_roots_computed();
        let other = rusqlite::Connection::open(&store.database_path).unwrap();
        reference(&other, "synthetic-capture-other", &hashes[3]);
        drop(other);
        pass(&mut store, Library);
        assert_eq!(store.message_object_roots_computed() - computed, 1);
        assert!(!marked(&store, &hashes[3]), "a reference another connection committed was not seen");

        let computed = store.message_object_roots_computed();
        let lease = store.acquire_revision(store.revision().unwrap()).unwrap();
        assert!(!batch(&mut store, Library));
        assert!(!batch(&mut store, Library));
        assert_eq!(store.message_object_roots_computed() - computed, 1);
        store.release_revision(&lease.lease).unwrap();

        let computed = store.message_object_roots_computed();
        for target in [Library, Device] { pass(&mut store, target); }
        assert_eq!(store.message_object_roots_computed() - computed, 2, "lease release must invalidate both targets");

        let value = risunest_sync_wire::unit::UnitValue::object(
            risunest_sync_wire::descriptor::RecordDescriptor::content(hashes[0].clone()),
        ).unwrap();
        let device = store.device_store().unwrap().connection();
        device.execute("INSERT INTO lww_intents VALUES('root-cache-device','0','{}',?1,'unused',0)",
            [serde_json::json!({"pending": value}).to_string()]).unwrap();
        let computed = store.message_object_roots_computed();
        for target in [Library, Device] { pass(&mut store, target); }
        assert_eq!(store.message_object_roots_computed() - computed, 2, "device references must invalidate both targets");
        for db in [&store.connection, store.device_store().unwrap().connection()] {
            assert!(!db.query_row("SELECT EXISTS(SELECT 1 FROM message_page_object_marks WHERE hash=?1)",
                [&hashes[0]], |row| row.get::<_, bool>(0)).unwrap());
        }
        let other = rusqlite::Connection::open(store.device_store().unwrap().connection().path().unwrap()).unwrap();
        other.execute("DELETE FROM lww_intents WHERE request_id='root-cache-device'", []).unwrap();
        drop(other);
        let computed = store.message_object_roots_computed();
        for target in [Library, Device] { pass(&mut store, target); }
        assert_eq!(store.message_object_roots_computed() - computed, 2, "another device connection must invalidate both targets");
        for db in [&store.connection, store.device_store().unwrap().connection()] {
            assert!(db.query_row("SELECT EXISTS(SELECT 1 FROM message_page_object_marks WHERE hash=?1)",
                [&hashes[0]], |row| row.get::<_, bool>(0)).unwrap());
        }
        let computed = store.message_object_roots_computed();
        for target in [Library, Device] { pass(&mut store, target); }
        assert_eq!(store.message_object_roots_computed(), computed);
        store.invalidate_message_object_roots();
        for target in [Library, Device] { pass(&mut store, target); }
        assert_eq!(store.message_object_roots_computed() - computed, 2, "explicit invalidation must clear both targets");
    }

    #[test]
    fn archive_operation_cancellation_reaches_the_active_operation_and_is_released() {
        let state = PersistentStoreState::default();
        let operation = state
            .begin_archive_operation("archive-operation".to_owned())
            .expect("register archive operation");

        assert!(!operation.is_cancelled());
        assert!(state
            .cancel_archive_operation("archive-operation")
            .expect("cancel archive operation"));
        assert!(operation.is_cancelled());
        drop(operation);
        assert!(!state
            .cancel_archive_operation("archive-operation")
            .expect("completed operation was released"));
    }

    #[test]
    fn message_root_caches_spill_to_owned_files_and_remove_them_on_invalidation() {
        let directory = tempdir().unwrap();
        let mut store = PersistentStore::open(directory.path()).unwrap();
        let tx = store.connection.transaction().unwrap();
        {
            let mut insert = tx.prepare("INSERT INTO external_storage_capture_files(capture_id,catalog_path,file_hash) VALUES(?1,'synthetic-catalog',?2)").unwrap();
            for index in 0..12_000 {
                insert.execute(rusqlite::params![format!("scratch-roots-{index}"), format!("{index:064x}")]).unwrap();
            }
        }
        tx.commit().unwrap();
        for target in [super::super::MessageObjectStore::Library, super::super::MessageObjectStore::Device] {
            store.sweep_message_page_objects(target, 1_000, 1).unwrap();
        }
        let paths = [&store.message_object_roots.library, &store.message_object_roots.device]
            .map(|cache| cache.as_ref().unwrap().2.path().to_path_buf());
        for path in &paths {
            let file = path.join("roots.sqlite");
            assert!(std::fs::metadata(&file).unwrap().len() > 512 * 1024);
            let db = rusqlite::Connection::open_with_flags(&file, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
            assert!(db.query_row("SELECT count(*) FROM roots", [], |row| row.get::<_, i64>(0)).unwrap() >= 12_000);
        }
        let computed = store.message_object_roots_computed();
        for target in [super::super::MessageObjectStore::Library, super::super::MessageObjectStore::Device] {
            store.sweep_message_page_objects(target, 1_000, 1).unwrap();
        }
        assert_eq!(store.message_object_roots_computed(), computed);
        store.invalidate_message_object_roots();
        assert!(paths.iter().all(|path| !path.exists()));
    }

    #[test]
    fn snapshot_directory_operation_releases_live_store_but_retains_renderer_admission() {
        use super::super::snapshot::list;
        let directory = tempdir().unwrap();
        let state = PersistentStoreState::default();
        let data_root = || -> StoreResult<PathBuf> { Ok(directory.path().to_path_buf()) };
        // Before the store opens, listing finds nothing and creates nothing.
        assert!(with_snapshot_directory(&state, data_root, list).unwrap().is_empty());
        assert!(!directory.path().join("persistent").exists());
        open_renderer_persistent_store(&state, directory.path()).unwrap();
        with_snapshot_directory(&state, data_root, |path| {
            assert_eq!(path, directory.path().join("persistent/snapshots"));
            assert!(state.store.try_lock().is_ok());
            assert_eq!(state.renderer_gate.state.lock().unwrap().operations, 1);
            let archive = super::super::snapshot_archive::Archive::open(path)?;
            assert!(archive.list()?.is_empty());
            with_store_mutex(&state, |store| {
                store.set_app_kv("device-backup-commit:synthetic", &json!(1))
            })
        })
        .unwrap();
        assert_eq!(state.renderer_gate.state.lock().unwrap().operations, 0);
        let maintenance = state.acquire_device_maintenance().unwrap();
        assert!(with_snapshot_directory(&state, data_root, list).is_err());
        drop(maintenance);

        // A start that failed before opening the store lists and deletes what the archive holds.
        open_renderer_persistent_store(&state, directory.path()).unwrap();
        let created = with_store_mutex_mut(&state, |store| store.snapshot_create("manual")).unwrap();
        state.store.lock().unwrap().take();
        let listed = with_snapshot_directory(&state, data_root, list).unwrap();
        assert_eq!(listed.iter().map(|snapshot| snapshot.id.as_str()).collect::<Vec<_>>(), [created.id.as_str()]);
        with_snapshot_directory(&state, data_root, |path| {
            super::super::snapshot_archive::Archive::open(path)?.delete(&created.id)
        })
        .unwrap();
        assert!(with_snapshot_directory(&state, data_root, list).unwrap().is_empty());
    }

    /// The storage breakdown reads on a connection of its own. Maintenance ends it
    /// before closing the store, or the reopen's truncate checkpoint finds its
    /// snapshot still pinning the write-ahead log, as on an in-process iOS restart.
    #[test]
    fn maintenance_ends_a_running_storage_breakdown_before_the_store_reopens() {
        use std::time::Duration;
        let maintenances: [fn(&PersistentStoreState) -> StoreResult<DeviceMaintenanceGuard>; 2] = [
            |state| state.acquire_cleanup_maintenance(Duration::from_secs(1)),
            PersistentStoreState::acquire_device_maintenance,
        ];
        for maintenance in maintenances {
            let directory = tempdir().unwrap();
            let mut store = PersistentStore::open(directory.path()).unwrap();
            crate::persistent_store::tests::asset_catalog_gc_tests::add_synthetic_character(&mut store, "reader", "");
            let database = store.database_path.clone();
            let state = PersistentStoreState::with_test_store(store);
            // Maintenance in a parallel test also stops the breakdown, and a scan
            // stopped before it reads drops the sender, so it starts again.
            let started = (0..5).any(|_| {
                let (reading, read) = std::sync::mpsc::channel();
                super::super::storage_breakdown::start_for_test(vec![database.clone()], move |connection, _| {
                    connection.execute_batch("BEGIN")?;
                    connection.query_row("SELECT count(*) FROM sqlite_master", [], |row| row.get::<_, i64>(0))?;
                    let _ = reading.send(());
                    connection.query_row(
                        "SELECT count(*) FROM (WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n) SELECT x FROM n)",
                        [],
                        |row| row.get::<_, i64>(0).map(|count| count.to_string()),
                    )
                });
                read.recv_timeout(Duration::from_secs(30)).is_ok()
            });
            assert!(started, "the breakdown never held a reader");
            let root = directory.path().to_path_buf();
            let (reopened, reopen) = std::sync::mpsc::channel();
            std::thread::spawn(move || {
                let result = maintenance(&state).map(drop).and_then(|()| PersistentStore::open(&root).map(drop));
                reopened.send(result).unwrap();
            });
            reopen.recv_timeout(Duration::from_secs(60)).expect("maintenance waits for the breakdown").unwrap();
        }
    }

    #[test]
    fn a_long_store_wait_is_recorded_with_the_calling_command() {
        use std::time::Duration;
        let directory = tempdir().unwrap();
        let state = PersistentStoreState::default();
        open_renderer_persistent_store(&state, directory.path()).unwrap();
        let recorded = |at: &str| crate::native_log::global_state().tail(None).into_iter().rev()
            .filter(|entry| entry.message.ends_with(&format!(" at {at}"))).collect::<Vec<_>>();
        let mut waiting = String::new();
        // The second wait at the same place is counted toward a summary instead of written.
        for _ in 0..2 {
            let (held, holding) = std::sync::mpsc::channel();
            std::thread::scope(|scope| {
                let holder = scope.spawn(|| with_store_mutex(&state, |_| {
                    held.send(()).unwrap();
                    std::thread::sleep(Duration::from_millis(80));
                    Ok(())
                }));
                holding.recv().unwrap();
                waiting = crate::slow_log::with_test_threshold(Duration::from_millis(40), || {
                    let at = format!("{}:{}", file!(), line!()); with_store_mutex(&state, |_| Ok(())).unwrap();
                    at
                });
                holder.join().unwrap().unwrap();
            });
        }
        let entries = recorded(&waiting);
        assert_eq!(entries.len(), 1, "{entries:?}");
        let entry = &entries[0];
        assert_eq!((entry.level.as_str(), entry.target.as_str()), ("warn", "slow-operation"));
        let waited: u128 = entry.message.split(" after waiting ").nth(1)
            .and_then(|rest| rest.split(' ').next()).unwrap().parse().unwrap();
        assert!(waited >= 40, "{}", entry.message);
        let quick = crate::slow_log::with_test_threshold(Duration::from_secs(60), || {
            let at = format!("{}:{}", file!(), line!()); with_store_mutex(&state, |_| Ok(())).unwrap();
            at
        });
        assert!(recorded(&quick).is_empty());
    }

    #[test]
    fn device_maintenance_blocks_renderer_writers_and_reopens_restored_store() {
        let directory = tempdir().unwrap();
        let state = PersistentStoreState::default();
        open_renderer_persistent_store(&state, directory.path()).unwrap();
        with_store_mutex(&state, |store| {
            store.set_app_kv("device-backup-commit:synthetic", &json!(1))
        })
        .unwrap();

        state.with_status_job_store(|store| store.connection.execute_batch("CREATE TEMP TABLE synthetic_status_connection (value INTEGER)")).unwrap().unwrap();
        assert!(state.status_store.lock().unwrap().is_some());
        let maintenance = state.acquire_device_maintenance().unwrap();
        assert!(state.status_store.lock().unwrap().is_none());
        assert!(state.store.lock().unwrap().is_none());
        assert!(state.admit_renderer_operation().is_err());
        assert!(state.acquire_device_maintenance().is_err());
        let reset = reset_after_maintenance(state.begin_renderer_reset());
        assert!(open_renderer_persistent_store(&state, directory.path()).is_err());
        assert!(
            with_store_mutex(&state, |store| {
                store.set_app_kv("device-backup-commit:synthetic", &json!(2))
            })
            .is_err()
        );
        assert!(with_store_mutex_mut(&state, |store| store.replace_begin()).is_err());

        // Only the maintenance worker's independent store can write while the
        // renderer fence is held. A new renderer observes the completed result.
        let native = PersistentStore::open(directory.path()).unwrap();
        native
            .set_app_kv("device-backup-commit:synthetic", &json!(3))
            .unwrap();
        drop(native);
        drop(maintenance);
        state.finish_renderer_reset(reset.wait_for_gate(), || {}).unwrap();
        open_renderer_persistent_store(&state, directory.path()).unwrap();
        assert_eq!(
            with_store_mutex(&state, |store| store
                .get_app_kv("device-backup-commit:synthetic"))
            .unwrap(),
            Some(json!(3))
        );
    }

    #[test]
    fn raw_capture_gate_keeps_the_open_connection_and_source_files_unchanged() {
        let directory = tempdir().unwrap();
        let state = PersistentStoreState::default();
        open_renderer_persistent_store(&state, directory.path()).unwrap();
        let database = directory.path().join("persistent/persistent.sqlite");
        let before = fs::read(&database).unwrap();
        let sidecars_before = ["persistent.sqlite-wal", "persistent.sqlite-shm"]
            .map(|name| directory.path().join("persistent").join(name).exists());

        let capture = state.acquire_raw_capture().unwrap();
        assert!(state.store.lock().unwrap().is_some());
        assert!(state.admit_renderer_operation().is_err());
        assert_eq!(fs::read(&database).unwrap(), before);
        assert_eq!(
            ["persistent.sqlite-wal", "persistent.sqlite-shm"]
                .map(|name| directory.path().join("persistent").join(name).exists()),
            sidecars_before,
        );
        drop(capture);

        assert!(state.store.lock().unwrap().is_some());
        drop(state.admit_renderer_operation().unwrap());
    }

    #[test]
    fn device_recovery_fence_prevents_first_renderer_open() {
        let directory = tempdir().unwrap();
        let state = PersistentStoreState::default();
        let maintenance = state.acquire_device_maintenance().unwrap();
        for _ in 0..2 {
            assert!(open_renderer_persistent_store(&state, directory.path()).is_err());
            assert!(state.admit_renderer_operation().is_err());
            assert!(!directory.path().join("persistent").exists());
        }
        drop(maintenance);
        open_renderer_persistent_store(&state, directory.path()).unwrap();
        assert!(directory.path().join("persistent").is_dir());
    }

    #[test]
    fn device_maintenance_drains_admitted_writes_before_closing_store() {
        use std::sync::mpsc;
        use std::thread;
        use std::time::{Duration, Instant};

        let directory = tempdir().unwrap();
        let state = Arc::new(PersistentStoreState::default());
        open_renderer_persistent_store(&state, directory.path()).unwrap();
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let writer_state = Arc::clone(&state);
        let writer = thread::spawn(move || {
            with_store_mutex_mut(&writer_state, |store| {
                entered_tx.send(()).unwrap();
                release_rx.recv_timeout(Duration::from_secs(5)).unwrap();
                store.set_app_kv("device-backup-commit:drained-writer", &json!(true))
            })
            .unwrap();
        });
        entered_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let maintenance_state = Arc::clone(&state);
        let (acquired_tx, acquired_rx) = mpsc::channel();
        let maintainer = thread::spawn(move || {
            acquired_tx
                .send(maintenance_state.acquire_device_maintenance().unwrap())
                .unwrap();
        });
        let deadline = Instant::now() + Duration::from_secs(5);
        while !state.renderer_gate.state.lock().unwrap().maintenance_active {
            assert!(
                Instant::now() < deadline,
                "maintenance admission did not close"
            );
            thread::yield_now();
        }
        assert!(state.admit_renderer_operation().is_err());
        assert!(matches!(
            acquired_rx.try_recv(),
            Err(mpsc::TryRecvError::Empty)
        ));
        release_tx.send(()).unwrap();
        writer.join().unwrap();
        let maintenance = acquired_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        maintainer.join().unwrap();
        assert!(state.store.lock().unwrap().is_none());
        let native = PersistentStore::open(directory.path()).unwrap();
        assert_eq!(
            native.get_app_kv("device-backup-commit:drained-writer").unwrap(),
            Some(json!(true))
        );
        drop(native);
        drop(maintenance);
    }

    #[test]
    fn admitted_operation_can_finish_after_maintenance_closes_new_admission() {
        use std::sync::mpsc;
        use std::thread;
        use std::time::{Duration, Instant};

        let directory = tempdir().unwrap();
        let state = Arc::new(PersistentStoreState::default());
        open_renderer_persistent_store(&state, directory.path()).unwrap();
        let operation_guard = state.admit_renderer_operation().unwrap();
        let maintenance_state = Arc::clone(&state);
        let (maintenance_tx, maintenance_rx) = mpsc::channel();
        let maintainer = thread::spawn(move || {
            maintenance_tx
                .send(maintenance_state.acquire_device_maintenance().unwrap())
                .unwrap();
        });
        let deadline = Instant::now() + Duration::from_secs(5);
        while !state.renderer_gate.state.lock().unwrap().maintenance_active {
            assert!(
                Instant::now() < deadline,
                "maintenance admission did not close"
            );
            thread::yield_now();
        }

        assert!(with_store_mutex_mut(&state, |_| Ok(())).is_err());
        with_store_mutex_mut_admitted(&state, &operation_guard, |store| {
            store.set_app_kv("device-backup-commit:admitted-operation", &json!(true))
        })
        .expect("existing permit must finish its store work");
        assert!(matches!(
            maintenance_rx.try_recv(),
            Err(mpsc::TryRecvError::Empty)
        ));

        drop(operation_guard);
        let maintenance = maintenance_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        maintainer.join().unwrap();
        let native = PersistentStore::open(directory.path()).unwrap();
        assert_eq!(
            native.get_app_kv("device-backup-commit:admitted-operation").unwrap(),
            Some(json!(true))
        );
        drop(native);
        drop(maintenance);
    }

    #[test]
    fn maintenance_cancels_a_registered_long_operation_instead_of_waiting_for_it() {
        use std::thread;
        use std::time::{Duration, Instant};

        let state = Arc::new(PersistentStoreState::default());
        let operation_guard = state.admit_renderer_operation().unwrap();
        let cancel = Arc::new(AtomicBool::new(false));
        state.cancel_on_renderer_maintenance(&cancel).unwrap();
        let operation = thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(5);
            while !cancel.load(Ordering::Acquire) {
                if Instant::now() >= deadline { return false; }
                thread::yield_now();
            }
            drop(operation_guard);
            true
        });
        let maintenance = state.acquire_device_maintenance().unwrap();
        assert!(operation.join().unwrap(), "maintenance waited for the operation instead of cancelling it");
        let late = Arc::new(AtomicBool::new(false));
        state.cancel_on_renderer_maintenance(&late).unwrap();
        assert!(late.load(Ordering::Acquire));
        drop(maintenance);
    }

    #[test]
    fn failed_maintenance_acquisition_reopens_renderer_admission() {
        use std::thread;

        let state = Arc::new(PersistentStoreState::default());
        let poison_state = Arc::clone(&state);
        assert!(thread::spawn(move || {
            let _store = poison_state.store.lock().unwrap();
            panic!("synthetic store mutex poison");
        })
        .join()
        .is_err());

        assert!(state.acquire_device_maintenance().is_err());
        assert!(!state.renderer_gate.state.lock().unwrap().maintenance_active);
        drop(
            state
                .admit_renderer_operation()
                .expect("failed maintenance must reopen admission"),
        );
    }

    #[test]
    fn renderer_session_reset_releases_leases_without_closing_the_store() {
        let directory = tempdir().unwrap();
        let state = PersistentStoreState::default();
        open_renderer_persistent_store(&state, directory.path()).unwrap();
        let lease = with_store_mutex_mut(&state, |store| store.acquire_revision(0)).unwrap();

        state.reset_renderer_session().unwrap();

        with_store_mutex(&state, |store| {
            assert_eq!(store.active_readers.active_count(), 0);
            assert!(matches!(
                store.read_root(Some(&lease.lease)),
                Err(StoreError::SnapshotReleased)
            ));
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn a_later_page_document_ends_what_earlier_documents_left_open_and_refuses_their_requests() {
        let directory = tempdir().unwrap();
        let root = directory.path();
        let app = crate::test_app::MockApp::new(tauri::test::mock_builder()
            .invoke_handler(tauri::generate_handler![pds_open, pds_acquire_revision])
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap());
        app.manage(crate::app_paths::AppPaths {
            data: root.to_owned(),
            data_entry: root.to_owned(),
            webview: None,
            logs: root.join("logs"),
            cache: root.join("cache"),
            cleanup_control: root.join("cleanup"),
            tauri_derived: Vec::new(),
            install: None,
            integration: None,
        });
        app.manage(PersistentStoreState::unopened_without_purge());
        app.manage(crate::native_media::ipc::NativeMediaIpcState::default());
        let media = app.state::<crate::native_media::ipc::NativeMediaIpcState>();
        let webview = tauri::WebviewWindowBuilder::new(&*app, "main", Default::default()).build().unwrap();
        // Through IPC, so the argument the page names is the one each command reads.
        let invoke = |cmd: &str, mut body: serde_json::Value, document: Option<&str>| {
            if let Some(document) = document {
                body["document"] = document.into();
            }
            tauri::test::get_ipc_response(&webview, tauri::webview::InvokeRequest {
                cmd: cmd.into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: if cfg!(any(windows, target_os = "android")) { "http://tauri.localhost" } else { "tauri://localhost" }.parse().unwrap(),
                body: tauri::ipc::InvokeBody::Json(body),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            })
        };
        let open = |document: &str| invoke("pds_open", serde_json::json!({}), Some(document)).map(drop);
        let acquire = |document: Option<&str>| {
            invoke("pds_acquire_revision", serde_json::json!({ "revision": 0 }), document)
                .map(|response| response.deserialize::<LeaseResult>().unwrap())
        };
        let read = |lease: &LeaseResult| with_store_mutex(&app.state(), |store| store.read_root(Some(&lease.lease)).map(drop));

        open("first").unwrap();
        let outgoing = acquire(Some("first")).unwrap();
        let unnamed = acquire(None).unwrap();
        let exporting = acquire(Some("first")).unwrap();
        let export = with_store_mutex_mut(&app.state(), |store| store.detach_risu_save_export(&exporting.lease)).unwrap();
        let filled = std::iter::from_fn(|| media.open_input_upload(root, Some("first")).ok()).count();
        assert!(filled > 0);
        open("first").unwrap();
        read(&outgoing).expect("opening again from the same page released its lease");
        assert!(media.open_input_upload(root, None).is_err(), "opening again from the same page ended its uploads");
        drop(acquire(Some("first")).expect("opening again from the same page retired it"));

        open("second").unwrap();
        assert!(matches!(read(&outgoing), Err(StoreError::SnapshotReleased)));
        media.open_input_upload(root, None).expect("the replaced page's uploads stayed");
        // A lease the replaced page was exporting is released when the export ends.
        with_store_mutex_mut(&app.state(), |store| reattach_export_lease(&app.state(), store, export)).unwrap();
        assert!(matches!(read(&exporting), Err(StoreError::SnapshotReleased)));
        read(&unnamed).expect("a lease no page named waits for the page reset");
        assert!(acquire(Some("first")).unwrap_err().to_string().contains("replaced"));
        assert!(open("first").unwrap_err().to_string().contains("replaced"));
        let current = acquire(Some("second")).unwrap();
        open("second").unwrap();
        read(&current).unwrap();
        // A cleanup that runs after the current page acquired a lease leaves it.
        release_replaced_document_sessions(app.handle(), &app.state(), &app.state::<PersistentStoreState>().admit_renderer_operation().unwrap());
        read(&current).expect("a late cleanup released the current page's lease");

        // Names start with their creation time. With no page start since the current
        // document opened, an earlier page's first open ran late and is refused.
        open("2000-later").unwrap();
        assert!(open("1000-earlier").unwrap_err().to_string().contains("replaced"));
        assert!(acquire(Some("1000-earlier")).unwrap_err().to_string().contains("replaced"));
        let later = acquire(Some("2000-later")).unwrap();
        open("2000-later").unwrap();
        read(&later).unwrap();
        // After a page start the next document is the later page, whatever its clock says.
        app.state::<PersistentStoreState>().reset_renderer_session().unwrap();
        open("500-after-reset").unwrap();

        // Replacing a page that holds no lease leaves the WAL to the usual checkpoints.
        let wal_path = root.join("persistent/persistent.sqlite-wal");
        with_store_mutex(&app.state(), |store| {
            store.connection.execute_batch("PRAGMA wal_autocheckpoint = 0; INSERT INTO app_kv VALUES ('wal', '1');").unwrap();
            Ok(())
        })
        .unwrap();
        let written = fs::metadata(&wal_path).unwrap().len();
        assert!(written > 0);
        open("600-next").unwrap();
        assert_eq!(fs::metadata(&wal_path).unwrap().len(), written);
    }

    fn reset_started(reset: StoreResult<RendererReset>) -> DeviceMaintenanceGuard {
        match reset.unwrap() {
            RendererReset::Started(maintenance) => maintenance,
            RendererReset::Pending | RendererReset::AfterMaintenance(_) => panic!("another reset or maintenance holds the gate"),
        }
    }

    fn reset_after_maintenance(reset: StoreResult<RendererReset>) -> ResetAfterMaintenance {
        match reset.unwrap() {
            RendererReset::AfterMaintenance(reset) => reset,
            RendererReset::Pending | RendererReset::Started(_) => panic!("no other maintenance holds the gate"),
        }
    }

    /// Spawns `operation` on a thread that reports through the returned channel
    /// once it starts waiting out a page reset, and again with its result.
    fn run_waiting_for_reset<T: Send + 'static>(
        operation: impl FnOnce() -> T + Send + 'static,
    ) -> (std::sync::mpsc::Receiver<()>, std::sync::mpsc::Receiver<T>) {
        let (entered, waiting) = std::sync::mpsc::channel();
        let (sent, result) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            RESET_WAIT_ENTERED.with(|hook| {
                *hook.borrow_mut() = Some(Box::new(move || entered.send(()).unwrap()));
            });
            sent.send(operation()).unwrap();
        });
        (waiting, result)
    }

    #[test]
    fn a_page_start_does_not_wait_for_the_outgoing_document_and_new_operations_wait_for_its_reset() {
        use std::sync::mpsc;
        use std::time::Duration;

        let directory = tempdir().unwrap();
        let state = Arc::new(PersistentStoreState::default());
        open_renderer_persistent_store(&state, directory.path()).unwrap();
        let lease = with_store_mutex_mut(&state, |store| store.acquire_revision(0)).unwrap();
        let outgoing = state.admit_renderer_operation().unwrap();

        // A page start arrives on the main thread, so it must return while the operation runs.
        let (started, start) = mpsc::channel();
        let starter = Arc::clone(&state);
        std::thread::spawn(move || started.send(starter.begin_renderer_reset()).unwrap());
        let maintenance = reset_started(start.recv_timeout(Duration::from_secs(5)).expect("the page start waited for an admitted operation"));

        let (drained, after_drain) = mpsc::channel();
        let finisher = Arc::clone(&state);
        let observer = Arc::clone(&state);
        let finish = std::thread::spawn(move || {
            finisher.finish_renderer_reset(maintenance, move || {
                let operations = observer.renderer_gate.state.lock().unwrap().operations;
                let leases = lock_store(&observer.store).unwrap().as_ref().unwrap().revision_leases.len();
                drained.send((operations, leases, observer.maintenance_active())).unwrap();
            })
        });
        let reader = Arc::clone(&state);
        let (waiting, admitted) = run_waiting_for_reset(move || reader.admit_renderer_operation().map(drop));
        waiting.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(admitted.recv_timeout(Duration::from_millis(100)).is_err(), "a new operation ran before the reset");
        assert!(after_drain.try_recv().is_err(), "the reset finished before the outgoing operation");

        drop(outgoing);
        assert_eq!(
            after_drain.recv_timeout(Duration::from_secs(5)).unwrap(),
            (0, 0, true),
            "the reset releases the leases before new operations are admitted"
        );
        admitted.recv_timeout(Duration::from_secs(5)).unwrap().unwrap();
        finish.join().unwrap().unwrap();
        with_store_mutex(&state, |store| {
            assert!(matches!(store.read_root(Some(&lease.lease)), Err(StoreError::SnapshotReleased)));
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn a_page_start_during_other_maintenance_resets_when_that_maintenance_ends() {
        use std::sync::mpsc;
        use std::time::Duration;

        let directory = tempdir().unwrap();
        let state = Arc::new(PersistentStoreState::default());
        open_renderer_persistent_store(&state, directory.path()).unwrap();
        let lease = with_store_mutex_mut(&state, |store| store.acquire_revision(0)).unwrap();
        let outgoing = state.admit_renderer_operation().unwrap();
        let capturer = Arc::clone(&state);
        let capture = std::thread::spawn(move || capturer.acquire_raw_capture().unwrap());
        // The page starts while the capture waits for the outgoing document.
        while !state.maintenance_active() {
            std::thread::yield_now();
        }
        let reset = reset_after_maintenance(state.begin_renderer_reset());
        assert!(matches!(state.begin_renderer_reset().unwrap(), RendererReset::Pending));

        let (drained, after_drain) = mpsc::channel();
        let finisher = Arc::clone(&state);
        let observer = Arc::clone(&state);
        let finish = std::thread::spawn(move || {
            finisher.finish_renderer_reset(reset.wait_for_gate(), move || {
                let operations = observer.renderer_gate.state.lock().unwrap().operations;
                let leases = lock_store(&observer.store).unwrap().as_ref().unwrap().revision_leases.len();
                drained.send((operations, leases, observer.maintenance_active())).unwrap();
            })
        });
        drop(outgoing);
        let capture = capture.join().unwrap();
        assert!(after_drain.recv_timeout(Duration::from_millis(100)).is_err(), "the reset ran during the capture");
        drop(capture);
        assert_eq!(
            after_drain.recv_timeout(Duration::from_secs(5)).unwrap(),
            (0, 0, true),
            "the reset releases the leases before new operations are admitted"
        );
        finish.join().unwrap().unwrap();
        state.admit_renderer_operation().unwrap();
        with_store_mutex(&state, |store| {
            assert!(matches!(store.read_root(Some(&lease.lease)), Err(StoreError::SnapshotReleased)));
            Ok(())
        })
        .unwrap();

        // A reset dropped before or after its maintenance ends leaves admission open.
        let capture = state.acquire_raw_capture().unwrap();
        drop(reset_after_maintenance(state.begin_renderer_reset()));
        drop(capture);
        assert!(state.try_admit_renderer_operation().unwrap().is_some());
        let capture = state.acquire_raw_capture().unwrap();
        let reset = reset_after_maintenance(state.begin_renderer_reset());
        drop(capture);
        drop(reset);
        assert!(state.try_admit_renderer_operation().unwrap().is_some());
    }

    #[test]
    fn a_wait_for_a_page_reset_ends_in_refusal_after_a_later_start_or_the_wait_limit() {
        use std::time::Duration;

        let state = Arc::new(PersistentStoreState::default());
        let maintenance = reset_started(state.begin_renderer_reset());
        let reader = Arc::clone(&state);
        let (waiting, earlier) = run_waiting_for_reset(move || reader.admit_renderer_operation().map(drop));
        waiting.recv_timeout(Duration::from_secs(5)).unwrap();
        // The document that waited was replaced before the reset ended. The
        // pending reset judges the CAS journals for both starts.
        assert!(matches!(state.begin_renderer_reset().unwrap(), RendererReset::Pending));
        state.finish_renderer_reset(maintenance, || {}).unwrap();
        assert!(earlier.recv_timeout(Duration::from_secs(5)).unwrap().is_err());

        let maintenance = reset_started(state.begin_renderer_reset());
        let capturer = Arc::clone(&state);
        let (waiting, capture) = run_waiting_for_reset(move || capturer.acquire_raw_capture().map(drop));
        waiting.recv_timeout(Duration::from_secs(5)).unwrap();
        state.finish_renderer_reset(maintenance, || {}).unwrap();
        capture
            .recv_timeout(Duration::from_secs(5))
            .unwrap()
            .expect("maintenance waits for a page reset instead of failing");
        state.admit_renderer_operation().unwrap();

        let limited = PersistentStoreState {
            renderer_gate: Arc::new(RendererGate {
                reset_wait: Duration::from_millis(50),
                ..RendererGate::default()
            }),
            ..PersistentStoreState::default()
        };
        let outgoing = limited.admit_renderer_operation().unwrap();
        let _maintenance = reset_started(limited.begin_renderer_reset());
        assert!(limited.admit_renderer_operation().is_err(), "an operation the reset waits on must not hold it forever");
        drop(outgoing);
    }

    #[test]
    fn task4_storage_command_errors_are_logged_masked_without_changing_returned_categories() {
        let cases = [
            (
                "pds_snapshot_delete",
                StoreError::Validation {
                    message: "snapshot-delete-marker Authorization: Bearer fixture-snapshot-secret"
                        .to_owned(),
                },
                "validation",
            ),
            (
                "pds_storage_stats",
                StoreError::Store {
                    message: "storage-stats-marker Authorization: Bearer fixture-stats-secret"
                        .to_owned(),
                },
                "store-error",
            ),
            (
                "pds_asset_gc_preview",
                StoreError::Store {
                    message: "gc-preview-marker Authorization: Bearer fixture-preview-secret"
                        .to_owned(),
                },
                "store-error",
            ),
            (
                "pds_asset_gc_execute",
                StoreError::Store {
                    message: "gc-execute-marker Authorization: Bearer fixture-execute-secret"
                        .to_owned(),
                },
                "store-error",
            ),
        ];

        for (command, error, expected_code) in cases {
            let returned = logged::<(), _>(command, Err(error))
                .expect_err("storage command error must be returned");
            let returned_json = serde_json::to_value(&returned).expect("serialize returned error");
            assert_eq!(returned_json["code"], expected_code);
            assert!(returned_json["message"]
                .as_str()
                .expect("returned error keeps its detail")
                .contains("fixture-"));

            let entry = crate::native_log::global_state()
                .tail(None)
                .into_iter()
                .rev()
                .find(|entry| entry.message.contains(command))
                .expect("storage command error reaches the native log");
            assert_eq!(entry.level, "error");
            assert_eq!(entry.target, "native-command");
            assert!(entry.message.starts_with(&format!(
                "{command} failed: code={expected_code} cause="
            )));
            assert!(entry.message.contains("Authorization: ***"));
            assert!(!entry.message.contains("fixture-"));
        }
    }

    #[test]
    fn routine_storage_refusals_are_warnings_without_their_detail() {
        for (command, error) in [
            (
                "synthetic_revision_conflict_command",
                StoreError::RevisionConflict { expected: 4, actual: 5 },
            ),
            ("synthetic_commit_busy_command", StoreError::CommitBusy),
            ("synthetic_snapshot_released_command", StoreError::SnapshotReleased),
            (
                "synthetic_health_cancel_command",
                StoreError::Validation { message: crate::data_health::CANCELLED.to_owned() },
            ),
            (
                "synthetic_archive_cancel_command",
                StoreError::Validation { message: crate::persistent_store::archive::ARCHIVE_CANCELLED_MESSAGE.to_owned() },
            ),
            (
                "synthetic_export_cancel_command",
                StoreError::Validation { message: crate::persistent_store::export::EXPORT_CANCELLED_MESSAGE.to_owned() },
            ),
        ] {
            let code = serde_json::to_value(&error).unwrap()["code"].as_str().unwrap().to_owned();
            let _ = logged::<(), _>(command, Err(error));
            let entry = crate::native_log::global_state()
                .tail(None)
                .into_iter()
                .rev()
                .find(|entry| entry.message.starts_with(&format!("{command} failed: ")))
                .expect("a routine refusal is logged");
            assert_eq!(entry.level, "warn");
            assert!(entry.message.starts_with(&format!("{command} failed: code={code} at=")));
        }
        assert!(logged("synthetic_quiet_storage_command", Ok::<(), StoreError>(())).is_ok());
        assert!(crate::native_log::global_state()
            .tail(None)
            .iter()
            .all(|entry| !entry.message.starts_with("synthetic_quiet_storage_command")));
    }

    #[test]
    fn a_json_payload_string_never_reaches_the_returned_error_or_the_log() {
        let shape = || serde_json::from_str::<u32>("\"private-payload-value\"").unwrap_err();
        let cases = [
            ("synthetic_json_shape_command", StoreError::from(shape()), "json-shape at line 1 column"),
            (
                "synthetic_json_syntax_command",
                StoreError::from(serde_json::from_str::<Value>("[\"private-payload-value\" x").unwrap_err()),
                "json-syntax at line 1 column",
            ),
            (
                "synthetic_json_eof_command",
                StoreError::from(serde_json::from_str::<Value>("[\"private-payload-value\"").unwrap_err()),
                "json-incomplete at line 1 column",
            ),
            (
                "synthetic_json_io_command",
                StoreError::from(std::io::Error::new(std::io::ErrorKind::InvalidData, shape())),
                "json-shape at line 1 column",
            ),
            (
                "synthetic_json_row_command",
                StoreError::from(rusqlite::Error::FromSqlConversionFailure(
                    10,
                    rusqlite::types::Type::Text,
                    Box::new(shape()),
                )),
                "json-shape at line 1 column",
            ),
        ];
        for (command, error, summary) in cases {
            let text = error.to_string();
            assert!(text.contains(summary), "{text}");
            assert!(!text.contains("private-payload-value"));
            let returned = serde_json::to_value(&error).unwrap();
            assert!(!returned.to_string().contains("private-payload-value"));
            let _ = logged::<(), _>(command, Err(error));
            let entry = crate::native_log::global_state()
                .tail(None)
                .into_iter()
                .rev()
                .find(|entry| entry.message.starts_with(&format!("{command} failed: ")))
                .expect("the failure is logged");
            assert!(entry.message.contains(summary));
            assert!(!entry.message.contains("private-payload-value"));
        }
    }

    #[test]
    fn reads_the_root_revision_without_the_root() {
        let directory = tempdir().expect("create temporary directory");
        let store = PersistentStore::open(directory.path()).expect("open persistent store");
        let app = crate::test_app::mock_app();
        app.manage(PersistentStoreState::with_test_store(store));
        // The root comes in pages under a lease, as a length-prefixed header and the value bytes.
        let read_page = |revision| {
            let lease = pds_acquire_revision(app.state(), revision, None).unwrap().lease;
            let page = pds_read_root_page(app.state(), lease.clone(), None).unwrap();
            let tauri::ipc::InvokeResponseBody::Raw(frame) = tauri::ipc::IpcResponse::body(page).unwrap() else {
                panic!("a root page is binary");
            };
            let header_end = 4 + u32::from_le_bytes(frame[..4].try_into().unwrap()) as usize;
            let header: Value = serde_json::from_slice(&frame[4..header_end]).unwrap();
            (lease, header, frame[header_end..].to_vec())
        };
        // A new library starts from an empty root.
        assert_eq!(pds_read_revision(app.state()).expect("read revision"), 0);
        let (lease, header, body) = read_page(0);
        assert_eq!(header, json!({ "revision": 0, "next": null, "parts": [] }));
        assert!(body.is_empty());
        pds_release_revision(app.state(), lease).unwrap();
        with_store_mut(app.state(), |store| {
            let stage = store.replace_begin()?;
            store.replace_put_root(&stage.staging_id, &json!({ "username": "synthetic", "account": { "token": "synthetic" } }))?;
            store.replace_commit(&stage.staging_id, Some(0))
        }).unwrap();
        assert_eq!(pds_read_revision(app.state()).expect("read revision"), 1);
        let (lease, header, body) = read_page(1);
        assert_eq!(header, json!({ "revision": 1, "next": null, "parts": [[0, "username", 11, true]] }));
        assert_eq!(body, br#""synthetic""#);
        pds_release_revision(app.state(), lease.clone()).unwrap();
        assert!(matches!(pds_read_root_page(app.state(), lease, None), Err(StoreError::SnapshotReleased)));
        let library = pds_read_library_identity(app.state()).unwrap();
        let alias: AssetAlias = serde_json::from_value(json!({ "kind": "asset", "key": "assets/synthetic", "objectHash": null,
            "size": 0, "mime": "", "name": "synthetic", "ext": "bin" })).unwrap();
        pds_commit_asset_alias(app.state(), alias.clone(), 1, Some(library.clone())).unwrap();
        assert_eq!(pds_read_library_identity(app.state()).unwrap(), library);
        with_store_mut(app.state(), |store| {
            let stage = store.replace_begin()?;
            store.replace_put_root(&stage.staging_id, &json!({}))?;
            store.replace_commit(&stage.staging_id, Some(2))
        }).unwrap();
        assert_ne!(pds_read_library_identity(app.state()).unwrap(), library);
        assert!(pds_commit_asset_alias(app.state(), alias, 3, Some(library)).is_err());
        assert_eq!(pds_read_revision(app.state()).unwrap(), 3);
    }

    fn root_selection(value: serde_json::Value) -> RootSelection {
        serde_json::from_value(value).expect("parse root selection")
    }

    #[test]
    fn root_selections_read_only_the_named_rows() {
        let directory = tempdir().expect("create temporary directory");
        let mut store = PersistentStore::open(directory.path()).expect("open persistent store");
        let staging = store.replace_begin().expect("begin staging");
        let root = json!({
            "username": "synthetic",
            "account": { "id": "account-1" },
            "unrelated": "unrelated value",
            "modules": [{ "id": "m1", "name": "first" }, { "id": "m2", "name": "second" }],
            "explicitGlobalChatVariables": { "a": "1", "b": "2" },
        });
        store.replace_put_root(&staging.staging_id, &root).expect("stage root");
        store.replace_commit(&staging.staging_id, Some(0)).expect("commit root");
        // Two members share a name, so the field is kept as one value.
        crate::persistent_store::tests::put_root_field(&mut store, "loadouts", &json!([{ "id": "l1", "n": 1 }, { "id": "l1", "n": 2 }]));
        let app = crate::test_app::mock_app();
        app.manage(PersistentStoreState::with_test_store(store));
        let fields = json!(["modules", "explicitGlobalChatVariables", "loadouts"]);
        let sized = pds_read_root_selection(app.state(), root_selection(json!({ "orders": fields, "sizes": fields })), None)
            .expect("read member sizes");
        let length = |value: serde_json::Value| serde_json::to_vec(&value).unwrap().len();
        // Sizes follow the order; a field kept as one value has none.
        assert_eq!(
            serde_json::to_value(sized).unwrap()["sizes"],
            json!({
                "modules": [length(json!({ "id": "m1", "name": "first" })), length(json!({ "id": "m2", "name": "second" }))],
                "explicitGlobalChatVariables": [length(json!("1")), length(json!("2"))],
            }),
        );
        // Damage rows no selection below names, so a read that touches them fails.
        with_store_mut(app.state(), |store| {
            store.connection.execute("DELETE FROM root_members WHERE field = 'modules' AND member = 'm2'", [])?;
            store.connection.execute(
                "UPDATE root_fields SET value = CAST('{' AS BLOB), byte_size = 1 WHERE field = 'unrelated'",
                [],
            )?;
            Ok(())
        })
        .unwrap();
        assert!(with_store(app.state(), |store| store.read_root(None)).is_err());

        let selection = root_selection(json!({
            "fields": ["username", "account", "missing"],
            "orders": ["modules", "loadouts", "personas"],
            "members": {
                "modules": ["m1", "absent"],
                "explicitGlobalChatVariables": ["b"],
                "loadouts": ["l1"],
                "personas": ["p1"],
            },
        }));
        let result = pds_read_root_selection(app.state(), selection, None).expect("read root selection");
        assert_eq!(
            serde_json::to_value(result).unwrap(),
            json!({
                "revision": 1,
                "fields": { "username": "synthetic" },
                "orders": { "modules": ["m1", "m2"], "loadouts": ["l1", "l1"] },
                "wholeFields": ["loadouts"],
                "members": {
                    "modules": { "m1": { "id": "m1", "name": "first" } },
                    "explicitGlobalChatVariables": { "b": "2" },
                    "loadouts": { "l1": { "id": "l1", "n": 1 } },
                    "personas": {},
                },
            }),
        );

        for invalid in [
            json!({ "fields": ["username", "username"] }),
            json!({ "orders": ["username"] }),
            json!({ "members": { "modules": ["m1", "m1"] } }),
            json!({ "members": { "username": ["x"] } }),
            json!({ "sizes": ["modules"] }),
            json!({ "orders": ["modules"], "sizes": ["modules", "modules"] }),
        ] {
            let result = pds_read_root_selection(app.state(), root_selection(invalid.clone()), None);
            assert!(matches!(result, Err(StoreError::Validation { .. })), "{invalid}");
        }
    }

    #[test]
    fn root_selections_read_their_lease_and_a_root_kept_whole() {
        fn replace_root(store: &mut PersistentStore, username: &str, expected: i64) {
            let staging = store.replace_begin().expect("begin staging");
            store.replace_put_root(&staging.staging_id, &json!({ "username": username })).expect("stage root");
            store.replace_commit(&staging.staging_id, Some(expected)).expect("commit root");
        }
        let directory = tempdir().expect("create temporary directory");
        let mut store = PersistentStore::open(directory.path()).expect("open persistent store");
        replace_root(&mut store, "first", 0);
        let lease = store.acquire_revision(1).expect("acquire revision").lease;
        replace_root(&mut store, "second", 1);
        // A text the split form does not reproduce is kept whole.
        let text = br#"{ "username":"old","username":"spaced","account":{"id":"a"},"modules":[{"id":"gone"}],
            "modules":[{"id":"old","id":"m1","n":1},{"id":"m1","n":2},{"id":"extra","id":false}],
            "explicitGlobalChatVariables":{"k":"old","other":null,"\u006b":"v"},
            "plugins":[{"name":{"$serde_json::private::RawValue":"\"plugin\""}}],"personas":"text"}"#;
        crate::persistent_store::tests::edit_root(&mut store, |transaction, generation| {
            super::super::root_store::write_root(transaction, generation, text)
                .expect("write a root kept whole");
        });
        let app = crate::test_app::mock_app();
        app.manage(PersistentStoreState::with_test_store(store));

        let pinned = root_selection(json!({ "fields": ["username"] }));
        assert_eq!(
            serde_json::to_value(pds_read_root_selection(app.state(), pinned, Some(lease)).unwrap()).unwrap(),
            json!({ "revision": 1, "fields": { "username": "first" }, "orders": {}, "members": {} }),
        );
        let selection = root_selection(json!({
            "fields": ["username", "account"],
            "orders": ["modules", "explicitGlobalChatVariables", "plugins"],
            "sizes": ["modules", "explicitGlobalChatVariables"],
            "members": { "modules": ["m1"], "explicitGlobalChatVariables": ["k", "absent"], "plugins": ["plugin"] },
        }));
        assert_eq!(
            serde_json::to_value(pds_read_root_selection(app.state(), selection, None).unwrap()).unwrap(),
            json!({
                "revision": 2,
                "fields": { "username": "spaced" },
                "orders": { "modules": ["m1", "m1", null], "explicitGlobalChatVariables": ["k", "other"], "plugins": ["plugin"] },
                "wholeFields": ["modules", "explicitGlobalChatVariables", "plugins"],
                "members": {
                    "modules": { "m1": { "id": "m1", "n": 1 } },
                    "explicitGlobalChatVariables": { "k": "v" },
                    "plugins": { "plugin": { "name": "plugin" } },
                },
            }),
        );
        let personas = root_selection(json!({ "orders": ["personas"] }));
        assert!(matches!(pds_read_root_selection(app.state(), personas, None), Err(StoreError::Validation { .. })));
    }

    #[test]
    fn preserved_sources_delete_waits_for_the_library_and_empties_the_area() {
        let directory = tempdir().unwrap();
        // The open store names its own root; this one is never read while it is open.
        let unused = || -> StoreResult<PathBuf> { Err(StoreError::Store { message: "unused".to_owned() }) };
        let state = PersistentStoreState {
            store: Mutex::new(Some(PersistentStore::open(directory.path()).unwrap())),
            ..PersistentStoreState::default()
        };
        let admission = Arc::new(crate::native_file_jobs::admission::Admission::default());
        let preserve = |bytes: usize| {
            let entry = directory.path().join("source-preservation").join("synthetic");
            fs::create_dir_all(entry.join("objects")).unwrap();
            fs::write(entry.join("index.sqlite"), vec![0_u8; bytes]).unwrap();
            fs::write(entry.join("objects").join("synthetic"), [0_u8; 1024]).unwrap();
        };
        preserve(512);
        // What an interrupted delete left is counted and removed with the rest.
        let leftover = directory.path().join(".tmp-source-preservation-deleting");
        fs::create_dir_all(&leftover).unwrap();
        fs::write(leftover.join("index.sqlite"), [0_u8; 256]).unwrap();
        assert_eq!(preserved_sources_usage(&state, unused).unwrap(), 1792);

        // A backup or restore holds the library.
        let job = admission.file(false).unwrap();
        assert_eq!(delete_preserved_sources(Some(&admission), &state, unused), Err(StoreError::AssetInventoryBusy));
        assert_eq!(preserved_sources_usage(&state, unused).unwrap(), 1792);
        drop(job);
        delete_preserved_sources(Some(&admission), &state, unused).unwrap();
        assert_eq!(preserved_sources_usage(&state, unused).unwrap(), 0);
        assert!(!directory.path().join("source-preservation").exists());
        assert!(!leftover.exists());

        // Before the store opens, as after a start that failed, the area is found under the data root.
        state.store.lock().unwrap().take();
        preserve(2048);
        let data_root = || -> StoreResult<PathBuf> { Ok(directory.path().to_path_buf()) };
        assert_eq!(preserved_sources_usage(&state, data_root).unwrap(), 3072);
        delete_preserved_sources(Some(&admission), &state, data_root).unwrap();
        assert_eq!(preserved_sources_usage(&state, data_root).unwrap(), 0);
        assert!(!directory.path().join("source-preservation").exists());
    }

    #[test]
    fn storage_commands_log_their_own_failures() {
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        app.manage(PersistentStoreState::default());
        assert!(pds_read_root_page(app.state(), "synthetic".into(), None).is_err());
        assert!(tauri::async_runtime::block_on(archive_character(app.handle().clone(), "synthetic".into(), 0, String::new())).is_err());
        assert!(data_health::pds_data_health_repair_plan(app.state()).is_err());
        assert!(hypa::pds_hypa_embedding_usage(app.state()).is_err());
        assert!(super::super::sync_selection::pds_lww_binding_content(app.state()).is_err());
        for (command, file) in [
            ("pds_read_root_page", "commands.rs:"),
            ("pds_archive_character", "commands.rs:"),
            ("pds_data_health_repair_plan", "data_health.rs:"),
            ("pds_hypa_embedding_usage", "hypa.rs:"),
            ("pds_lww_binding_content", "sync_selection.rs:"),
        ] {
            let entry = crate::native_log::global_state()
                .tail(None)
                .into_iter()
                .rev()
                .find(|entry| entry.message.starts_with(&format!("{command} failed: code=validation cause=")))
                .unwrap_or_else(|| panic!("{command} logs its failure"));
            assert_eq!((entry.level.as_str(), entry.target.as_str()), ("error", "native-command"));
            assert!(entry.message.contains(file), "{}", entry.message);
        }
    }

    #[test]
    fn every_storage_error_logs_the_code_it_returns() {
        use crate::native_log::CommandFailure;
        for error in [
            StoreError::RevisionConflict { expected: 1, actual: 2 },
            StoreError::SnapshotReleased,
            StoreError::RawBodyUnavailable,
            StoreError::CommitBusy,
            StoreError::CommitDecode { message: String::new() },
            StoreError::Committed { revision: 1, message: String::new() },
            StoreError::Validation { message: String::new() },
            StoreError::SchemaMismatch { message: String::new() },
            StoreError::Store { message: String::new() },
        ] {
            assert_eq!(serde_json::to_value(&error).unwrap()["code"], error.code().as_ref());
        }
    }

    #[test]
    fn crashed_replacement_recovers_database_staging() {
        let directory = tempdir().expect("create temporary directory");
        let abandoned_staging_id;
        {
            let mut store = PersistentStore::open(directory.path()).expect("open persistent store");
            let committed = store.replace_begin().expect("begin committed staging");
            store
                .replace_put_root(&committed.staging_id, &json!({ "username": "active" }))
                .expect("stage active root");
            store
                .replace_commit(&committed.staging_id, Some(0))
                .expect("commit active root");

            let abandoned = store.replace_begin().expect("begin abandoned staging");
            abandoned_staging_id = abandoned.staging_id.clone();
            store
                .replace_put_root(&abandoned.staging_id, &json!({ "username": "abandoned" }))
                .expect("stage abandoned root");
        }

        let mut reopened = PersistentStore::open(directory.path()).expect("recover persistent store");
        while reopened.purge_retired_batch(64).expect("purge retired libraries") {}
        let revision_before_sweep = reopened.revision().expect("read revision before sweep");
        let root_before_sweep = reopened.read_root(None).expect("read root before sweep");

        assert_eq!(
            reopened.revision().expect("read revision after sweep"),
            revision_before_sweep
        );
        assert_eq!(
            reopened.read_root(None).expect("read root after sweep"),
            root_before_sweep
        );
        assert_eq!(revision_before_sweep, 1);
        assert_eq!(root_before_sweep.value["username"], "active");
        for (table, _) in super::super::GENERATION_STORAGE {
            let remaining: i64 = reopened
                .connection
                .query_row(
                    &format!("SELECT COUNT(*) FROM {table} WHERE generation = ?1"),
                    [&abandoned_staging_id],
                    |row| row.get(0),
                )
                .expect("count swept P4 database staging rows");
            assert_eq!(remaining, 0, "{table}");
        }
    }

    #[test]
    fn retired_purge_steps_skip_maintenance_and_a_held_store() {
        let directory = tempdir().unwrap();
        let mut store = PersistentStore::open(directory.path()).unwrap();
        store.connection.pragma_update(None, "user_version", super::super::schema::SCHEMA_VERSION).unwrap();
        for username in ["first", "second"] {
            let stage = store.replace_begin().unwrap();
            store.replace_put_root(&stage.staging_id, &json!({ "username": username })).unwrap();
            let revision = store.revision().unwrap();
            store.replace_commit(&stage.staging_id, Some(revision)).unwrap();
        }
        store.connection.pragma_update(None, "user_version", super::super::schema::V2_SCHEMA_VERSION).unwrap();
        let count = |store: &PersistentStore, kind: &str| store.device_store().unwrap().connection().query_row(
            "SELECT COUNT(*) FROM lww_intents WHERE complete=1 AND json_extract(body,'$.kind')=?1",
            [kind], |row| row.get::<_, i64>(0),
        ).unwrap();
        assert_eq!(count(&store, "replacement"), 2);
        let state = PersistentStoreState::with_test_store(store);
        let maintenance = state.acquire_raw_capture().unwrap();
        assert_eq!(state.purge_retired_step(1).unwrap(), None);
        drop(maintenance);
        {
            let _held = state.store.lock().unwrap();
            assert_eq!(state.purge_retired_step(1).unwrap(), None);
        }
        let mut steps = 0;
        loop {
            let (pending, finished) = state.purge_retired_step(1).unwrap().unwrap();
            steps += 1;
            assert_eq!(finished, !pending);
            if !pending { break; }
        }
        assert!(steps > 1);
        assert_eq!(state.purge_retired_step(1).unwrap(), Some((false, false)));
        let store = state.store.lock().unwrap();
        assert_eq!(count(store.as_ref().unwrap(), "replacementReceipt"), 2);
        let retired: i64 = store
            .as_ref()
            .unwrap()
            .connection
            .query_row("SELECT COUNT(*) FROM generations WHERE state <> 'active'", [], |row| row.get(0))
            .unwrap();
        assert_eq!(retired, 0);
    }

    #[test]
    fn open_preserves_unreferenced_objects_and_the_maintenance_cursor() {
        let directory = tempdir().unwrap();
        let cas = crate::asset_repository::PayloadCas::new(directory.path()).unwrap();
        let mut store = PersistentStore::open(directory.path()).unwrap();
        let generation = super::super::active_generation(&store.connection).unwrap();
        let mut payloads = Vec::new();
        for index in 0..5 {
            let payload = cas
                .prepare_bytes(format!("open-object-{index}").as_bytes())
                .unwrap();
            register_command_gc_candidate(&mut store, &payload);
            if index > 0 {
                store.connection.execute(
                    "INSERT INTO asset_aliases (generation, logical_key, object_hash, kind, size, mime, name, ext)
                     VALUES (?1, ?2, ?3, 'asset', ?4, 'application/octet-stream', ?2, 'bin')",
                    rusqlite::params![generation, format!("assets/open-{index}.bin"), payload.content_hash, payload.byte_size as i64],
                ).unwrap();
            }
            payloads.push(payload);
        }
        drop(store);
        let mut slot = None;
        for _ in 0..2 {
            assert_eq!(
                open_persistent_store(&PersistentStoreState::default(), directory.path(), &mut slot)
                    .unwrap()
                    .revision,
                0
            );
            let store = slot.as_ref().unwrap();
            assert!(payloads
                .iter()
                .all(|payload| cas.stat_object(&payload.content_hash).unwrap()
                    == Some(payload.byte_size)));
            let deletions: i64 = store
                .connection
                .query_row("SELECT COUNT(*) FROM asset_object_deletions", [], |row| {
                    row.get(0)
                })
                .unwrap();
            assert_eq!(deletions, 0);
            let cursor: Option<String> = store
                .connection
                .query_row(
                    "SELECT catalog_cursor FROM asset_gc_maintenance_state WHERE singleton = 1",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(cursor, None);
        }
    }

    #[test]
    fn open_allows_missing_marked_objects_but_explicit_preview_detects_them() {
        let directory = tempdir().unwrap();
        let cas = crate::asset_repository::PayloadCas::new(directory.path()).unwrap();
        let payload = cas.prepare_bytes(b"missing marked open object").unwrap();
        let mut store = PersistentStore::open(directory.path()).unwrap();
        register_command_gc_candidate(&mut store, &payload);
        let generation = super::super::active_generation(&store.connection).unwrap();
        store.connection.execute(
            "INSERT INTO asset_aliases (generation, logical_key, object_hash, kind, size, mime, name, ext)
             VALUES (?1, 'assets/missing.bin', ?2, 'asset', ?3, 'application/octet-stream', 'missing', 'bin')",
            rusqlite::params![generation, payload.content_hash, payload.byte_size as i64],
        ).unwrap();
        drop(store);
        fs::remove_file(directory.path().join(&payload.physical_key)).unwrap();
        let mut slot = None;
        for _ in 0..2 {
            assert_eq!(
                open_persistent_store(&PersistentStoreState::default(), directory.path(), &mut slot)
                    .unwrap()
                    .revision,
                0
            );
            let state = PersistentStoreState {
                store: Mutex::new(slot.take()),
                ..PersistentStoreState::default()
            };
            let operation_guard = state.admit_renderer_operation().unwrap();
            assert!(pds_asset_gc_preview_all(&Admission::default(), &state, &operation_guard).is_err());
            drop(operation_guard);
            slot = state.store.into_inner().unwrap();
        }
    }

    #[test]
    fn open_result_returns_current_revision_without_gc_report() {
        let directory = tempdir().unwrap();
        let mut slot = None;
        let first = open_persistent_store(&PersistentStoreState::default(), directory.path(), &mut slot).unwrap();
        assert_eq!(serde_json::to_value(first).unwrap(), json!({"revision": 0}));
        let store = slot.as_mut().unwrap();
        let staging = store.replace_begin().unwrap();
        store
            .replace_put_root(&staging.staging_id, &json!({"username": "synthetic"}))
            .unwrap();
        store.replace_commit(&staging.staging_id, Some(0)).unwrap();
        let repeated = open_persistent_store(&PersistentStoreState::default(), directory.path(), &mut slot).unwrap();
        assert_eq!(
            serde_json::to_value(repeated).unwrap(),
            json!({"revision": 1})
        );
    }


    #[test]
    fn product_maintenance_commands_share_one_store_serialization_lock() {
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc, Barrier,
        };
        use std::{thread, time::Duration};

        let directory = tempdir().expect("create serialized maintenance directory");
        let state = Arc::new(PersistentStoreState {
            store: Mutex::new(Some(
                PersistentStore::open(directory.path()).expect("open persistent store"),
            )),
            status_store: Mutex::new(None),
            snapshot_operations: Mutex::new(()),
            renderer_gate: Arc::new(RendererGate::default()),
            archive_operations: Mutex::new(HashMap::new()),
            opened_once: AtomicBool::new(false),
            upgrade_listener: Mutex::new(None),
            retired_purge_started: AtomicBool::new(false),
            renderer_documents: Mutex::new(RendererDocuments::default()),
        });
        let barrier = Arc::new(Barrier::new(3));
        let active = Arc::new(AtomicUsize::new(0));
        let maximum = Arc::new(AtomicUsize::new(0));
        let mut workers = Vec::new();
        for _ in 0..2 {
            let state = Arc::clone(&state);
            let barrier = Arc::clone(&barrier);
            let active = Arc::clone(&active);
            let maximum = Arc::clone(&maximum);
            workers.push(thread::spawn(move || {
                barrier.wait();
                with_store_mutex_mut(&state, |_| {
                    let concurrent = active.fetch_add(1, Ordering::SeqCst) + 1;
                    maximum.fetch_max(concurrent, Ordering::SeqCst);
                    thread::sleep(Duration::from_millis(20));
                    active.fetch_sub(1, Ordering::SeqCst);
                    Ok(())
                })
                .expect("run serialized maintenance operation");
            }));
        }
        barrier.wait();
        for worker in workers {
            worker.join().expect("join maintenance worker");
        }
        assert_eq!(maximum.load(Ordering::SeqCst), 1);
    }

    fn register_command_gc_candidate(
        store: &mut PersistentStore,
        prepared: &crate::asset_repository::PreparedPayload,
    ) {
        store
            .asset_object_catalog()
            .register(
                &[
                    crate::persistent_store::asset_object_catalog::AssetObjectRegistration {
                        object_hash: prepared.content_hash.clone(),
                        byte_size: prepared.byte_size,
                    },
                ],
                0,
            )
            .expect("register command GC candidate");
    }

    #[test]
    fn asset_gc_preview_command_totals_multiple_pages_without_mutating_maintenance_state() {
        use crate::asset_repository::job_pins::{CasJobKind, CasReleaseOutcome, DurableCasJob};

        let directory = tempdir().expect("create preview command directory");
        let mut store = PersistentStore::open(directory.path()).expect("open persistent store");
        let cas = crate::asset_repository::PayloadCas::new(directory.path()).expect("open CAS");
        let total = 129;
        let mut prepared = Vec::new();
        for index in 0..total {
            let payload = cas
                .prepare_bytes(format!("preview-command-{index}").as_bytes())
                .expect("prepare candidate");
            register_command_gc_candidate(&mut store, &payload);
            prepared.push(payload);
        }
        store
            .connection
            .execute(
                "UPDATE asset_gc_maintenance_state
                 SET catalog_cursor = 'preserve-preview-cursor' WHERE singleton = 1",
                [],
            )
            .expect("seed maintenance cursor");
        let mut released = DurableCasJob::begin(
            directory.path(),
            "preview-released-job",
            CasJobKind::LocalBackupRestore,
            crate::asset_repository::job_pins::CasJobOwner::for_test(),
            0,
        )
        .expect("begin released journal fixture");
        released
            .seal(&mut store, 1)
            .expect("seal released journal fixture");
        released
            .leave_release_record_for_cleanup_retry(CasReleaseOutcome::Aborted)
            .expect("leave released journal fixture");
        let released_journal = directory
            .path()
            .join("assets/job-pins/job-preview-released-job.journal");
        assert!(released_journal.is_file());
        let expected_bytes = prepared
            .iter()
            .map(|payload| payload.byte_size)
            .sum::<u64>();

        let state = PersistentStoreState {
            store: Mutex::new(Some(store)),
            ..PersistentStoreState::default()
        };
        let operation_guard = state.admit_renderer_operation().unwrap();
        let result =
            pds_asset_gc_preview_all(&Admission::default(), &state, &operation_guard).expect("preview every command page");
        drop(operation_guard);
        let store = state.store.into_inner().unwrap().unwrap();

        assert_eq!(result.candidate_count, total);
        assert_eq!(result.candidate_bytes, expected_bytes);
        assert_eq!(result.deleted_count, 0);
        assert_eq!(result.deleted_bytes, 0);
        assert!(result.blockers.is_empty());
        assert_eq!(
            store
                .connection
                .query_row(
                    "SELECT catalog_cursor FROM asset_gc_maintenance_state WHERE singleton = 1",
                    [],
                    |row| row.get::<_, Option<String>>(0),
                )
                .expect("read preserved maintenance cursor"),
            Some("preserve-preview-cursor".to_owned())
        );
        assert_eq!(
            store
                .query_asset_object_catalog(256, None)
                .expect("read preserved catalog")
                .items
                .len(),
            total as usize
        );
        assert!(prepared.iter().all(|payload| {
            cas.stat_object(&payload.content_hash)
                .expect("stat preserved candidate")
                == Some(payload.byte_size)
        }));
        assert!(released_journal.is_file());
    }

    #[test]
    fn unused_files_wait_for_the_next_start_and_for_external_receives() {
        use super::super::lww::{Header, Progress, StageReceive};
        use crate::asset_repository::job_pins::{CasJobKind, CasJobOwner, CasReleaseOutcome, CasObjectRole, DurableCasJob};
        let directory = tempdir().unwrap();
        let mut store = PersistentStore::open(directory.path()).unwrap();
        let opened = store.opened_at_ms;
        let cas = crate::asset_repository::PayloadCas::new(directory.path()).unwrap();
        let earlier = cas.prepare_bytes(b"previous run").unwrap();
        register_command_gc_candidate(&mut store, &earlier);
        store.connection.execute("UPDATE asset_objects SET created_at_ms=?1", [opened - 1]).unwrap();
        let mut job = DurableCasJob::begin(directory.path(), "cancelled-import", CasJobKind::LocalBackupRestore,
            CasJobOwner::for_test(), opened).unwrap();
        let aborted = job.prepare_bytes(&cas, b"cancelled import", CasObjectRole::DirectObject).unwrap();
        job.release(CasReleaseOutcome::Aborted).unwrap();
        let page = StageReceive {
            header: Header { binding_authority: store.lww_binding_authority().unwrap(), request_id: "pending".into() },
            changes: vec![],
            progress: Progress { kind: "external".into(), cursor: 1.into(), writer_id: None },
            admitted_time_upper_ms: 1.into(),
        };
        let worker = store.open_native_job_store().unwrap();
        let state = PersistentStoreState::with_test_store(store);
        let operation = state.admit_renderer_operation().unwrap();
        let admission = Arc::new(Admission::default());
        let check = |expected: &str| {
            let preview = pds_asset_gc_preview_all(&admission, &state, &operation).unwrap();
            let status = |hash: &str| preview.candidates.iter().find(|row| row.object_hash == hash).unwrap().state;
            assert_eq!(status(&earlier.content_hash), expected);
            assert_eq!(status(&aborted.content_hash), "recent");
            assert_eq!(pds_asset_gc_execute_all(&admission, &state, &operation).unwrap().deleted_count,
                u64::from(expected == "deletable"));
        };
        let transfer = admission.external().unwrap();
        check("recent");
        worker.external_lww_stable_receive("synthetic", &page).unwrap();
        drop(transfer);
        check("recent");
        worker.device_store().unwrap().connection().execute("DELETE FROM external_lww_receives", []).unwrap();
        check("deletable");
        assert!(cas.stat_object(&earlier.content_hash).unwrap().is_none());
        assert!(cas.stat_object(&aborted.content_hash).unwrap().is_some());
        state.store.lock().unwrap().as_mut().unwrap().opened_at_ms = opened + 1;
        assert_eq!(pds_asset_gc_execute_all(&admission, &state, &operation).unwrap().deleted_count, 1);
        assert!(cas.stat_object(&aborted.content_hash).unwrap().is_none());
    }

    #[test]
    fn asset_gc_execute_command_totals_and_deletes_multiple_pages() {
        let directory = tempdir().expect("create execute command directory");
        let mut store = PersistentStore::open(directory.path()).expect("open persistent store");
        let cas = crate::asset_repository::PayloadCas::new(directory.path()).expect("open CAS");
        super::TEST_ASSET_GC_EXECUTE_PAGE.with(|page| page.set(10));
        // Two full pages and a partial one.
        let total = 25;
        let mut prepared = Vec::new();
        for index in 0..total {
            let payload = cas
                .prepare_bytes(format!("execute-command-{index}").as_bytes())
                .expect("prepare candidate");
            register_command_gc_candidate(&mut store, &payload);
            prepared.push(payload);
        }
        let expected_bytes = prepared
            .iter()
            .map(|payload| payload.byte_size)
            .sum::<u64>();

        let state = PersistentStoreState {
            store: Mutex::new(Some(store)),
            ..PersistentStoreState::default()
        };
        let operation_guard = state.admit_renderer_operation().unwrap();
        super::super::ASSET_GC_ROOT_COLLECTIONS.with(|count| count.set((0, 0)));
        super::super::ASSET_GC_LIBRARY_ROOT_COLLECTIONS.with(|count| count.set(0));
        let result = pds_asset_gc_execute_all(&Admission::default(), &state, &operation_guard).expect("execute complete cleanup");
        super::super::ASSET_GC_ROOT_COLLECTIONS.with(|count| {
            assert_eq!(count.get(), (1, 3), "one preliminary scan and one final check per deleting page");
        });
        super::super::ASSET_GC_LIBRARY_ROOT_COLLECTIONS.with(|count| {
            assert_eq!(count.get(), 2, "an unchanged library is scanned once for marks and once for the final check");
        });
        assert!(state.store.try_lock().is_ok());
        drop(operation_guard);
        let store = state.store.into_inner().unwrap().unwrap();
        assert_eq!(result.candidate_count, total);
        assert_eq!(result.candidate_bytes, expected_bytes);
        assert_eq!(result.deleted_count, total);
        assert_eq!(result.deleted_bytes, expected_bytes);
        assert!(result.blockers.is_empty());
        assert!(store
            .query_asset_object_catalog(256, None)
            .expect("read deleted catalog")
            .items
            .is_empty());
        assert!(prepared.iter().all(|payload| {
            cas.stat_object(&payload.content_hash)
                .expect("stat deleted candidate")
                .is_none()
        }));
    }
    /// A character purged before this cleanup existed, or before its own cleanup ran, leaves
    /// aliases nothing references. The preview lists their files once the aliases are past the
    /// grace, and keeps a newer one as recent; the alias delete and the execute remove them.
    #[test]
    fn asset_gc_commands_delete_aliases_a_purged_character_left() {
        use crate::persistent_store::tests::asset_catalog_gc_tests::{add_synthetic_character, alias_object, backdate_alias};
        use crate::server_sync::lww_tests::put_asset;

        let directory = tempdir().unwrap();
        let mut store = PersistentStore::open(directory.path()).unwrap();
        let cas = crate::asset_repository::PayloadCas::new(directory.path()).unwrap();
        let purged = put_asset(&mut store, "assets/purged.png", b"synthetic purged body").object_hash.unwrap();
        let recent = put_asset(&mut store, "assets/recent.png", b"synthetic recent body").object_hash.unwrap();
        add_synthetic_character(&mut store, "purged", "assets/purged.png assets/recent.png");
        store.commit(&WorkingSetCommit {
            expected_revision: store.revision().unwrap(),
            delete_character_ids: Some(vec!["purged".into()]),
            ..Default::default()
        }).unwrap();
        backdate_alias(&store, "assets/purged.png", (store.opened_at_ms - 1) as u64);
        let state = PersistentStoreState { store: Mutex::new(Some(store)), ..PersistentStoreState::default() };
        let operation_guard = state.admit_renderer_operation().unwrap();

        let preview = pds_asset_gc_preview_all(&Admission::default(), &state, &operation_guard).unwrap();
        let states = preview.candidates.iter()
            .map(|candidate| (candidate.object_hash.as_str(), candidate.state))
            .collect::<std::collections::BTreeMap<_, _>>();
        assert_eq!(states, [(purged.as_str(), "deletable"), (recent.as_str(), "recent")].into());
        let app = tauri::test::mock_builder().build(tauri::test::mock_context(tauri::test::noop_assets())).unwrap();
        let revision = state.store.lock().unwrap().as_ref().unwrap().revision().unwrap();
        assert!(delete_orphaned_aliases(app.handle(), &state, revision, None).unwrap().revision > revision);
        let executed = pds_asset_gc_execute_all(&Admission::default(), &state, &operation_guard).unwrap();
        assert_eq!(executed.deleted_count, 1);

        drop(operation_guard);
        let mut store = state.store.into_inner().unwrap().unwrap();
        assert_eq!(alias_object(&store, "assets/purged.png"), None);
        assert!(cas.stat_object(&purged).unwrap().is_none());
        assert_eq!(alias_object(&store, "assets/recent.png"), Some(recent.clone()));
        assert!(cas.stat_object(&recent).unwrap().is_some());
        // Disconnect keeps the library id. The previous run's unit may still be
        // followed by its owner arriving from a different device.
        store.connection.execute("UPDATE lww_binding_identity SET library_id='previous-library'", []).unwrap();
        let written = store.opened_at_ms - 1;
        backdate_alias(&store, "assets/recent.png", written as u64);
        let cleanup = |days: i64| OrphanAliasScope::Cleanup { now_ms: written + days * 86_400_000_i64 };
        assert!(store.delete_orphaned_asset_aliases(&cleanup(6)).unwrap().is_empty());
        assert_eq!(store.delete_orphaned_asset_aliases(&cleanup(7)).unwrap().len(), 1);
    }

    /// What an archive from an earlier release names is recorded without holding the store: after
    /// the store opens for a payload this device holds, and before the unused-file preview for
    /// one only the Sync server holds, which the preview then judges by its record.
    #[test]
    fn archive_names_are_recorded_after_opening_and_before_the_cleanup_preview() {
        use crate::persistent_store::archive_asset_names::recorded;
        use crate::persistent_store::tests::asset_catalog_gc_tests::{add_synthetic_character, alias_object, as_older_archive, backdate_alias};
        use crate::server_sync::{lww_tests::put_asset, residency::{test_remote, AssetPolicy}};
        use std::time::{Duration, Instant};

        let directory = tempdir().unwrap();
        let root = directory.path();
        let (held, remote, orphan) = {
            let mut store = PersistentStore::open(root).unwrap();
            for key in ["assets/held.png", "assets/remote.png", "assets/orphan.png"] {
                put_asset(&mut store, key, format!("synthetic body of {key}").as_bytes());
            }
            for name in ["held", "remote"] {
                add_synthetic_character(&mut store, name, &format!(r#"<img src="assets/{name}.png">"#));
                store.archive_character(name, store.revision().unwrap(), 10).unwrap();
            }
            let held = as_older_archive(&store, "held", &["assets/held.png"]).object_hash;
            let remote = as_older_archive(&store, "remote", &["assets/remote.png"]).object_hash;
            for key in ["assets/held.png", "assets/remote.png", "assets/orphan.png"] {
                backdate_alias(&store, key, 1_000);
            }
            store.device_store().unwrap().set_asset_residency_policy(AssetPolicy::Remote).unwrap();
            (held, remote, alias_object(&store, "assets/orphan.png").unwrap())
        };
        test_remote::keep_only_on_server(root, &remote);
        let app = crate::test_app::mock_app();
        app.manage(crate::app_paths::AppPaths {
            data: root.to_owned(),
            data_entry: root.to_owned(),
            webview: None,
            logs: root.join("logs"),
            cache: root.join("cache"),
            cleanup_control: root.join("cleanup"),
            tauri_derived: Vec::new(),
            install: None,
            integration: None,
        });
        app.manage(PersistentStoreState::default());
        open_for_renderer(app.handle(), &app.state(), None).unwrap();

        let deadline = Instant::now() + Duration::from_secs(10);
        while !recorded(root, &held) {
            assert!(Instant::now() < deadline, "the held archive was not recorded after the store opened");
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(!recorded(root, &remote));
        assert_eq!(test_remote::fetched(root), 0);

        let state = app.state::<PersistentStoreState>();
        let operation_guard = state.admit_renderer_operation().unwrap();
        let preview = pds_asset_gc_preview_all(&Admission::default(), &state, &operation_guard).unwrap();
        assert_eq!(test_remote::fetched(root), 1);
        assert!(recorded(root, &remote));
        let deletable = preview.candidates.iter()
            .filter(|candidate| candidate.state == "deletable")
            .map(|candidate| candidate.object_hash.as_str())
            .collect::<Vec<_>>();
        assert_eq!(deletable, [orphan.as_str()]);
    }

    /// A permanent delete removes at once the aliases only the deleted owner used, once no
    /// revision lease still reads them and only at the revision the renderer expects, then their
    /// files in the background. A shared asset and one written after the delete started stay.
    #[test]
    fn deleted_owner_cleanup_deletes_only_assets_the_owner_alone_used() {
        use crate::persistent_store::tests::asset_catalog_gc_tests::{add_synthetic_character, alias_object};
        use crate::server_sync::lww_tests::put_asset;

        let directory = tempdir().unwrap();
        let mut store = PersistentStore::open(directory.path()).unwrap();
        let cas = crate::asset_repository::PayloadCas::new(directory.path()).unwrap();
        let only = put_asset(&mut store, "assets/only.png", b"synthetic only body").object_hash.unwrap();
        let second = put_asset(&mut store, "assets/second.png", b"synthetic second body").object_hash.unwrap();
        let shared = put_asset(&mut store, "assets/shared.png", b"synthetic shared body").object_hash.unwrap();
        add_synthetic_character(&mut store, "owner", "assets/only.png assets/second.png assets/shared.png");
        add_synthetic_character(&mut store, "other", "<img src=\"assets/shared.png\">");
        // The file was saved just now, well inside the grace a cleanup page keeps.
        store.connection.execute("UPDATE asset_objects SET created_at_ms = ?1",
            [super::super::device_store::now_ms().unwrap()]).unwrap();
        let lease = store.acquire_revision(store.revision().unwrap()).unwrap().lease;
        let written = super::super::device_store::now_ms().unwrap();
        while super::super::device_store::now_ms().unwrap() <= written {
            std::thread::yield_now();
        }
        let started_at_ms = super::super::device_store::now_ms().unwrap();
        store.commit(&WorkingSetCommit {
            expected_revision: store.revision().unwrap(),
            delete_character_ids: Some(vec!["owner".into()]),
            ..Default::default()
        }).unwrap();
        let late = put_asset(&mut store, "assets/late.png", b"synthetic late body").object_hash.unwrap();
        let revision = store.revision().unwrap();
        let keys = ["assets/only.png", "assets/second.png", "assets/shared.png", "assets/late.png", "sync-conflict-backups/a.risudat"]
            .map(str::to_owned).to_vec();
        let owner = || Some(DeletedOwnerAssets { keys: keys.clone(), started_at_ms });
        let app = crate::test_app::mock_app();
        app.manage(PersistentStoreState { store: Mutex::new(Some(store)), ..PersistentStoreState::default() });
        let state = app.state::<PersistentStoreState>();

        assert!(matches!(delete_orphaned_aliases(app.handle(), &state, revision - 1, owner()),
            Err(StoreError::RevisionConflict { .. })));
        assert_eq!(delete_orphaned_aliases(app.handle(), &state, revision, owner()).unwrap().revision, revision);
        state.store.lock().unwrap().as_mut().unwrap().release_revision(&lease).unwrap();
        assert!(delete_orphaned_aliases(app.handle(), &state, revision, owner()).unwrap().revision > revision);
        // The background file delete holds a renderer operation until it ends.
        let gate = state.renderer_gate.state.lock().unwrap();
        let (gate, waited) = state.renderer_gate.drained
            .wait_timeout_while(gate, std::time::Duration::from_secs(60), |gate| gate.operations > 0)
            .unwrap();
        assert!(!waited.timed_out());
        drop(gate);

        let store = state.store.lock().unwrap();
        let store = store.as_ref().unwrap();
        assert_eq!(alias_object(store, "assets/only.png"), None);
        assert!(cas.stat_object(&only).unwrap().is_none());
        assert_eq!(alias_object(store, "assets/second.png"), None);
        assert!(cas.stat_object(&second).unwrap().is_none());
        assert_eq!(alias_object(store, "assets/shared.png"), Some(shared.clone()));
        assert!(cas.stat_object(&shared).unwrap().is_some());
        assert_eq!(alias_object(store, "assets/late.png"), Some(late.clone()));
        assert!(cas.stat_object(&late).unwrap().is_some());
    }

    /// The local data screen reads the shipped defaults, then writes the one
    /// row the user changed.
    #[test]
    fn local_data_command_sets_device_sections_participating() {
        use tauri::Listener;
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets())).unwrap();
        let changes = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let received = changes.clone();
        app.listen("risu-server-sync-device-changed", move |_| { received.fetch_add(1, std::sync::atomic::Ordering::Relaxed); });
        let directory = tempdir().unwrap();
        let state = PersistentStoreState::default();
        open_renderer_persistent_store(&state, directory.path()).unwrap();

        let initial = read_section_participation(&state).unwrap();
        assert_eq!(
            initial
                .iter()
                .map(|row| (row.section.as_str(), row.participating))
                .collect::<Vec<_>>(),
            vec![("hypa", true), ("local-plugins", false)]
        );

        set_section_participation(app.handle(), &state, "local-plugins", true).unwrap();
        assert_eq!(changes.load(std::sync::atomic::Ordering::Relaxed), 1);
        set_section_participation(app.handle(), &state, "local-plugins", true).unwrap();
        assert_eq!(changes.load(std::sync::atomic::Ordering::Relaxed), 1);
        assert!(with_store_mutex(&state, |store| Ok(store
            .device_store()?
            .section_state(super::super::device_store::Section::LocalPlugins)?
            .participating))
        .unwrap());

        assert!(set_section_participation(app.handle(), &state, "hypa", false).is_err());
        assert_eq!(
            read_section_participation(&state)
                .unwrap()
                .iter()
                .map(|row| (row.section.as_str(), row.participating))
                .collect::<Vec<_>>(),
            vec![("hypa", true), ("local-plugins", true)]
        );

        assert!(matches!(
            set_section_participation(app.handle(), &state, "library", true),
            Err(StoreError::Validation { .. })
        ));
    }
}
