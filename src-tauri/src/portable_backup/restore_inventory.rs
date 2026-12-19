//! Classify restore payloads without turning preserved source files into live CAS registrations.
use super::*;
use crate::asset_repository::job_pins::CasObjectRole;
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use std::{
    fs,
    path::{Path, PathBuf},
};

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PreservationReport {
    pub(crate) files: String,
    pub(crate) bytes: String,
    pub(crate) reason: &'static str,
    pub(crate) deletable: bool,
    pub(crate) path: String,
}

pub(crate) struct RestoreInventory {
    pub(crate) db: Connection,
    directory: tempfile::TempDir,
    data_version: i64,
    classified_for_restore: std::cell::Cell<bool>,
    published_preservation: std::cell::Cell<Option<(uuid::Uuid, u64, u64)>>,
}

pub(crate) struct RestoreBody {
    pub(crate) id: i64,
    pub(crate) hash: String,
    pub(crate) owner: bool,
    pub(crate) pack: Option<i64>,
    pub(crate) offset: u64,
    pub(crate) size: u64,
}

struct PresenceRow {
    id: i64,
    hash: String,
    size: u64,
    owner: Option<bool>,
    missing: bool,
    preserved: bool,
    settled_identity: Option<Vec<u8>>,
}

impl PresenceRow {
    fn role(&self) -> CasObjectRole {
        if self.owner == Some(true) { CasObjectRole::OwnerManifest } else { CasObjectRole::DirectObject }
    }

    fn pin(&self) -> (String, u64, CasObjectRole) { (self.hash.clone(), self.size, self.role()) }
}

fn unsigned_column(row: &rusqlite::Row<'_>, column: usize) -> rusqlite::Result<u64> {
    let value: i64 = row.get(column)?;
    u64::try_from(value).map_err(|_| rusqlite::Error::IntegralValueOutOfRange(column, value))
}

