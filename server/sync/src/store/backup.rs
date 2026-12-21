//! Standalone backups and shared snapshot sets. The manifest publishes a backup.
mod catalog;
mod client;
pub use client::{request, Action};
mod online;
mod replace;
mod settings;
use super::{
    objects::{check_path, sync_directory},
    Store,
};
#[cfg(all(test, feature = "source-observer"))]
use crate::source_observer::small_object_store;
use crate::{Error, Result};
use catalog::*;
pub use catalog::{has_backups, inspect_backup, remove_backups};
pub use online::take_snapshot;
pub use online::{BackupProgress, Trigger};
pub(super) use replace::recover;
#[cfg(not(all(test, feature = "source-observer")))]
use risunest_small_object_store as small_object_store;
use risunest_sync_wire::{canonical, RemoteHead, Sequence};
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
pub(crate) use settings::newest;
pub use settings::{change, list, offline, BackupList, BackupSettings, Change};
use sha2::{Digest, Sha256};
use std::{
    ffi::OsString,
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
};

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BackupManifest {
    pub schema: String,
    pub head: RemoteHead,
    pub metadata_hash: String,
    pub objects: Sequence,
}
fn copy_exact(source: &Path, target: &Path, expected: Option<&str>) -> Result<String> {
    check_path(source)?;
    check_path(target)?;
    fs::create_dir_all(
        target
            .parent()
            .ok_or(Error::new("invalid-backup-path", 400))?,
    )?;
    let mut input = File::open(source)?;
    let mut output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(target)?;
    let mut buffer = [0u8; 64 * 1024];
    let mut digest = Sha256::new();
    loop {
        let n = input.read(&mut buffer)?;
        if n == 0 {
            break;
        }
        output.write_all(&buffer[..n])?;
        digest.update(&buffer[..n]);
    }
    let digest = hex::encode(digest.finalize());
    if expected.is_some_and(|hash| hash != digest) {
        return Err(Error::new("corrupt-backup-object", 409));
    }
    output.sync_all()?;
    sync_directory(target.parent().unwrap())?;
    Ok(digest)
}
fn file_hash(path: &Path) -> Result<String> {
    hash_checked(path, &|| Ok(()))
}
fn hash_checked(path: &Path, check: &dyn Fn() -> Result<()>) -> Result<String> {
    let mut file = File::open(path)?;
    let mut digest = Sha256::new();
    let mut buffer = [0; 64 * 1024];
    loop {
        check()?;
        let n = file.read(&mut buffer)?;
        if n == 0 {
            break;
        }
        digest.update(&buffer[..n]);
    }
    Ok(hex::encode(digest.finalize()))
}
fn copy_objects(db: &Connection, source: &Path, target: &Path) -> Result<u64> {
    let mut statement = db.prepare("SELECT hash,size,storage FROM objects ORDER BY hash")?;
    let mut rows = statement.query([])?;
    let mut count = 0;
    while let Some(row) = rows.next()? {
        let hash: String = row.get(0)?;
        risunest_sync_wire::validate_hash(&hash)?;
        let size: i64 = row.get(1)?;
        let storage: String = row.get(2)?;
        if size < 0 {
            return Err(Error::new("corrupt-backup-object", 409));
        }
        count += 1;
        if storage == "inline" {
            // An inline body travels inside the metadata copy, which is
            // verified whole against its hash. Checking that it is there at
            // the recorded size keeps the count honest without writing out
            // thousands of files a restore would only read back.
            let present = small_object_store::size(db, &hash)
                .map_err(|_| Error::new("corrupt-backup-object", 409))?;
            if present != Some(size as u64) {
                return Err(Error::new("corrupt-backup-object", 409));
            }
            continue;
        }
        if storage != "file" {
            return Err(Error::new("corrupt-backup-object", 409));
        }
        let from = source.join("objects").join(&hash[..2]).join(&hash);
        let to = target.join("objects").join(&hash[..2]).join(&hash);
        if fs::metadata(&from).map(|m| m.len()).ok() != Some(size as u64) {
            return Err(Error::new("corrupt-backup-object", 409));
        }
        copy_exact(&from, &to, Some(&hash))?;
    }
    sync_directory(&target.join("objects"))?;
    Ok(count)
}
fn verify_inline(db: &Connection, check: &dyn Fn() -> Result<()>) -> Result<()> {
    let mut query =
        db.prepare("SELECT hash,size FROM objects WHERE storage='inline' ORDER BY hash")?;
    let mut rows = query.query([])?;
    while let Some(row) = rows.next()? {
        let hash: String = row.get(0)?;
        let size: i64 = row.get(1)?;
        check()?;
        let body = small_object_store::read(db, &hash, super::objects::SMALL_OBJECT_BYTES)
            .map_err(|_| Error::new("corrupt-backup-object", 409))?
            .ok_or(Error::new("corrupt-backup-object", 409))?;
        if size < 0 || body.len() as u64 != size as u64 {
            return Err(Error::new("corrupt-backup-object", 409));
        }
    }
    Ok(())
}
/// The folder of `destination` and the stage that `kind` builds there before
/// it renames the stage to `destination`.
fn stage_beside<'a>(destination: &'a Path, kind: &str) -> Result<(&'a Path, PathBuf)> {
    let invalid = || Error::new("invalid-backup-path", 400);
    let parent = destination.parent().ok_or_else(invalid)?;
    let name = destination.file_name().ok_or_else(invalid)?;
    // A stage name is never a destination, so a sweep cannot take one for a stage.
    if [".risunest-backup-", ".risunest-restore-"]
        .iter()
        .any(|prefix| name.to_string_lossy().starts_with(prefix))
    {
        return Err(invalid());
    }
    let mut stage = OsString::from(format!(".risunest-{kind}-"));
    stage.push(name);
    let stage = parent.join(stage);
    check_path(&stage)?;
    Ok((parent, stage))
}
/// The right to build stages of one kind in a folder. Its holder owns every
/// stage of that kind there, so a stage it finds was left by a run that ended.
struct StageLock {
    path: PathBuf,
    kind: &'static str,
    _file: File,
}
impl StageLock {
    fn take(parent: &Path, kind: &'static str, busy: &'static str) -> Result<Self> {
        let path = parent.join(format!(".risunest-{kind}.lock"));
        check_path(&path)?;
        let mut options = OpenOptions::new();
        options.read(true).write(true).create(true).truncate(false);
        #[cfg(windows)]
        let file = {
            use std::os::windows::fs::OpenOptionsExt;
            use windows_sys::Win32::{
                Foundation::ERROR_SHARING_VIOLATION,
                Storage::FileSystem::{FILE_FLAG_DELETE_ON_CLOSE, FILE_SHARE_DELETE},
            };
            // The lock and its name expire together when this handle closes.
            match options
                .share_mode(FILE_SHARE_DELETE)
                .custom_flags(FILE_FLAG_DELETE_ON_CLOSE)
                .open(&path)
            {
                Err(e) if e.raw_os_error() == Some(ERROR_SHARING_VIOLATION as i32) => {
                    return Err(Error::new(busy, 409));
                }
                result => result?,
            }
        };
        #[cfg(not(windows))]
        let file = options.open(&path)?;
        file.try_lock().map_err(|_| Error::new(busy, 409))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            // An earlier holder may have unlinked our open file before we locked it.
            let held = file.metadata()?;
            if !fs::symlink_metadata(&path)
                .is_ok_and(|path| (path.dev(), path.ino()) == (held.dev(), held.ino()))
            {
                return Err(Error::new(busy, 409));
            }
        }
        Ok(Self {
            path,
            kind,
            _file: file,
        })
    }
    /// Removes the stages that ended runs left. A folder holding `keep` is
    /// not a stage, and neither is one holding a finished backup unless it is
    /// `own`, the stage of this run. A stage that cannot be removed now is
    /// tried again by the next run.
    fn discard_stages(&self, keep: &Path, own: Option<&Path>) {
        let Some(parent) = self.path.parent() else {
            return;
        };
        for path in stage_folders(parent, self.kind) {
            if !keep.starts_with(&path)
                && (own == Some(path.as_path()) || !path.join("backup.json").exists())
            {
                let _ = fs::remove_dir_all(&path);
            }
        }
    }
}
/// The folders in `parent` named as stages of `kind`. A link is not a folder.
fn stage_folders(parent: &Path, kind: &str) -> Vec<PathBuf> {
    let prefix = format!(".risunest-{kind}-");
    let Ok(entries) = fs::read_dir(parent) else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter(|entry| {
            entry.file_name().to_string_lossy().starts_with(&prefix)
                && entry.file_type().is_ok_and(|kind| kind.is_dir())
        })
        .map(|entry| entry.path())
        .collect()
}
/// Removes, as a store at `destination` opens, the stages that killed
/// restores left in its folder.
pub(super) fn discard_restore_stages(destination: &Path) {
    let Ok((parent, _)) = stage_beside(destination, "restore") else {
        return;
    };
    if !stage_folders(parent, "restore").is_empty() {
        if let Ok(stages) = StageLock::take(parent, "restore", "restore-in-progress") {
            stages.discard_stages(destination, None);
        }
    }
}
#[cfg(not(windows))]
impl Drop for StageLock {
    // Removed while still locked, so no later run locks a file this one is
    // about to remove.
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}
impl Store {
    pub fn backup(&self, destination: &Path) -> Result<BackupManifest> {
        #[cfg(all(test, feature = "source-observer"))]
        crate::source_observer::unsupported(&self.root, "administration-backup");
        if !destination.is_absolute() {
            return Err(Error::new("absolute-backup-dir-required", 400));
        }
        check_path(destination)?;
        if destination.exists() {
            return Err(Error::new("backup-destination-exists", 409));
        }
        let (parent, staged) = stage_beside(destination, "backup")?;
        let stages = StageLock::take(parent, "backup", "backup-in-progress")?;
        stages.discard_stages(&self.root, Some(&staged));
        let _gate = self
            .objects_gate
            .lock()
            .map_err(|_| Error::new("storage-unavailable", 503))?;
        let db = self.db()?;
        fs::create_dir(&staged)?;
        let stage = staged.as_path();
        // Everything below writes only into the stage this call created, so a
        // failure removes it whole and only a finished copy takes the name.
        let written = (move || -> Result<BackupManifest> {
            fs::create_dir(stage.join("objects"))?;
            let metadata = stage.join("metadata.sqlite");
            db.execute(
                "VACUUM INTO ?1",
                [metadata
                    .to_str()
                    .ok_or(Error::new("invalid-backup-path", 400))?],
            )?;
            // FlushFileBuffers on Windows requires a writable file handle.
            OpenOptions::new()
                .read(true)
                .write(true)
                .open(&metadata)?
                .sync_all()
                .map_err(|_| Error::new("backup-metadata-flush", 503))?;
            let objects = copy_objects(&db, &self.root, stage)?;
            let head = Self::read_head(&db)?;
            drop(db);
            drop(_gate);
            let snapshot =
                Connection::open_with_flags(&metadata, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
            verify_inline(&snapshot, &|| Ok(()))?;
            drop(snapshot);
            let manifest = BackupManifest {
                schema: "risunest-sync-backup-v1".into(),
                head,
                metadata_hash: file_hash(&metadata)?,
                objects: objects.into(),
            };
            let mut marker = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(stage.join("backup.json"))?;
            marker.write_all(&canonical::encode(&manifest)?)?;
            marker.sync_all()?;
            drop(marker);
            sync_directory(stage)?;
            if destination.exists() {
                return Err(Error::new("backup-destination-exists", 409));
            }
            fs::rename(stage, destination)?;
            Ok(manifest)
        })();
        let manifest = match written {
            Ok(manifest) => manifest,
            Err(error) => {
                let _ = fs::remove_dir_all(&staged);
                return Err(error);
            }
        };
        sync_directory(parent)?;
        Ok(manifest)
    }
    pub fn restore_backup(source: &Path, destination: &Path) -> Result<Self> {
        #[cfg(all(test, feature = "source-observer"))]
        crate::source_observer::unsupported(source, "administration-restore");
        if !source.is_absolute() || !destination.is_absolute() {
            return Err(Error::new("absolute-backup-dir-required", 400));
        }
        check_path(source)?;
        check_path(destination)?;
        if destination.exists() {
            return Err(Error::new("restore-destination-exists", 409));
        }
        let (parent, staged) = stage_beside(destination, "restore")?;
        if source.starts_with(&staged) {
            return Err(Error::new("invalid-backup-path", 400));
        }
        let stages = StageLock::take(parent, "restore", "restore-in-progress")?;
        stages.discard_stages(source, None);
        let (manifest, objects, v2) = read_source(source)?;
        let _set_lock = if v2.is_some() {
            Some(lock_set(&objects)?)
        } else {
            None
        };
        let source_db = source.join("metadata.sqlite");
        check_path(&source_db)?;
        if file_hash(&source_db).ok().as_ref() != Some(&manifest.metadata_hash) {
            return Err(Error::new("corrupt-backup-metadata", 409));
        }
        let db = Connection::open_with_flags(&source_db, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        let integrity: String = db.query_row("PRAGMA integrity_check", [], |r| r.get(0))?;
        if integrity != "ok" || Self::read_head(&db)? != manifest.head {
            return Err(Error::new("corrupt-backup-metadata", 409));
        }
        // Owner-only, as the temporary directory this stage replaces.
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut fs::DirBuilder::new(), 0o700)
            .create(&staged)?;
        #[cfg(not(unix))]
        fs::create_dir(&staged)?;
        let published = (|| -> Result<()> {
            fs::create_dir(staged.join("objects"))?;
            fs::create_dir(staged.join("staging"))?;
            verify_inline(&db, &|| Ok(()))?;
            let count = copy_objects(&db, &objects, &staged)?;
            if let Some(snapshot) = v2 {
                let (files, bytes): (i64, i64) = db.query_row(
                    "SELECT count(*),coalesce(sum(size),0) FROM objects WHERE storage='file'",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )?;
                if files as u64 != snapshot.objects
                    || bytes as u64 != snapshot.object_bytes
                    || fs::metadata(&source_db)?.len() != snapshot.metadata_bytes
                {
                    return Err(Error::new("corrupt-backup-metadata", 409));
                }
            } else if Sequence::from(count) != manifest.objects {
                return Err(Error::new("corrupt-backup-metadata", 409));
            }
            copy_exact(
                &source_db,
                &staged.join("metadata.sqlite"),
                Some(&manifest.metadata_hash),
            )?;
            let store = Self::open(&staged)?;
            store.rotate_restored_epoch()?;
            let checkpoint = store.checkpoint_wal()?;
            if checkpoint.incomplete() {
                return Err(Error::new("restore-checkpoint-incomplete", 503));
            }
            drop(store);
            sync_directory(&staged)?;
            if destination.exists() {
                return Err(Error::new("restore-destination-exists", 409));
            }
            fs::rename(&staged, destination)?;
            Ok(())
        })();
        if let Err(error) = published {
            let _ = fs::remove_dir_all(&staged);
            return Err(error);
        }
        sync_directory(parent)?;
        Self::open(destination)
    }
}
