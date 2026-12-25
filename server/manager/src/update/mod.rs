use crate::{data_dir::DataDir, platform, Result};
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Seek, Write},
    path::{Path, PathBuf},
    process::Command,
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

mod archive;
mod transaction;
pub use archive::{
    extract_package, managed_bundle_version, previous_owned_files, validate_installed_marker,
    validate_removal_inventory, ExtractedBundle,
};
mod engine;
pub use engine::{
    discard_ended_files, run, run_helper, run_recovery_helper, run_while_locked, RunMode,
    RunOutcome,
};
pub use transaction::{
    finish_rollback_recovery, recover_transaction, InstallTransaction, RecoveryOutcome,
    TransactionKind, TransactionPhase,
};

const SETTINGS_SCHEMA: &str = "risunest-sync-update-settings/v1";
const STATUS_SCHEMA: &str = "risunest-sync-update-status/v1";
const INSTALLER_GUARD_POLL: Duration = Duration::from_millis(100);
const INSTALLER_GUARD_PREPARE_TIMEOUT: Duration = Duration::from_secs(45);
const INSTALLER_GUARD_RELEASE_TIMEOUT: Duration = Duration::from_secs(30);
const INSTALLER_GUARD_ABANDON_TIMEOUT: Duration = Duration::from_secs(300);

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct GuiRelaunch {
    gui: PathBuf,
    tray: bool,
}

pub fn prepare_gui_relaunch(root: &Path, server: &Path, tray: bool) -> Result<()> {
    let gui = server.with_file_name(if cfg!(windows) {
        "risunest-sync-gui.exe"
    } else {
        "risunest-sync-gui"
    });
    if std::env::current_exe().map_err(|_| "executable-unavailable")? != gui {
        return Err("update-relaunch-path-invalid".into());
    }
    write_json(
        &directory(root).join("relaunch.json"),
        &GuiRelaunch { gui, tray },
        "update-relaunch-unavailable",
    )
}

pub fn cancel_gui_relaunch(root: &Path) -> Result<()> {
    match fs::remove_file(directory(root).join("relaunch.json")) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err("update-relaunch-unavailable".into()),
    }
}

fn relaunch_gui(data: &DataDir, server: &Path) -> Result<()> {
    relaunch_gui_with(data, server, platform::gui::relaunch)
}

