use std::collections::HashMap;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::time::Duration;

use risunest_release_update::{
    compare_versions, MetadataLoader, PackageFormat, Product, Repository, VerifiedProduct,
};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

#[cfg(desktop)]
use tauri_plugin_updater::{Update, UpdaterExt};

use super::platform::{current_selection, InstallStrategy};
use super::transport::GithubTransport;
use crate::native_log::logged;

include!(concat!(env!("OUT_DIR"), "/update_public_key.rs"));

pub(crate) struct AppUpdateState {
    loader: Option<MetadataLoader<GithubTransport>>,
    disabled_reason: Option<&'static str>,
    handles: Mutex<HashMap<String, UpdateHandle>>,
    active: Arc<AtomicBool>,
}

impl AppUpdateState {
    pub(crate) fn initialize(agent_build: bool) -> Self {
        let (loader, disabled_reason) = if agent_build {
            (None, Some("agent-build"))
        } else if PUBLIC_KEY.trim().is_empty() {
            (None, Some("not-configured"))
        } else {
            match GithubTransport::new().and_then(|transport| {
                MetadataLoader::new(Repository::risunest(), PUBLIC_KEY, transport)
                    .map_err(|error| error.to_string())
            }) {
                Ok(loader) => (Some(loader), None),
                Err(_) => (None, Some("invalid-configuration")),
            }
        };
        Self {
            loader,
            disabled_reason,
            handles: Mutex::new(HashMap::new()),
            active: Arc::new(AtomicBool::new(false)),
        }
    }
}

#[cfg(desktop)]
impl AppUpdateState {
    /// Lists, before an update of this run can start, what earlier updates of this app left:
    /// the installer folder in the temporary directory on Windows, the staged and preserved
    /// bundles beside the app on macOS and the replacement beside an AppImage. A build that
    /// does not update lists nothing.
    pub(crate) fn leftovers(&self, app: &AppHandle) -> Vec<crate::trust_boundary::OwnedEntry> {
        if self.disabled_reason.is_some() {
            return Vec::new();
        }
        let listed = platform_leftovers(app);
        listed.unwrap_or_else(|error| {
            crate::nlog!("warn", "Update leftovers were not listed: {error}");
            Vec::new()
        })
    }
}

#[cfg(windows)]
fn platform_leftovers(app: &AppHandle) -> std::io::Result<Vec<crate::trust_boundary::OwnedEntry>> {
    windows_installer_folders(&std::env::temp_dir(), &app.package_info().name)
}

#[cfg(target_os = "macos")]
fn platform_leftovers(_app: &AppHandle) -> std::io::Result<Vec<crate::trust_boundary::OwnedEntry>> {
    let executable = std::env::current_exe()?;
    let bundle = tauri_plugin_updater::extract_path_from_executable(&executable).map_err(std::io::Error::other)?;
    match (bundle.parent(), executable.file_name().and_then(|name| name.to_str())) {
        (Some(parent), Some(name)) => macos_bundle_copies(parent, name),
        _ => Ok(Vec::new()),
    }
}

#[cfg(target_os = "linux")]
fn platform_leftovers(_app: &AppHandle) -> std::io::Result<Vec<crate::trust_boundary::OwnedEntry>> {
    let Some(image) = std::env::var_os("APPIMAGE").map(std::path::PathBuf::from) else {
        return Ok(Vec::new());
    };
    match image.parent() {
        Some(parent) => crate::trust_boundary::list_owned_entries(parent, parent, is_appimage_replacement),
        None => Ok(Vec::new()),
    }
}

#[cfg(desktop)]
/// `<app>-<version>-updater-XXXXXX`, the folder the Windows updater writes its installer to.
fn is_installer_folder(name: &str) -> bool {
    name.rsplit_once("-updater-").is_some_and(|(head, random)| {
        crate::trust_boundary::is_tempfile_name(random, "")
            && head.split_once('-').is_some_and(|(app, version)| !app.is_empty() && !version.is_empty())
    })
}

