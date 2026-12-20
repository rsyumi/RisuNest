//! Directories nothing can own again: what a crashed publication was still
//! building, what a finished restore downloaded, and what a removed connection
//! kept. Runs at startup, before any job can claim a connection.
use super::{
    connection_store::ConnectionStore,
    contract::Result,
    job_store::{DurableJob, JobCommandState, JobStore},
    runtime::{connection_directory, job_directory, local_error},
    runtime_restore::discard_finished_staging,
};
use crate::trust_boundary::{
    is_link_like, is_tempfile_name, is_uuid_name, list_owned_entries, remove_owned_entries_later, remove_owned_entry,
    OwnedEntry,
};
use tauri::{AppHandle, Manager, Runtime};
use std::{
    collections::BTreeSet,
    fs, io,
    path::{Path, PathBuf},
    time::Duration,
};

fn connection_directories(root: &Path) -> io::Result<Vec<(String, PathBuf)>> {
    let entries = match fs::read_dir(root.join("external-storage")) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        other => other?,
    };
    let mut found = Vec::new();
    for entry in entries {
        let entry = entry?;
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if name.len() == 64 && name.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f')) {
            found.push((name, entry.path()));
        }
    }
    Ok(found)
}

fn linked() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "external storage path is redirected")
}

/// Every directory from the external storage root down to `directory` must
/// be a real directory. `false` when it was never created.
pub(super) fn managed_directory(root: &Path, directory: &Path) -> io::Result<bool> {
    let base = root.join("external-storage");
    if !directory.starts_with(&base) {
        return Err(linked());
    }
    let chain: Vec<PathBuf> = directory
        .ancestors()
        .take_while(|path| path.starts_with(&base))
        .map(Path::to_path_buf)
        .collect();
    for path in chain.iter().rev() {
        match fs::symlink_metadata(path) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
            Err(error) => return Err(error),
            Ok(metadata) if is_link_like(&metadata) || !metadata.is_dir() => return Err(linked()),
            Ok(_) => {}
        }
    }
    Ok(true)
}

fn remove_managed(root: &Path, directory: &Path) -> io::Result<()> {
    if managed_directory(root, directory)? {
        let (Some(parent), Some(name)) = (directory.parent(), directory.file_name().and_then(|name| name.to_str())) else {
            return Err(linked());
        };
        remove_owned_entry(&root.join("external-storage"), parent, name, |_| true)?;
    }
    Ok(())
}

/// The app-owned directory that holds every scratch directory. Startup empties
/// it, so whatever a crash left there is gone by the next run.
pub(crate) fn scratch_directory(root: &Path) -> io::Result<PathBuf> {
    let directory = root.join("external-storage").join("scratch");
    fs::create_dir_all(&directory)?;
    if !managed_directory(root, &directory)? {
        return Err(io::Error::new(io::ErrorKind::NotFound, "scratch directory is unavailable"));
    }
    Ok(directory)
}

pub(crate) fn local_scratch(root: &Path, prefix: &str) -> io::Result<tempfile::TempDir> {
    tempfile::Builder::new().prefix(prefix).tempdir_in(scratch_directory(root)?)
}

pub(crate) fn managed_scratch(root: &Path, prefix: &str) -> Result<tempfile::TempDir> {
    local_scratch(root, prefix).map_err(local_error)
}

/// Deletes what a connection kept on this device, at its removal.
pub(crate) fn remove_connection_directory(root: &Path, connection_id: &str) -> io::Result<()> {
    remove_managed(root, &connection_directory(root, connection_id))?;
    let base = root.join("external-storage");
    remove_owned_entry(&base, &base.join("package-cache"), connection_id, is_uuid_name).map(drop)
}

/// Deletes a job's directory once its spool is released. Nothing reads it again, because a
/// settled job is never resumed.
pub(super) fn remove_job_directory(root: &Path, connection_id: &str, job_id: &str) -> io::Result<()> {
    remove_managed(root, &job_directory(root, connection_id, job_id))
}

pub(crate) fn remove_at_startup(root: &Path) {
    if !root.join("external-storage").is_dir() {
        return;
    }
    match remove_unowned(root) {
        Ok(later) => remove_owned_entries_later(later, "External storage"),
        Err(error) => crate::nlog!("warn", "External storage leftovers were not removed: {error}"),
    }
}