fn relaunch_gui_with(
    data: &DataDir,
    server: &Path,
    launch: impl FnOnce(&DataDir, &Path, bool) -> Result<()>,
) -> Result<()> {
    let root = data.storage();
    let path = directory(root).join("relaunch.json");
    if !path.exists() {
        return Ok(());
    }
    let intent: GuiRelaunch = read_json(&path, "update-relaunch-unavailable")?;
    let expected = server.with_file_name(if cfg!(windows) {
        "risunest-sync-gui.exe"
    } else {
        "risunest-sync-gui"
    });
    if intent.gui != expected || !expected.is_file() {
        return Err("update-relaunch-path-invalid".into());
    }
    if std::env::current_exe().ok().as_ref() != Some(&expected) {
        launch(data, &expected, intent.tray)?;
    }
    cancel_gui_relaunch(root)
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum UpdatePolicy {
    #[default]
    Automatic,
    Notify,
    Off,
}

impl UpdatePolicy {
    pub fn parse(value: &str) -> Result<Self> {
        match value {
            "automatic" => Ok(Self::Automatic),
            "notify" => Ok(Self::Notify),
            "off" => Ok(Self::Off),
            _ => Err("invalid-update-policy".into()),
        }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateSettings {
    pub schema: String,
    pub policy: UpdatePolicy,
}

impl Default for UpdateSettings {
    fn default() -> Self {
        Self {
            schema: SETTINGS_SCHEMA.into(),
            policy: UpdatePolicy::Automatic,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum UpdatePhase {
    #[default]
    Idle,
    Checking,
    Downloading,
    WaitingIdle,
    Draining,
    Installing,
    Restarting,
    Completed,
    Deferred,
    Failed,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStatus {
    pub schema: String,
    pub phase: UpdatePhase,
    pub target_version: Option<String>,
    pub last_checked_at: Option<u64>,
    pub last_completed_at: Option<u64>,
    pub deferred_until: Option<u64>,
    pub reason: Option<String>,
    pub last_failed_version: Option<String>,
}

impl Default for UpdateStatus {
    fn default() -> Self {
        Self {
            schema: STATUS_SCHEMA.into(),
            phase: UpdatePhase::Idle,
            target_version: None,
            last_checked_at: None,
            last_completed_at: None,
            deferred_until: None,
            reason: None,
            last_failed_version: None,
        }
    }
}

#[derive(Debug)]
pub struct UpdateLock {
    _file: File,
}

pub(super) struct HelperLock {
    _file: File,
}

pub struct ActivityGuard {
    file: File,
    path: PathBuf,
}

fn directory(root: &Path) -> PathBuf {
    root.join("manager-update")
}

fn read_json<T: for<'a> Deserialize<'a>>(path: &Path, invalid: &'static str) -> Result<T> {
    let bytes = fs::read(path).map_err(|_| invalid.to_owned())?;
    serde_json::from_slice(&bytes).map_err(|_| invalid.to_owned())
}

#[cfg(windows)]
fn persist_json(file: tempfile::NamedTempFile, path: &Path, error: &'static str) -> Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };

    fn wide(path: &Path) -> Vec<u16> {
        path.as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }
    let (handle, temporary) = file.into_parts();
    drop(handle);
    let source = wide(&temporary);
    let target = wide(path);
    let flags = MOVEFILE_WRITE_THROUGH
        | if path.exists() {
            MOVEFILE_REPLACE_EXISTING
        } else {
            0
        };
    let succeeded = unsafe { MoveFileExW(source.as_ptr(), target.as_ptr(), flags) };
    if succeeded == 0 {
        return Err(error.into());
    }
    Ok(())
}

pub(crate) fn write_json<T: Serialize>(path: &Path, value: &T, error: &'static str) -> Result<()> {
    let bytes = serde_json::to_vec(value).map_err(|_| error.to_owned())?;
    write_bytes_atomic(path, &bytes, 0o600, error)
}

pub(crate) fn write_bytes_atomic(
    path: &Path,
    bytes: &[u8],
    _mode: u32,
    error: &'static str,
) -> Result<()> {
    let parent = path.parent().ok_or(error)?;
    fs::create_dir_all(parent).map_err(|_| error.to_owned())?;
    let mut file = tempfile::Builder::new()
        .prefix(".risunest-tmp-")
        .tempfile_in(parent)
        .map_err(|_| error.to_owned())?;
    file.write_all(bytes).map_err(|_| error.to_owned())?;
    file.as_file().sync_all().map_err(|_| error.to_owned())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.as_file()
            .set_permissions(fs::Permissions::from_mode(_mode))
            .map_err(|_| error.to_owned())?;
        file.as_file().sync_all().map_err(|_| error.to_owned())?;
    }
    #[cfg(windows)]
    persist_json(file, path, error)?;
    #[cfg(not(windows))]
    file.persist(path).map_err(|_| error.to_owned())?;
    #[cfg(unix)]
    File::open(parent)
        .and_then(|directory| directory.sync_all())
        .map_err(|_| error.to_owned())?;
    Ok(())
}

pub fn load_settings(root: &Path) -> Result<UpdateSettings> {
    let path = directory(root).join("settings.json");
    if !path.exists() {
        return Ok(UpdateSettings::default());
    }
    let value: UpdateSettings = read_json(&path, "update-settings-invalid")?;
    if value.schema != SETTINGS_SCHEMA {
        return Err("update-settings-incompatible".into());
    }
    Ok(value)
}

pub fn save_policy(root: &Path, policy: UpdatePolicy) -> Result<UpdateSettings> {
    let value = UpdateSettings {
        policy,
        ..UpdateSettings::default()
    };
    write_json(
        &directory(root).join("settings.json"),
        &value,
        "update-settings-write-failed",
    )?;
    Ok(value)
}

pub fn set_policy(
    data: &DataDir,
    manager: &Path,
    server: &Path,
    policy: UpdatePolicy,
) -> Result<UpdateSettings> {
    let root = data.storage();
    let _lock = try_lock(root)?;
    set_policy_while_locked(data, manager, server, policy)
}

pub fn set_policy_while_locked(
    data: &DataDir,
    manager: &Path,
    server: &Path,
    policy: UpdatePolicy,
) -> Result<UpdateSettings> {
    let root = data.storage();
    if directory(root).join("transaction.json").exists() {
        return Err("update-recovery-required".into());
    }
    set_policy_locked(data, manager, server, policy)
}

pub fn installer_set_policy_while_locked(
    data: &DataDir,
    manager: &Path,
    server: &Path,
    policy: UpdatePolicy,
) -> Result<UpdateSettings> {
    let root = data.storage();
    validate_installer_configuration(root, server)?;
    set_policy_locked(data, manager, server, policy)
}

fn set_policy_locked(
    data: &DataDir,
    manager: &Path,
    server: &Path,
    policy: UpdatePolicy,
) -> Result<UpdateSettings> {
    let root = data.storage();
    let previous = load_settings(root)?;
    let previous_schedule =
        platform::update_schedule(data, manager, server, previous.policy, "status")?;
    let restore_schedule = || -> Result<()> {
        if previous_schedule.registered
            && previous_schedule.enabled
            && previous_schedule.action_matches
        {
            platform::update_schedule(data, manager, server, previous.policy, "install").map(|_| ())
        } else if !previous_schedule.registered {
            platform::update_schedule(data, manager, server, previous.policy, "remove").map(|_| ())
        } else {
            Err("update-policy-rollback-failed".into())
        }
    };
    if let Err(error) = platform::update_schedule(data, manager, server, policy, "install") {
        return if restore_schedule().is_ok() {
            Err(error)
        } else {
            Err("update-policy-rollback-failed".into())
        };
    }
    match save_policy(root, policy) {
        Ok(value) => Ok(value),
        Err(error) if restore_schedule().is_ok() => Err(error),
        Err(_) => Err("update-policy-rollback-failed".into()),
    }
}

pub fn install_schedule(data: &DataDir, manager: &Path, server: &Path) -> Result<()> {
    let root = data.storage();
    let _lock = try_lock(root)?;
    reconcile_schedule_while_locked(data, manager, server)
}

pub fn install_schedule_while_locked(data: &DataDir, manager: &Path, server: &Path) -> Result<()> {
    let root = data.storage();
    let policy = load_settings(root)?.policy;
    platform::update_schedule(data, manager, server, policy, "install").map(|_| ())
}

pub fn reconcile_schedule(data: &DataDir, manager: &Path, server: &Path) -> Result<()> {
    let root = data.storage();
    let _lock = try_lock(root)?;
    reconcile_schedule_while_locked(data, manager, server)
}

pub fn reconcile_schedule_while_locked(
    data: &DataDir,
    manager: &Path,
    server: &Path,
) -> Result<()> {
    let root = data.storage();
    if directory(root).join("transaction.json").exists() {
        return Err("update-recovery-required".into());
    }
    let policy = load_settings(root)?.policy;
    let status = platform::update_schedule(data, manager, server, policy, "status")?;
    let matches_policy = if policy == UpdatePolicy::Off {
        !status.registered
    } else {
        status.registered && status.enabled && status.action_matches
    };
    if matches_policy {
        Ok(())
    } else {
        platform::update_schedule(data, manager, server, policy, "install").map(|_| ())
    }
}

pub fn remove_schedule(data: &DataDir, manager: &Path, server: &Path) -> Result<()> {
    let root = data.storage();
    let _lock = try_lock(root)?;
    remove_schedule_while_locked(data, manager, server)
}

pub fn remove_schedule_while_locked(data: &DataDir, manager: &Path, server: &Path) -> Result<()> {
    let root = data.storage();
    let policy = load_settings(root)?.policy;
    platform::update_schedule(data, manager, server, policy, "remove").map(|_| ())
}

pub fn set_autostart(
    data: &DataDir,
    manager: &Path,
    server: &Path,
    enabled: bool,
) -> Result<platform::StartupStatus> {
    let root = data.storage();
    let _lock = try_lock(root)?;
    set_autostart_while_locked(data, manager, server, enabled)
}

pub fn set_autostart_while_locked(
    data: &DataDir,
    _manager: &Path,
    server: &Path,
    enabled: bool,
) -> Result<platform::StartupStatus> {
    let root = data.storage();
    if directory(root).join("transaction.json").exists() {
        return Err("update-recovery-required".into());
    }
    set_autostart_locked(data, server, enabled)
}

pub fn installer_set_autostart_while_locked(
    data: &DataDir,
    _manager: &Path,
    server: &Path,
    enabled: bool,
) -> Result<platform::StartupStatus> {
    let root = data.storage();
    validate_installer_configuration(root, server)?;
    set_autostart_locked(data, server, enabled)
}

fn set_autostart_locked(
    data: &DataDir,
    server: &Path,
    enabled: bool,
) -> Result<platform::StartupStatus> {
    let prior = platform::startup(data, server, "status")?;
    let restore_startup = || -> Result<()> {
        if prior.registered && prior.enabled && prior.action_matches {
            platform::startup(data, server, "install").map(|_| ())
        } else if !prior.registered {
            platform::startup(data, server, "remove").map(|_| ())
        } else {
            Err("autostart-rollback-failed".into())
        }
    };
    let startup_action = if enabled { "install" } else { "remove" };
    match platform::startup(data, server, startup_action) {
        Ok(status) => Ok(status),
        Err(error) => {
            let startup_restored = restore_startup().is_ok();
            if !startup_restored {
                Err("autostart-rollback-failed".into())
            } else {
                Err(error)
            }
        }
    }
}

fn validate_installer_configuration(root: &Path, server: &Path) -> Result<()> {
    let install = engine::install_path(server)?;
    match InstallTransaction::load(root, &install)? {
        None => Ok(()),
        Some(transaction)
            if transaction.kind == TransactionKind::Directory
                && matches!(
                    transaction.phase,
                    TransactionPhase::Installed | TransactionPhase::Restarting
                ) =>
        {
            Ok(())
        }
        Some(_) => Err("update-recovery-required".into()),
    }
}

fn installer_startup_snapshot(data: &DataDir, server: &Path) -> Result<bool> {
    let status = platform::startup(data, server, "status")?;
    if status.registered && status.enabled && status.action_matches {
        Ok(true)
    } else if !status.registered {
        Ok(false)
    } else {
        Err("installer-startup-state-unverifiable".into())
    }
}

fn restore_installer_startup(data: &DataDir, server: &Path, enabled: bool) -> Result<()> {
    let action = if enabled { "install" } else { "remove" };
    let attempted = platform::startup(data, server, action);
    let status = match attempted {
        Ok(status) => status,
        Err(_) => platform::startup(data, server, "status")?,
    };
    let restored = if enabled {
        status.registered && status.enabled && status.action_matches
    } else {
        !status.registered
    };
    if restored {
        Ok(())
    } else {
        Err("installer-startup-restore-failed".into())
    }
}

pub(super) async fn restore_installer_state(
    data: &DataDir,
    server: &Path,
    was_running: bool,
    startup_enabled: bool,
    version: &str,
) -> Result<()> {
    if !was_running {
        return restore_installer_startup(data, server, startup_enabled);
    }

    if let Err(error) = restore_installer_startup(data, server, true) {
        if !startup_enabled {
            let _ = restore_installer_startup(data, server, false);
        }
        return Err(error);
    }
    let health = engine::start_and_verify(data, server, version).await;
    let startup = if startup_enabled {
        Ok(())
    } else {
        restore_installer_startup(data, server, false)
    };
    if health.is_err() || startup.is_err() {
        Err("installer-state-restore-failed".into())
    } else {
        Ok(())
    }
}

pub fn installer_swap_while_locked(
    data: &DataDir,
    server: &Path,
    staged: &Path,
    was_running: bool,
) -> Result<()> {
    let root = data.storage();
    if !staged.is_absolute() {
        return Err("managed-install-path-invalid".into());
    }
    let install = engine::install_path(server)?;
    if InstallTransaction::load(root, &install)?.is_some() {
        return Err("update-recovery-required".into());
    }
    let source_version = managed_bundle_version(&install)?;
    let target_version = managed_bundle_version(staged)?;
    let prior_startup_enabled = installer_startup_snapshot(data, server)?;
    archive::sync_bundle_tree(staged)?;
    let backup = install
        .parent()
        .ok_or("managed-install-path-invalid")?
        .join(format!(
            ".risunest-sync-update-installer-backup-{}",
            std::process::id()
        ));
    let mut transaction = InstallTransaction::new(
        source_version,
        target_version,
        TransactionKind::Directory,
        install,
        staged.to_owned(),
        backup,
        Vec::new(),
        was_running,
    )?;
    transaction.set_prior_startup_enabled(prior_startup_enabled);
    transaction.save(root)?;
    transaction.apply(root)
}

pub fn installer_sync_stage_while_locked(staged: &Path) -> Result<()> {
    if !staged.is_absolute() {
        return Err("managed-install-path-invalid".into());
    }
    managed_bundle_version(staged)?;
    archive::sync_bundle_tree(staged)
}

pub fn installer_commit_swap_while_locked(root: &Path, server: &Path) -> Result<()> {
    let install = engine::install_path(server)?;
    let mut transaction =
        InstallTransaction::load(root, &install)?.ok_or("update-transaction-missing")?;
    if transaction.kind != TransactionKind::Directory
        || !matches!(
            transaction.phase,
            TransactionPhase::Installed | TransactionPhase::Restarting
        )
    {
        return Err("update-transaction-invalid".into());
    }
    transaction.complete(root)
}

pub async fn installer_rollback_swap_while_locked(
    data: &DataDir,
    server: &Path,
    fallback_was_running: bool,
) -> Result<()> {
    let root = data.storage();
    let install = engine::install_path(server)?;
    let Some(mut transaction) = InstallTransaction::load(root, &install)? else {
        if fallback_was_running {
            let version = managed_bundle_version(&install)?;
            engine::start_and_verify(data, server, &version).await?;
        }
        return Ok(());
    };
    if transaction.kind != TransactionKind::Directory {
        return Err("update-transaction-invalid".into());
    }
    let client = crate::client::Client::new(root.to_owned())?;
    crate::lifecycle::stop(root, &client).await?;
    transaction.rollback(root)?;
    if let Some(enabled) = transaction.prior_startup_enabled() {
        restore_installer_state(
            data,
            server,
            transaction.was_running,
            enabled,
            &transaction.source_version,
        )
        .await?;
    } else if transaction.was_running {
        engine::start_and_verify(data, server, &transaction.source_version).await?;
    }
    finish_rollback_recovery(root, &install)
}

pub async fn installer_start_and_verify_while_locked(data: &DataDir, server: &Path) -> Result<()> {
    let root = data.storage();
    let install = engine::install_path(server)?;
    let version = match InstallTransaction::load(root, &install)? {
        Some(mut transaction)
            if transaction.kind == TransactionKind::Directory
                && matches!(
                    transaction.phase,
                    TransactionPhase::Installed | TransactionPhase::Restarting
                ) =>
        {
            let version = transaction.target_version.clone();
            transaction.mark_restarting(root)?;
            version
        }
        Some(_) => return Err("update-recovery-required".into()),
        None => managed_bundle_version(&install)?,
    };
    engine::start_and_verify(data, server, &version).await
}

fn installer_guard_path(root: &Path, nonce: &str, suffix: &str) -> Result<PathBuf> {
    if !risunest_sync_server::identity::is_uuid_v4(nonce) {
        return Err("installer-guard-invalid".into());
    }
    Ok(directory(root).join(format!("installer-{nonce}.{suffix}")))
}

/// Removes the files of installer guards that ended. A guard holds the update
/// lock while its files are in use, and the preparing installer reads a
/// failure within its preparation time.
pub(super) fn discard_ended_guard_files(root: &Path) {
    let Ok(entries) = fs::read_dir(directory(root)) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let ended = name
            .to_str()
            .and_then(|name| name.strip_prefix("installer-"))
            .and_then(|name| name.rsplit_once('.'))
            .is_some_and(|(nonce, suffix)| {
                risunest_sync_server::identity::is_uuid_v4(nonce)
                    && ["ready", "error", "release", "cancel"].contains(&suffix)
            });
        if ended
            && entry.file_type().is_ok_and(|kind| kind.is_file())
            && entry
                .metadata()
                .and_then(|meta| meta.modified())
                .is_ok_and(|modified| {
                    modified
                        .elapsed()
                        .is_ok_and(|age| age >= INSTALLER_GUARD_PREPARE_TIMEOUT)
                })
        {
            let _ = fs::remove_file(entry.path());
        }
    }
}

fn installer_guard_failure<F>(
    ready: &Path,
    error_path: &Path,
    was_running: bool,
    error: &str,
    restart: F,
) -> String
where
    F: FnOnce() -> Result<()>,
{
    let _ = fs::remove_file(ready);
    let restart_failed = restart().is_err();
    let _ = write_json(
        error_path,
        &serde_json::json!({
            "error": error,
            "wasRunning": was_running,
            "restartFailed": restart_failed,
        }),
        "installer-guard-write-failed",
    );
    if restart_failed {
        "installer-guard-restart-failed".into()
    } else {
        error.into()
    }
}

async fn verified_installer_guard_failure(
    data: &DataDir,
    server: &Path,
    ready: &Path,
    error_path: &Path,
    was_running: bool,
    prior_startup_enabled: bool,
    error: &str,
) -> String {
    let restore =
        match engine::install_path(server).and_then(|install| managed_bundle_version(&install)) {
            Ok(version) => {
                restore_installer_state(data, server, was_running, prior_startup_enabled, &version)
                    .await
            }
            Err(error) => Err(error),
        };
    installer_guard_failure(ready, error_path, was_running, error, || {
        restore.map_err(|_| "installer-guard-restore-failed".to_owned())
    })
}

/// A cancelled guard keeps the update lock until it has restored the previous
/// state, so an installer or uninstaller retried right away waits for it.
fn wait_for_installer_lock(root: &Path, budget: Duration) -> Result<UpdateLock> {
    let deadline = std::time::Instant::now() + budget;
    loop {
        match try_lock(root) {
            Err(error)
                if error == "update-already-running" && std::time::Instant::now() < deadline =>
            {
                thread::sleep(INSTALLER_GUARD_POLL);
            }
            result => return result,
        }
    }
}

pub fn begin_installer_guard(data: &DataDir, server: &Path, owner: Option<u32>) -> Result<String> {
    let root = data.storage();
    let nonce = risunest_sync_server::management::discovery::request_id()
        .map_err(|_| "installer-guard-unavailable".to_owned())?;
    let ready = installer_guard_path(root, &nonce, "ready")?;
    let error = installer_guard_path(root, &nonce, "error")?;
    let release = installer_guard_path(root, &nonce, "release")?;
    let cancel = installer_guard_path(root, &nonce, "cancel")?;
    for path in [&ready, &error, &release, &cancel] {
        if path.exists() {
            return Err("installer-guard-unavailable".into());
        }
    }
    // Held until the guard holds the helper lock, so no update or manager
    // start replaces or removes the helper between its copy and its start.
    let mut lock = Some(wait_for_installer_lock(
        root,
        INSTALLER_GUARD_RELEASE_TIMEOUT,
    )?);
    let helper = engine::copy_helper(root)?;
    let mut command = Command::new(helper);
    command
        .args(["--data-dir"])
        .arg(data.entry())
        .args(["--server"])
        .arg(server)
        .args(["installer", "guard", &nonce]);
    #[cfg(windows)]
    if let Some(owner) = owner {
        let process = crate::platform::InstallerOwner::open(owner)?;
        command.args(["--owner", &format!("{owner}:{}", process.started()?)]);
    }
    #[cfg(not(windows))]
    let _ = owner;
    platform::spawn_installer_guard(data, &mut command)?;
    let deadline = std::time::Instant::now() + INSTALLER_GUARD_PREPARE_TIMEOUT;
    while std::time::Instant::now() < deadline {
        if lock.is_some() && matches!(helper_active(root), Ok(true)) {
            lock = None;
        }
        if ready.is_file() {
            return Ok(nonce);
        }
        if error.is_file() {
            return Err(take_installer_guard_error(&error));
        }
        thread::sleep(INSTALLER_GUARD_POLL);
    }
    let _ = write_json(
        &cancel,
        &serde_json::json!({"cancel":true}),
        "installer-guard-release-failed",
    );
    Err("installer-guard-timeout".into())
}

/// The failure a guard recorded while it prepared. The preparing installer is
/// its only reader, so the record goes once it is read.
fn take_installer_guard_error(path: &Path) -> String {
    let value = read_json::<serde_json::Value>(path, "installer-guard-prepare-failed");
    let _ = fs::remove_file(path);
    let Ok(value) = value else {
        return "installer-guard-prepare-failed".into();
    };
    let cause = value["error"]
        .as_str()
        .unwrap_or("installer-guard-prepare-failed");
    if value["restartFailed"].as_bool() == Some(true) {
        return format!("installer-guard-restart-failed: {cause}");
    }
    cause.to_owned()
}

pub async fn run_installer_guard(
    data: &DataDir,
    server: &Path,
    nonce: &str,
    owner: Option<(u32, u64)>,
) -> Result<()> {
    let root = data.storage();
    #[cfg(windows)]
    let owner = owner
        .map(|(pid, started)| {
            let process = crate::platform::InstallerOwner::open(pid)?;
            if process.started()? != started {
                return Err("installer-owner-unavailable".to_owned());
            }
            Ok(process)
        })
        .transpose()?;
    #[cfg(not(windows))]
    let _ = owner;
    let ready = installer_guard_path(root, nonce, "ready")?;
    let error_path = installer_guard_path(root, nonce, "error")?;
    let release = installer_guard_path(root, nonce, "release")?;
    let cancel = installer_guard_path(root, nonce, "cancel")?;
    let result = async {
        // The preparing installer holds the update lock until this guard
        // holds the helper lock, and then gives it up for this guard.
        let _helper_lock = try_helper_lock(root)?;
        let _lock = engine::acquire_helper_update_lock(root).await?;
        let mut was_running =
            crate::lifecycle::owner_active(root)? || crate::lifecycle::locator_exists(root)?;
        let mut prior_startup_enabled = installer_startup_snapshot(data, server)?;
        if cancel.is_file() {
            let _ = fs::remove_file(&cancel);
            return Err("installer-guard-cancelled".into());
        }
        let client = crate::client::Client::new(root.to_owned())?;
        let prepare_result = async {
            crate::lifecycle::stop(root, &client).await?;
            let install = engine::install_path(server)?;
            if let Some(RecoveryOutcome::RolledBack {
                was_running: recovered_was_running,
                source_version,
                prior_startup_enabled: recovered_startup_enabled,
                ..
            }) = recover_transaction(root, &install)?
            {
                was_running = recovered_was_running;
                if let Some(enabled) = recovered_startup_enabled {
                    prior_startup_enabled = enabled;
                    restore_installer_state(
                        data,
                        server,
                        recovered_was_running,
                        enabled,
                        &source_version,
                    )
                    .await?;
                } else if recovered_was_running {
                    engine::start_and_verify(data, server, &source_version).await?;
                }
                if recovered_was_running {
                    crate::lifecycle::stop(root, &client).await?;
                }
                finish_rollback_recovery(root, &install)?;
            }
            if cancel.is_file() {
                let _ = fs::remove_file(&cancel);
                return Err("installer-guard-cancelled".into());
            }
            let ready_state = serde_json::json!({"ready":true,"wasRunning":was_running});
            #[cfg(windows)]
            let ready_state = {
                let process = platform::InstallerOwner::open(std::process::id())?;
                let mut state = ready_state;
                state["processId"] = serde_json::json!(std::process::id());
                state["processStarted"] = serde_json::json!(process.started()?);
                state
            };
            write_json(&ready, &ready_state, "installer-guard-write-failed")
        }
        .await;
        if let Err(error) = prepare_result {
            return Err(verified_installer_guard_failure(
                data,
                server,
                &ready,
                &error_path,
                was_running,
                prior_startup_enabled,
                &error,
            )
            .await);
        }
        let deadline = tokio::time::Instant::now() + INSTALLER_GUARD_ABANDON_TIMEOUT;
        loop {
            if cancel.is_file() {
                let _ = fs::remove_file(&cancel);
                return Err(verified_installer_guard_failure(
                    data,
                    server,
                    &ready,
                    &error_path,
                    was_running,
                    prior_startup_enabled,
                    "installer-guard-cancelled",
                )
                .await);
            }
            if release.is_file() {
                fs::remove_file(&release)
                    .map_err(|_| "installer-guard-release-failed".to_owned())?;
                fs::remove_file(&ready).map_err(|_| "installer-guard-release-failed".to_owned())?;
                return Ok(());
            }
            #[cfg(windows)]
            let abandoned = match &owner {
                Some(owner) => !owner.is_alive()?,
                None => tokio::time::Instant::now() >= deadline,
            };
            #[cfg(not(windows))]
            let abandoned = tokio::time::Instant::now() >= deadline;
            if abandoned {
                break;
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
        Err(verified_installer_guard_failure(
            data,
            server,
            &ready,
            &error_path,
            was_running,
            prior_startup_enabled,
            "installer-guard-timeout",
        )
        .await)
    }
    .await;
    if let Err(error) = &result {
        if !ready.exists() && !error_path.exists() {
            let _ = write_json(
                &error_path,
                &serde_json::json!({"error":error}),
                "installer-guard-write-failed",
            );
        }
    }
    result
}

/// Asks the installer guard of `nonce` to restore the previous state and exit.
/// Only a directory where that guard is ready is written to, so a data
/// directory link that now leads elsewhere receives nothing; the guard still
/// restores the previous state when its installer exits.
pub fn cancel_installer_guard(root: &Path, nonce: &str) -> Result<()> {
    let cancel = installer_guard_path(root, nonce, "cancel")?;
    installer_guard_ready(root, nonce)?;
    write_json(
        &cancel,
        &serde_json::json!({"cancel":true}),
        "installer-guard-release-failed",
    )
}

/// Whether the installer guard of `nonce` holds the data directory `root`.
pub fn installer_guard_ready(root: &Path, nonce: &str) -> Result<()> {
    if !installer_guard_path(root, nonce, "ready")?.is_file() {
        return Err("installer-guard-not-active".into());
    }
    Ok(())
}

pub fn finish_installer_guard(root: &Path, nonce: &str) -> Result<()> {
    let ready = installer_guard_path(root, nonce, "ready")?;
    if !ready.is_file() {
        return Err("installer-guard-not-active".into());
    }
    #[cfg(windows)]
    let guard = {
        let state: serde_json::Value = read_json(&ready, "installer-guard-invalid")?;
        let pid = state["processId"]
            .as_u64()
            .and_then(|pid| u32::try_from(pid).ok())
            .ok_or("installer-guard-invalid")?;
        let process = platform::InstallerOwner::open(pid)?;
        if state["processStarted"].as_u64() != Some(process.started()?) {
            return Err("installer-guard-invalid".into());
        }
        process
    };
    let release = installer_guard_path(root, nonce, "release")?;
    write_json(
        &release,
        &serde_json::json!({"release":true}),
        "installer-guard-release-failed",
    )?;
    let deadline = std::time::Instant::now() + INSTALLER_GUARD_RELEASE_TIMEOUT;
    while std::time::Instant::now() < deadline {
        if !ready.exists() {
            // The scheduled guard still owns its executable while removing its task.
            #[cfg(windows)]
            if !guard.is_alive()? {
                return Ok(());
            }
            #[cfg(not(windows))]
            return Ok(());
        }
        thread::sleep(INSTALLER_GUARD_POLL);
    }
    Err("installer-guard-release-timeout".into())
}

pub fn load_status(root: &Path) -> Result<UpdateStatus> {
    let path = directory(root).join("status.json");
    if !path.exists() {
        return Ok(UpdateStatus::default());
    }
    let value: UpdateStatus = read_json(&path, "update-status-invalid")?;
    if value.schema != STATUS_SCHEMA {
        return Err("update-status-incompatible".into());
    }
    Ok(value)
}

pub fn save_status(root: &Path, status: &UpdateStatus) -> Result<()> {
    if status.schema != STATUS_SCHEMA {
        return Err("update-status-incompatible".into());
    }
    write_json(
        &directory(root).join("status.json"),
        status,
        "update-status-write-failed",
    )
}

pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

pub fn try_lock(root: &Path) -> Result<UpdateLock> {
    let lock = try_lock_for_helper(root)?;
    if helper_active(root)? {
        return Err("update-already-running".into());
    }
    Ok(lock)
}

pub(super) fn try_lock_for_helper(root: &Path) -> Result<UpdateLock> {
    let directory = directory(root);
    fs::create_dir_all(&directory).map_err(|_| "update-lock-unavailable".to_owned())?;
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(directory.join("instance.lock"))
        .map_err(|_| "update-lock-unavailable".to_owned())?;
    file.try_lock_exclusive()
        .map_err(|_| "update-already-running".to_owned())?;
    Ok(UpdateLock { _file: file })
}

pub(super) fn try_helper_lock(root: &Path) -> Result<HelperLock> {
    let directory = directory(root);
    fs::create_dir_all(&directory).map_err(|_| "update-lock-unavailable".to_owned())?;
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(directory.join("helper.lock"))
        .map_err(|_| "update-lock-unavailable".to_owned())?;
    file.try_lock_exclusive()
        .map_err(|_| "update-already-running".to_owned())?;
    Ok(HelperLock { _file: file })
}

pub(super) fn helper_active(root: &Path) -> Result<bool> {
    let directory = directory(root);
    fs::create_dir_all(&directory).map_err(|_| "update-lock-unavailable".to_owned())?;
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(directory.join("helper.lock"))
        .map_err(|_| "update-lock-unavailable".to_owned())?;
    match file.try_lock_exclusive() {
        Ok(()) => {
            let _ = file.unlock();
            Ok(false)
        }
        Err(_) => Ok(true),
    }
}

fn activity_path(root: &Path, process_id: u32) -> PathBuf {
    directory(root).join(format!("activity-{process_id}.lease"))
}

pub fn set_activity(root: &Path, process_id: u32, active: bool) -> Result<()> {
    let path = activity_path(root, process_id);
    if !active {
        if path.exists() {
            fs::remove_file(path).map_err(|_| "update-activity-write-failed".to_owned())?;
        }
        return Ok(());
    }
    write_json(
        &path,
        &serde_json::json!({"expiresAt":now() + 45}),
        "update-activity-write-failed",
    )
}

pub fn has_active_activity(root: &Path) -> Result<bool> {
    let path = directory(root);
    if !path.exists() {
        return Ok(false);
    }
    let current = now();
    for entry in fs::read_dir(path).map_err(|_| "update-activity-read-failed".to_owned())? {
        let entry = entry.map_err(|_| "update-activity-read-failed".to_owned())?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if !name.starts_with("activity-") || !name.ends_with(".lease") {
            continue;
        }
        let entry_path = entry.path();
        let file = OpenOptions::new().read(true).write(true).open(&entry_path);
        let Ok(mut file) = file else {
            return Ok(true);
        };
        if file.try_lock_exclusive().is_err() {
            return Ok(true);
        }
        let mut bytes = Vec::new();
        let expires = file
            .rewind()
            .and_then(|_| file.read_to_end(&mut bytes))
            .ok()
            .map(|_| bytes)
            .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
            .and_then(|value| value["expiresAt"].as_u64())
            .unwrap_or(0);
        let _ = FileExt::unlock(&file);
        if expires > current {
            return Ok(true);
        }
        let _ = fs::remove_file(entry_path);
    }
    Ok(false)
}

impl ActivityGuard {
    pub fn start(root: &Path) -> Result<Self> {
        let process_id = std::process::id();
        let path = activity_path(root, process_id);
        set_activity(root, process_id, true)?;
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .open(&path)
            .map_err(|_| "update-activity-write-failed".to_owned())?;
        file.try_lock_exclusive()
            .map_err(|_| "update-activity-write-failed".to_owned())?;
        Ok(Self { file, path })
    }
}

impl Drop for ActivityGuard {
    fn drop(&mut self) {
        let _ = FileExt::unlock(&self.file);
        let _ = fs::remove_file(&self.path);
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn failed_gui_relaunch_preserves_intent_for_a_journalless_retry() {
        let temp = tempfile::tempdir().unwrap();
        let server = temp.path().join("risunest-sync-server");
        let gui = server.with_file_name(if cfg!(windows) {
            "risunest-sync-gui.exe"
        } else {
            "risunest-sync-gui"
        });
        std::fs::write(&gui, b"synthetic").unwrap();
        let path = super::directory(temp.path()).join("relaunch.json");
        super::write_json(
            &path,
            &super::GuiRelaunch {
                gui: gui.clone(),
                tray: true,
            },
            "write-failed",
        )
        .unwrap();
        assert_eq!(
            super::relaunch_gui_with(
                &crate::data_dir::DataDir::plain(temp.path()),
                &server,
                |_, _, _| Err("synthetic-launch-failure".into())
            )
            .unwrap_err(),
            "synthetic-launch-failure"
        );
        assert!(path.exists());
        assert!(!super::directory(temp.path())
            .join("transaction.json")
            .exists());
        super::relaunch_gui_with(
            &crate::data_dir::DataDir::plain(temp.path()),
            &server,
            |root, target, tray| {
                assert_eq!(root.entry(), temp.path());
                assert_eq!(target, gui.as_path());
                assert!(tray);
                Ok(())
            },
        )
        .unwrap();
        assert!(!path.exists());
        super::relaunch_gui_with(
            &crate::data_dir::DataDir::plain(temp.path()),
            &server,
            |_, _, _| panic!("intent already consumed"),
        )
        .unwrap();
    }

    #[test]
    fn atomic_service_definition_replacement_keeps_complete_bytes_and_no_temporary_files() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("synthetic.service");
        super::write_bytes_atomic(&path, b"old complete", 0o644, "write-failed").unwrap();
        super::write_bytes_atomic(&path, b"new complete", 0o644, "write-failed").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"new complete");
        assert_eq!(std::fs::read_dir(temp.path()).unwrap().count(), 1);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o644
            );
        }
    }

    use super::*;

    #[test]
    fn automatic_is_the_default_without_creating_sync_data() {
        let root = tempfile::tempdir().unwrap();
        assert_eq!(
            load_settings(root.path()).unwrap().policy,
            UpdatePolicy::Automatic
        );
        assert!(!root.path().join("manager-update").exists());
    }

    #[test]
    fn policy_and_status_round_trip_in_manager_local_storage() {
        let root = tempfile::tempdir().unwrap();
        assert_eq!(
            save_policy(root.path(), UpdatePolicy::Notify)
                .unwrap()
                .policy,
            UpdatePolicy::Notify
        );
        assert_eq!(
            load_settings(root.path()).unwrap().policy,
            UpdatePolicy::Notify
        );
        let status = UpdateStatus {
            phase: UpdatePhase::Deferred,
            target_version: Some("2.0.0".into()),
            deferred_until: Some(42),
            reason: Some("server-busy".into()),
            ..UpdateStatus::default()
        };
        save_status(root.path(), &status).unwrap();
        assert_eq!(load_status(root.path()).unwrap(), status);
    }

    #[test]
    fn invalid_state_is_reported_instead_of_reset() {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir(root.path().join("manager-update")).unwrap();
        fs::write(root.path().join("manager-update/settings.json"), b"{}").unwrap();
        assert_eq!(
            load_settings(root.path()).unwrap_err(),
            "update-settings-invalid"
        );
    }

    #[test]
    fn only_one_updater_can_hold_an_instance_lock() {
        let root = tempfile::tempdir().unwrap();
        let _first = try_lock(root.path()).unwrap();
        assert_eq!(try_lock(root.path()).unwrap_err(), "update-already-running");
    }

    #[test]
    fn ready_helper_has_priority_when_the_parent_releases_the_update_lock() {
        let root = tempfile::tempdir().unwrap();
        let parent = try_lock(root.path()).unwrap();
        let helper = try_helper_lock(root.path()).unwrap();

        drop(parent);
        assert_eq!(try_lock(root.path()).unwrap_err(), "update-already-running");
        drop(try_lock_for_helper(root.path()).unwrap());

        drop(helper);
        drop(try_lock(root.path()).unwrap());
    }

    #[test]
    fn a_retried_installer_waits_for_the_previous_guard_to_end() {
        let root = tempfile::tempdir().unwrap();
        let helper = try_helper_lock(root.path()).unwrap();
        let lock = try_lock_for_helper(root.path()).unwrap();
        assert_eq!(
            wait_for_installer_lock(root.path(), Duration::ZERO)
                .err()
                .as_deref(),
            Some("update-already-running")
        );
        let previous = thread::spawn(move || {
            thread::sleep(Duration::from_millis(300));
            drop(lock);
            drop(helper);
        });
        let acquired = wait_for_installer_lock(root.path(), Duration::from_secs(10));
        previous.join().unwrap();
        assert!(acquired.is_ok());
    }

    #[test]
    fn installer_guard_accepts_only_a_canonical_uuid_nonce() {
        let root = tempfile::tempdir().unwrap();
        let nonce = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa".to_owned();
        assert!(installer_guard_path(root.path(), &nonce, "ready").is_ok());
        for invalid in [
            format!("{nonce}\r\n"),
            nonce.to_uppercase(),
            "a".repeat(64),
            nonce.replace("-4aaa-", "-7aaa-"),
            nonce.replace("-8aaa-", "-0aaa-"),
        ] {
            assert_eq!(
                installer_guard_path(root.path(), &invalid, "ready").unwrap_err(),
                "installer-guard-invalid"
            );
        }
    }

    #[test]
    #[cfg(windows)]
    fn installer_finish_waits_for_the_guard_process_after_ready_is_removed() {
        use std::{io::Write, process::Stdio, sync::mpsc};

        for (_temp, root) in guard_roots() {
            let nonce = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
            let ready = installer_guard_path(root.as_path(), nonce, "ready").unwrap();
            let release = installer_guard_path(root.as_path(), nonce, "release").unwrap();
            let mut child = platform::process("cmd.exe")
                .args(["/D", "/Q", "/C", "set /p RISUNEST_TEST_WAIT="])
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .unwrap();
            let guard = platform::InstallerOwner::open(child.id()).unwrap();
            let mut state = serde_json::json!({
                "ready": true,
                "wasRunning": false,
                "processId": child.id(),
                "processStarted": guard.started().unwrap() + 1,
            });
            write_json(&ready, &state, "test-write-failed").unwrap();
            assert_eq!(
                finish_installer_guard(root.as_path(), nonce).unwrap_err(),
                "installer-guard-invalid"
            );
            assert!(!release.exists());
            state["processStarted"] = serde_json::json!(guard.started().unwrap());
            write_json(&ready, &state, "test-write-failed").unwrap();
            let (sender, receiver) = mpsc::channel();
            let guard_root = root.clone();
            let finish = thread::spawn(move || {
                sender
                    .send(finish_installer_guard(&guard_root, nonce))
                    .unwrap();
            });
            let deadline = std::time::Instant::now() + Duration::from_secs(5);
            while !release.exists() && std::time::Instant::now() < deadline {
                thread::sleep(Duration::from_millis(10));
            }
            let released = release.exists();
            fs::remove_file(&ready).unwrap();
            let before_exit = receiver.recv_timeout(Duration::from_millis(200));
            child.stdin.take().unwrap().write_all(b"\r\n").unwrap();
            child.wait().unwrap();
            finish.join().unwrap();
            assert!(released);
            assert!(matches!(before_exit, Err(mpsc::RecvTimeoutError::Timeout)));
            assert_eq!(
                receiver.recv_timeout(Duration::from_secs(5)).unwrap(),
                Ok(())
            );
        }
    }

    #[test]
    fn installer_guard_failure_restores_running_intent_and_records_it() {
        let root = tempfile::tempdir().unwrap();
        let ready = root.path().join("ready");
        let error = root.path().join("error");
        fs::write(&ready, b"ready").unwrap();
        let mut restarted = false;
        let result =
            installer_guard_failure(&ready, &error, true, "installer-guard-write-failed", || {
                restarted = true;
                Ok(())
            });
        assert_eq!(result, "installer-guard-write-failed");
        assert!(restarted);
        assert!(!ready.exists());
        let recorded: serde_json::Value =
            serde_json::from_slice(&fs::read(&error).unwrap()).unwrap();
        assert_eq!(recorded["wasRunning"], true);
        assert_eq!(recorded["restartFailed"], false);

        fs::write(&ready, b"ready").unwrap();
        let result =
            installer_guard_failure(&ready, &error, true, "installer-guard-timeout", || {
                Err("server-start-failed".into())
            });
        assert_eq!(result, "installer-guard-restart-failed");
        let recorded: serde_json::Value =
            serde_json::from_slice(&fs::read(&error).unwrap()).unwrap();
        assert_eq!(recorded["restartFailed"], true);
        // The preparing installer reports the record and nothing reads it after.
        assert_eq!(
            take_installer_guard_error(&error),
            "installer-guard-restart-failed: installer-guard-timeout"
        );
        assert!(!error.exists());
    }

    #[tokio::test]
    async fn installer_guard_cancel_before_stop_does_not_publish_ready() {
        let root = tempfile::tempdir().unwrap();
        let nonce = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb".to_owned();
        let cancel = installer_guard_path(root.path(), &nonce, "cancel").unwrap();
        write_json(
            &cancel,
            &serde_json::json!({"cancel":true}),
            "test-write-failed",
        )
        .unwrap();
        // The preparing installer still holds the update lock as the guard
        // starts; the guard takes the helper lock and waits for it.
        let preparer = try_lock(root.path()).unwrap();
        let data = crate::data_dir::DataDir::plain(root.path());
        let server = root.path().join("server");
        let guard = run_installer_guard(&data, &server, &nonce, None);
        let release = async {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
            while !helper_active(root.path()).unwrap() && tokio::time::Instant::now() < deadline {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            drop(preparer);
        };
        let (result, ()) = tokio::join!(guard, release);
        assert_eq!(result.unwrap_err(), "installer-guard-cancelled");
        assert!(!cancel.exists());
        assert!(!installer_guard_path(root.path(), &nonce, "ready")
            .unwrap()
            .exists());
    }

    #[test]
    fn a_guard_is_cancelled_only_where_it_is_ready() {
        for (_temp, root) in guard_roots() {
            let nonce = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
            assert_eq!(
                cancel_installer_guard(root.as_path(), nonce).unwrap_err(),
                "installer-guard-not-active"
            );
            assert!(!directory(root.as_path()).exists());
            assert_eq!(
                cancel_installer_guard(root.as_path(), "not-a-nonce").unwrap_err(),
                "installer-guard-invalid"
            );
            // An update directory alone may belong to another installation.
            let cancel = installer_guard_path(root.as_path(), nonce, "cancel").unwrap();
            fs::create_dir(directory(root.as_path())).unwrap();
            assert_eq!(
                cancel_installer_guard(root.as_path(), nonce).unwrap_err(),
                "installer-guard-not-active"
            );
            assert!(!cancel.exists());
            let ready = installer_guard_path(root.as_path(), nonce, "ready").unwrap();
            fs::write(&ready, b"{}").unwrap();
            cancel_installer_guard(root.as_path(), nonce).unwrap();
            assert!(cancel.is_file());
            if _temp.path() != root {
                assert_eq!(crate::data_dir::tests::units(&root), 200);
            }
        }
    }

    /// A plain temporary data directory and the storage of a linked one whose
    /// target has the longest resolved path the Sync installer accepts.
    fn guard_roots() -> Vec<(tempfile::TempDir, PathBuf)> {
        let plain = tempfile::tempdir().unwrap();
        let plain_root = plain.path().to_owned();
        let linked = tempfile::tempdir().unwrap();
        let base = linked.path().canonicalize().unwrap();
        let target = crate::data_dir::tests::padded_directory(&base, 200);
        let entry = linked.path().join("data");
        crate::data_dir::tests::link(&target, &entry);
        let storage = crate::data_dir::locate(&entry)
            .unwrap()
            .into_usable()
            .unwrap()
            .storage()
            .to_owned();
        assert_eq!(storage, target);
        vec![(plain, plain_root), (linked, storage)]
    }

    #[test]
    fn installer_parent_wait_outlives_the_server_stop_budget() {
        assert!(INSTALLER_GUARD_PREPARE_TIMEOUT > Duration::from_secs(30));
        assert!(INSTALLER_GUARD_PREPARE_TIMEOUT >= Duration::from_secs(40));
    }

    #[test]
    fn installer_configuration_allows_only_its_applied_directory_transaction() {
        #[cfg(target_os = "macos")]
        if std::env::var_os("RISUNEST_MAC_INSTALLER_CONFIG_TEST_CHILD").is_none() {
            let app = tempfile::tempdir().unwrap();
            let executable = app.path().join("RisuNest Sync Tests.app/Contents/MacOS");
            fs::create_dir_all(&executable).unwrap();
            let executable = executable.join("risunest-sync-manager-tests");
            fs::copy(std::env::current_exe().unwrap(), &executable).unwrap();
            let status = std::process::Command::new(executable)
                .arg("update::tests::installer_configuration_allows_only_its_applied_directory_transaction")
                .args(["--exact", "--nocapture"])
                .env("RISUNEST_MAC_INSTALLER_CONFIG_TEST_CHILD", "1")
                .status()
                .unwrap();
            assert!(
                status.success(),
                "managed .app installer configuration child test failed"
            );
            return;
        }
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("data");
        #[cfg(target_os = "macos")]
        let install = std::env::current_exe()
            .unwrap()
            .ancestors()
            .find(|path| path.extension().is_some_and(|value| value == "app"))
            .unwrap()
            .to_owned();
        #[cfg(not(target_os = "macos"))]
        let install = temp.path().join("install");
        let staged = install
            .parent()
            .unwrap()
            .join(".risunest-sync-update-stage");
        let backup = install
            .parent()
            .unwrap()
            .join(".risunest-sync-update-backup");
        fs::create_dir_all(&install).unwrap();
        fs::create_dir_all(&staged).unwrap();
        #[cfg(target_os = "macos")]
        let server = install.join("Contents/MacOS/risunest-sync-server");
        #[cfg(not(target_os = "macos"))]
        let server = install.join(if cfg!(windows) {
            "risunest-sync-server.exe"
        } else {
            "risunest-sync-server"
        });
        let mut transaction = InstallTransaction::new(
            "1.0.0".into(),
            "2.0.0".into(),
            TransactionKind::Directory,
            install,
            staged,
            backup,
            Vec::new(),
            true,
        )
        .unwrap();
        transaction.save(&root).unwrap();
        assert_eq!(
            validate_installer_configuration(&root, &server).unwrap_err(),
            "update-recovery-required"
        );
        #[cfg(unix)]
        transaction.apply(&root).unwrap();
        #[cfg(windows)]
        {
            transaction.phase = TransactionPhase::Installed;
            transaction.save(&root).unwrap();
        }
        validate_installer_configuration(&root, &server).unwrap();
    }

    #[test]
    fn activity_leases_block_only_while_live() {
        let root = tempfile::tempdir().unwrap();
        set_activity(root.path(), 123, true).unwrap();
        assert!(has_active_activity(root.path()).unwrap());
        set_activity(root.path(), 123, false).unwrap();
        assert!(!has_active_activity(root.path()).unwrap());
        fs::create_dir_all(root.path().join("manager-update")).unwrap();
        fs::write(
            root.path().join("manager-update/activity-456.lease"),
            br#"{"expiresAt":0}"#,
        )
        .unwrap();
        assert!(!has_active_activity(root.path()).unwrap());
        assert!(!root
            .path()
            .join("manager-update/activity-456.lease")
            .exists());
    }

    #[test]
    fn activity_guard_uses_a_process_lifetime_file_lock() {
        let root = tempfile::tempdir().unwrap();
        let guard = ActivityGuard::start(root.path()).unwrap();
        assert!(has_active_activity(root.path()).unwrap());
        drop(guard);
        assert!(!has_active_activity(root.path()).unwrap());
    }

    #[cfg(windows)]
    #[test]
    fn failed_atomic_replace_preserves_the_previous_settings_file() {
        use std::os::windows::fs::OpenOptionsExt;

        let root = tempfile::tempdir().unwrap();
        save_policy(root.path(), UpdatePolicy::Off).unwrap();
        let path = root.path().join("manager-update/settings.json");
        let locked = OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&path)
            .unwrap();
        assert_eq!(
            save_policy(root.path(), UpdatePolicy::Automatic).unwrap_err(),
            "update-settings-write-failed"
        );
        drop(locked);
        assert_eq!(
            load_settings(root.path()).unwrap().policy,
            UpdatePolicy::Off
        );
    }
}
