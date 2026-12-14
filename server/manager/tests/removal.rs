#[cfg(target_os = "linux")]
mod linux {

    use risunest_sync_manager::platform;
    use std::{fs, os::unix::fs::PermissionsExt, path::PathBuf, process::Command};

    #[test]
    fn uninstall_stops_loaded_jobs_without_unit_files_and_preserves_data() {
        run_removal(false);
    }

    #[test]
    fn failed_profile_cleanup_preserves_gui_server_and_manager_for_retry() {
        run_removal(true);
    }

    fn run_removal(fail_profile_cleanup: bool) {
        let temp = tempfile::tempdir().unwrap();
        let base = temp.path().join("data-home");
        let root = base.join("risunest-sync");
        let install = temp.path().join("install");
        let registry = base.join(".risunest-sync-instances");
        let commands = temp.path().join("commands");
        for path in [&root, &install, &registry, &commands] {
            fs::create_dir_all(path).unwrap();
        }
        let manager = install.join("risunest-sync-manager");
        let server = install.join("risunest-sync-server");
        fs::copy(env!("CARGO_BIN_EXE_risunest-sync-manager"), &manager).unwrap();
        fs::write(&server, "synthetic never executed").unwrap();
        let gui = install.join("risunest-sync-gui");
        fs::write(&gui, "synthetic never executed").unwrap();
        if fail_profile_cleanup {
            let outside = temp.path().join("outside");
            fs::create_dir(&outside).unwrap();
            fs::write(outside.join("keep"), "synthetic").unwrap();
            std::os::unix::fs::symlink(&outside, base.join("risunest-sync-webview")).unwrap();
        }
        fs::write(root.join("metadata.sqlite"), "synthetic never opened").unwrap();
        fs::write(install.join("risunest-sync-bundle.json"), serde_json::json!({
        "schema":"risunest-sync-bundle/v1", "product":"sync", "variant":"managed", "version":"1.0.0",
        "protocolId":risunest_sync_server::PROTOCOL_ID, "storeFormatId":risunest_sync_server::STORE_FORMAT_ID,
        "files":["risunest-sync-manager", "risunest-sync-server", "risunest-sync-gui"], "vendor":[]
    }).to_string()).unwrap();
        let instance = platform::instance_name(&root);
        let record = serde_json::json!({"schema":1,"data":root,"install":install,"server":server,"instance":instance,"lingerChanged":false}).to_string();
        fs::write(root.join("risunest-sync-instance.json"), &record).unwrap();
        fs::write(registry.join(format!("{instance}.json")), &record).unwrap();
        let control = commands.join("systemctl");
        fs::write(&control, "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$SYNTHETIC_LOG\"\nif test \"$2\" = show; then printf 'LoadState=not-found\\nActiveState=active\\n'; fi\nexit 0\n").unwrap();
        fs::set_permissions(&control, fs::Permissions::from_mode(0o700)).unwrap();
        let log = temp.path().join("commands.log");
        let invoke = |arguments: &[&str]| {
            Command::new(&manager)
                .arg("--data-dir")
                .arg(&root)
                .args(arguments)
                .env("PATH", &commands)
                .env("SYNTHETIC_LOG", &log)
                .env("HOME", temp.path())
                .env("XDG_DATA_HOME", &base)
                .env("XDG_CONFIG_HOME", temp.path().join("config"))
                .output()
                .unwrap()
        };
        let preview = invoke(&["uninstall", "--dry-run"]);
        assert!(
            preview.status.success(),
            "{}",
            String::from_utf8_lossy(&preview.stderr)
        );
        assert!(!log.exists());
        assert!(!root.join("manager-update").exists());
        let cancelled = invoke(&["uninstall"]);
        assert!(!cancelled.status.success());
        assert!(!log.exists());
        assert!(manager.exists());
        let result = if fail_profile_cleanup {
            invoke(&["uninstall", "--yes", "--delete-data"])
        } else {
            invoke(&["uninstall", "--yes"])
        };
        if fail_profile_cleanup {
            assert!(!result.status.success());
            assert!(String::from_utf8_lossy(&result.stderr).contains("removal-linked-path"));
            for executable in [&manager, &server, &gui] {
                assert!(executable.exists());
            }
            assert!(install.join("risunest-sync-bundle.json").exists());
            assert!(root.join("risunest-sync-instance.json").exists());
            assert!(root.join("metadata.sqlite").exists());
            assert!(temp.path().join("outside/keep").exists());
            return;
        }
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        assert_eq!(
            fs::read(root.join("metadata.sqlite")).unwrap(),
            b"synthetic never opened"
        );
        assert!(!install.exists());
        let commands = fs::read_to_string(log).unwrap();
        for suffix in ["-update.timer", "-update.service", ".service"] {
            assert!(
                commands.contains(&format!("--user stop {instance}{suffix}")),
                "{commands}"
            );
        }
        assert!(!PathBuf::from(temp.path())
            .join("config/systemd/user")
            .exists());
    }

