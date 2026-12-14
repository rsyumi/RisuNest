use std::process::{Command, Output};

fn command() -> Command {
    let command = Command::new(env!("CARGO_BIN_EXE_risunest-sync-server"));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let mut command = command;
        command.creation_flags(0x08000000);
        command
    }
    #[cfg(not(windows))]
    command
}

fn cli(dir: &std::path::Path, args: &[&str]) -> Output {
    command()
        .args(args)
        .arg("--data-dir")
        .arg(dir)
        .output()
        .unwrap()
}

#[test]
fn binary_version_does_not_require_or_create_storage() {
    let dir = tempfile::tempdir().unwrap();
    let output = command()
        .arg("--version")
        .current_dir(dir.path())
        .output()
        .unwrap();
    assert!(output.status.success());
    assert_eq!(
        String::from_utf8(output.stdout).unwrap().trim(),
        format!("risunest-sync-server {}", env!("CARGO_PKG_VERSION"))
    );
    assert!(output.stderr.is_empty());
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
}

#[test]
fn independent_binary_initializes_registers_reports_and_revokes() {
    let dir = tempfile::tempdir().unwrap();
    let initialized = cli(dir.path(), &["init"]);
    assert!(initialized.status.success());
    let head: serde_json::Value = serde_json::from_slice(&initialized.stdout).unwrap();
    let added = cli(dir.path(), &["device", "add"]);
    assert!(added.status.success());
    let credential: serde_json::Value = serde_json::from_slice(&added.stdout).unwrap();
    assert_eq!(credential["libraryId"], head["libraryId"]);
    assert_eq!(credential["token"].as_str().unwrap().len(), 64);
    let status = cli(dir.path(), &["status"]);
    assert!(status.status.success());
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&status.stdout).unwrap(),
        head
    );
    let revoked = cli(
        dir.path(),
        &["device", "revoke", credential["deviceId"].as_str().unwrap()],
    );
    assert!(revoked.status.success());
    let repeated = cli(dir.path(), &["init"]);
    assert!(!repeated.status.success());
    assert_eq!(
        String::from_utf8(repeated.stderr).unwrap().trim(),
        "already-initialized"
    );
}
#[test]
fn binary_rejects_multicast_before_creating_storage() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("not-created");
    let output = cli(
        &target,
        &["init", "--listen", "224.0.0.1:14319", "--https-proxy"],
    );
    assert!(!output.status.success());
    assert!(!target.exists());
}

#[cfg(any(unix, windows))]
#[test]
fn linked_data_directory_keeps_settings_and_store_in_its_target() {
    fn link(target: &std::path::Path, link: &std::path::Path) {
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, link).unwrap();
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            let result = Command::new("cmd.exe")
                .creation_flags(0x08000000)
                .args(["/c", "mklink", "/J"])
                .arg(link)
                .arg(target)
                .output()
                .unwrap();
            assert!(
                result.status.success(),
                "synthetic junction creation failed"
            );
        }
    }
    let stderr = |output: Output| String::from_utf8(output.stderr).unwrap().trim().to_owned();
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("target");
    std::fs::create_dir(&target).unwrap();
    let entry = dir.path().join("RisuNestSyncData");
    link(&target, &entry);
    let configured = cli(
        &entry,
        &["network", "configure", "--listen", "127.0.0.1:24319"],
    );
    assert!(configured.status.success(), "{}", stderr(configured));
    assert!(target.join("network.json").is_file());
    let initialized = cli(&entry, &["init"]);
    assert!(initialized.status.success(), "{}", stderr(initialized));
    assert!(target.join("metadata.sqlite").is_file());
    let status = cli(&entry, &["network", "status"]);
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&status.stdout).unwrap()["port"],
        24319
    );
    let backup = dir.path().join("backup");
    let backed_up = command()
        .args(["backup", "--data-dir"])
        .arg(&entry)
        .arg("--backup-dir")
        .arg(&backup)
        .output()
        .unwrap();
    assert!(backed_up.status.success(), "{}", stderr(backed_up));
    let restored = command()
        .args(["restore", "--data-dir"])
        .arg(&entry)
        .arg("--backup-dir")
        .arg(&backup)
        .output()
        .unwrap();
    assert_eq!(stderr(restored), "restore-destination-exists");

    let moved = dir.path().join("moved");
    std::fs::rename(&target, &moved).unwrap();
    for args in [
        &["status"][..],
        &["serve"],
        &["network", "status"],
        &["network", "configure", "--listen", "127.0.0.1:24320"],
    ] {
        assert_eq!(stderr(cli(&entry, args)), "data-dir-link-target-missing");
    }
    assert!(!target.exists());
    assert!(std::fs::symlink_metadata(&entry).is_ok());
    assert!(!moved.join("startup-error.txt").exists());
    std::fs::write(&target, b"file").unwrap();
    assert_eq!(
        stderr(cli(&entry, &["init"])),
        "data-dir-link-not-directory"
    );
    assert_eq!(std::fs::read(&target).unwrap(), b"file");
}

