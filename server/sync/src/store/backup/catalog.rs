use super::*;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

const SET: &str = "backup-set.json";
const LOCK: &str = ".risunest-backup.lock";
const MARKER: &str = "backup.json";
const DB: &str = "metadata.sqlite";
pub(super) const UNREADABLE: &str = "backup-snapshot-unreadable";
pub(super) const LARGE: &str = "backup-larger-than-limit";

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SetMarker {
    schema: String,
    library_id: String,
}

mod decimal {
    use super::*;
    pub fn serialize<S: serde::Serializer>(n: &u64, s: S) -> std::result::Result<S::Ok, S::Error> {
        s.serialize_str(&n.to_string())
    }
    pub fn deserialize<'de, D: serde::Deserializer<'de>>(
        d: D,
    ) -> std::result::Result<u64, D::Error> {
        Sequence::deserialize(d)?
            .as_str()
            .parse()
            .map_err(serde::de::Error::custom)
    }
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Snapshot {
    pub schema: String,
    #[serde(with = "decimal")]
    pub created_at: u64,
    pub trigger: Trigger,
    pub head: RemoteHead,
    pub metadata_hash: String,
    #[serde(with = "decimal")]
    pub metadata_bytes: u64,
    #[serde(with = "decimal")]
    pub objects: u64,
    #[serde(with = "decimal")]
    pub object_bytes: u64,
}
pub(super) const V2: &str = "risunest-sync-backup-v2";

fn invalid() -> Error {
    Error::new("invalid-backup", 409)
}
pub(super) fn unavailable() -> Error {
    Error::new("backup-folder-unavailable", 503)
}
pub(super) fn missing() -> Error {
    Error::new("backup-not-found", 404)
}
fn unowned() -> Error {
    Error::new("removal-unowned-backup-files", 409)
}
pub(super) fn busy() -> Error {
    Error::new("backup-in-progress", 409)
}
pub(super) fn private_dir(path: &Path) -> Result<()> {
    check_path(path)?;
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder
        .recursive(true)
        .create(path)
        .map_err(|_| unavailable())?;
    Ok(())
}
pub(super) fn write_atomic(dir: &Path, name: &str, bytes: &[u8]) -> Result<()> {
    check_path(&dir.join(name))?;
    let mut file = tempfile::Builder::new()
        .prefix(".risunest-tmp-")
        .tempfile_in(dir)?;
    file.write_all(bytes)?;
    file.as_file().sync_all()?;
    file.persist(dir.join(name))
        .map_err(|e| Error::from(e.error))?;
    sync_directory(dir)
}
fn read<T: serde::de::DeserializeOwned>(path: &Path) -> Result<T> {
    check_path(path)?;
    let meta = fs::metadata(path).map_err(|_| missing())?;
    if !meta.is_file() || meta.len() > risunest_sync_wire::MAX_METADATA_BYTES as u64 {
        return Err(invalid());
    }
    canonical::decode(&fs::read(path)?, risunest_sync_wire::MAX_METADATA_BYTES)
        .map_err(|_| invalid())
}
pub(super) fn set_id(path: &Path) -> Result<String> {
    let marker: SetMarker = read(&path.join(SET))?;
    if marker.schema != "risunest-sync-backup-set-v1"
        || path.file_name() != Some(marker.library_id.as_ref())
        || risunest_sync_wire::validate_id(&marker.library_id).is_err()
    {
        return Err(invalid());
    }
    Ok(marker.library_id)
}
pub(super) fn lock_set(set: &Path) -> Result<File> {
    let path = set.join(LOCK);
    check_path(&path)?;
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(path)?;
    file.try_lock().map_err(|_| busy())?;
    Ok(file)
}
pub(super) fn prepare(folder: &Path, id: &str) -> Result<(PathBuf, File)> {
    risunest_sync_wire::validate_id(id)?;
    private_dir(folder)?;
    let set = folder.join(id);
    private_dir(&set)?;
    let guard = lock_set(&set)?;
    if !set.join(SET).try_exists()? {
        for entry in fs::read_dir(&set)? {
            if entry?.file_name() != LOCK {
                return Err(unavailable());
            }
        }
        write_atomic(
            &set,
            SET,
            &canonical::encode(&SetMarker {
                schema: "risunest-sync-backup-set-v1".into(),
                library_id: id.into(),
            })?,
        )?;
    }
    set_id(&set)?;
    for name in ["objects", "snapshots"] {
        private_dir(&set.join(name))?;
    }
    sync_directory(folder)?;
    Ok((set, guard))
}
pub(super) fn read_source(path: &Path) -> Result<(BackupManifest, PathBuf, Option<Snapshot>)> {
    let marker = path.join(MARKER);
    let (manifest, objects, snapshot) = match read::<Value>(&marker)?["schema"].as_str() {
        Some("risunest-sync-backup-v1") => {
            (read::<BackupManifest>(&marker)?, path.to_owned(), None)
        }
        Some(V2) => {
            let snap: Snapshot = read(&marker)?;
            let parent = path.parent().ok_or_else(invalid)?;
            let set = parent.parent().ok_or_else(invalid)?;
            let db = path.join(DB);
            check_path(&db)?;
            if parent.file_name() != Some("snapshots".as_ref())
                || set_id(set)? != snap.head.library_id
                || !fs::metadata(db).is_ok_and(|m| m.len() == snap.metadata_bytes)
            {
                return Err(invalid());
            }
            (
                BackupManifest {
                    schema: V2.into(),
                    head: snap.head.clone(),
                    objects: snap.objects.into(),
                    metadata_hash: snap.metadata_hash.clone(),
                },
                set.to_owned(),
                Some(snap),
            )
        }
        _ => return Err(invalid()),
    };
    manifest.head.validate().map_err(|_| invalid())?;
    risunest_sync_wire::validate_hash(&manifest.metadata_hash).map_err(|_| invalid())?;
    Ok((manifest, objects, snapshot))
}
pub fn inspect_backup(path: &Path) -> Result<Value> {
    if !path.is_absolute() {
        return Err(Error::new("absolute-backup-dir-required", 400));
    }
    let (manifest, _, snapshot) = read_source(path)?;
    let time = snapshot.map(|s| s.created_at).or_else(|| {
        fs::metadata(path.join(MARKER))
            .ok()?
            .modified()
            .ok()?
            .duration_since(std::time::UNIX_EPOCH)
            .ok()
            .map(|v| v.as_secs())
    });
    Ok(json!({"libraryId":manifest.head.library_id,"createdAt":time,"path":path}))
}

pub(super) fn sets(folder: &Path) -> Result<Vec<PathBuf>> {
    check_path(folder)?;
    if !folder.try_exists()? {
        return Ok(vec![]);
    }
    let mut all = Vec::new();
    for entry in fs::read_dir(folder).map_err(|_| unavailable())? {
        let entry = entry?;
        let path = entry.path();
        if entry.file_type()?.is_dir()
            && check_path(&path).is_ok()
            && path.join(SET).try_exists()?
        {
            set_id(&path)?;
            all.push(path);
        }
    }
    all.sort();
    Ok(all)
}
pub(super) fn snapshot_number(id: &str) -> Option<u64> {
    let (name, n) = id.split_once('-').unwrap_or((id, "1"));
    if name.len() != 16
        || !name.bytes().enumerate().all(|(i, c)| match i {
            8 => c == b'T',
            15 => c == b'Z',
            _ => c.is_ascii_digit(),
        })
        || !n.bytes().all(|c| c.is_ascii_digit())
    {
        return None;
    }
    n.parse().ok()
}
pub(super) struct Entry {
    pub path: PathBuf,
    pub id: String,
    pub snapshot: Option<Snapshot>,
}
pub(super) fn entries(set: &Path) -> Result<Vec<Entry>> {
    let mut all = vec![];
    let dir = set.join("snapshots");
    check_path(&dir)?;
    if !dir.try_exists()? {
        return Ok(all);
    }
    for item in fs::read_dir(dir)? {
        let item = item?;
        let path = item.path();
        let id = item.file_name().to_string_lossy().into_owned();
        if snapshot_number(&id).is_none() || !item.file_type()?.is_dir() {
            continue;
        }
        check_path(&path)?;
        if !path.join(MARKER).try_exists()? {
            continue;
        }
        let snapshot = read_source(&path).ok().and_then(|v| v.2);
        // A running backup may delete a listed snapshot before it is read.
        if snapshot.is_none() && !path.join(MARKER).try_exists()? {
            continue;
        }
        all.push(Entry { path, id, snapshot });
    }
    all.sort_by_cached_key(|e| std::cmp::Reverse((e.id[..16].to_owned(), snapshot_number(&e.id))));
    Ok(all)
}
fn contents(dir: &Path) -> Result<Vec<fs::DirEntry>> {
    check_path(dir)?;
    match fs::read_dir(dir) {
        Ok(entries) => Ok(entries.collect::<std::io::Result<_>>()?),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(vec![]),
        Err(e) => Err(e.into()),
    }
}
fn owned_snapshot(path: &Path, stage: bool) -> Result<Vec<PathBuf>> {
    let mut files = vec![];
    for entry in contents(path)? {
        let name = entry.file_name();
        let name = name.to_str().ok_or_else(unowned)?;
        check_path(&entry.path())?;
        if !(matches!(name, DB | MARKER)
            || stage
                && matches!(
                    name,
                    "metadata.sqlite-journal"
                        | "metadata.sqlite-shm"
                        | "metadata.sqlite-wal"
                        | "object.tmp"
                ))
            || !entry.file_type()?.is_file()
        {
            return Err(unowned());
        }
        files.push(entry.path());
    }
    Ok(files)
}
// Retention owns just these two files. User additions survive even inside a
// snapshot that has fallen out of retention.
pub(super) fn unpublish(path: &Path) -> Result<()> {
    for name in [MARKER, DB] {
        let file = path.join(name);
        check_path(&file)?;
        if file.try_exists()? && file.is_file() {
            fs::remove_file(&file)?;
            if name == MARKER {
                sync_directory(path)?;
            }
        }
    }
    if fs::read_dir(path)?.next().is_none() {
        fs::remove_dir(path)?;
    }
    sync_directory(path.parent().unwrap())
}
pub(super) fn discard(path: &Path, stage: bool) -> Result<()> {
    let mut files = owned_snapshot(path, stage)?;
    files.sort_by_key(|p| p.file_name() != Some(MARKER.as_ref()));
    for file in files {
        fs::remove_file(file)?;
    }
    fs::remove_dir(path)?;
    sync_directory(path.parent().unwrap())
}
fn is_stage(name: &str) -> bool {
    name.strip_prefix(".risunest-backup-")
        .and_then(snapshot_number)
        .is_some()
}
pub(super) fn cleanup(set: &Path) -> Result<()> {
    for entry in contents(set)? {
        if is_stage(&entry.file_name().to_string_lossy()) && entry.file_type()?.is_dir() {
            discard(&entry.path(), true)?;
        }
    }
    for entry in contents(&set.join("snapshots"))? {
        if snapshot_number(&entry.file_name().to_string_lossy()).is_some()
            && entry.file_type()?.is_dir()
        {
            check_path(&entry.path())?;
            if !entry.path().join(MARKER).try_exists()?
                && owned_snapshot(&entry.path(), false).is_ok()
            {
                discard(&entry.path(), false)?;
            }
        }
    }
    Ok(())
}
fn objects(
    set: &Path,
    strict: bool,
    check: &dyn Fn() -> Result<()>,
) -> Result<HashMap<String, u64>> {
    let mut files = HashMap::new();
    for shard in contents(&set.join("objects"))? {
        check()?;
        let name = shard.file_name().to_string_lossy().into_owned();
        if !shard.file_type()?.is_dir()
            || name.len() != 2
            || !name
                .bytes()
                .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
        {
            if strict {
                return Err(unowned());
            }
            continue;
        }
        for entry in contents(&shard.path())? {
            check()?;
            let hash = entry.file_name().to_string_lossy().into_owned();
            if !entry.file_type()?.is_file()
                || !hash.starts_with(&name)
                || risunest_sync_wire::validate_hash(&hash).is_err()
            {
                if strict {
                    return Err(unowned());
                }
                continue;
            }
            if strict {
                check_path(&entry.path())?;
            }
            files.insert(hash, entry.metadata()?.len());
        }
    }
    Ok(files)
}
pub(super) fn size(dir: &Path, check: &dyn Fn() -> Result<()>) -> Result<u64> {
    let mut total = 0;
    let mut stack = vec![dir.to_owned()];
    while let Some(next) = stack.pop() {
        for e in contents(&next)? {
            check()?;
            if e.file_type()?.is_dir() {
                if check_path(&e.path()).is_ok() {
                    stack.push(e.path());
                }
            } else if e.file_type()?.is_file() {
                // The status is read while a backup moves and deletes files.
                match e.metadata() {
                    Ok(meta) => total += meta.len(),
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
                    Err(e) => return Err(e.into()),
                }
            }
        }
    }
    Ok(total)
}
pub(super) struct Plan {
    pub delete: Vec<PathBuf>,
    unused: Vec<PathBuf>,
    pub warning: Option<&'static str>,
}
impl Plan {
    pub fn apply(self, set: &Path, check: &dyn Fn() -> Result<()>) -> Result<Option<&'static str>> {
        for path in self.delete.into_iter().rev() {
            check()?;
            unpublish(&path)?;
        }
        for path in self.unused {
            check()?;
            check_path(&path)?;
            fs::remove_file(path)?;
        }
        sync_directory(set)?;
        Ok(self.warning)
    }
}
// Walk newest first. A body's cost belongs to the newest snapshot needing it.
// Do not remove any bodies unless every retained database was readable.
pub(super) fn plan(
    set: &Path,
    limits: Option<&BackupSettings>,
    check: &dyn Fn() -> Result<()>,
) -> Result<Plan> {
    let mut delete = vec![];
    let mut warning = None;
    let mut unused = objects(set, false, check)?;
    let snapshots = entries(set)?;
    let max_count = limits.and_then(|l| l.max_count);
    let max_bytes = limits.and_then(|l| l.max_bytes);
    let own_bytes = |dir: &Path| -> u64 {
        [MARKER, DB]
            .iter()
            .filter_map(|name| fs::symlink_metadata(dir.join(name)).ok())
            .filter(|meta| meta.is_file())
            .map(|meta| meta.len())
            .sum()
    };
    let mut bytes = 0u64;
    let mut exceeded = false;
    if let Some(max) = max_bytes {
        let total = size(set, check)?;
        exceeded = total > max;
        // Start with bytes that deleting even the entire known inventory
        // would not free (including files supplied by the user).
        bytes = total
            .saturating_sub(unused.values().sum())
            .saturating_sub(snapshots.iter().map(|e| own_bytes(&e.path)).sum());
    }
    let mut over = false;
    for (index, entry) in snapshots.into_iter().enumerate() {
        check()?;
        if over || max_count.is_some_and(|max| index >= max as usize) {
            delete.push(entry.path);
            continue;
        }
        let needed = (|| -> Result<Vec<String>> {
            let snapshot = entry.snapshot.ok_or_else(invalid)?;
            let db =
                Connection::open_with_flags(entry.path.join(DB), OpenFlags::SQLITE_OPEN_READ_ONLY)?;
            let mut stmt = db.prepare("SELECT hash FROM objects WHERE storage='file'")?;
            let mut rows = stmt.query([])?;
            let mut needed = vec![];
            let mut count = 0;
            while let Some(row) = rows.next()? {
                check()?;
                count += 1;
                let hash: String = row.get(0)?;
                risunest_sync_wire::validate_hash(&hash)?;
                if unused.contains_key(&hash) {
                    needed.push(hash);
                }
            }
            if count != snapshot.objects {
                return Err(invalid());
            }
            Ok(needed)
        })();
        let needed = match needed {
            Ok(needed) => needed,
            Err(_) => {
                check()?;
                // It cannot be restored, and keeping it keeps every file left,
                // so it makes room before any readable snapshot does.
                if exceeded && index > 0 {
                    delete.push(entry.path);
                    continue;
                }
                warning = Some(UNREADABLE);
                unused.keys().cloned().collect()
            }
        };
        bytes += own_bytes(&entry.path) + needed.iter().map(|hash| unused[hash]).sum::<u64>();
        if max_bytes.is_some_and(|max| bytes > max) {
            over = true;
            if index > 0 {
                delete.push(entry.path);
                continue;
            }
            warning.get_or_insert(LARGE);
        }
        for hash in needed {
            unused.remove(&hash);
        }
    }
    let unused = unused
        .into_keys()
        .map(|hash| set.join("objects").join(&hash[..2]).join(hash))
        .collect();
    Ok(Plan {
        delete,
        unused,
        warning,
    })
}