/// Removes the maintenance directories earlier releases staged rounds in and
/// never removed. They can hold many rounds, so this runs beside startup.
pub(crate) fn remove_legacy_maintenance_later(root: PathBuf) -> Option<std::thread::JoinHandle<()>> {
    let directory = root.join("external-storage").join("maintenance");
    if fs::symlink_metadata(&directory).is_err() {
        return None;
    }
    let spawned = std::thread::Builder::new()
        .name("external-storage-leftovers".into())
        .spawn(move || {
            if let Err(error) = remove_managed(&root, &directory) {
                crate::nlog!("warn", "External storage leftover was not removed: {error}");
            }
        });
    match spawned {
        Ok(handle) => Some(handle),
        Err(error) => {
            crate::nlog!("warn", "External storage leftover was not removed: {error}");
            None
        }
    }
}

/// How long a collection step waits for native file admission another
/// operation holds.
const COLLECTION_BUSY_RETRY: Duration = Duration::from_secs(30);

/// Collects what earlier runs released and left: capture registrations no job
/// holds and the bodies and directories only they named. Runs once the
/// renderer has opened the store, a bounded step at a time, each under native
/// file admission so no capture or replacement runs meanwhile.
pub(crate) fn collect_released_content_later<R: Runtime>(app: &AppHandle<R>) {
    let (Some(_), Some(files)) = (
        app.try_state::<JobCommandState>(),
        app.try_state::<crate::native_file_jobs::NativeFileJobState>(),
    ) else {
        return;
    };
    let admission = files.admission.clone();
    let app = app.clone();
    let spawned = std::thread::Builder::new()
        .name("external-content-collection".into())
        .spawn(move || loop {
            let Some(step) = app.state::<JobCommandState>().background_step() else {
                return;
            };
            let Ok(permit) = admission.file(false) else {
                drop(step);
                std::thread::sleep(COLLECTION_BUSY_RETRY);
                continue;
            };
            let collected = super::runtime::native_store(&app)
                .and_then(|mut pds| pds.collect_released_captures().map_err(local_error));
            drop(permit);
            match collected {
                Ok(true) => {}
                Ok(false) => return,
                Err(error) => {
                    crate::nlog!("warn", "Released external content was not collected: {error}");
                    return;
                }
            }
        });
    if let Err(error) = spawned {
        crate::nlog!("warn", "Released external content collection did not start: {error}");
    }
}

/// Runs only after the normal PDS open has passed startup recovery admission.
/// Each pass visits one page, including owners that were retained last time.
pub(crate) fn reclaim_terminal_spools_later<R: Runtime>(app: &AppHandle<R>, target: Option<DurableJob>) {
    if app.try_state::<JobCommandState>().is_none()
        || app.try_state::<crate::native_file_jobs::NativeFileJobState>().is_none()
    {
        return;
    }
    let Ok(root) = super::runtime::root(app) else { return; };
    if !root.join("external-jobs.sqlite").is_file() { return; }
    let worker = app.state::<JobCommandState>().track_worker();
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _worker = worker;
        let result = (|| -> Result<()> {
            let jobs = JobStore::open(&root)?;
            let admission = app.state::<crate::native_file_jobs::NativeFileJobState>()
                .admission.clone();
            let reclaim = |job: &DurableJob| {
                let Ok((cancel, _claim)) = app.state::<JobCommandState>().claim(job) else { return; };
                let result = (|| -> Result<()> {
                    let _permit = admission.file(false).map_err(local_error)?;
                    cancel.check()?;
                    let mut pds = super::runtime::native_store(&app)?;
                    reclaim_terminal_spool(&root, &jobs, &mut pds, &job.id)
                })();
                if let Err(error) = result {
                    crate::nlog!("warn", "External terminal spool was retained: {error}");
                }
            };
            if let Some(job) = target {
                reclaim(&job);
            } else {
                let page = jobs.terminal_spool_page()?;
                for (_, job) in &page { reclaim(job); }
                jobs.advance_terminal_spool_page(&page)?;
            }
            jobs.prune_released()?;
            let _permit = admission.file(false).map_err(local_error)?;
            super::runtime::native_store(&app)?.cleanup_external_jobs();
            Ok(())
        })();
        if let Err(error) = result {
            crate::nlog!("warn", "External terminal spools were not examined: {error}");
        }
    });
}

