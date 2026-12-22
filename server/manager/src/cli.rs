use crate::{
    client::Client,
    data_dir::{self, DataLocation},
    platform, tui, update, Result,
};
use std::path::{Path, PathBuf};

/// The Windows installer names the guard it prepared in this variable while
/// it runs the steps that guard protects.
const INSTALLER_GUARD_VARIABLE: &str = "RISUNEST_SYNC_INSTALLER_GUARD";

/// The executable that received the command line.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Entry {
    /// The console manager: the TUI, installer hooks and user commands.
    Console,
    /// The windowless build that Task Scheduler starts for scheduled updates
    /// and detached helpers.
    Background,
}

pub async fn main(entry: Entry) {
    // The installer's data folder commands take no data directory and run
    // before one is resolved.
    #[cfg(windows)]
    if entry == Entry::Console {
        if let Some(code) = crate::data_location::run_cli(std::env::args_os().skip(1)) {
            std::process::exit(code);
        }
    }
    let mut installer_diagnostics = false;
    if let Err(error) = run(entry, &mut installer_diagnostics).await {
        if installer_diagnostics {
            eprintln!("{error}");
            eprintln!("{}", tui::error_message(&error));
        } else {
            eprintln!("{} ({})", tui::error_message(&error), error);
        }
        std::process::exit(1);
    }
}

fn background_command(command: &[&str]) -> bool {
    matches!(
        command,
        ["update", "scheduled"]
            | [
                "update",
                "helper" | "recover-helper",
                _,
                _,
                "--scheduled-task",
                _
            ]
            | ["installer", "guard", _, "--scheduled-task", _]
            | ["installer", "guard", _, "--owner", _, "--scheduled-task", _]
    )
}