#[cfg(desktop)]
/// The installer folders this app's updates left in `temporary`. One whose installer still
/// runs, and so holds the installer open, is kept.
#[cfg_attr(not(windows), allow(dead_code))]
fn windows_installer_folders(temporary: &std::path::Path, app_name: &str) -> std::io::Result<Vec<crate::trust_boundary::OwnedEntry>> {
    let prefix = format!("{app_name}-");
    let mut listed = crate::trust_boundary::list_owned_entries(temporary, temporary, is_installer_folder)?;
    listed.retain(|entry| entry.name().strip_prefix(&prefix).is_some_and(|rest| !rest.starts_with("-")) && {
        std::fs::read_dir(entry.path()).is_ok_and(|files| files.flatten().all(|file| {
            let path = file.path();
            !path.extension().is_some_and(|extension| extension.eq_ignore_ascii_case("exe") || extension.eq_ignore_ascii_case("msi")) || unused(&path)
        }))
    });
    Ok(listed)
}

#[cfg(windows)]
fn unused(path: &std::path::Path) -> bool {
    use std::os::windows::fs::OpenOptionsExt;
    std::fs::OpenOptions::new().read(true).share_mode(0).open(path).is_ok()
}

#[cfg(all(desktop, not(windows)))]
fn unused(_path: &std::path::Path) -> bool {
    true
}

#[cfg(desktop)]
fn is_bundle_copy(name: &str) -> bool {
    crate::trust_boundary::is_tempfile_name(name, ".tauri_updated_app")
        || crate::trust_boundary::is_tempfile_name(name, ".tauri_current_app")
}

#[cfg(desktop)]
/// The staged and preserved bundles a macOS update left beside the app. Only one that holds
/// this app's executable is this app's.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn macos_bundle_copies(parent: &std::path::Path, executable: &str) -> std::io::Result<Vec<crate::trust_boundary::OwnedEntry>> {
    let mut listed = crate::trust_boundary::list_owned_entries(parent, parent, is_bundle_copy)?;
    listed.retain(|entry| {
        let bundle = if entry.name().starts_with(".tauri_current_app") { entry.path().join("current_app") } else { entry.path() };
        bundle.join("Contents").join("MacOS").join(executable).is_file()
    });
    Ok(listed)
}

#[cfg(desktop)]
/// `.risunest-update-XXXXXX.AppImage`, the replacement an AppImage update writes beside it.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn is_appimage_replacement(name: &str) -> bool {
    name.strip_suffix(".AppImage").is_some_and(|name| crate::trust_boundary::is_tempfile_name(name, ".risunest-update-"))
}

