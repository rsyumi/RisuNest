use super::*;
use crate::management::storage::available;
use serde_json::{json, Value};

const SETTINGS: &str = "backup-settings.json";
const DAMAGED: &str = "backup-settings-damaged";
#[derive(Clone, Serialize, Deserialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BackupSettings {
    pub schema: u8,
    pub enabled: bool,
    pub folder: Option<PathBuf>,
    pub interval_hours: u32,
    pub max_count: Option<u32>,
    pub max_bytes: Option<u64>,
}
impl Default for BackupSettings {
    fn default() -> Self {
        Self {
            schema: 1,
            enabled: false,
            folder: None,
            interval_hours: 24,
            max_count: Some(7),
            max_bytes: None,
        }
    }
}
fn invalid_settings() -> Error {
    Error::new("invalid-backup-settings", 400)
}
impl BackupSettings {
    pub fn load(root: &Path) -> Result<Self> {
        let path = root.join(SETTINGS);
        check_path(&path)?;
        if !path.try_exists()? {
            return Ok(Self::default());
        }
        let damaged = || Error::new(DAMAGED, 409);
        let value: Value = serde_json::from_slice(&fs::read(path)?).map_err(|_| damaged())?;
        if value["schema"].as_u64().is_some_and(|v| v > 1) {
            return Err(Error::new("backup-unsupported", 409));
        }
        let settings: Self = serde_json::from_value(value).map_err(|_| damaged())?;
        settings.validate().map_err(|_| damaged())?;
        Ok(settings)
    }
    // Offer a fresh draft only for malformed contents. Runs and removal
    // must never silently switch to a different backup directory.
    pub fn for_edit(root: &Path) -> Result<(Self, Option<&'static str>)> {
        match Self::load(root) {
            Ok(settings) => Ok((settings, None)),
            Err(e) if e.code == DAMAGED => Ok((Self::default(), Some(DAMAGED))),
            Err(e) => Err(e),
        }
    }
    pub fn validate(&self) -> Result<()> {
        if self.schema != 1
            || !(1..=720).contains(&self.interval_hours)
            || self.max_count.is_some_and(|n| !(1..=1000).contains(&n))
            || self.max_bytes == Some(0)
        {
            return Err(invalid_settings());
        }
        if self.max_count.is_none() && self.max_bytes.is_none() {
            return Err(Error::new("backup-limit-required", 400));
        }
        Ok(())
    }
    fn default_folder(root: &Path) -> Result<PathBuf> {
        let name = if cfg!(windows) {
            "RisuNestSyncBackups"
        } else if cfg!(target_os = "macos") {
            "RisuNest Sync Backups"
        } else {
            "risunest-sync-backups"
        };
        Ok(super::super::sqlite_path(root.parent().ok_or_else(unavailable)?).join(name))
    }
    pub(super) fn selected(&self, root: &Path) -> Result<PathBuf> {
        Ok(self.folder.clone().unwrap_or(Self::default_folder(root)?))
    }
    pub fn folder_for(&self, root: &Path) -> Result<PathBuf> {
        let path = self.selected(root)?;
        if !path.is_absolute() {
            return Err(Error::new("absolute-backup-dir-required", 400));
        }
        if path
            .components()
            .any(|p| matches!(p, std::path::Component::ParentDir))
        {
            return Err(Error::new("unsafe-storage-path", 400));
        }
        check_path(&path).map_err(|e| {
            if e.code == "storage-io" {
                unavailable()
            } else {
                e
            }
        })?;
        let ancestor = path
            .ancestors()
            .find(|p| p.exists())
            .ok_or_else(unavailable)?;
        let base = fs::canonicalize(ancestor).map_err(|_| unavailable())?;
        let actual = base.join(path.strip_prefix(ancestor).map_err(|_| unavailable())?);
        let data = fs::canonicalize(crate::resolve_data_root(root)?)?;
        if actual.starts_with(&data) || data.starts_with(&actual) {
            return Err(Error::new("backup-folder-overlaps-data", 400));
        }
        if !ancestor.is_dir() {
            return Err(unavailable());
        }
        Ok(path)
    }
    pub fn options(mut self, args: &[&str]) -> Result<Self> {
        let mut args = args.iter();
        let mut folder = false;
        while let Some(&arg) = args.next() {
            let value = if arg == "--default-folder" {
                ""
            } else {
                *args.next().ok_or_else(invalid_settings)?
            };
            match arg {
                "--folder" | "--default-folder" if !folder => {
                    self.folder = (arg == "--folder").then(|| PathBuf::from(value));
                    folder = true;
                }
                "--enabled" => self.enabled = value.parse().map_err(|_| invalid_settings())?,
                "--interval-hours" => {
                    self.interval_hours = value.parse().map_err(|_| invalid_settings())?
                }
                "--max-count" => {
                    self.max_count = if value == "none" {
                        None
                    } else {
                        Some(value.parse().map_err(|_| invalid_settings())?)
                    }
                }
                "--max-size-gib" => {
                    self.max_bytes = if value == "none" {
                        None
                    } else {
                        let bytes = value.parse::<f64>().map_err(|_| invalid_settings())?
                            * (1u64 << 30) as f64;
                        if !bytes.is_finite() || !(1.0..=9007199254740991.0).contains(&bytes) {
                            return Err(invalid_settings());
                        }
                        Some(bytes.round() as u64)
                    }
                }
                _ => return Err(invalid_settings()),
            }
        }
        self.validate()?;
        Ok(self)
    }
}
pub fn current_id(root: &Path) -> Option<String> {
    let path = root.join("metadata.sqlite");
    check_path(&path).ok()?;
    let db = Connection::open_with_flags(
        super::super::sqlite_path(&path),
        OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .ok()?;
    let head = Store::read_head(&db).ok()?;
    head.validate().ok()?;
    Some(head.library_id)
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupList {
    pub settings: BackupSettings,
    pub library_id: Option<String>,
    folder: PathBuf,
    default_folder: PathBuf,
    pub snapshots: Vec<Value>,
    pub other_snapshots: Vec<Value>,
    pub size_bytes: Option<u64>,
    free_bytes: Option<u64>,
    count: usize,
    pub warning: Option<&'static str>,
}
pub fn list(root: &Path, id: Option<String>) -> Result<BackupList> {
    let (settings, warning) = BackupSettings::for_edit(root)?;
    let folder = settings.selected(root)?;
    let mut result = BackupList {
        settings,
        library_id: id,
        folder,
        default_folder: BackupSettings::default_folder(root)?,
        snapshots: vec![],
        other_snapshots: vec![],
        size_bytes: Some(0),
        free_bytes: None,
        count: 0,
        warning: None,
    };
    if let Err(e) = result.scan(root) {
        result.warning = Some(if e.code == "storage-io" {
            "backup-folder-unavailable"
        } else {
            e.code
        });
        result.size_bytes = None;
    }
    result.warning = warning.or(result.warning);
    result.count = result.snapshots.len();
    Ok(result)
}
impl BackupList {
    fn scan(&mut self, root: &Path) -> Result<()> {
        let folder = self.settings.folder_for(root)?;
        self.free_bytes = folder.ancestors().find(|p| p.exists()).and_then(available);
        for set in sets(&folder)? {
            let id = set_id(&set)?;
            let current = Some(&id) == self.library_id.as_ref();
            if current {
                self.size_bytes = Some(size(&set, &|| Ok(()))?);
            }
            for entry in entries(&set)? {
                let mut row = json!({"set":id,"id":entry.id,"path":entry.path});
                if let Some(snap) = entry.snapshot {
                    row["createdAt"] = json!(snap.created_at);
                    row["trigger"] = json!(snap.trigger);
                    row["bytes"] = json!(snap.metadata_bytes.saturating_add(snap.object_bytes));
                } else {
                    self.warning = Some(UNREADABLE);
                }
                if current {
                    self.snapshots.push(row);
                } else {
                    self.other_snapshots.push(row);
                }
            }
        }
        if self.newest_over_limit() {
            self.warning = Some(LARGE);
        }
        Ok(())
    }
    fn newest_over_limit(&self) -> bool {
        self.snapshots.len() == 1
            && self
                .size_bytes
                .zip(self.settings.max_bytes)
                .is_some_and(|(n, max)| n > max)
    }
}
pub fn newest(root: &Path, id: &str, settings: &BackupSettings) -> Result<Option<u64>> {
    let folder = settings.folder_for(root)?;
    Ok(entries(&folder.join(id))?
        .into_iter()
        .find_map(|e| e.snapshot.map(|s| s.created_at)))
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub enum Change {
    Settings {
        settings: BackupSettings,
        confirmed: Option<usize>,
    },
    Delete {
        set: String,
        snapshot: String,
    },
}
pub fn change(root: &Path, current: Option<&str>, action: Change) -> Result<Value> {
    let warning = match action {
        Change::Settings {
            settings,
            confirmed,
        } => {
            let (old, damaged) = BackupSettings::for_edit(root)?;
            settings.validate()?;
            let folder = settings
                .folder_for(root)
                .and_then(|path| private_dir(&path).map(|_| path));
            let folder = match folder {
                // Automatic backup can be turned off while its drive is detached.
                Err(e)
                    if e.code == unavailable().code
                        && !settings.enabled
                        && settings.folder == old.folder =>
                {
                    None
                }
                folder => Some(folder?),
            };
            let lower = damaged.is_some()
                || settings.max_count.unwrap_or(u32::MAX) < old.max_count.unwrap_or(u32::MAX)
                || settings.max_bytes.unwrap_or(u64::MAX) < old.max_bytes.unwrap_or(u64::MAX);
            let set = folder.zip(current).map(|(folder, id)| folder.join(id));
            let mut retention = None;
            if let Some(set) = set.filter(|_| lower) {
                check_path(&set)?;
                if set.join("backup-set.json").try_exists()? {
                    set_id(&set)?;
                    let guard = lock_set(&set)?;
                    let plan = plan(&set, Some(&settings), &|| Ok(()))?;
                    let count = plan.delete.len();
                    if count > 0 && confirmed != Some(count) && confirmed != Some(usize::MAX) {
                        return Ok(json!({"deleteCount":count}));
                    }
                    retention = Some((guard, set, plan));
                }
            }
            write_atomic(
                root,
                SETTINGS,
                &serde_json::to_vec(&settings).map_err(|_| invalid_settings())?,
            )?;
            if let Some((_guard, set, plan)) = retention {
                plan.apply(&set, &|| Ok(()))?
            } else {
                None
            }
        }
        Change::Delete { set, snapshot } => {
            if risunest_sync_wire::validate_id(&set).is_err()
                || snapshot_number(&snapshot).is_none()
            {
                return Err(missing());
            }
            let path = BackupSettings::load(root)?.folder_for(root)?.join(&set);
            if set_id(&path)? != set {
                return Err(missing());
            }
            let _guard = lock_set(&path)?;
            let target = path.join("snapshots").join(snapshot);
            check_path(&target)?;
            if !target.join("backup.json").try_exists()? {
                return Err(missing());
            }
            unpublish(&target)?;
            plan(&path, None, &|| Ok(()))?.apply(&path, &|| Ok(()))?
        }
    };
    Ok(json!({"saved":true,"warning":warning}))
}

pub fn offline(root: &Path, action: Option<Change>) -> Result<Value> {
    let root = crate::resolve_data_root(root)?;
    if let Some(action) = action {
        let _owner = super::super::lock_root(&root)?;
        return change(&root, current_id(&root).as_deref(), action);
    }
    let mut value = json!(list(&root, current_id(&root))?);
    value["state"] = json!("idle");
    value["serverRunning"] = json!(false);
    Ok(value)
}