async fn run(entry: Entry, installer_diagnostics: &mut bool) -> Result<()> {
    let mut args = std::env::args().skip(1);
    let mut root = platform::default_data_dir()?;
    let mut executable = platform::server_executable()?;
    let mut command = Vec::new();
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--data-dir" => root = PathBuf::from(args.next().ok_or("data-dir-required")?),
            "--server" => executable = PathBuf::from(args.next().ok_or("server-path-required")?),
            "--help" | "-h" => {
                let force = if cfg!(windows) { " [--force]" } else { "" };
                println!("risunest-sync-manager [--data-dir PATH] [--server EXECUTABLE] [status|start|stop|autostart install|autostart remove|update status|update policy automatic|notify|off|update check|backup status|backup list|backup now|backup settings [--enabled true|false] [--folder ABS|--default-folder] [--interval-hours N] [--max-count N|none] [--max-size-gib N|none]|backup delete SET SNAPSHOT|backup restore PATH --yes|uninstall{force} [--delete-data] [--delete-backups] [--dry-run] [--yes]]\n명령을 생략하면 관리 메뉴를 엽니다.");
                return Ok(());
            }
            _ => command.push(arg),
        }
    }
    let command_parts = command.iter().map(String::as_str).collect::<Vec<_>>();
    *installer_diagnostics = cfg!(windows)
        && matches!(
            command_parts.as_slice(),
            ["installer", ..]
                | ["prepare-update", ..]
                | ["start", "lock-held"]
                | ["uninstall", "lock-held", ..]
                | ["autostart", "install", "lock-held"]
                | ["update", "schedule", "reconcile", "lock-held"]
        );
    if entry == Entry::Background && !background_command(&command_parts) {
        return Err("invalid-command".into());
    }
    if !root.is_absolute() {
        return Err("absolute-data-dir-required".into());
    }
    #[cfg(windows)]
    if let Some(result) = installation_command(&executable, &command_parts) {
        return result;
    }
    let location = data_dir::locate(&root)?;
    guarded_location(
        &command_parts,
        &location,
        std::env::var(INSTALLER_GUARD_VARIABLE).ok().as_deref(),
    )?;
    if let Some(result) = removal_command(&location, &executable, &command).await {
        return result;
    }
    let data = location.into_usable()?;
    let root = data.storage();
    let client = Client::new(root.to_owned())?;
    let manager = platform::manager_executable()?;
    match command_parts.as_slice() {
        ["backup", args @ ..] => crate::backup::cli(&data, &executable, args).await,
        [] => tui::run(&data, &executable).await,
        ["status"] => {
            println!("{}", client.status().await?);
            Ok(())
        }
        ["start"] => start_server(&data, &executable, &client).await,
        ["start", "lock-held"] => start_server(&data, &executable, &client).await,
        ["stop"] => {
            crate::lifecycle::stop(root, &client).await?;
            println!("서버 중지됨");
            Ok(())
        }
        ["prepare-update"] => {
            let _lock = update::try_lock(root)?;
            if root.join("manager-update/transaction.json").exists() {
                return Err("update-recovery-required".into());
            }
            crate::lifecycle::stop(root, &client).await
        }
        ["prepare-update", "lock-held"] => {
            if root.join("manager-update/transaction.json").exists() {
                return Err("update-recovery-required".into());
            }
            crate::lifecycle::stop(root, &client).await
        }
        ["installer", "prepare"] => {
            println!(
                "{}",
                update::begin_installer_guard(&data, &executable, None)?
            );
            Ok(())
        }
        ["installer", "prepare", owner] => {
            println!(
                "{}",
                update::begin_installer_guard(
                    &data,
                    &executable,
                    Some(owner.parse().map_err(|_| "invalid-installer-owner")?)
                )?
            );
            Ok(())
        }
        ["installer", "swap", "lock-held", staged, was_running] => {
            let was_running = match *was_running {
                "true" => true,
                "false" => false,
                _ => return Err("installer-running-intent-invalid".into()),
            };
            update::installer_swap_while_locked(
                &data,
                &executable,
                &PathBuf::from(staged),
                was_running,
            )
        }
        ["installer", "sync-stage", "lock-held", staged] => {
            update::installer_sync_stage_while_locked(&PathBuf::from(staged))
        }
        ["installer", "commit-swap", "lock-held"] => {
            update::installer_commit_swap_while_locked(root, &executable)
        }
        ["installer", "rollback-swap", "lock-held", was_running] => {
            let was_running = match *was_running {
                "true" => true,
                "false" => false,
                _ => return Err("installer-running-intent-invalid".into()),
            };
            update::installer_rollback_swap_while_locked(&data, &executable, was_running).await
        }
        ["installer", "start-and-verify", "lock-held"] => {
            update::installer_start_and_verify_while_locked(&data, &executable).await
        }
        ["installer", "guard", nonce] => {
            update::run_installer_guard(&data, &executable, nonce, None).await
        }
        ["installer", "guard", nonce, "--scheduled-task", task] => {
            let result = update::run_installer_guard(&data, &executable, nonce, None).await;
            let cleanup = platform::finish_update_helper(&data, task);
            result?;
            cleanup
        }
        ["installer", "guard", nonce, "--owner", owner, "--scheduled-task", task] => {
            let (pid, started) = owner.split_once(':').ok_or("invalid-installer-owner")?;
            let identity = (
                pid.parse().map_err(|_| "invalid-installer-owner")?,
                started.parse().map_err(|_| "invalid-installer-owner")?,
            );
            let result =
                update::run_installer_guard(&data, &executable, nonce, Some(identity)).await;
            let cleanup = platform::finish_update_helper(&data, task);
            result?;
            cleanup
        }
        ["installer", "finish", nonce] => update::finish_installer_guard(root, nonce),
        ["installer", "cancel", nonce] => update::cancel_installer_guard(root, nonce),
        // The Unix installer takes its lock where the data is stored, after a
        // link at the data directory has been accepted.
        #[cfg(unix)]
        ["installer", "data-storage"] => {
            use std::{io::Write, os::unix::ffi::OsStrExt};
            let mut output = std::io::stdout().lock();
            output
                .write_all(root.as_os_str().as_bytes())
                .and_then(|()| output.write_all(b"\n"))
                .map_err(|_| "output-failed".into())
        }
        #[cfg(windows)]
        ["installer", "register"] => crate::removal::register(&data, &executable),
        ["autostart", "status"] => {
            let status = platform::startup(&data, &executable, "status")?;
            println!(
                "{}",
                serde_json::to_string(&status).map_err(|_| "startup-status-unavailable")?
            );
            Ok(())
        }
        ["autostart", action @ ("install" | "remove")] => {
            update::set_autostart(&data, &manager, &executable, *action == "install")?;
            println!("자동 실행 설정을 변경했습니다.");
            Ok(())
        }
        ["autostart", action @ ("install" | "remove"), "lock-held"] => {
            update::installer_set_autostart_while_locked(
                &data,
                &manager,
                &executable,
                *action == "install",
            )?;
            println!("자동 실행 설정을 변경했습니다.");
            Ok(())
        }
        ["update", "status"] => {
            let settings = update::load_settings(root)?;
            let status = update::load_status(root)?;
            let schedule =
                platform::update_schedule(&data, &manager, &executable, settings.policy, "status")?;
            println!(
                "{}",
                serde_json::to_string(&serde_json::json!({
                    "settings":settings,
                    "status":status,
                    "schedule":schedule,
                }))
                .map_err(|_| "update-status-unavailable")?
            );
            Ok(())
        }
        ["update", "schedule", "reconcile"] => {
            update::reconcile_schedule(&data, &manager, &executable)
        }
        ["update", "schedule", "reconcile", "lock-held"] => {
            update::reconcile_schedule_while_locked(&data, &manager, &executable)
        }
        ["update", "schedule", "remove", "lock-held"] => {
            update::remove_schedule_while_locked(&data, &manager, &executable)
        }
        ["update", "policy", policy] => {
            let policy = update::UpdatePolicy::parse(policy)?;
            let value = update::set_policy(&data, &manager, &executable, policy)?;
            println!(
                "{}",
                serde_json::to_string(&value).map_err(|_| "update-settings-unavailable")?
            );
            Ok(())
        }
        ["update", "policy", policy, "lock-held"] => {
            let policy = update::UpdatePolicy::parse(policy)?;
            let value =
                update::installer_set_policy_while_locked(&data, &manager, &executable, policy)?;
            println!(
                "{}",
                serde_json::to_string(&value).map_err(|_| "update-settings-unavailable")?
            );
            Ok(())
        }
        ["update", mode @ ("check" | "scheduled")] => {
            let mode = if *mode == "scheduled" {
                update::RunMode::Scheduled
            } else {
                update::RunMode::Manual
            };
            let outcome = update::run(&data, &executable, mode).await?;
            println!(
                "{}",
                serde_json::to_string(&outcome).map_err(|_| "update-status-unavailable")?
            );
            Ok(())
        }
        ["update", "helper", parent, install] => {
            let parent = parent.parse::<u32>().map_err(|_| "update-parent-invalid")?;
            let install = PathBuf::from(install);
            if !install.is_absolute() {
                return Err("managed-install-path-invalid".into());
            }
            let outcome = update::run_helper(&data, &executable, parent, &install).await?;
            println!(
                "{}",
                serde_json::to_string(&outcome).map_err(|_| "update-status-unavailable")?
            );
            Ok(())
        }
        ["update", "helper", parent, install, "--scheduled-task", task] => {
            let parent = parent.parse::<u32>().map_err(|_| "update-parent-invalid")?;
            let install = PathBuf::from(install);
            if !install.is_absolute() {
                return Err("managed-install-path-invalid".into());
            }
            let result = update::run_helper(&data, &executable, parent, &install).await;
            let cleanup = platform::finish_update_helper(&data, task);
            let outcome = result?;
            cleanup?;
            println!(
                "{}",
                serde_json::to_string(&outcome).map_err(|_| "update-status-unavailable")?
            );
            Ok(())
        }
        ["update", "recover-helper", parent, install] => {
            let parent = parent.parse::<u32>().map_err(|_| "update-parent-invalid")?;
            let install = PathBuf::from(install);
            if !install.is_absolute() {
                return Err("managed-install-path-invalid".into());
            }
            let outcome = update::run_recovery_helper(&data, &executable, parent, &install).await?;
            println!(
                "{}",
                serde_json::to_string(&outcome).map_err(|_| "update-status-unavailable")?
            );
            Ok(())
        }
        ["update", "recover-helper", parent, install, "--scheduled-task", task] => {
            let parent = parent.parse::<u32>().map_err(|_| "update-parent-invalid")?;
            let install = PathBuf::from(install);
            if !install.is_absolute() {
                return Err("managed-install-path-invalid".into());
            }
            let result = update::run_recovery_helper(&data, &executable, parent, &install).await;
            let cleanup = platform::finish_update_helper(&data, task);
            let outcome = result?;
            cleanup?;
            println!(
                "{}",
                serde_json::to_string(&outcome).map_err(|_| "update-status-unavailable")?
            );
            Ok(())
        }
        _ => Err("invalid-command".into()),
    }
}