#[derive(Clone)]
struct UpdateHandle {
    product: VerifiedProduct,
    download: risunest_release_update::Download,
    strategy: InstallStrategy,
    cancelled: Arc<AtomicBool>,
    started: Arc<AtomicBool>,
    #[cfg(desktop)]
    native_update: Option<Update>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateEnvironment {
    current_version: String,
    install_strategy: InstallStrategy,
    configured: bool,
    disabled_reason: Option<&'static str>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateCheckResult {
    status: &'static str,
    current_version: String,
    disabled_reason: Option<&'static str>,
    update: Option<AvailableUpdate>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AvailableUpdate {
    handle_id: String,
    version: String,
    pub_date: String,
    notes: String,
    localized_notes: std::collections::BTreeMap<String, String>,
    release_page: String,
    install_strategy: InstallStrategy,
    download_url: String,
    download_size: u64,
    format: Option<PackageFormat>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateProgress {
    handle_id: String,
    downloaded: u64,
    total: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StagedDeb {
    path: String,
    install_command: String,
}

#[tauri::command]
pub(crate) fn app_update_environment(
    app: AppHandle,
    state: tauri::State<'_, AppUpdateState>,
) -> UpdateEnvironment {
    UpdateEnvironment {
        current_version: app.package_info().version.to_string(),
        install_strategy: current_selection().strategy,
        configured: state.loader.is_some(),
        disabled_reason: state.disabled_reason,
    }
}

#[tauri::command]
pub(crate) async fn app_update_check(
    app: AppHandle,
    state: tauri::State<'_, AppUpdateState>,
) -> Result<UpdateCheckResult, String> {
    logged("app_update_check", Box::pin(async move {
        tokio::time::timeout(Duration::from_secs(30), run_app_update_check(app, state))
            .await
            .map_err(|_| "update check timed out".to_owned())?
    }).await)
}

async fn run_app_update_check(
    app: AppHandle,
    state: tauri::State<'_, AppUpdateState>,
) -> Result<UpdateCheckResult, String> {
    let _active = ActiveOperation::enter(&state)?;
    let current_version = app.package_info().version.to_string();
    let Some(loader) = state.loader.as_ref() else {
        return Ok(UpdateCheckResult {
            status: "disabled",
            current_version,
            disabled_reason: state.disabled_reason,
            update: None,
        });
    };
    let product = loader
        .load_latest(Product::App)
        .await
        .map_err(|error| error.to_string())?;
    if compare_versions(&product.release.version, &current_version)
        .map_err(|error| error.to_string())?
        != std::cmp::Ordering::Greater
    {
        return Ok(UpdateCheckResult {
            status: "current",
            current_version,
            disabled_reason: None,
            update: None,
        });
    }

    let selection = current_selection();
    let Some(request) = selection.request else {
        return Ok(UpdateCheckResult {
            status: "available",
            current_version,
            disabled_reason: None,
            update: Some(AvailableUpdate {
                handle_id: String::new(),
                version: product.release.version.clone(),
                pub_date: product.release.pub_date.clone(),
                notes: product.release.notes.clone(),
                localized_notes: product.release.localized_notes.clone(),
                release_page: product.release.release_page.clone(),
                install_strategy: InstallStrategy::Disabled,
                download_url: product.release.release_page.clone(),
                download_size: 0,
                format: None,
            }),
        });
    };
    let download = product
        .select_download(&request)
        .map_err(|error| error.to_string())?
        .clone();

    #[cfg(desktop)]
    let native_update = if matches!(
        selection.strategy,
        InstallStrategy::SelfInstall | InstallStrategy::StageDeb
    ) {
        let target = selection
            .target
            .as_deref()
            .ok_or("update target is missing")?;
        let entry = product
            .catalog
            .product(Product::App)
            .map_err(|error| error.to_string())?;
        let endpoint = url::Url::parse(&entry.manifest_url).map_err(|error| error.to_string())?;
        let updater = app
            .updater_builder()
            .pubkey(PUBLIC_KEY)
            .target(target)
            .endpoints(vec![endpoint])
            .map_err(|error| error.to_string())?
            .timeout(Duration::from_secs(10))
            .build()
            .map_err(|error| error.to_string())?;
        let checked = updater
            .check()
            .await
            .map_err(|error| error.to_string())?
            .ok_or("verified update was not returned by the native updater")?;
        verify_native_update(&product, &download, target, &checked)?;
        Some(checked)
    } else {
        None
    };

    let handle_id = uuid::Uuid::new_v4().to_string();
    let available = AvailableUpdate {
        handle_id: handle_id.clone(),
        version: product.release.version.clone(),
        pub_date: product.release.pub_date.clone(),
        notes: product.release.notes.clone(),
        localized_notes: product.release.localized_notes.clone(),
        release_page: product.release.release_page.clone(),
        install_strategy: selection.strategy,
        download_url: download.url.clone(),
        download_size: download.size,
        format: Some(download.format),
    };
    let handle = UpdateHandle {
        product,
        download,
        strategy: selection.strategy,
        cancelled: Arc::new(AtomicBool::new(false)),
        started: Arc::new(AtomicBool::new(false)),
        #[cfg(desktop)]
        native_update,
    };
    let mut handles = state.handles.lock().map_err(|error| error.to_string())?;
    handles.clear();
    handles.insert(handle_id, handle);
    Ok(UpdateCheckResult {
        status: "available",
        current_version,
        disabled_reason: None,
        update: Some(available),
    })
}

#[cfg(desktop)]
fn verify_native_update(
    product: &VerifiedProduct,
    download: &risunest_release_update::Download,
    target: &str,
    update: &Update,
) -> Result<(), String> {
    let platform = product
        .release
        .platform(target)
        .map_err(|error| error.to_string())?;
    let expected_json =
        serde_json::to_value(&product.release).map_err(|error| error.to_string())?;
    if update.version != product.release.version
        || update.target != target
        || update.download_url.as_str() != download.url
        || platform.url != download.url
        || update.signature != platform.signature
        || update.raw_json != expected_json
    {
        return Err("native updater metadata differs from the verified snapshot".to_owned());
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn app_update_cancel(
    state: tauri::State<'_, AppUpdateState>,
    handle_id: String,
) -> Result<(), String> {
    logged("app_update_cancel", (|| {
        let handles = state.handles.lock().map_err(|error| error.to_string())?;
        let handle = handles
            .get(&handle_id)
            .ok_or("verified update handle is unavailable")?;
        handle.cancelled.store(true, Ordering::Release);
        Ok(())
    })())
}

#[tauri::command]
pub(crate) async fn app_update_install(
    app: AppHandle,
    state: tauri::State<'_, AppUpdateState>,
    handle_id: String,
) -> Result<(), String> {
    logged("app_update_install", Box::pin(async move {
        #[cfg(not(desktop))]
        {
            let _ = (app, state, handle_id);
            return Err("self-install is unavailable on this platform".to_owned());
        }
        #[cfg(desktop)]
        {
            let _active = ActiveOperation::enter(&state)?;
            let handle = clone_handle(&state, &handle_id)?;
            let _started = HandleOperation::enter(&handle)?;
            if handle.strategy != InstallStrategy::SelfInstall {
                return Err("verified update handle is not self-installable".to_owned());
            }
            let update = handle
                .native_update
                .as_ref()
                .ok_or("native update handle is missing")?;
            let bytes = download_native(&app, &handle_id, &handle, update).await?;
            if handle.cancelled.load(Ordering::Acquire) {
                return Err("cancelled".to_owned());
            }
            let _ = app.emit("app-update://applying", &handle_id);
            update.install(&bytes).map_err(|error| error.to_string())
        }
    }).await)
}

#[tauri::command]
pub(crate) async fn app_update_stage_deb(
    app: AppHandle,
    state: tauri::State<'_, AppUpdateState>,
    handle_id: String,
) -> Result<StagedDeb, String> {
    logged("app_update_stage_deb", Box::pin(async move {
        #[cfg(not(desktop))]
        {
            let _ = (app, state, handle_id);
            return Err("DEB staging is unavailable on this platform".to_owned());
        }
        #[cfg(desktop)]
        {
            let _active = ActiveOperation::enter(&state)?;
            let handle = clone_handle(&state, &handle_id)?;
            let _started = HandleOperation::enter(&handle)?;
            if handle.strategy != InstallStrategy::StageDeb {
                return Err("verified update handle is not a DEB package".to_owned());
            }
            let update = handle
                .native_update
                .as_ref()
                .ok_or("native update handle is missing")?;
            let bytes = download_native(&app, &handle_id, &handle, update).await?;
            if handle.cancelled.load(Ordering::Acquire) {
                return Err("cancelled".to_owned());
            }
            let directory = app
                .path()
                .download_dir()
                .map_err(|error| error.to_string())?;
            let file_name = url::Url::parse(&handle.download.url)
                .ok()
                .and_then(|url| url.path_segments()?.next_back().map(str::to_owned))
                .filter(|name| !name.is_empty() && !name.contains('/') && !name.contains('\\'))
                .ok_or("signed DEB filename is invalid")?;
            stage_verified_deb(&directory, &file_name, &bytes)
        }
    }).await)
}

#[cfg(desktop)]
fn stage_verified_deb(directory: &std::path::Path, file_name: &str, bytes: &[u8]) -> Result<StagedDeb, String> {
    let (mut temporary, recorded) = reserve_staged_deb(directory, file_name)?;
    let written = std::io::Write::write_all(&mut temporary, bytes).and_then(|()| temporary.as_file().sync_all());
    if let Err(error) = written {
        // The partial package goes first, so its record goes with it.
        drop(temporary);
        drop(recorded);
        return Err(error.to_string());
    }
    let (_file, destination) = match temporary.keep() {
        Ok(kept) => kept,
        Err(error) => {
            let message = error.error.to_string();
            drop(error);
            drop(recorded);
            return Err(message);
        }
    };
    // The package is complete and the user's to install, so a later start keeps it.
    if let Some(recorded) = recorded {
        recorded.discard();
    }
    let path = destination.to_string_lossy().into_owned();
    let quoted = format!("'{}'", path.replace('\'', "'\\''"));
    Ok(StagedDeb {
        path,
        install_command: format!("sudo apt install {quoted}"),
    })
}

/// Creates the package file in `directory`, its path recorded first so a start after a killed
/// staging deletes the partial package.
#[cfg(desktop)]
fn reserve_staged_deb(
    directory: &std::path::Path,
    file_name: &str,
) -> Result<(tempfile::NamedTempFile, Option<crate::persistent_store::export::destination::RecordedTemporary>), String> {
    let stem = file_name.strip_suffix(".deb")
        .filter(|name| !name.is_empty() && !name.contains('/') && !name.contains('\\'))
        .ok_or("signed DEB filename is invalid")?;
    if !directory.is_absolute() {
        return Err("Downloads directory must be absolute".to_owned());
    }
    std::fs::create_dir_all(directory).map_err(|error| error.to_string())?;
    let mut recorded = None;
    let temporary = tempfile::Builder::new()
        .prefix(&format!("{stem}-"))
        .suffix(".deb")
        .make_in(directory, |path| {
            let record = crate::persistent_store::export::destination::RecordedTemporary::staged_package(path.to_owned())?;
            match std::fs::OpenOptions::new().read(true).write(true).create_new(true).open(path) {
                Ok(file) => {
                    recorded = Some(record);
                    Ok(file)
                }
                Err(error) => {
                    record.discard();
                    Err(error)
                }
            }
        })
        .map_err(|error| error.to_string())?;
    Ok((temporary, recorded))
}

#[cfg(desktop)]
fn clone_handle(state: &AppUpdateState, handle_id: &str) -> Result<UpdateHandle, String> {
    let handles = state.handles.lock().map_err(|error| error.to_string())?;
    handles
        .get(handle_id)
        .cloned()
        .ok_or_else(|| "verified update handle is unavailable".to_owned())
}

#[cfg(desktop)]
async fn download_native(
    app: &AppHandle,
    handle_id: &str,
    handle: &UpdateHandle,
    update: &Update,
) -> Result<Vec<u8>, String> {
    if handle.cancelled.swap(false, Ordering::AcqRel) {
        return Err("cancelled".to_owned());
    }
    let mut downloaded = 0_u64;
    let app_handle = app.clone();
    let id = handle_id.to_owned();
    let download = update.download(
        move |length, total| {
            downloaded = downloaded.saturating_add(length as u64);
            let _ = app_handle.emit(
                "app-update://progress",
                UpdateProgress {
                    handle_id: id.clone(),
                    downloaded,
                    total,
                },
            );
        },
        || {},
    );
    let bytes = run_cancelable(
        async { download.await.map_err(|error| error.to_string()) },
        &handle.cancelled,
    )
    .await?;
    handle
        .product
        .verify_download_bytes(&handle.download, &bytes)
        .map_err(|error| error.to_string())?;
    Ok(bytes)
}

#[cfg(desktop)]
async fn run_cancelable<T>(
    future: impl std::future::Future<Output = Result<T, String>>,
    cancelled: &AtomicBool,
) -> Result<T, String> {
    tokio::pin!(future);
    loop {
        tokio::select! {
            result = &mut future => return result,
            _ = tokio::time::sleep(Duration::from_millis(50)) => {
                if cancelled.load(Ordering::Acquire) {
                    return Err("cancelled".to_owned());
                }
            }
        }
    }
}

struct ActiveOperation(Arc<AtomicBool>);

impl ActiveOperation {
    fn enter(state: &AppUpdateState) -> Result<Self, String> {
        state
            .active
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map_err(|_| "another update operation is already running".to_owned())?;
        Ok(Self(state.active.clone()))
    }
}

impl Drop for ActiveOperation {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

struct HandleOperation {
    started: Arc<AtomicBool>,
    cancelled: Arc<AtomicBool>,
}

impl HandleOperation {
    fn enter(handle: &UpdateHandle) -> Result<Self, String> {
        Self::enter_flags(&handle.started, &handle.cancelled)
    }

    fn enter_flags(started: &Arc<AtomicBool>, cancelled: &Arc<AtomicBool>) -> Result<Self, String> {
        started
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map_err(|_| "this update handle is already running".to_owned())?;
        Ok(Self { started: started.clone(), cancelled: cancelled.clone() })
    }
}

impl Drop for HandleOperation {
    fn drop(&mut self) {
        self.cancelled.store(false, Ordering::Release);
        self.started.store(false, Ordering::Release);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(desktop)]
    #[test]
    fn a_start_lists_only_what_updates_of_this_app_left() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        let folder = |name: &str, installer: &str| {
            std::fs::create_dir(root.join(name)).unwrap();
            std::fs::write(root.join(name).join(installer), b"synthetic").unwrap();
            root.join(name).join(installer)
        };
        folder("RisuNest-1.2.3-updater-Ab12Cd", "RisuNest-1.2.3-installer.exe");
        let running = folder("RisuNest-1.2.4-updater-Ef34Gh", "RisuNest-1.2.4-installer.MSI");
        folder("Other-1.2.3-updater-Ab12Cd", "Other-1.2.3-installer.exe");
        folder("RisuNest-1.2.3-updater-Ab12Cd7", "RisuNest-1.2.3-installer.exe");
        let held = std::fs::File::open(&running).unwrap();
        let names = |listed: Vec<crate::trust_boundary::OwnedEntry>| {
            let mut names = listed.iter().map(|entry| entry.name().to_owned()).collect::<Vec<_>>();
            names.sort();
            names
        };
        let expected: &[&str] = if cfg!(windows) { &["RisuNest-1.2.3-updater-Ab12Cd"] } else { &["RisuNest-1.2.3-updater-Ab12Cd", "RisuNest-1.2.4-updater-Ef34Gh"] };
        assert_eq!(names(windows_installer_folders(root, "RisuNest").unwrap()), expected);
        drop(held);

        for (name, inside) in [
            (".tauri_updated_appAb12Cd", "Contents/MacOS/risunest"),
            (".tauri_current_appEf34Gh", "current_app/Contents/MacOS/risunest"),
            (".tauri_updated_appIj56Kl", "Contents/MacOS/other"),
            (".tauri_current_appMn78Op", "Contents/MacOS/risunest"),
        ] {
            let path = root.join(name).join(inside);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, b"synthetic").unwrap();
        }
        assert_eq!(names(macos_bundle_copies(root, "risunest").unwrap()), [".tauri_current_appEf34Gh", ".tauri_updated_appAb12Cd"]);

        assert!(is_appimage_replacement(".risunest-update-Ab12Cd.AppImage"));
        assert!(!is_appimage_replacement(".risunest-update-Ab12Cd7.AppImage") && !is_appimage_replacement("RisuNest.AppImage"));
    }

    #[test]
    fn update_commands_log_their_own_failures() {
        let app = tauri::test::mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        app.manage(AppUpdateState::initialize(true));
        let cancelled = app_update_cancel(app.state(), "missing-handle".into());
        assert_eq!(cancelled.unwrap_err(), "verified update handle is unavailable");
        let entry = crate::native_log::global_state()
            .tail(None)
            .into_iter()
            .rev()
            .find(|entry| entry.message.starts_with("app_update_cancel failed: code=error cause=verified update handle is unavailable at="))
            .expect("the command logs its failure");
        assert_eq!((entry.level.as_str(), entry.target.as_str()), ("error", "native-command"));
        assert!(entry.message.contains("commands.rs:"), "{}", entry.message);
    }

    #[cfg(desktop)]
    #[test]
    fn deb_staging_creates_downloads_and_keeps_unique_verified_packages() {
        let root = tempfile::tempdir().unwrap();
        let directory = root.path().join("User's Downloads");
        let first = stage_verified_deb(&directory, "RisuNest_2.0.0.deb", b"first verified package").unwrap();
        let unrelated = directory.join("RisuNest_2.0.0.deb");
        std::fs::write(&unrelated, b"user file").unwrap();
        let second = stage_verified_deb(&directory, "RisuNest_2.0.0.deb", b"second verified package").unwrap();
        assert_ne!(first.path, second.path);
        assert!(first.path.ends_with(".deb"));
        assert!(second.path.ends_with(".deb"));
        assert_eq!(std::fs::read(&first.path).unwrap(), b"first verified package");
        assert_eq!(std::fs::read(&second.path).unwrap(), b"second verified package");
        assert_eq!(std::fs::read(unrelated).unwrap(), b"user file");
        assert!(first.install_command.contains("User'\\''s Downloads"));
    }

    #[cfg(desktop)]
    #[test]
    fn a_start_deletes_a_deb_package_only_when_its_staging_was_killed() {
        use crate::persistent_store::export::destination;
        let root = tempfile::tempdir().unwrap();
        let records = root.path().join("records");
        destination::record_temporaries_for_test(records.clone());
        let directory = root.path().join("Downloads");
        let staged = stage_verified_deb(&directory, "RisuNest_2.0.0.deb", b"verified package").unwrap();
        // A killed staging leaves its partial package and the record that names it.
        let (mut partial, recorded) = reserve_staged_deb(&directory, "RisuNest_2.0.0.deb").unwrap();
        std::io::Write::write_all(&mut partial, b"partial").unwrap();
        let (_file, partial) = partial.keep().unwrap();
        std::mem::forget(recorded);
        let unrecorded = directory.join("RisuNest_2.0.0-Ab12Cd.deb");
        std::fs::write(&unrecorded, b"user file").unwrap();
        destination::remove_recorded_temporaries_for_test(&records);
        assert!(!partial.exists());
        assert_eq!(std::fs::read(&staged.path).unwrap(), b"verified package");
        assert_eq!(std::fs::read(&unrecorded).unwrap(), b"user file");
        assert_eq!(std::fs::read_dir(&records).unwrap().count(), 0);
    }

    #[cfg(desktop)]
    #[test]
    fn deb_staging_rejects_invalid_paths_without_creating_files() {
        let root = tempfile::tempdir().unwrap();
        for name in ["", "../package.deb", "sub\\package.deb", "package.exe", ".deb"] {
            assert!(stage_verified_deb(root.path(), name, b"verified").is_err());
        }
        assert!(stage_verified_deb(std::path::Path::new("relative"), "package.deb", b"verified").is_err());
        assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 0);
        let file = root.path().join("not-a-directory");
        std::fs::write(&file, b"keep").unwrap();
        assert!(stage_verified_deb(&file, "package.deb", b"verified").is_err());
        assert_eq!(std::fs::read(&file).unwrap(), b"keep");
    }

    #[test]
    fn native_operation_guard_rejects_concurrent_checks_or_installs() {
        let state = AppUpdateState::initialize(true);
        let first = ActiveOperation::enter(&state).unwrap();
        assert!(ActiveOperation::enter(&state).is_err());
        drop(first);
        assert!(ActiveOperation::enter(&state).is_ok());
    }

    #[test]
    fn handle_guard_rejects_a_second_installer_for_the_same_handle() {
        let started = Arc::new(AtomicBool::new(false));
        let cancelled = Arc::new(AtomicBool::new(false));
        let first = HandleOperation::enter_flags(&started, &cancelled).unwrap();
        assert!(HandleOperation::enter_flags(&started, &cancelled).is_err());
        drop(first);
        assert!(HandleOperation::enter_flags(&started, &cancelled).is_ok());
    }

    #[test]
    fn settled_handle_attempt_clears_cancellation_before_retry() {
        let started = Arc::new(AtomicBool::new(false));
        let cancelled = Arc::new(AtomicBool::new(true));
        let operation = HandleOperation::enter_flags(&started, &cancelled).unwrap();
        assert!(cancelled.load(Ordering::Acquire));
        drop(operation);
        assert!(!cancelled.load(Ordering::Acquire));
        let retry = HandleOperation::enter_flags(&started, &cancelled).unwrap();
        assert!(!cancelled.load(Ordering::Acquire));
        cancelled.store(true, Ordering::Release);
        drop(retry);
        assert!(!cancelled.load(Ordering::Acquire));
    }

    #[cfg(desktop)]
    #[tokio::test]
    async fn cancellation_interrupts_an_in_progress_download_future() {
        let cancelled = Arc::new(AtomicBool::new(false));
        let signal = cancelled.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(10)).await;
            signal.store(true, Ordering::Release);
        });
        let pending = std::future::pending::<Result<(), String>>();
        assert_eq!(
            run_cancelable(pending, &cancelled).await,
            Err("cancelled".to_owned())
        );
    }
}