impl RestoreInventory {
    pub(crate) fn build(
        archive: &VerifiedArchive,
        owned: &Path,
        probe: &dyn CancellationProbe,
    ) -> Result<Self> {
        let directory = tempfile::Builder::new()
            .prefix("restore-inventory-")
            .tempdir_in(owned)?;
        let db = crate::sqlite_open::open(directory.path().join("inventory.sqlite"))?;
        if let Some(cancelled) = probe.cancellation_flag() {
            db.progress_handler(8192, Some(move || cancelled.load(std::sync::atomic::Ordering::Relaxed)))?;
        }
        archive.check_identity()?;
        let path = archive.db.path().ok_or(Error::Invalid("missing portable catalog"))?;
        let mut uri = url::Url::from_file_path(path).map_err(|_| Error::Invalid("invalid portable catalog path"))?;
        uri.set_query(Some("mode=ro"));
        db.execute("ATTACH DATABASE ?1 AS source", [uri.as_str()])?;
        if !db.is_readonly("source")? { return Err(Error::Invalid("portable catalog must be read only")); }
        // This inventory belongs to the running job. Its source and CAS pin journal own recovery.
        db.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA main.synchronous=OFF; PRAGMA cache_size=-16384; PRAGMA temp_store=FILE;
            CREATE TABLE bodies(id INTEGER PRIMARY KEY, hash TEXT NOT NULL UNIQUE, pack INTEGER, offset INTEGER NOT NULL,
                size INTEGER NOT NULL, owner INTEGER, missing INTEGER NOT NULL DEFAULT 0, settled_identity BLOB);
            CREATE TABLE sources(logical_key TEXT PRIMARY KEY, hash TEXT NOT NULL, metadata TEXT NOT NULL);
            CREATE VIEW live_objects AS SELECT * FROM bodies WHERE owner IS NOT NULL;
            CREATE TEMP TABLE required(hash TEXT PRIMARY KEY, owner INTEGER NOT NULL);
            CREATE TEMP TABLE layout(pack INTEGER PRIMARY KEY, start INTEGER NOT NULL);
            BEGIN IMMEDIATE;
            INSERT INTO required SELECT hash,max(owner) FROM (
                SELECT object_hash AS hash,0 AS owner FROM source.asset_aliases WHERE object_hash IS NOT NULL
                UNION ALL SELECT manifest_hash,1 FROM source.asset_owner_heads WHERE present=1
                UNION ALL SELECT hash,0 FROM source.backup_payloads) GROUP BY hash;")?;
        for (pack, start) in archive.pack_layout() {
            let start = i64::try_from(start).map_err(|_| Error::Invalid("pack offset exceeds SQLite range"))?;
            db.execute("INSERT INTO layout VALUES(?1,?2)", params![pack, start])?;
        }
        let mut statement = archive.db.prepare("SELECT archived_object FROM characters WHERE archived_object IS NOT NULL")?;
        let mut rows = statement.query([])?;
        while let Some(row) = rows.next()? {
            check(probe)?;
            let archived: crate::persistent_store::archive::ArchivedObject =
                serde_json::from_str(&row.get::<_, String>(0)?)?;
            for hash in archived.object_roots() {
                if !hash_valid(hash) { return Err(Error::Invalid("invalid archived payload hash")); }
                db.prepare_cached("INSERT OR IGNORE INTO required VALUES(?1,0)")?.execute([hash])?;
            }
        }
        let mut statement=archive.db.prepare("SELECT DISTINCT manifest_hash FROM asset_owner_heads WHERE present=1 ORDER BY manifest_hash")?;
        let mut rows = statement.query([])?;
        while let Some(row) = rows.next()? {
            check(probe)?;
            let hash: String = row.get(0)?;
            let (input, size) = archive.open_object(&hash)?;
            let entries = read_owner_manifest(input, size, None, OWNER_MANIFEST_BYTES)?;
            for entry in entries {
                check(probe)?;
                if let Some(hash) = entry.payload_hash {
                    db.prepare_cached("INSERT OR IGNORE INTO required VALUES(?1,0)")?.execute([hex::encode(hash)])?;
                }
            }
        }
        check(probe)?;
        db.execute_batch("INSERT INTO bodies(hash,pack,offset,size,owner)
            SELECT lower(hex(o.sha256)),o.pack_id,o.offset,o.byte_length,r.owner FROM source.objects o
            LEFT JOIN required r ON r.hash=lower(hex(o.sha256)) LEFT JOIN layout l ON l.pack=o.pack_id
            ORDER BY l.start,o.offset,o.sha256;
            INSERT INTO sources SELECT f.logical_key,b.hash,f.metadata FROM source.files f
            JOIN bodies b ON b.hash=lower(hex(f.object_hash)) WHERE f.kind='preserved' AND f.state='present'
              AND (b.owner IS NULL OR f.metadata!='{\"storage\":\"cas\"}' OR
                f.logical_key!='assets/objects/'||substr(b.hash,1,2)||'/'||substr(b.hash,3));
            CREATE INDEX missing_bodies ON bodies(id) WHERE missing=1 AND owner IS NOT NULL;
            CREATE INDEX source_hashes ON sources(hash);")?;
        let absent: bool = db.query_row("SELECT EXISTS(SELECT 1 FROM required r LEFT JOIN bodies b USING(hash) WHERE b.id IS NULL)", [], |row|row.get(0))?;
        if absent { return Err(Error::Invalid("required payload is absent from catalog")); }
        db.execute_batch("DROP TABLE required; DROP TABLE layout; COMMIT; DETACH DATABASE source;")?;
        let data_version = db.query_row("PRAGMA main.data_version", [], |row| row.get(0))?;
        check(probe)?;
        Ok(Self { db, directory, data_version, classified_for_restore: std::cell::Cell::new(false), published_preservation: std::cell::Cell::new(None) })
    }

    pub(crate) fn resume(&mut self, archive: &VerifiedArchive, owned: &Path, probe: &dyn CancellationProbe) -> Result<()> {
        check(probe)?;
        archive.check_identity()?;
        let usable = self.db.path().is_some_and(|path| check_regular(Path::new(path)).is_ok())
            && self.db.query_row("PRAGMA main.data_version", [], |row| row.get::<_, i64>(0)).is_ok_and(|version| version == self.data_version)
            && self.db.query_row("PRAGMA quick_check(1)", [], |row| row.get::<_, String>(0)).is_ok_and(|result| result == "ok")
            && self.db.prepare("SELECT id,hash,size,owner,pack,offset,missing,settled_identity FROM live_objects LIMIT 0").is_ok()
            && self.db.prepare("SELECT logical_key,hash,metadata FROM sources LIMIT 0").is_ok();
        if !usable {
            let rebuilt = Self::build(archive, owned, probe)?;
            rebuilt.published_preservation.set(self.published_preservation.get());
            *self = rebuilt;
        }
        Ok(())
    }

    /// Recheck the files on retry: a failed publication may already have installed a pinned prefix.
    /// The catalog join, owner manifest decoding and physical order are reused across attempts.
    pub(crate) fn classify(&self, store: &crate::persistent_store::PersistentStore,
        mut pins: Option<&mut crate::asset_repository::job_pins::DurableCasJob>, probe: &dyn CancellationProbe) -> Result<(u64, u64)> {
        let cas = crate::asset_repository::PayloadCas::new(store.repository_root())?;
        self.classified_for_restore.set(false);
        let mut missing_live = 0u64;
        let mut missing_preserved = 0u64;
        let mut after = 0;
        let tx = self.db.unchecked_transaction()?;
        let sql = if self.published_preservation.get().is_none() {
            "SELECT id,hash,size,owner,missing,hash IN (SELECT hash FROM sources) AS preserved,settled_identity
             FROM bodies WHERE id>?1 AND (owner IS NOT NULL OR preserved) ORDER BY id LIMIT ?2"
        } else {
            "SELECT id,hash,size,owner,missing,0,settled_identity FROM live_objects WHERE id>?1 ORDER BY id LIMIT ?2"
        };
        let mut select = tx.prepare(sql)?;
        loop {
            check(probe)?;
            let page = select.query_map(params![after, crate::persistent_store::portable::PRESENCE_BATCH as i64],
                |r| Ok(PresenceRow { id: r.get(0)?, hash: r.get(1)?, size: unsigned_column(r, 2)?,
                    owner: r.get(3)?, missing: r.get(4)?, preserved: r.get(5)?, settled_identity: r.get(6)? }))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let Some(last) = page.last() else { break };
            after = last.id;
            let keys = page.iter().map(|row| (row.hash.as_str(), row.size)).collect::<Vec<_>>();
            let (mut present, verified) = {
                let _guard = crate::asset_repository::coordinator::lock_repository_mutation()?;
                let mut verified = if pins.is_some() { store.portable_objects_registered(&keys)? } else { Vec::new() };
                let present = store.portable_objects_present(&keys)?;
                if let Some(job) = pins.as_deref_mut() {
                    for (i, row) in page.iter().enumerate() {
                        let Some(saved) = &row.settled_identity else { continue };
                        if present[i] {
                            verified[i] = job.has_restore_pin(&row.hash, row.size, row.role())
                                && cas.restore_object_identity(&row.hash)?.filter(|id| id.filesystem_id().is_some())
                                    .map(|id| serde_json::to_vec(&id)).transpose()?.as_ref() == Some(saved);
                        }
                    }
                    let preserved = (0..page.len()).filter(|&i| page[i].preserved && present[i] && verified[i])
                        .map(|i| page[i].pin()).collect::<Vec<_>>();
                    if !preserved.is_empty() { job.pin_existing_batch(&cas, &preserved)?; }
                }
                (present, verified)
            };
            if let Some(job) = pins.as_deref_mut() {
                let orphans = present.iter().zip(verified).enumerate().filter_map(|(i, (&exists, verified))|
                    (exists && !verified).then_some(i)).collect::<Vec<_>>();
                for group in orphans.chunks(crate::asset_repository::parallel_stage::RESTORE_BATCH) {
                    let candidates = group.iter().map(|&i| page[i].pin()).collect::<Vec<_>>();
                    let adopted = job.reconcile_restore_batch(&cas, &candidates, &|| probe.is_cancelled())?;
                    for (&index, identity) in group.iter().zip(adopted) {
                        present[index] = identity.is_some();
                        if let Some(identity) = identity { Self::save_identity(&tx, &page[index].hash, &identity)?; }
                    }
                }
            }
            let mut changes = [Vec::new(), Vec::new()];
            for (row, present) in page.into_iter().zip(present) {
                if !present {
                    let total = if row.owner.is_some() { &mut missing_live } else { &mut missing_preserved };
                    *total = total.checked_add(row.size).ok_or(Error::Invalid("restore byte count overflow"))?;
                }
                if row.missing == present { changes[usize::from(!present)].push(row.id); }
            }
            for (missing, ids) in changes.iter().enumerate() {
                self.set_missing(ids, missing != 0)?;
            }
        }
        drop(select);
        tx.commit()?;
        self.classified_for_restore.set(pins.is_some());
        Ok((missing_live, missing_preserved))
    }

    pub(crate) fn additional_body_bytes(&self, store: &crate::persistent_store::PersistentStore,
        probe: &dyn CancellationProbe) -> Result<(u64,u64)> {
        self.classify(store, None, probe)
    }

    pub(crate) fn missing_batch(&self, after: i64, limit: usize) -> Result<Vec<RestoreBody>> {
        let mut select = self.db.prepare_cached("SELECT id,hash,owner,pack,offset,size FROM bodies
            WHERE id>?1 AND missing=1 AND owner IS NOT NULL ORDER BY id LIMIT ?2")?;
        let bodies = select.query_map(params![after,limit as i64], |r| Ok(RestoreBody {
            id:r.get(0)?, hash:r.get(1)?, owner:r.get(2)?, pack:r.get(3)?, offset:unsigned_column(r, 4)?, size:unsigned_column(r, 5)?,
        }))?.collect::<rusqlite::Result<_>>()?;
        Ok(bodies)
    }

    pub(crate) fn set_missing(&self, ids: &[i64], missing: bool) -> Result<()> {
        for group in ids.chunks(256) {
            let marks = vec!["?"; group.len()].join(",");
            let sql = format!("UPDATE bodies SET missing={} WHERE id IN ({marks})", i32::from(missing));
            self.db.prepare_cached(&sql)?.execute(rusqlite::params_from_iter(group))?;
        }
        Ok(())
    }

    fn save_identity(db: &Connection, hash: &str, identity: &crate::asset_repository::ExactFileIdentity) -> Result<()> {
        db.prepare_cached("UPDATE bodies SET settled_identity=?2,missing=0 WHERE hash=?1")?
            .execute(params![hash, serde_json::to_vec(identity)?])?;
        Ok(())
    }

    pub(crate) fn settle<'a>(&self, objects: impl Iterator<Item=(&'a str, &'a crate::asset_repository::ExactFileIdentity)>) -> Result<()> {
        let tx = self.db.unchecked_transaction()?;
        for (hash, identity) in objects { Self::save_identity(&tx, hash, identity)?; }
        tx.commit()?;
        Ok(())
    }

    /// Publish only non-live source payloads below a dedicated directory that neither BlobStore
    /// nor sync enumerate. The index retains original keys and metadata; file paths are hashes.
    pub(crate) fn preserve(
        &self,
        archive: &VerifiedArchive,
        store: &crate::persistent_store::PersistentStore,
        pins: &mut crate::asset_repository::job_pins::DurableCasJob,
        probe: &dyn CancellationProbe,
    ) -> Result<Option<PreservationReport>> {
        let repository=store.repository_root();
        let has_sources: bool = self.db.query_row("SELECT EXISTS(SELECT 1 FROM sources)", [], |row| row.get(0))?;
        if !has_sources { return Ok(None); }
        let root = repository.join("source-preservation");
        ensure_directory(&root)?;
        if let Some((id, files, bytes)) = self.published_preservation.get() {
            let destination = root.join(id.to_string());
            let metadata = fs::symlink_metadata(&destination)?;
            if !metadata.is_dir() || crate::trust_boundary::is_link_like(&metadata) { return Err(Error::Invalid("invalid preservation directory")); }
            check_regular(&destination.join("index.sqlite"))?;
            crate::trust_boundary::sync_directory(&root)?;
            crate::trust_boundary::sync_directory(repository)?;
            crate::trust_boundary::sync_directory(self.directory.path())?;
            return Ok(Some(preservation_report(&destination, files, bytes)));
        }
        if !self.classified_for_restore.get() { self.classify(store, Some(pins), probe)?; }
        let staged = tempfile::Builder::new().prefix("preserved-").tempdir_in(self.directory.path())?;
        let stage = staged.path();
        fs::create_dir(stage.join("objects"))?;
        let index = crate::sqlite_open::open(stage.join("index.sqlite"))?;
        index.execute_batch("PRAGMA synchronous=FULL; CREATE TABLE source_files (logical_key TEXT PRIMARY KEY,object_hash TEXT NOT NULL,metadata TEXT NOT NULL,byte_length INTEGER NOT NULL,reason TEXT NOT NULL,storage_kind TEXT NOT NULL CHECK(storage_kind IN ('cas','owned'))); BEGIN IMMEDIATE;")?;
        let mut reader = archive.restore_reader()?;
        let mut statement=self.db.prepare("SELECT s.logical_key,b.hash,s.metadata,b.size,b.missing,b.pack,b.offset
            FROM bodies b JOIN sources s USING(hash) ORDER BY b.id")?;
        let mut rows = statement.query([])?;
        let mut count = 0_u64;
        let mut bytes = 0_u64;
        let mut last = None;
        let mut present = false;
        while let Some(row) = rows.next()? {
            check(probe)?;
            let original: String = row.get(0)?;
            let hash: String = row.get(1)?;
            let metadata: String = row.get(2)?;
            let size = sql_u64(row.get(3)?)?;
            let key = if original.starts_with("source-preservation/") {
                original
            } else {
                format!(
                    "source-preservation/{}/{}",
                    archive.manifest.capture_id, original
                )
            };
            if last.as_deref() != Some(hash.as_str()) {
                last = Some(hash.clone());
                present = !row.get::<_, bool>(4)?;
                if !present {
                    let mut output = fs::OpenOptions::new().create_new(true).write(true)
                        .open(stage.join("objects").join(&hash))?;
                    reader.copy(&hash, row.get(5)?, unsigned_column(row, 6)?, size, &mut output, probe)?;
                    output.sync_all()?;
                    bytes = bytes.checked_add(size).ok_or(Error::Invalid("preserved byte count overflow"))?;
                    probe.backup_bytes_processed(size);
                }
            }
            index.prepare_cached("INSERT INTO source_files VALUES(?1,?2,?3,?4,'not-required-by-library',?5)")?
                .execute(params![key, hash, metadata, size as i64,if present {"cas"} else {"owned"}])?;
            count += 1;
        }
        index.execute_batch("COMMIT")?;
        drop(index);
        if count == 0 {
            return Ok(None);
        }
        let id = uuid::Uuid::new_v4();
        let destination = root.join(id.to_string());
        crate::trust_boundary::sync_directory(&stage.join("objects"))?;
        crate::trust_boundary::sync_directory(stage)?;
        #[cfg(any(windows, target_os = "android"))]
        crate::trust_boundary::rename_without_replace(stage, &destination)?;
        #[cfg(not(any(windows, target_os = "android")))]
        fs::rename(stage, &destination)?;
        self.published_preservation.set(Some((id, count, bytes)));
        crate::trust_boundary::sync_directory(&root)?;
        crate::trust_boundary::sync_directory(repository)?;
        crate::trust_boundary::sync_directory(self.directory.path())?;
        Ok(Some(preservation_report(&destination, count, bytes)))
    }
}

fn preservation_report(path: &Path, files: u64, bytes: u64) -> PreservationReport {
    PreservationReport { files:files.to_string(), bytes:bytes.to_string(), reason:"not-required-by-library",
        deletable:true, path:path.to_string_lossy().into_owned() }
}

fn ensure_directory(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_dir() && !crate::trust_boundary::is_link_like(&metadata) => {
            Ok(())
        }
        Ok(_) => Err(Error::Invalid("invalid preservation directory")),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            fs::create_dir(path)?;
            Ok(())
        }
        Err(error) => Err(error.into()),
    }
}

