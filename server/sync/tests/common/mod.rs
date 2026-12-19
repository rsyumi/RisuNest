#![allow(dead_code)]
use risunest_sync_server::store::{Device, Store};
use risunest_sync_wire::{
    lww::{PushRequest, UnitChange},
    stamp::Stamp,
    unit::{UnitKey, UnitValue},
};
use std::time::Duration;
/// Turns a lost response into a failure. Loopback replies arrive far
/// sooner, so it never decides an outcome.
pub const HANG_BOUND: Duration = Duration::from_secs(60);
pub const WRITER_A: &str = "00000000-0000-4000-8000-000000000001";
pub const WRITER_B: &str = "00000000-0000-4000-8000-000000000002";
pub fn device(store: &Store) -> Device {
    let credential = store.add_device().unwrap();
    store
        .authenticate(&credential.library_id, &credential.token)
        .unwrap()
}
pub fn inline(key: &str, writer: &str, physical: u64, value: &str) -> UnitChange {
    unit(
        &["root", key],
        writer,
        physical,
        UnitValue::inline(&serde_json::to_vec(value).unwrap()).unwrap(),
    )
}
pub fn unit(key: &[&str], writer: &str, physical: u64, value: UnitValue) -> UnitChange {
    UnitChange {
        key: UnitKey::new(key).unwrap(),
        stamp: Stamp {
            physical_ms: physical.into(),
            logical: 0,
            writer_id: writer.into(),
        },
        value,
    }
}
pub fn request(
    store: &Store,
    writer: &str,
    operation: &str,
    changes: Vec<UnitChange>,
) -> PushRequest {
    PushRequest {
        library_id: store.head().unwrap().library_id,
        writer_id: writer.into(),
        operation_id: operation.into(),
        changes,
    }
}

/// Creates a directory junction on Windows and a symlink elsewhere.
pub fn link_directory(link: &std::path::Path, target: &std::path::Path) {
    #[cfg(windows)]
    {
        // Directory junctions require no symlink privilege. Arguments refer
        // only to this test's temporary directories; no cleanup shell runs.
        let plain = |path: &std::path::Path| {
            let text = path.to_str().unwrap();
            std::path::PathBuf::from(text.strip_prefix(r"\\?\").unwrap_or(text))
        };
        let output = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(plain(link))
            .arg(plain(target))
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "synthetic junction creation failed"
        );
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link).unwrap();
}