    #[test]
    fn data_storage_names_a_link_target_and_creates_nothing_for_a_refused_link() {
        let temp = tempfile::tempdir().unwrap();
        let base = temp.path().canonicalize().unwrap();
        let target = base.join("target");
        let root = base.join("share").join("risunest-sync");
        fs::create_dir_all(root.parent().unwrap()).unwrap();
        fs::create_dir(&target).unwrap();
        std::os::unix::fs::symlink(&target, &root).unwrap();
        let storage = |root: &std::path::Path| {
            Command::new(env!("CARGO_BIN_EXE_risunest-sync-manager"))
                .arg("--data-dir")
                .arg(root)
                .args(["installer", "data-storage"])
                .env("HOME", temp.path())
                .env("XDG_DATA_HOME", base.join("share"))
                .output()
                .unwrap()
        };
        let output = storage(&root);
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(
            output.stdout,
            format!("{}\n", target.display()).into_bytes()
        );
        let plain = base.join("absent").join("risunest-sync");
        assert_eq!(
            storage(&plain).stdout,
            format!("{}\n", plain.display()).into_bytes()
        );
        assert!(!base.join("absent").exists());

        fs::remove_dir(&target).unwrap();
        let output = storage(&root);
        assert!(!output.status.success());
        assert!(String::from_utf8_lossy(&output.stderr).contains("data-dir-link-target-missing"));
        assert!(!target.exists());
    }
}

#[cfg(windows)]
mod windows {
    use std::{fs, path::PathBuf, process::Command};