/// Where a delete moves the preserved sources before removing them. Nothing reads this name, and
/// its `.tmp` prefix keeps it among the data root entries the app owns.
const PRESERVATION_DELETING: &str = ".tmp-source-preservation-deleting";

/// The bytes of the preserved sources, including what an interrupted delete left.
pub(crate) fn preserved_source_bytes(repository: &Path) -> io::Result<u64> {
    Ok(tree_bytes(&repository.join("source-preservation"))? + tree_bytes(&repository.join(PRESERVATION_DELETING))?)
}

fn tree_bytes(path: &Path) -> io::Result<u64> {
    let metadata = match fs::symlink_metadata(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(0),
        result => result?,
    };
    if crate::trust_boundary::is_link_like(&metadata) { return Ok(0); }
    if !metadata.is_dir() { return Ok(metadata.len()); }
    let entries = match fs::read_dir(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(0),
        result => result?,
    };
    let mut bytes = 0_u64;
    for entry in entries { bytes = bytes.saturating_add(tree_bytes(&entry?.path())?); }
    Ok(bytes)
}

/// Moves every preserved source out of the directory that backups and the file cleanup read, in
/// one rename, so an interrupted delete never leaves them a partly removed entry.
pub(crate) fn set_aside_preserved_sources(repository: &Path) -> io::Result<()> {
    let root = repository.join("source-preservation");
    match fs::symlink_metadata(&root) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Ok(metadata) if !metadata.is_dir() || crate::trust_boundary::is_link_like(&metadata) => {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "invalid preservation directory"));
        }
        result => { result?; }
    }
    fs::rename(&root, repository.join(PRESERVATION_DELETING))?;
    crate::trust_boundary::sync_directory(repository)?;
    Ok(())
}