/// Installer commands that act on the installation only and never read the
/// data directory.
#[cfg(windows)]
fn installation_command(executable: &Path, command: &[&str]) -> Option<Result<()>> {
    Some(match command {
        ["installer", "preserve-files"] => crate::removal::preserve_install_baseline(executable)
            .map(|preserved| {
                println!("{}", if preserved { "preserved" } else { "skipped" });
            }),
        ["installer", "resume-removal", data @ ("delete" | "preserve")] => {
            crate::removal::resume_finalization(executable, *data == "delete").map(|kept| {
                println!("{}", if kept { "keep-data" } else { "complete" });
            })
        }
        ["installer", "commit-removal"] => crate::removal::commit_finalization(executable),
        ["installer", "obsolete-files", previous] => {
            crate::removal::remove_obsolete_owned_files(executable, &PathBuf::from(previous)).map(
                |removed| {
                    println!("{}", if removed { "checked" } else { "skipped" });
                },
            )
        }
        _ => return None,
    })
}

/// Removal commands run before a refused data directory link stops ordinary
/// commands, so an installation can be removed while its data is unreachable.
async fn removal_command(
    location: &DataLocation,
    executable: &Path,
    command: &[String],
) -> Option<Result<()>> {
    let parts = command.iter().map(String::as_str).collect::<Vec<_>>();
    Some(match parts.as_slice() {
        #[cfg(windows)]
        ["installer", "removal-check", mode, data] => {
            removal_check(location, executable, mode, data)
        }
        #[cfg(windows)]
        ["installer", "removal-guard"] => {
            crate::removal::installer_guard_needed(location).map(|prepare| {
                println!("{}", if prepare { "prepare" } else { "skip" });
            })
        }
        #[cfg(windows)]
        ["installer", action @ ("remove-files" | "remove-files-resumable"), mode] => {
            let force = match *mode {
                "force" => true,
                "normal" => false,
                _ => return Some(Err("invalid-uninstall-option".into())),
            };
            if *action == "remove-files" {
                crate::removal::remove_owned_files(location, executable, force)
            } else {
                crate::removal::remove_owned_files_resumable(location, executable, force)
            }
        }
        #[cfg(not(windows))]
        ["removal-helper", parent, mode @ ("delete" | "preserve"), backups @ ("delete" | "preserve")] => {
            match parent.parse() {
                Ok(parent) => {
                    crate::removal::finish_after_exit(
                        location,
                        executable,
                        parent,
                        *mode == "delete",
                        *backups == "delete",
                    )
                    .await
                }
                Err(_) => Err("invalid-removal-parent".into()),
            }
        }
        #[cfg(windows)]
        ["installer", "has-backups"] => {
            if location.usable().is_some_and(|d| {
                risunest_sync_server::store::backup::has_backups(d.storage()).unwrap_or(false)
            }) {
                println!("yes");
            }
            Ok(())
        }
        #[cfg(windows)]
        ["uninstall", "lock-held", "--delete-backups"]
        | ["uninstall", "lock-held", "--force", "--delete-backups"] => {
            match crate::removal::plan_with_force(
                location,
                executable,
                false,
                parts.contains(&"--force"),
            ) {
                Ok(plan) if !plan.blockers.is_empty() => Err(plan.blockers.join(", ")),
                Ok(_) => crate::removal::cleanup_services(location, executable)
                    .await
                    .and_then(|_| crate::removal::delete_backups(location)),
                Err(e) => Err(e),
            }
        }
        ["uninstall", "lock-held"] => crate::removal::cleanup_services(location, executable).await,
        #[cfg(windows)]
        ["uninstall", "lock-held", "--force"] => {
            match crate::removal::plan_with_force(location, executable, false, true) {
                Ok(plan) if !plan.blockers.is_empty() => Err(plan.blockers.join(", ")),
                Ok(_) => crate::removal::cleanup_services(location, executable).await,
                Err(error) => Err(error),
            }
        }
        ["installer", "forget-removal"] => {
            crate::removal::forget_registration(location, executable)
        }
        #[cfg(windows)]
        ["installer", "forget-removal-resumable"] => {
            crate::removal::forget_finalization(location, executable)
        }
        ["installer", "delete-data"] => {
            crate::removal::delete_registered_data(location, executable)
        }
        ["uninstall", ..] => crate::removal::cli(location, executable, &command[1..]).await,
        _ => return None,
    })
}

