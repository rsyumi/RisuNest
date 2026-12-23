use super::*;
use crate::management::storage::available;
use rusqlite::backup::{Backup, StepResult};
use std::sync::atomic::Ordering;
use time::OffsetDateTime;

#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum Trigger {
    Manual,
    Scheduled,
}
#[derive(Clone, Copy, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct BackupProgress {
    pub phase: Option<&'static str>,
    pub copied: u64,
    pub total: u64,
}

struct Fence<'a>(&'a Store);
impl<'a> Fence<'a> {
    fn raise(store: &'a Store) -> Result<Self> {
        // Serialize the transition with trash selection and TRUNCATE only.
        let _gate = store.objects_gate.lock().map_err(|_| unavailable())?;
        if store.backup_fence.swap(true, Ordering::AcqRel) {
            return Err(busy());
        }
        Ok(Self(store))
    }
}
impl Drop for Fence<'_> {
    fn drop(&mut self) {
        self.0.backup_fence.store(false, Ordering::Release);
    }
}
fn space(free: Option<u64>, needed: u64) -> Result<()> {
    if free.ok_or_else(unavailable)? < needed.saturating_add(1 << 30) {
        return Err(Error::new("backup-disk-full", 507));
    }
    Ok(())
}
fn name(timestamp: u64) -> Result<String> {
    let dt = OffsetDateTime::from_unix_timestamp(timestamp as i64).map_err(|_| unavailable())?;
    Ok(format!(
        "{:04}{:02}{:02}T{:02}{:02}{:02}Z",
        dt.year(),
        dt.month() as u8,
        dt.day(),
        dt.hour(),
        dt.minute(),
        dt.second()
    ))
}

