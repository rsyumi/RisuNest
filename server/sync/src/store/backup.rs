//! Cold administration backup. The final manifest is the completion marker.
use super::{
    objects::{check_path, sync_directory},
    Store,
};
#[cfg(all(test, feature = "source-observer"))]
use crate::source_observer::small_object_store;
use crate::{Error, Result};
#[cfg(not(all(test, feature = "source-observer")))]
use risunest_small_object_store as small_object_store;
use risunest_sync_wire::{canonical, RemoteHead, Sequence};
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::Path,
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
    let mut file = File::open(path)?;
    let mut digest = Sha256::new();
    let mut buffer = [0; 64 * 1024];
    loop {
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
        if fs::metadata(&from)?.len() != size as u64 {
            return Err(Error::new("corrupt-backup-object", 409));
        }
        copy_exact(&from, &to, Some(&hash))?;
    }
    sync_directory(&target.join("objects"))?;
    Ok(count)
}
fn verify_inline(db: &Connection) -> Result<()> {
    let mut query =
        db.prepare("SELECT hash,size FROM objects WHERE storage='inline' ORDER BY hash")?;
    let mut rows = query.query([])?;
    while let Some(row) = rows.next()? {
        let hash: String = row.get(0)?;
        let size: i64 = row.get(1)?;
        let body = small_object_store::read(db, &hash, super::objects::SMALL_OBJECT_BYTES)
            .map_err(|_| Error::new("corrupt-backup-object", 409))?
            .ok_or(Error::new("corrupt-backup-object", 409))?;
        if size < 0 || body.len() as u64 != size as u64 {
            return Err(Error::new("corrupt-backup-object", 409));
        }
    }
    Ok(())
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
        let _gate = self
            .objects_gate
            .lock()
            .map_err(|_| Error::new("storage-unavailable", 503))?;
        let db = self.db()?;
        fs::create_dir(destination)?;
        // Everything below writes only into the directory this call created,
        // so a failure removes it whole.
        let written = (move || -> Result<BackupManifest> {
            fs::create_dir(destination.join("objects"))?;
            let metadata = destination.join("metadata.sqlite");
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
            let objects = copy_objects(&db, &self.root, destination)?;
            let head = Self::read_head(&db)?;
            drop(db);
            drop(_gate);
            let snapshot =
                Connection::open_with_flags(&metadata, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
            verify_inline(&snapshot)?;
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
                .open(destination.join("backup.json"))?;
            marker.write_all(&canonical::encode(&manifest)?)?;
            marker.sync_all()?;
            Ok(manifest)
        })();
        let manifest = match written {
            Ok(manifest) => manifest,
            Err(error) => {
                let _ = fs::remove_dir_all(destination);
                return Err(error);
            }
        };
        sync_directory(destination)?;
        if let Some(parent) = destination.parent() {
            sync_directory(parent)?;
        }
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
        let parent = destination
            .parent()
            .ok_or(Error::new("invalid-backup-path", 400))?;
        // The stage is named after the destination, so a restore killed before
        // publication leaves the next restore into it the one name to remove.
        let mut name = std::ffi::OsString::from(".risunest-restore-");
        name.push(
            destination
                .file_name()
                .ok_or(Error::new("invalid-backup-path", 400))?,
        );
        let staged = parent.join(name);
        check_path(&staged)?;
        if source.starts_with(&staged) {
            return Err(Error::new("invalid-backup-path", 400));
        }
        if fs::symlink_metadata(&staged).is_ok_and(|meta| meta.is_dir()) {
            fs::remove_dir_all(&staged)?;
        }
        let marker = source.join("backup.json");
        check_path(&marker)?;
        if fs::metadata(&marker)?.len() > risunest_sync_wire::MAX_METADATA_BYTES as u64 {
            return Err(Error::new("invalid-backup", 409));
        }
        let manifest: BackupManifest =
            canonical::decode(&fs::read(marker)?, risunest_sync_wire::MAX_METADATA_BYTES)?;
        if manifest.schema != "risunest-sync-backup-v1" {
            return Err(Error::new("invalid-backup", 409));
        }
        manifest.head.validate()?;
        risunest_sync_wire::validate_hash(&manifest.metadata_hash)?;
        let source_db = source.join("metadata.sqlite");
        check_path(&source_db)?;
        if file_hash(&source_db)? != manifest.metadata_hash {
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
            let count = copy_objects(&db, source, &staged)?;
            if Sequence::from(count) != manifest.objects {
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