#[tokio::test]
async fn saved_wildcard_listener_is_used_and_management_remains_local() {
    use risunest_sync_server::management::discovery::Discovery;
    use std::time::Duration;
    let dir = tempfile::tempdir().unwrap();
    let reserved = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = reserved.local_addr().unwrap().port();
    let address = format!("0.0.0.0:{port}");
    assert!(
        cli(dir.path(), &["network", "configure", "--listen", &address])
            .status
            .success()
    );
    assert!(cli(dir.path(), &["init"]).status.success());
    drop(reserved);
    struct Child(std::process::Child);
    impl Drop for Child {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
    let mut command = Command::new(env!("CARGO_BIN_EXE_risunest-sync-server"));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let _child = Child(
        command
            .args(["serve", "--data-dir"])
            .arg(dir.path())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap(),
    );
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    let http = reqwest::Client::new();
    let status = loop {
        if let Ok(locator) = Discovery::load(dir.path()) {
            assert!(locator.address.ip().is_loopback());
            if let Ok(response) = http
                .get(format!("http://{}/status", locator.address))
                .bearer_auth(locator.token)
                .send()
                .await
            {
                if let Ok(status) = response.json::<serde_json::Value>().await {
                    break status;
                }
            }
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "daemon did not become ready"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    assert_eq!(status["listener"], address);
    assert!(http
        .get(format!("http://127.0.0.1:{port}/"))
        .send()
        .await
        .is_ok());
    assert!(!cli(
        dir.path(),
        &["network", "configure", "--listen", "0.0.0.0:0"]
    )
    .status
    .success());
    let saved = cli(dir.path(), &["network", "status"]);
    let saved: serde_json::Value = serde_json::from_slice(&saved.stdout).unwrap();
    assert_eq!(saved["port"], port);
}

#[test]
fn configured_device_emits_parseable_uri_and_qr_without_status_secrets() {
    let dir = tempfile::tempdir().unwrap();
    assert!(cli(dir.path(), &["init"]).status.success());
    assert!(cli(
        dir.path(),
        &[
            "connection",
            "configure",
            "--endpoint",
            "https://sync.example",
            "--registry",
            "https://registry.example"
        ]
    )
    .status
    .success());
    let output = cli(dir.path(), &["device", "add", "--qr"]);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let text = String::from_utf8(output.stdout).unwrap();
    let registration =
        risunest_sync_connect::Registration::parse_uri(text.lines().next().unwrap()).unwrap();
    assert!(text.lines().count() > 10);
    let status = cli(dir.path(), &["connection", "status"]);
    let status = String::from_utf8(status.stdout).unwrap();
    assert!(!status.contains(&registration.token));
    assert!(!status.contains(&registration.directory.unwrap().key));
}

#[test]
fn offline_managed_registration_requires_directory_before_issuing_a_device() {
    let dir = tempfile::tempdir().unwrap();
    assert!(cli(dir.path(), &["init"]).status.success());
    let executable = std::env::current_exe().unwrap();
    assert!(cli(
        dir.path(),
        &[
            "connection",
            "configure",
            "--cloudflared",
            executable.to_str().unwrap()
        ]
    )
    .status
    .success());
    let output = cli(dir.path(), &["device", "add"]);
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    assert_eq!(
        String::from_utf8(output.stderr).unwrap().trim(),
        "managed-registration-needs-directory"
    );
}