type Check<'a> = &'a dyn Fn() -> Result<()>;
struct Run<'a> {
    store: &'a Store,
    set: &'a Path,
    trigger: Trigger,
    check: Check<'a>,
    progress: &'a dyn Fn(BackupProgress),
}
impl Run<'_> {
    fn copy(&self, newest: Option<String>) -> Result<String> {
        let source = super::super::sqlite_path(&self.store.root.join("metadata.sqlite"));
        let mut reader = Connection::open_with_flags(source, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        let tx = reader.transaction()?;
        let head = Store::read_head(&tx)?;
        let created_at = super::super::uploads::now()? as u64;
        (self.progress)(BackupProgress {
            phase: Some("database"),
            ..Default::default()
        });
        let stem = name(created_at)?;
        // Names order the snapshots, so a new one never sorts below the newest:
        // the clock may have moved back, or retention may have freed a lower
        // suffix in this same second.
        let mut id = newest.filter(|id| *id > stem).unwrap_or(stem);
        let snapshots = self.set.join("snapshots");
        let mut n = snapshot_number(&id).ok_or_else(unavailable)?;
        while snapshots.join(&id).try_exists()? {
            n = n.checked_add(1).ok_or_else(unavailable)?;
            id = format!("{}-{n}", &id[..16]);
        }
        let pages: u64 = tx.query_row("PRAGMA page_count", [], |r| r.get::<_, i64>(0))? as u64;
        let page_size: u64 = tx.query_row("PRAGMA page_size", [], |r| r.get::<_, i64>(0))? as u64;
        space(available(self.set), pages.saturating_mul(page_size))?;
        let stage = self.set.join(format!(".risunest-backup-{id}"));
        fs::create_dir(&stage)?;
        let path = stage.join("metadata.sqlite");
        let mut db = Connection::open(&path)?;
        {
            let backup = Backup::new(&tx, &mut db)?;
            loop {
                (self.check)()?;
                match backup.step(128)? {
                    StepResult::Done => break,
                    StepResult::More => (),
                    _ => return Err(unavailable()),
                }
                let p = backup.progress();
                (self.progress)(BackupProgress {
                    phase: Some("database"),
                    total: pages * page_size,
                    copied: (p.pagecount - p.remaining) as u64 * page_size,
                });
            }
        }
        drop(tx);
        drop(reader);
        db.pragma_update(None, "journal_mode", "DELETE")?;
        verify_inline(&db, self.check)?;
        let (objects, object_bytes) = self.copy_files(&db, &stage)?;
        drop(db);
        OpenOptions::new().write(true).open(&path)?.sync_all()?;
        let manifest = Snapshot {
            schema: V2.into(),
            created_at,
            head,
            trigger: self.trigger,
            metadata_bytes: fs::metadata(&path)?.len(),
            metadata_hash: hash_checked(&path, self.check)?,
            objects,
            object_bytes,
        };
        let mut marker = File::create_new(stage.join("backup.json"))?;
        marker.write_all(&canonical::encode(&manifest)?)?;
        marker.sync_all()?;
        drop(marker);
        sync_directory(&stage)?;
        (self.check)()?;
        fs::rename(&stage, snapshots.join(&id))?;
        sync_directory(&snapshots)?;
        Ok(id)
    }
    fn copy_files(&self, db: &Connection, stage: &Path) -> Result<(u64, u64)> {
        let mut stmt = db.prepare(
            "SELECT hash,size,storage FROM objects WHERE storage!='inline' ORDER BY hash",
        )?;
        let mut rows = stmt.query([])?;
        let mut pending = Vec::new();
        let mut count = 0;
        let mut bytes = 0;
        let mut progress = BackupProgress {
            phase: Some("files"),
            ..Default::default()
        };
        while let Some(row) = rows.next()? {
            (self.check)()?;
            let hash: String = row.get(0)?;
            let size = u64::try_from(row.get::<_, i64>(1)?)
                .map_err(|_| Error::new("corrupt-backup-object", 409))?;
            if row.get::<_, String>(2)? != "file" {
                return Err(Error::new("corrupt-backup-object", 409));
            }
            let from = self.store.object_path(&hash)?;
            if !fs::metadata(&from).is_ok_and(|m| m.is_file() && m.len() == size) {
                return Err(Error::new("backup-source-object-missing", 409));
            }
            let to = self.set.join("objects").join(&hash[..2]).join(&hash);
            check_path(&to)?;
            count += 1;
            bytes += size;
            if !fs::metadata(&to).is_ok_and(|m| m.is_file() && m.len() == size) {
                progress.total += size;
                pending.push((hash, from, to));
            }
        }
        space(available(self.set), progress.total)?;
        (self.progress)(progress);
        let temp = stage.join("object.tmp");
        let mut buf = vec![0; 256 * 1024];
        for (hash, from, to) in pending {
            (self.check)()?;
            let parent = to.parent().unwrap();
            private_dir(parent)?;
            let mut input =
                File::open(&from).map_err(|_| Error::new("backup-source-object-missing", 409))?;
            let mut output = File::create_new(&temp)?;
            let mut digest = Sha256::new();
            loop {
                (self.check)()?;
                let n = input.read(&mut buf)?;
                if n == 0 {
                    break;
                }
                output.write_all(&buf[..n])?;
                digest.update(&buf[..n]);
                progress.copied += n as u64;
                (self.progress)(progress);
            }
            if hex::encode(digest.finalize()) != hash {
                return Err(Error::new("corrupt-backup-object", 409));
            }
            output.sync_all()?;
            drop(output);
            fs::rename(&temp, &to)?;
            sync_directory(parent)?;
        }
        sync_directory(&self.set.join("objects"))?;
        Ok((count, bytes))
    }
}

