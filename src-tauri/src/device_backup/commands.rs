use super::*;
use crate::native_log::logged;
use crate::asset_repository::job_pins::{durable_cas_job_held, CasReleaseOutcome, DurableCasJob};
use std::io::ErrorKind;
use tauri::{AppHandle, Manager, State};

fn release_native_restore_pins(
    session: &Session,
    root: &std::path::Path,
    outcome: CasReleaseOutcome,
) -> Result<()> {
    if !session.includes_library {
        return Ok(());
    }
    // The running restore job keeps its journal through the missing-body transfer
    // and seals and releases it itself.
    match durable_cas_job_held(root, &session.job_id) {
        Ok(true) => return Ok(()),
        Ok(false) => {}
        Err(_) => {
            return Err(error(
                "device-storage-failed",
                "Native portable recovery could not open durable asset pins",
            ))
        }
    }
    match DurableCasJob::open(root, &session.job_id) {
        Ok(mut pins) => {
            // A job that stopped before its seal registered none of its objects; the
            // aborted release registers the bodies it had already published.
            let outcome = if pins.is_sealed() {
                outcome
            } else {
                CasReleaseOutcome::Aborted
            };
            pins.release(outcome).map_err(|_| {
                error(
                    "device-storage-failed",
                    "Native portable recovery could not release durable asset pins",
                )
            })
        }
        Err(failure) if failure.kind() == ErrorKind::NotFound => Ok(()),
        Err(_) => Err(error(
            "device-storage-failed",
            "Native portable recovery could not open durable asset pins",
        )),
    }
}

fn complete_native_recovery_with(
    state: &DeviceBackupState,
    session_id: &str,
    release: impl FnOnce(&Session, &std::path::Path, CasReleaseOutcome) -> Result<()>,
) -> Result<()> {
    let session = state.session(session_id)?;
    require(
        session.profile == "native-portable",
        "Device recovery requires a native portable session",
    )?;
    if session.includes_library {
        require(
            matches!(session.phase.as_str(), "committed" | "rolled-back"),
            "Native portable restore pins can only be released after recovery",
        )?;
        release(
            &session,
            state.repository_root(),
            if session.phase == "committed" {
                CasReleaseOutcome::Committed
            } else {
                CasReleaseOutcome::Aborted
            },
        )?;
    }
    state.recovery_complete(session_id)
}

fn complete_native_recovery(state: &DeviceBackupState, session_id: &str) -> Result<()> {
    complete_native_recovery_with(state, session_id, |session, root, outcome| {
        release_native_restore_pins(session, root, outcome)
    })
}

#[cfg(test)]
pub(super) fn complete_native_recovery_for_test(
    state: &DeviceBackupState,
    session_id: &str,
    release: impl FnOnce(&Session, &std::path::Path, CasReleaseOutcome) -> Result<()>,
) -> Result<()> {
    complete_native_recovery_with(state, session_id, release)
}

#[cfg(test)]
pub(crate) fn complete_native_recovery_command_for_test(
    state: &DeviceBackupState,
    session_id: &str,
) -> Result<()> {
    complete_native_recovery(state, session_id)
}

#[cfg(test)]
pub(super) fn release_native_restore_pins_for_test(
    session: &Session,
    root: &std::path::Path,
    outcome: CasReleaseOutcome,
) -> Result<()> {
    release_native_restore_pins(session, root, outcome)
}

#[tauri::command(async)]
pub(crate) fn native_device_backup_bootstrap(
    app: AppHandle,
    state: State<'_, DeviceBackupState>,
) -> Result<BootstrapDecision> {
    logged("native_device_backup_bootstrap", (|| {
        if state.is_blocking()? {
            require(
                app.webview_windows().len() == 1,
                "Device maintenance requires one WebView with all previous plugin contexts closed",
            )?;
        }
        let decision = state.bootstrap_for_entry()?;
        let Some(session) = decision.session.as_ref() else {
            return Ok(decision);
        };
        require(
            session.profile == "native-portable",
            "Device recovery requires a native portable session",
        )?;
        if session.phase == "committed" {
            return Ok(decision);
        }
        if matches!(
            session.phase.as_str(),
            "loading-source" | "preparing"
        ) {
            release_native_restore_pins(
                session,
                state.repository_root(),
                CasReleaseOutcome::Aborted,
            )?;
            state.fail(&session.session_id, "interrupted-before-native-apply")?;
            state.recovery_complete(&session.session_id)?;
            sweep_settled_cas_jobs(&app);
            return state.bootstrap_for_entry();
        }
        if session.resumes_library() {
            let mut store = crate::persistent_store::PersistentStore::open(state.repository_root())
                .map_err(|_| {
                    error(
                        "device-storage-failed",
                        "Native portable recovery could not open persistent storage",
                    )
                })?;
            resume_journaled_native_restore(&state, &session.session_id, &mut store)?;
            let decision = state.bootstrap_for_entry()?;
            decision.session.as_ref().ok_or_else(|| {
                error(
                    "device-invalid-state",
                    "Native portable recovery lost its committed session",
                )
            })?;
            return Ok(decision);
        }
        Ok(decision)
    })())
}

#[tauri::command(async)]
pub(crate) fn native_device_backup_recovery_complete<R: tauri::Runtime>(
    app: AppHandle<R>,
    state: State<'_, DeviceBackupState>,
    session_id: String,
) -> Result<()> {
    logged("native_device_backup_recovery_complete", (|| {
        complete_native_recovery(&state, &session_id)?;
        sweep_settled_cas_jobs(&app);
        Ok(())
    })())
}

fn sweep_settled_cas_jobs<R: tauri::Runtime>(app: &AppHandle<R>) {
    if let Some(cas) = app.try_state::<crate::asset_repository::commands::DurableCasJobState>() {
        if let Err(error) = cas.sweep_settled_jobs(app) {
            crate::nlog!("warn", "Device recovery asset journals await cleanup: {error}");
        }
    }
}