    /// Creates a directory junction inside the calling test's temporary directory.
    fn junction(target: &std::path::Path, link: &std::path::Path) {
        use std::os::windows::process::CommandExt;
        let result = Command::new("cmd.exe")
            .creation_flags(0x08000000)
            .args(["/c", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .output()
            .unwrap();
        assert!(result.status.success());
    }

    #[test]
    fn installer_commands_keep_a_linked_entry_and_never_write_through_a_refused_link() {
        let temp = tempfile::tempdir().unwrap();
        let base = temp.path().canonicalize().unwrap();
        let local = base.join("local");
        let root = local.join("RisuNestSyncData");
        let target = base.join("elsewhere");
        let install = base.join("installation");
        for path in [&local, &target, &install] {
            fs::create_dir_all(path).unwrap();
        }
        junction(
            &temp.path().join("elsewhere"),
            &temp.path().join("local").join("RisuNestSyncData"),
        );
        let manager = install.join("risunest-sync-manager.exe");
        fs::copy(env!("CARGO_BIN_EXE_risunest-sync-manager"), &manager).unwrap();
        let server = install.join("risunest-sync-server.exe");
        fs::write(&server, b"synthetic").unwrap();
        fs::write(install.join("uninstall.exe"), b"synthetic").unwrap();
        fs::write(install.join("risunest-sync-bundle.json"), serde_json::json!({
            "schema":"risunest-sync-bundle/v1", "product":"sync", "variant":"managed", "version":"1.0.4",
            "protocolId":risunest_sync_server::PROTOCOL_ID, "storeFormatId":risunest_sync_server::STORE_FORMAT_ID,
            "files":["risunest-sync-manager.exe", "risunest-sync-server.exe"], "vendor":[]
        }).to_string()).unwrap();
        let invoke = |args: &[&str]| {
            Command::new(&manager)
                .arg("--data-dir")
                .arg(&root)
                .arg("--server")
                .arg(&server)
                .args(args)
                .env("LOCALAPPDATA", &local)
                .env("APPDATA", base.join("roaming"))
                .output()
                .unwrap()
        };
        let ok = |args: &[&str]| {
            let output = invoke(args);
            assert!(
                output.status.success(),
                "{args:?}: {}",
                String::from_utf8_lossy(&output.stderr)
            );
            String::from_utf8_lossy(&output.stdout).trim().to_owned()
        };
        // A step under an installer guard runs only where that guard is ready.
        let guard = "ffffffff-ffff-4fff-8fff-ffffffffffff";
        let guarded = |args: &[&str]| {
            Command::new(&manager)
                .arg("--data-dir")
                .arg(&root)
                .arg("--server")
                .arg(&server)
                .args(args)
                .env("LOCALAPPDATA", &local)
                .env("APPDATA", base.join("roaming"))
                .env("RISUNEST_SYNC_INSTALLER_GUARD", guard)
                .output()
                .unwrap()
        };
        let refused = guarded(&["installer", "register"]);
        assert!(!refused.status.success());
        assert!(String::from_utf8_lossy(&refused.stderr).contains("installer-guard-not-active"));
        assert!(!local.join(".risunest-sync-instances").exists());
        assert_eq!(fs::read_dir(&target).unwrap().count(), 0);
        fs::create_dir(target.join("manager-update")).unwrap();
        fs::write(
            target.join(format!("manager-update/installer-{guard}.ready")),
            b"{}",
        )
        .unwrap();
        let accepted = guarded(&["installer", "register"]);
        assert!(
            accepted.status.success(),
            "{}",
            String::from_utf8_lossy(&accepted.stderr)
        );
        fs::remove_dir_all(target.join("manager-update")).unwrap();
        let instance = risunest_sync_manager::platform::instance_name(&root);
        let registration = local
            .join(".risunest-sync-instances")
            .join(format!("{instance}.json"));
        let record: serde_json::Value =
            serde_json::from_slice(&fs::read(&registration).unwrap()).unwrap();
        assert_eq!(record["data"], root.to_str().unwrap());
        assert!(target.join("risunest-sync-instance.json").exists());
        assert_eq!(ok(&["installer", "removal-guard"]), "prepare");
        assert_eq!(
            ok(&["installer", "removal-check", "normal", "delete"]),
            "delete-data"
        );
        let nonce = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
        let cancel = format!("manager-update/installer-{nonce}.cancel");
        assert!(!invoke(&["installer", "cancel", nonce]).status.success());
        assert!(!target.join("manager-update").exists());
        fs::create_dir(target.join("manager-update")).unwrap();
        fs::write(
            target.join(format!("manager-update/installer-{nonce}.ready")),
            b"{}",
        )
        .unwrap();
        ok(&["installer", "cancel", nonce]);
        assert!(target.join(&cancel).is_file());
        fs::remove_file(target.join(&cancel)).unwrap();

        let moved = base.join("moved");
        fs::rename(&target, &moved).unwrap();
        let refused = invoke(&["status"]);
        assert!(!refused.status.success());
        assert!(String::from_utf8_lossy(&refused.stderr).contains("data-dir-link-target-missing"));
        assert!(!invoke(&["installer", "cancel", nonce]).status.success());
        assert_eq!(ok(&["installer", "removal-guard"]), "skip");
        assert_eq!(
            ok(&["installer", "removal-check", "normal", "delete"]),
            "delete-data"
        );
        ok(&["installer", "forget-removal"]);
        assert!(!registration.exists());
        assert!(!target.exists());
        assert!(!moved.join(&cancel).exists());
        assert!(moved.join("risunest-sync-instance.json").exists());
    }

    #[test]
    fn released_and_resumed_commands_honor_ownership_and_removal_artifact_contracts() {
        for (delete_data, resumed, already_deleted) in
            [false, true].into_iter().flat_map(|delete| {
                [None, Some(false), Some(true)]
                    .into_iter()
                    .flat_map(move |resumed| {
                        [false, true]
                            .into_iter()
                            .filter(move |deleted| !deleted || resumed.is_some())
                            .map(move |deleted| (delete, resumed, deleted))
                    })
            })
        {
            let temp = tempfile::tempdir().unwrap();
            let base = temp.path().canonicalize().unwrap();
            let local = base.join("local");
            let root = base.join("custom data 경로");
            let install = base.join("installation");
            fs::create_dir_all(&install).unwrap();
            let manager = install.join("risunest-sync-manager.exe");
            fs::copy(env!("CARGO_BIN_EXE_risunest-sync-manager"), &manager).unwrap();
            let copied = base.join("remove.exe");
            fs::copy(&manager, &copied).unwrap();
            let server = install.join("risunest-sync-server.exe");
            fs::write(&server, b"synthetic").unwrap();
            fs::write(install.join("uninstall.exe"), b"synthetic").unwrap();
            fs::write(install.join("risunest-sync-bundle.json"), serde_json::json!({
                "schema":"risunest-sync-bundle/v1", "product":"sync", "variant":"managed", "version":"1.0.4",
                "protocolId":risunest_sync_server::PROTOCOL_ID, "storeFormatId":risunest_sync_server::STORE_FORMAT_ID,
                "files":["risunest-sync-manager.exe", "risunest-sync-server.exe"], "vendor":[]
            }).to_string()).unwrap();
            let invoke = |args: &[&str]| {
                let mut command = Command::new(&copied);
                if !args.contains(&"resume-removal") {
                    command.arg("--data-dir").arg(&root);
                }
                let output = command
                    .arg("--server")
                    .arg(&server)
                    .args(args)
                    .env("LOCALAPPDATA", &local)
                    .env("APPDATA", base.join("roaming"))
                    .output()
                    .unwrap();
                assert!(
                    output.status.success(),
                    "{args:?}: {}",
                    String::from_utf8_lossy(&output.stderr)
                );
                output
            };
            invoke(&["installer", "register"]);
            fs::write(root.join("metadata.sqlite"), b"synthetic").unwrap();
            invoke(&[
                "installer",
                "removal-check",
                "normal",
                if delete_data { "delete" } else { "preserve" },
            ]);
            if let Some(forgotten) = resumed {
                if already_deleted {
                    invoke(&["installer", "delete-data"]);
                }
                invoke(&["installer", "remove-files-resumable", "normal"]);
                if forgotten {
                    invoke(&["installer", "forget-removal-resumable"]);
                }
                let output = invoke(&[
                    "installer",
                    "resume-removal",
                    if delete_data { "delete" } else { "preserve" },
                ]);
                assert_eq!(
                    String::from_utf8_lossy(&output.stdout).trim(),
                    if forgotten && delete_data && !already_deleted {
                        "keep-data"
                    } else {
                        "complete"
                    }
                );
                let retry = install.join(".risunest-sync-removal");
                assert_eq!(fs::read(retry.join("complete")).unwrap(), b"true");
                assert_eq!(
                    fs::read(retry.join("data-path")).unwrap(),
                    root.to_str()
                        .unwrap()
                        .encode_utf16()
                        .flat_map(u16::to_le_bytes)
                        .collect::<Vec<_>>()
                );
                fs::remove_dir_all(retry).unwrap();
            } else {
                if delete_data {
                    invoke(&["installer", "delete-data"]);
                }
                invoke(&["installer", "remove-files", "normal"]);
            }
            assert!(!install.join(".risunest-sync-removal").exists());
            fs::remove_file(install.join("uninstall.exe")).unwrap();
            fs::remove_dir(&install).unwrap();
            invoke(&["installer", "forget-removal"]);
            assert!(!install.exists());
            assert_eq!(
                root.join("metadata.sqlite").exists(),
                !already_deleted && (!delete_data || resumed == Some(true))
            );
            let instance = risunest_sync_manager::platform::instance_name(&root);
            assert!(!local
                .join(".risunest-sync-instances")
                .join(format!("{instance}.json"))
                .exists());
        }
    }

    #[test]
    fn incomplete_installation_and_force_use_the_real_manager_without_deleting_unknown_data() {
        let temp = tempfile::tempdir().unwrap();
        let base = temp.path().canonicalize().unwrap();
        let local = base.join("local");
        let root = local.join("RisuNestSyncData");
        let install = base.join("installation with spaces");
        fs::create_dir_all(&install).unwrap();
        let manager = install.join("risunest-sync-manager.exe");
        fs::copy(env!("CARGO_BIN_EXE_risunest-sync-manager"), &manager).unwrap();
        for value in ["installer", "lock-held", "prepare-update", "--dry-run"] {
            let result = Command::new(&manager)
                .args(["--data-dir", value, "status"])
                .output()
                .unwrap();
            let error = String::from_utf8_lossy(&result.stderr);
            assert!(!result.status.success());
            assert!(error.contains("absolute-data-dir-required"));
            assert!(
                !error.starts_with("absolute-data-dir-required"),
                "An option value selected installer diagnostics: {error}"
            );
        }
        let server = install.join("risunest-sync-server.exe");
        fs::write(&server, "synthetic never executed").unwrap();
        let marker = install.join("risunest-sync-bundle.json");
        fs::write(&marker, serde_json::json!({
            "schema":"risunest-sync-bundle/v1", "product":"sync", "variant":"managed", "version":"1.0.3",
            "protocolId":risunest_sync_server::PROTOCOL_ID, "storeFormatId":risunest_sync_server::STORE_FORMAT_ID,
            "files":["risunest-sync-manager.exe", "risunest-sync-server.exe"], "vendor":[]
        }).to_string()).unwrap();
        let invoke = |executable: &std::path::Path, args: &[&str]| {
            Command::new(executable)
                .arg("--data-dir")
                .arg(&root)
                .arg("--server")
                .arg(&server)
                .args(args)
                .env("LOCALAPPDATA", &local)
                .env("APPDATA", base.join("roaming"))
                .output()
                .unwrap()
        };
        let registered = invoke(&manager, &["installer", "register"]);
        assert!(
            registered.status.success(),
            "{}",
            String::from_utf8_lossy(&registered.stderr)
        );
        assert!(root.join("risunest-sync-instance.json").exists());
        assert!(!root.join("metadata.sqlite").exists());
        let baseline = install.join("risunest-sync-bundle.previous.json");
        fs::write(&baseline, "synthetic invalid baseline").unwrap();
        let normal = invoke(&manager, &["uninstall", "--dry-run"]);
        assert!(normal.status.success());
        assert!(!root.join("manager-update").exists());
        let extra = install.join("unowned.txt");
        fs::write(&extra, "synthetic").unwrap();
        let blocked_preview = invoke(&manager, &["uninstall", "--dry-run"]);
        assert!(!blocked_preview.status.success());
        let blocked_plan: serde_json::Value =
            serde_json::from_slice(&blocked_preview.stdout).unwrap();
        assert_eq!(
            blocked_plan["blockers"],
            serde_json::json!(["removal-unowned-install-files"])
        );
        assert!(String::from_utf8_lossy(&blocked_preview.stderr)
            .contains("removal-unowned-install-files"));
        let installer_check = invoke(
            &manager,
            &["installer", "removal-check", "normal", "preserve"],
        );
        assert!(!installer_check.status.success());
        assert!(installer_check.stdout.is_empty());
        assert!(String::from_utf8_lossy(&installer_check.stderr)
            .starts_with("removal-unowned-install-files\n"));
        let cleanup = invoke(&manager, &["uninstall", "lock-held"]);
        assert!(
            cleanup.status.success(),
            "{}",
            String::from_utf8_lossy(&cleanup.stderr)
        );
        let instance = risunest_sync_manager::platform::instance_name(&root);
        fs::remove_file(
            local
                .join(".risunest-sync-instances")
                .join(format!("{instance}.json")),
        )
        .unwrap();
        fs::remove_file(root.join("risunest-sync-instance.json")).unwrap();
        fs::write(root.join("preserved-data"), "synthetic").unwrap();
        let forced = invoke(
            &manager,
            &["uninstall", "--force", "--dry-run", "--delete-data"],
        );
        assert!(forced.status.success());
        let plan: serde_json::Value = serde_json::from_slice(&forced.stdout).unwrap();
        assert_eq!(plan["deleteData"], false);
        assert_eq!(plan["dataKeptWithoutRegistration"], true);
        assert!(!root.join("manager-update").exists());
        let unconfirmed = invoke(&manager, &["uninstall", "--force"]);
        assert!(!unconfirmed.status.success());
        assert!(String::from_utf8_lossy(&unconfirmed.stderr)
            .contains("removal-confirmation-required-use-yes"));
        assert!(server.exists() && manager.exists());
        let blocked = invoke(&manager, &["uninstall", "--dry-run"]);
        assert!(!blocked.status.success());
        assert!(blocked.stdout.is_empty());
        assert!(String::from_utf8_lossy(&blocked.stderr).contains("removal-registration-missing"));
        let copied = base.join("removal-helper.exe");
        fs::copy(&manager, &copied).unwrap();
        {
            use std::os::windows::fs::OpenOptionsExt;
            let _held = fs::OpenOptions::new()
                .read(true)
                .share_mode(0)
                .open(&server)
                .unwrap();
            let interrupted = invoke(&copied, &["installer", "remove-files", "force"]);
            assert!(!interrupted.status.success());
            assert!(String::from_utf8_lossy(&interrupted.stderr).contains("removal-file-failed"));
            assert!(
                manager.exists() && marker.exists(),
                "A retried uninstall needs the manager and its marker"
            );
        }
        let removed = invoke(&copied, &["installer", "remove-files", "force"]);
        assert!(
            removed.status.success(),
            "{}",
            String::from_utf8_lossy(&removed.stderr)
        );
        assert!(!server.exists() && !manager.exists() && !marker.exists());
        assert!(!baseline.exists());
        let forgotten = invoke(&copied, &["installer", "forget-removal"]);
        assert!(
            forgotten.status.success(),
            "{}",
            String::from_utf8_lossy(&forgotten.stderr)
        );
        assert!(!install.join(".risunest-sync-removal").exists());
        assert_eq!(fs::read(&extra).unwrap(), b"synthetic");
        assert_eq!(fs::read(root.join("preserved-data")).unwrap(), b"synthetic");
        assert!(PathBuf::from(&copied).exists());
    }
}