/// Removes what a delete set aside, also when an earlier delete was interrupted.
pub(crate) fn remove_set_aside_preserved_sources(repository: &Path) -> io::Result<()> {
    let path = repository.join(PRESERVATION_DELETING);
    match fs::symlink_metadata(&path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        // remove_dir_all removes nested links without following them.
        Ok(metadata) if metadata.is_dir() && !crate::trust_boundary::is_link_like(&metadata) => fs::remove_dir_all(path),
        Ok(_) => Err(io::Error::new(io::ErrorKind::InvalidData, "invalid preservation directory")),
        Err(error) => Err(error),
    }
}

impl Catalog {
    pub(super) fn capture_preserved_sources(
        &self,
        repository: &Path,
        probe: &dyn CancellationProbe,
    ) -> Result<()> {
        let root = repository.join("source-preservation");
        match fs::symlink_metadata(&root) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error.into()),
            Ok(_) => ensure_directory(&root)?,
        }
        for entry in fs::read_dir(root)? {
            check(probe)?;
            let entry = entry?;
            let directory = entry.path();
            ensure_directory(&directory)?;
            let index_path = directory.join("index.sqlite");
            check_regular(&index_path)?;
            let index = crate::sqlite_open::open_with_flags(index_path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
            index.execute_batch(
                "PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA cache_size=-16384",
            )?;
            let mut statement=index.prepare("SELECT logical_key,object_hash,metadata,byte_length,storage_kind FROM source_files ORDER BY logical_key")?;
            let mut rows = statement.query([])?;
            while let Some(row) = rows.next()? {
                check(probe)?;
                let key: String = row.get(0)?;
                let hash: String = row.get(1)?;
                let metadata: String = row.get(2)?;
                let size = sql_u64(row.get(3)?)?;
                if !hash_valid(&hash) || !key.starts_with("source-preservation/") {
                    return Err(Error::Invalid("invalid preserved source descriptor"));
                }
                let existing:Option<(String,String)>=self.db.query_row("SELECT lower(hex(object_hash)),metadata FROM files WHERE kind='preserved' AND logical_key=?1",[&key],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
                if let Some(existing) = existing {
                    if existing != (hash.clone(), metadata.clone()) {
                        return Err(Error::Invalid("conflicting preserved source records"));
                    }
                    continue;
                }
                let storage:String=row.get(4)?;
                let path: PathBuf = match storage.as_str() {
                    "owned"=>{let objects=directory.join("objects");ensure_directory(&objects)?;objects.join(&hash)},
                    "cas"=>crate::asset_repository::PayloadCas::new(repository)?.object_path(&hash)?.ok_or(Error::Invalid("preserved CAS body is missing"))?,
                    _=>return Err(Error::Invalid("invalid preserved storage kind")),
                };
                check_regular(&path)?;
                self.add_pinned_file("preserved", &key, &metadata, &path, size, &hash, probe)?;
            }
        }
        Ok(())
    }
}
fn check_regular(path: &Path) -> Result<()> {
    let metadata = fs::symlink_metadata(path)?;
    if !metadata.is_file() || crate::trust_boundary::is_link_like(&metadata) {
        return Err(Error::Invalid("invalid preserved source file"));
    }
    Ok(())
}