// The caller holds this job's connection claim and native file admission.
fn reclaim_terminal_spool(
    root: &Path,
    jobs: &JobStore,
    pds: &mut crate::persistent_store::PersistentStore,
    id: &str,
) -> Result<()> {
    let job = jobs.read(id)?;
    if !job.terminal() || job.spool_released { return Ok(()); }
    let repository = match pds.external_job(id).map_err(local_error)? {
        Some(owner) => {
            if owner.connection_id != job.request.connection_id {
                return Err(super::contract::ProviderError::new(super::contract::ErrorKind::Corrupt));
            }
            owner.repository_id
        }
        // Without an authoritative job, cleanup can only release bookkeeping
        // when no journal or registered capture owner exists.
        None => String::new(),
    };
    let directory = job_directory(root, &job.request.connection_id, id);
    let cleanup = super::journal::TransferJournal::cleanup_terminal_spools_at(
        &directory, id, pds, &repository,
    )?;
    // A job keeps its spool unreleased while it holds an upload to abort, so
    // the next start tries that again.
    if matches!(cleanup, super::journal::SpoolCleanup::Removed { .. })
        && super::journal::TransferJournal::left_uploads(&directory, id)?.is_empty()
    {
        jobs.release_spool(id)?;
        if let Err(error) = remove_job_directory(root, &job.request.connection_id, id) {
            crate::nlog!("warn", "External job directory was not removed: {error}");
        }
    }
    Ok(())
}

