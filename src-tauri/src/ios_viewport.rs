use crate::persistent_store::device_store::DEVICE_DATABASE_FILE;
use rusqlite::OpenFlags;
use std::path::Path;

#[derive(Debug, PartialEq)]
enum Zoom {
    System,
    PreventFocus { allow_pinch: bool },
}

impl Zoom {
    fn read(root: &Path) -> Self {
        Self::read_setting(root).unwrap_or(Self::System)
    }

    // The renderer has not opened the store yet. Never create or migrate it here.
    fn read_setting(root: &Path) -> Option<Self> {
        let db = crate::sqlite_open::open_with_flags(
            root.join("persistent").join(DEVICE_DATABASE_FILE),
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .ok()?;
        db.busy_timeout(std::time::Duration::ZERO).ok()?;
        // Bound the startup read even if a damaged backup put a large blob in this row.
        let encoded: String = db.query_row(
            "SELECT value FROM device_settings WHERE key = ?1 AND length(CAST(value AS BLOB)) <= 65536",
            ["risuNestDeviceSettings"],
            |row| row.get(0),
        ).ok()?;
        // Device markers are JSON strings inside the store's JSON value.
        let marker: String = serde_json::from_str(&encoded).ok()?;
        let settings: serde_json::Value = serde_json::from_str(&marker).ok()?;
        if settings["schema"] != "risunest.device-settings/v1"
            || settings["iosPreventFocusZoom"] != true
        {
            return None;
        }
        let allow_pinch = match settings.get("iosAllowPinchZoom") {
            Some(value) => value.as_bool()?,
            None => true,
        };
        Some(Self::PreventFocus { allow_pinch })
    }
}

#[cfg(target_os = "ios")]
pub(crate) fn configure<'a>(
    root: &Path,
    builder: tauri::WebviewWindowBuilder<'a, tauri::Wry, tauri::App>,
) -> tauri::WebviewWindowBuilder<'a, tauri::Wry, tauri::App> {
    let zoom = Zoom::read(root);
    wry::set_ios_ignores_viewport_scale_limits(zoom == Zoom::PreventFocus { allow_pinch: true });
    match zoom {
        Zoom::System => builder,
        Zoom::PreventFocus { .. } => builder.initialization_script(include_str!("ios_viewport.js")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::persistent_store::device_store::sections::{
        freeze_backup_sections, restore_frozen_backup_sections,
    };
    use crate::persistent_store::device_store::DeviceStore;
    use risunest_external_storage_format::section::SectionKind;
    use serde_json::json;

    #[test]
    fn startup_follows_saved_zoom_choices_without_creating_a_store() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("persistent");
        assert_eq!(Zoom::read(root.path()), Zoom::System);
        assert!(!dir.exists());

        std::fs::create_dir(&dir).unwrap();
        assert_eq!(Zoom::read(root.path()), Zoom::System);
        assert!(!dir.join(DEVICE_DATABASE_FILE).exists());

        let mut store = DeviceStore::open(&dir).unwrap();
        let save = |focus: bool, pinch: bool| {
            let marker = json!({
                "schema": "risunest.device-settings/v1", "iosPreventFocusZoom": focus,
                "iosAllowPinchZoom": pinch, "performanceProfile": "low-spec",
            });
            store
                .write_setting("risuNestDeviceSettings", &json!(marker.to_string()))
                .unwrap();
            Zoom::read(root.path())
        };
        assert_eq!(save(false, false), Zoom::System);
        assert_eq!(save(true, true), Zoom::PreventFocus { allow_pinch: true });
        assert_eq!(save(true, false), Zoom::PreventFocus { allow_pinch: false });
        let captured = store
            .capture_backup_sections(
                &[
                    SectionKind::LocalSettings,
                    SectionKind::Hypa,
                    SectionKind::LocalPlugins,
                ],
                root.path(),
            )
            .unwrap();
        let backup = freeze_backup_sections(&captured.iter().collect::<Vec<_>>()).unwrap();
        let restored = tempfile::tempdir().unwrap();
        let destination = restored.path().join("persistent");
        std::fs::create_dir(&destination).unwrap();
        let mut target = DeviceStore::open(&destination).unwrap();
        assert_eq!(Zoom::read(restored.path()), Zoom::System);
        let tx = target.transaction().unwrap();
        let stamp = risunest_sync_wire::stamp::Stamp {
            physical_ms: 1.into(),
            logical: 0,
            writer_id: uuid::Uuid::new_v4().to_string(),
        };
        restore_frozen_backup_sections(&tx, &backup, &stamp).unwrap();
        tx.commit().unwrap();
        assert_eq!(
            Zoom::read(restored.path()),
            Zoom::PreventFocus { allow_pinch: false }
        );
        store
            .write_setting("risuNestDeviceSettings", &json!("broken"))
            .unwrap();
        assert_eq!(Zoom::read(root.path()), Zoom::System);
    }
}