pub fn take_snapshot(
    store: &Store,
    settings: &BackupSettings,
    trigger: Trigger,
    check: Check<'_>,
    progress: &dyn Fn(BackupProgress),
) -> Result<(Option<String>, Option<&'static str>)> {
    settings.validate()?;
    let folder = settings.folder_for(&store.root)?;
    let head = store.head()?;
    let (set, _lock) = prepare(&folder, &head.library_id).map_err(|e| {
        if e.code == "storage-io" {
            unavailable()
        } else {
            e
        }
    })?;
    check()?;
    cleanup(&set)?;
    let newest = entries(&set)?.into_iter().next();
    if newest
        .as_ref()
        .and_then(|e| e.snapshot.as_ref())
        .is_some_and(|s| s.head.epoch == head.epoch && s.head.seq == head.seq)
    {
        let warning = plan(&set, None, check)?.apply(&set, check)?;
        return Ok((None, warning));
    }
    let fence = Fence::raise(store)?;

    let result = Run {
        store,
        set: &set,
        trigger,
        check,
        progress,
    }
    .copy(newest.map(|e| e.id));
    let collection = if check().is_ok() {
        if result.is_err() {
            let _ = cleanup(&set);
        }
        plan(&set, result.is_ok().then_some(settings), check).and_then(|p| p.apply(&set, check))
    } else {
        Ok(None)
    };
    drop(fence);
    if check().is_ok() {
        while let Ok(pass) = store.drain_trash() {
            if pass.backlog == 0 || pass.removed == 0 || check().is_err() {
                break;
            }
        }
    }
    Ok((Some(result?), collection?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use risunest_sync_wire::hash;
    #[test]
    fn maintenance_during_a_snapshot_skips_truncate_and_defers_file_deletion() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Store::init(&tmp.path().join("data")).unwrap();
        let cred = store.add_device().unwrap();
        let device = store.authenticate(&cred.library_id, &cred.token).unwrap();
        let body = vec![12; 128 * 1024];
        let digest = hash(&body);
        store.put_object(&device, &digest, &body).unwrap();
        let file = store.object_path(&digest).unwrap();
        store
            .db()
            .unwrap()
            .execute("DELETE FROM object_leases", [])
            .unwrap();
        let checked = std::cell::Cell::new(false);
        let settings = BackupSettings::default();
        let (id, _) = take_snapshot(&store, &settings, Trigger::Scheduled, &|| Ok(()), &|p| {
            if p.phase == Some("database") && !checked.replace(true) {
                let start = std::time::Instant::now();
                let result = store.maintain().unwrap();
                assert!(start.elapsed() < std::time::Duration::from_secs(4));
                assert!(result.trash_backlog > 0);
                assert!(file.exists());
            }
        })
        .unwrap();
        assert!(checked.get());
        assert!(!file.exists());
        let set = settings
            .folder_for(store.data_path())
            .unwrap()
            .join(cred.library_id);
        let source = set.join("snapshots").join(id.unwrap());
        let restored = Store::restore_backup(&source, &tmp.path().join("restored")).unwrap();
        assert_eq!(restored.get_object(&digest).unwrap(), body);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            for path in [&set, set.parent().unwrap()] {
                assert_eq!(
                    fs::metadata(path).unwrap().permissions().mode() & 0o777,
                    0o700
                );
            }
        }
    }
    #[test]
    fn size_counts_what_is_left_when_a_listed_file_is_removed() {
        let tmp = tempfile::tempdir().unwrap();
        fs::write(tmp.path().join("kept"), [0; 4]).unwrap();
        fs::write(tmp.path().join("removed"), [0; 8]).unwrap();
        let removed = std::cell::Cell::new(false);
        let total = size(tmp.path(), &|| {
            if !removed.replace(true) {
                fs::remove_file(tmp.path().join("removed"))?;
            }
            Ok(())
        })
        .unwrap();
        // Windows takes the length from the listing itself.
        assert_eq!(total, if cfg!(windows) { 12 } else { 4 });
    }
    #[test]
    fn reserve_applies_even_when_the_copy_alone_would_fit() {
        assert_eq!(space(Some(200), 100).unwrap_err().code, "backup-disk-full");
        assert!(space(Some(4 << 30), 1 << 30).is_ok());
    }
}