fn is_job_directory_name(name: &str) -> bool {
    name.len() == 16 && name.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn is_cache_scratch_name(name: &str) -> bool {
    is_tempfile_name(name, ".tmp")
}

fn is_package_cache_name(name: &str) -> bool {
    is_uuid_name(name) || is_cache_scratch_name(name)
}

fn listed(found: &mut Vec<OwnedEntry>, listing: io::Result<Vec<OwnedEntry>>) {
    match listing {
        Ok(entries) => found.extend(entries),
        Err(error) => crate::nlog!("warn", "External storage leftovers were not listed: {error}"),
    }
}

/// Removes what nothing can own again and returns the larger leftovers, which are deleted
/// beside startup. Every name is listed before a command of this run can create one.
fn remove_unowned(root: &Path) -> Result<Vec<OwnedEntry>> {
    remove_managed(root, &root.join("external-storage").join("scratch")).map_err(local_error)?;
    let base = root.join("external-storage");
    let directories = connection_directories(root).map_err(local_error)?;
    let ids = ConnectionStore::open(root)?.ids()?;
    let live: BTreeSet<String> = ids
        .iter()
        .map(|id| connection_directory(root, id))
        .filter_map(|path| path.file_name()?.to_str().map(str::to_owned))
        .collect();
    // A job's directory stays while its spool is unreleased, also when its row cannot be read.
    // When the jobs cannot be read at all, every job directory stays.
    let owned_jobs: Option<BTreeSet<PathBuf>> = if root.join("external-jobs.sqlite").is_file() {
        match JobStore::open(root).and_then(|jobs| jobs.spool_owners()) {
            Ok(owners) => Some(owners.iter().map(|(connection, id)| job_directory(root, connection, id)).collect()),
            Err(error) => {
                crate::nlog!("warn", "External job directories were not examined: {error}");
                None
            }
        }
    } else {
        Some(BTreeSet::new())
    };
    let mut later = Vec::new();
    for (name, directory) in directories {
        let removed = if live.contains(&name) {
            listed(&mut later, list_owned_entries(&base, &directory.join("package-cache"), is_cache_scratch_name));
            if let Some(owned) = &owned_jobs {
                listed(&mut later, list_owned_entries(&base, &directory.join("jobs"), is_job_directory_name).map(|entries| {
                    entries.into_iter().filter(|entry| !owned.contains(&entry.path())).collect()
                }));
            }
            remove_managed(root, &directory.join("package-cache").join("build"))
        } else {
            remove_managed(root, &directory)
        };
        if let Err(error) = removed {
            crate::nlog!("warn", "External storage leftover was not removed: {error}");
        }
    }
    let caches = base.join("package-cache");
    listed(&mut later, list_owned_entries(&base, &caches, is_package_cache_name).map(|entries| {
        entries.into_iter().filter(|entry| !ids.iter().any(|id| entry.path() == caches.join(id))).collect()
    }));
    for id in ids.iter().filter(|id| is_uuid_name(id)) {
        let cache = caches.join(id);
        listed(&mut later, list_owned_entries(&base, &cache, |name| name == "build" || is_cache_scratch_name(name)));
    }
    if root.join("external-jobs.sqlite").is_file() {
        let jobs = JobStore::open(root)?;
        let mut after = 0;
        loop {
            let page = jobs.finished_restore_page(after)?;
            if page.is_empty() { break; }
            for (cursor, job) in page {
                discard_finished_staging(root, &job);
                after = cursor;
            }
        }
        jobs.prune_released()?;
    }
    Ok(later)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::external_storage::job_store::{DurableJob, JobKind};
    use crate::external_storage::runtime::job_directory;

    fn write(path: &Path) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, b"synthetic").unwrap();
    }

    #[test]
    fn terminal_spool_reconciliation_releases_only_unowned_terminal_jobs() {
        let root = tempfile::tempdir().unwrap();
        let mut pds = crate::persistent_store::PersistentStore::open(root.path()).unwrap();
        let jobs = JobStore::open(root.path()).unwrap();
        let identity = pds.external_identity().unwrap();
        let request = serde_json::from_value(serde_json::json!({
            "connectionId":"removed-connection", "kind":"backup"
        })).unwrap();
        let mut terminal = DurableJob::new(request, 1, identity.clone());
        terminal.summary["state"] = serde_json::json!("failed");
        jobs.put(&terminal).unwrap();
        let unrelated = job_directory(root.path(), "removed-connection", &terminal.id)
            .join("unregistered.partial");
        write(&unrelated);
        reclaim_terminal_spool(root.path(), &jobs, &mut pds, &terminal.id).unwrap();
        assert!(jobs.read(&terminal.id).unwrap().spool_released);
        assert!(!job_directory(root.path(), "removed-connection", &terminal.id).exists());
        reclaim_terminal_spool(root.path(), &jobs, &mut pds, &terminal.id).unwrap();

        let mut held = terminal.clone();
        held.id = uuid::Uuid::new_v4().to_string();
        held.spool_released = false;
        jobs.put(&held).unwrap();
        let mut db = rusqlite::Connection::open(root.path().join("persistent/persistent.sqlite")).unwrap();
        let tx = db.transaction().unwrap();
        crate::persistent_store::external_storage_state::register_capture(
            &tx, "capture", &identity, "scope", "logical-v1", "", &"a".repeat(64), "connection",
        ).unwrap();
        tx.commit().unwrap();
        pds.retain_external_capture("capture", &held.id).unwrap();
        let held_file = job_directory(root.path(), "removed-connection", &held.id).join("transfers.partial");
        write(&held_file);
        reclaim_terminal_spool(root.path(), &jobs, &mut pds, &held.id).unwrap();
        assert!(!jobs.read(&held.id).unwrap().spool_released);
        assert!(held_file.is_file());

        let mut live = held.clone();
        live.id = uuid::Uuid::new_v4().to_string();
        live.summary["state"] = serde_json::json!("waiting");
        jobs.put(&live).unwrap();
        reclaim_terminal_spool(root.path(), &jobs, &mut pds, &live.id).unwrap();
        assert!(!jobs.read(&live.id).unwrap().spool_released);
    }

    /// The first store open for the screen reclaims the spools of jobs an earlier run ended.
    #[test]
    fn the_first_store_open_reclaims_what_ended_jobs_left() {
        use tauri::Manager;
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        let identity = crate::persistent_store::PersistentStore::open(root).unwrap().external_identity().unwrap();
        let jobs = JobStore::open(root).unwrap();
        let request = serde_json::from_value(serde_json::json!({
            "connectionId":"removed-connection", "kind":"backup"
        })).unwrap();
        let mut ended = DurableJob::new(request, 1, identity);
        ended.summary["state"] = serde_json::json!("cancelled");
        jobs.put(&ended).unwrap();
        let spool = job_directory(root, "removed-connection", &ended.id);
        write(&spool.join("unregistered.partial"));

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
        app.manage(crate::persistent_store::commands::PersistentStoreState::default());
        let state = JobCommandState::default();
        state.root.set(root.to_owned()).unwrap();
        app.manage(state);
        app.manage(crate::native_file_jobs::NativeFileJobState::initialize(root.join("native-file-jobs")));
        crate::persistent_store::commands::open_for_renderer(app.handle(), &app.state(), None).unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
        while spool.exists() {
            assert!(std::time::Instant::now() < deadline, "the ended job kept its spool");
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
    }

    #[test]
    fn startup_removes_a_removed_connection_and_keeps_other_entries() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        let removed = connection_directory(root, "removed-connection");
        write(&removed.join("package-cache").join("snapshot-cache.sqlite"));
        write(&removed.join("jobs").join("job").join("transfers.sqlite"));
        let captures = root.join("external-storage").join("captures").join("capture");
        write(&captures.join("capture.sqlite"));
        let other = root.join("external-storage").join("A".repeat(64));
        write(&other.join("kept"));
        let maintenance = root.join("external-storage").join("maintenance");
        write(&maintenance.join("00000000-0000-4000-8000-000000000001").join("inputs").join("published.sqlite"));
        let interrupted = super::super::lww_compaction::maintenance_directory(root).unwrap().keep();
        write(&interrupted.join("inputs").join("published.sqlite"));
        remove_at_startup(root);
        remove_legacy_maintenance_later(root.to_path_buf()).unwrap().join().unwrap();
        assert!(!removed.exists());
        assert!(!maintenance.exists());
        assert!(!interrupted.exists());
        assert!(captures.join("capture.sqlite").is_file());
        assert!(other.join("kept").is_file());
    }

    fn store_connection(root: &Path, table: &str, id: &str) {
        drop(ConnectionStore::open(root).unwrap());
        rusqlite::Connection::open(root.join("external-connections.sqlite"))
            .unwrap()
            .execute(&format!("INSERT INTO {table}(id,value) VALUES(?1,'{{}}')"), [id])
            .unwrap();
    }

    fn identity() -> crate::persistent_store::sync_selection::CaptureIdentity {
        crate::persistent_store::sync_selection::CaptureIdentity {
            store_id: "store".into(),
            library_epoch: "library".into(),
            generation: "generation".into(),
            selection_epoch: "selection".into(),
            revision: 1,
        }
    }

    fn restore(root: &Path, connection: &str, state: &str) -> PathBuf {
        let request = serde_json::from_value(serde_json::json!({
            "connectionId": connection, "kind": "restore",
            "snapshotId": "snapshot", "targetRevision": "1"
        }))
        .unwrap();
        let mut job = DurableJob::new(request, 1, identity());
        assert_eq!(job.request.kind, JobKind::Restore);
        job.summary["state"] = serde_json::json!(state);
        JobStore::open(root).unwrap().put(&job).unwrap();
        let staging = job_directory(root, connection, &job.id).join("restore-snapshot");
        write(&staging.join("plaintext").join("record"));
        staging
    }

    fn remove_at_startup_now(root: &Path) {
        for entry in remove_unowned(root).unwrap() {
            entry.remove().unwrap();
        }
    }

    #[test]
    fn startup_clears_live_connection_builds_and_finished_restores_only() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        store_connection(root, "connections", "live");
        store_connection(root, "pending_connections", "pending");
        let live = connection_directory(root, "live");
        write(&live.join("package-cache").join("build").join("stale-pack"));
        write(&live.join("package-cache").join(".tmpAb12Cd").join("staged"));
        write(&live.join("package-cache").join("snapshot-cache.sqlite"));
        let pending = connection_directory(root, "pending");
        write(&pending.join("jobs").join("job").join("transfers.sqlite"));
        // A released job's directory, and one no job names, are read by nothing.
        let request = serde_json::from_value(serde_json::json!({"connectionId": "live", "kind": "backup"})).unwrap();
        let mut released = DurableJob::new(request, 1, identity());
        released.summary["state"] = serde_json::json!("succeeded");
        released.spool_released = true;
        JobStore::open(root).unwrap().put(&released).unwrap();
        let released = job_directory(root, "live", &released.id);
        write(&released.join("transfers.sqlite"));
        let failed = restore(root, "live", "failed");
        let cancelled = restore(root, "live", "cancelled");
        let paused = restore(root, "live", "waiting");
        let unnamed = live.join("jobs").join("0123456789abcdef");
        write(&unnamed.join("transfers.sqlite"));
        // A cache of a removed connection goes; a stored connection's cache keeps its objects.
        let caches = root.join("external-storage").join("package-cache");
        let stored = uuid::Uuid::new_v4().to_string();
        store_connection(root, "connections", &stored);
        write(&caches.join(&stored).join("objects.sqlite"));
        write(&caches.join(&stored).join("build").join("stale-pack"));
        write(&caches.join(&stored).join(".tmpEf34Gh").join("staged"));
        let removed = caches.join(uuid::Uuid::new_v4().to_string());
        write(&removed.join("objects.sqlite"));
        write(&caches.join(".tmpIj56Kl").join("staged"));
        write(&caches.join("unrelated").join("kept"));
        remove_at_startup_now(root);
        assert!(!live.join("package-cache").join("build").exists());
        assert!(!live.join("package-cache").join(".tmpAb12Cd").exists());
        assert!(live.join("package-cache").join("snapshot-cache.sqlite").is_file());
        assert!(pending.join("jobs").join("job").join("transfers.sqlite").is_file());
        assert!(!failed.exists());
        assert!(!cancelled.exists());
        assert!(paused.join("plaintext").join("record").is_file());
        assert!(!released.exists() && !unnamed.exists());
        assert!(caches.join(&stored).join("objects.sqlite").is_file());
        assert!(!caches.join(&stored).join("build").exists() && !caches.join(&stored).join(".tmpEf34Gh").exists());
        assert!(!removed.exists() && !caches.join(".tmpIj56Kl").exists());
        assert!(caches.join("unrelated").join("kept").is_file());
    }

    #[test]
    fn no_external_storage_means_no_store_is_created() {
        let root = tempfile::tempdir().unwrap();
        remove_at_startup(root.path());
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 0);
    }

    #[cfg(unix)]
    fn link_directory(target: &Path, link: &Path) {
        std::os::unix::fs::symlink(target, link).unwrap();
    }

    #[cfg(windows)]
    fn link_directory(target: &Path, link: &Path) {
        use std::os::windows::process::CommandExt;
        let output = std::process::Command::new("cmd")
            .creation_flags(0x08000000)
            .args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .output()
            .unwrap();
        assert!(output.status.success(), "create junction: {output:?}");
    }

    #[test]
    fn a_removed_connection_directory_is_deleted_but_never_through_a_link() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        let connection = uuid::Uuid::new_v4().to_string();
        let directory = connection_directory(root, &connection);
        write(&directory.join("package-cache").join("build").join("pack"));
        let cache = root.join("external-storage").join("package-cache").join(&connection);
        write(&cache.join("objects.sqlite"));
        remove_connection_directory(root, &connection).unwrap();
        assert!(!directory.exists());
        assert!(!cache.exists());
        remove_connection_directory(root, &connection).unwrap();
        let outside = tempfile::tempdir().unwrap();
        write(&outside.path().join("kept"));
        link_directory(outside.path(), &directory);
        assert!(remove_connection_directory(root, &connection).is_err());
        assert!(outside.path().join("kept").is_file());
    }
    #[test]
    fn a_path_outside_or_a_file_inside_external_storage_is_never_managed() {
        let root = tempfile::tempdir().unwrap();
        assert!(managed_directory(root.path(), &root.path().join("outside")).is_err());
        let directory = connection_directory(root.path(), "connection");
        write(&directory);
        assert!(managed_directory(root.path(), &directory).is_err());
        assert!(remove_connection_directory(root.path(), "connection").is_err());
        assert_eq!(fs::read(&directory).unwrap(), b"synthetic");
    }
    #[test]
    fn startup_removes_only_managed_abandoned_scratch() {
        let root = tempfile::tempdir().unwrap();
        let scratch = managed_scratch(root.path(), "export-").unwrap();
        std::fs::write(scratch.path().join("body"), b"synthetic").unwrap();
        let orphan = scratch.keep();
        let unrelated = root.path().join("unrelated");
        std::fs::create_dir(&unrelated).unwrap();
        std::fs::write(unrelated.join("keep"), b"keep").unwrap();
        remove_at_startup(root.path());
        assert!(!orphan.exists());
        assert!(unrelated.join("keep").is_file());
    }

}