#[cfg(windows)]
fn removal_check(location: &DataLocation, executable: &Path, mode: &str, data: &str) -> Result<()> {
    let force = match mode {
        "force" => true,
        "normal" => false,
        _ => return Err("invalid-uninstall-option".into()),
    };
    let delete = match data {
        "delete" => true,
        "preserve" => false,
        _ => return Err("invalid-uninstall-option".into()),
    };
    let plan = crate::removal::plan_with_force(location, executable, delete, force)?;
    if !plan.blockers.is_empty() {
        return Err(plan.blockers.join(", "));
    }
    println!(
        "{}",
        if plan.delete_data {
            "delete-data"
        } else {
            "keep-data"
        }
    );
    Ok(())
}

pub(crate) async fn start_server(
    data: &crate::data_dir::DataDir,
    executable: &Path,
    client: &Client,
) -> Result<()> {
    if client.status().await.is_ok() {
        return Ok(());
    }
    platform::start(data, executable)?;
    for _ in 0..50 {
        if client.status().await.is_ok() {
            println!("서버 실행 중");
            return Ok(());
        }
        if let Some(error) = platform::startup_error(data.storage()) {
            return Err(error);
        }
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
    Err(platform::startup_error(data.storage()).unwrap_or_else(|| "server-not-ready".into()))
}

/// A step the installer runs under its guard writes only to the data
/// directory that guard holds, so a link that now leads elsewhere is refused.
fn guarded_location(command: &[&str], location: &DataLocation, guard: Option<&str>) -> Result<()> {
    let guarded = matches!(
        command,
        ["installer", "register"]
            | ["update", "schedule", "reconcile", "lock-held"]
            | ["autostart", "install", "lock-held"]
            | ["installer", "start-and-verify", "lock-held"]
            | ["uninstall", "lock-held", ..]
    );
    match (guard.filter(|nonce| !nonce.is_empty()), location.usable()) {
        (Some(nonce), Some(data)) if guarded => {
            update::installer_guard_ready(data.storage(), nonce)
        }
        (Some(_), None) if guarded => Err("installer-guard-not-active".into()),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::{background_command, guarded_location};
    use crate::data_dir::{DataDir, DataLocation};

    #[test]
    fn the_windowless_build_accepts_only_task_scheduler_commands() {
        let accepted: [&[&str]; 5] = [
            &["update", "scheduled"],
            &[
                "update",
                "helper",
                "1",
                "install",
                "--scheduled-task",
                "task",
            ],
            &[
                "update",
                "recover-helper",
                "1",
                "install",
                "--scheduled-task",
                "task",
            ],
            &["installer", "guard", "nonce", "--scheduled-task", "task"],
            &[
                "installer",
                "guard",
                "nonce",
                "--owner",
                "1:2",
                "--scheduled-task",
                "task",
            ],
        ];
        for command in accepted {
            assert!(background_command(command), "{command:?}");
        }
        let refused: [&[&str]; 8] = [
            &[],
            &["status"],
            &["start"],
            &["update", "check"],
            &["update", "helper", "1", "install"],
            &["installer", "prepare"],
            &["autostart", "install"],
            &["uninstall", "--yes"],
        ];
        for command in refused {
            assert!(!background_command(command), "{command:?}");
        }
    }

    #[test]
    fn installer_steps_under_a_guard_run_only_where_it_is_ready() {
        let temp = tempfile::tempdir().unwrap();
        let held = DataLocation::Usable(DataDir::plain(temp.path()));
        let nonce = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
        let guarded: [&[&str]; 5] = [
            &["installer", "register"],
            &["update", "schedule", "reconcile", "lock-held"],
            &["autostart", "install", "lock-held"],
            &["installer", "start-and-verify", "lock-held"],
            &["uninstall", "lock-held", "--force"],
        ];
        // Without a guard, or for a step it does not cover, nothing is required.
        assert!(guarded_location(guarded[0], &held, None).is_ok());
        assert!(guarded_location(&["installer", "finish", nonce], &held, Some(nonce)).is_ok());
        for command in guarded {
            assert_eq!(
                guarded_location(command, &held, Some(nonce)).unwrap_err(),
                "installer-guard-not-active",
                "{command:?}"
            );
        }
        let ready = temp
            .path()
            .join(format!("manager-update/installer-{nonce}.ready"));
        std::fs::create_dir(ready.parent().unwrap()).unwrap();
        std::fs::write(&ready, b"{}").unwrap();
        for command in guarded {
            assert!(
                guarded_location(command, &held, Some(nonce)).is_ok(),
                "{command:?}"
            );
        }
        // A link that can no longer be followed is not the directory the guard holds.
        let target = temp.path().join("target");
        let entry = temp.path().join("entry");
        std::fs::create_dir(&target).unwrap();
        crate::data_dir::tests::link(&target, &entry);
        std::fs::remove_dir(&target).unwrap();
        let refused = crate::data_dir::locate(&entry).unwrap();
        assert!(refused.usable().is_none());
        assert_eq!(
            guarded_location(guarded[4], &refused, Some(nonce)).unwrap_err(),
            "installer-guard-not-active"
        );
    }
}