fn backup_sets(root: &Path) -> Result<Vec<PathBuf>> {
    let root = crate::resolve_data_root(root)?;
    let settings = BackupSettings::load(&root)?;
    let mut all = HashSet::new();
    for folder in [
        settings.folder_for(&root)?,
        BackupSettings::default().folder_for(&root)?,
    ] {
        for set in sets(&folder)? {
            all.insert(fs::canonicalize(set)?);
        }
    }
    Ok(all.into_iter().collect())
}
pub fn has_backups(root: &Path) -> Result<bool> {
    Ok(!backup_sets(root)?.is_empty())
}
fn validate_tree(set: &Path) -> Result<()> {
    set_id(set)?;
    for e in contents(set)? {
        check_path(&e.path())?;
        match e.file_name().to_str().ok_or_else(unowned)? {
            SET | LOCK if e.file_type()?.is_file() => (),
            "objects" => {
                objects(set, true, &|| Ok(()))?;
            }
            "snapshots" => {
                for snapshot in contents(&e.path())? {
                    if snapshot_number(&snapshot.file_name().to_string_lossy()).is_none()
                        || !snapshot.file_type()?.is_dir()
                    {
                        return Err(unowned());
                    }
                    owned_snapshot(&snapshot.path(), false)?;
                }
            }
            name if is_stage(name) && e.file_type()?.is_dir() => {
                owned_snapshot(&e.path(), true)?;
            }
            _ => return Err(unowned()),
        }
    }
    Ok(())
}
pub fn remove_backups(root: &Path) -> Result<()> {
    let sets = backup_sets(root)?;
    let mut locks = vec![];
    for set in &sets {
        validate_tree(set).map_err(|_| unowned())?;
        locks.push(lock_set(set)?);
    }
    for (set, lock) in sets.into_iter().zip(locks) {
        validate_tree(&set).map_err(|_| unowned())?;
        for e in contents(&set)? {
            if e.file_name() == LOCK || e.file_name() == SET {
                continue;
            }
            if e.file_name() == "objects" {
                for shard in contents(&e.path())? {
                    for object in contents(&shard.path())? {
                        fs::remove_file(object.path())?;
                    }
                    fs::remove_dir(shard.path())?;
                }
                fs::remove_dir(e.path())?;
            } else if e.file_name() == "snapshots" {
                for snapshot in contents(&e.path())? {
                    discard(&snapshot.path(), false)?;
                }
                fs::remove_dir(e.path())?;
            } else {
                discard(&e.path(), true)?;
            }
        }
        fs::remove_file(set.join(SET))?;
        drop(lock);
        fs::remove_file(set.join(LOCK))?;
        fs::remove_dir(set)?;
    }
    let default = BackupSettings::default().folder_for(&crate::resolve_data_root(root)?)?;
    if default.is_dir() && fs::read_dir(&default)?.next().is_none() {
        fs::remove_dir(default)?;
    }
    Ok(())
}
