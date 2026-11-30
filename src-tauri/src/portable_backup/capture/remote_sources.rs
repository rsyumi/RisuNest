use super::*;
use crate::server_sync::residency::{RemoteObject, Residency, TransientBatch};
use risunest_sync_wire::transfer::{MAX_BATCH_BYTES, MAX_BATCH_OBJECTS};
use rusqlite::params;
use std::io::Read;

struct Source {
    hash: String,
    kind: String,
    key: String,
    metadata: String,
    expected_size: Option<u64>,
}

/// Iterate one logical row per unique body. Other aliases keep their own keys and metadata.
pub(super) fn resolve(catalog: &Catalog, root: &Path, cas: &PayloadCas, probe: &dyn CancellationProbe) -> Result<()> {
    catalog.db.execute_batch("CREATE TEMP TABLE missing_sources AS
        SELECT kind,logical_key,metadata,expected_hash FROM files WHERE state='missing'")?;
    let mut query = catalog.db.prepare("SELECT m.expected_hash,m.kind,m.logical_key,m.metadata,p.byte_length,o.byte_length
        FROM missing_sources m LEFT JOIN backup_payloads p ON p.hash=m.expected_hash
        LEFT JOIN objects o ON o.sha256=unhex(m.expected_hash)
        ORDER BY m.expected_hash,m.kind,m.logical_key")?;
    let mut rows = query.query([])?;
    let mut last_hash = String::new();
    let mut pending = Vec::new();
    let mut proofs = Vec::new();
    let mut bytes = 0_u64;
    let mut scratch = Vec::new();
    let mut residency = None;
    while let Some(row) = rows.next()? {
        check(probe)?;
        let hash: Option<String> = row.get(0)?;
        let hash = hash.ok_or(Error::Invalid("backup payload has no verified source identity"))?;
        if !hash_valid(&hash) { return Err(Error::Invalid("invalid captured object hash")); }
        if hash == last_hash { continue; }
        last_hash.clone_from(&hash);
        let read_size = |column: usize| -> Result<Option<u64>> {
            row.get::<_, Option<i64>>(column)?.map(|size|
                u64::try_from(size).map_err(|_| Error::Invalid("invalid captured object size"))).transpose()
        };
        let expected_size = read_size(4)?;
        if let Some(size) = read_size(5)? {
            check_size(expected_size, size)?;
            continue;
        }
        let source = Source { hash, kind: row.get(1)?, key: row.get(2)?, metadata: row.get(3)?, expected_size };
        if scratch.is_empty() { scratch.resize(BUFFER_BYTES, 0); }
        // A local file can also appear after the physical inventory was taken.
        #[cfg(test)]
        let local = cas.open_object_tracked(&source.hash).map_err(|e| source_error(e.into(), probe))?.map(crate::server_sync::cache::Body::Tracked);
        #[cfg(not(test))]
        let local = cas.open_object(&source.hash).map_err(|e| source_error(e.into(), probe))?.map(crate::server_sync::cache::Body::File);
        if let Some(mut body) = local {
            let size = body.len()?;
            save(catalog, &source, &mut body, size, probe, &mut scratch)?;
            continue;
        }
        let store = match &residency {
            Some(store) => store,
            None => residency.insert(Residency::open(root).map_err(|e| source_error(e, probe))?),
        };
        if let Some(proof) = store.object(&source.hash, None).map_err(|e| source_error(e, probe))? {
            check_size(source.expected_size, proof.size)?;
            let other_authority = proofs.first().is_some_and(|first: &RemoteObject|
                first.context != proof.context || first.config != proof.config);
            if !proofs.is_empty() && (other_authority || proofs.len() == MAX_BATCH_OBJECTS
                || bytes.saturating_add(proof.size) > MAX_BATCH_BYTES as u64) {
                fetch_group(catalog, root, &pending, &proofs, probe, &mut scratch)?;
                pending.clear();
                proofs.clear();
                bytes = 0;
            }
            bytes = bytes.saturating_add(proof.size);
            pending.push(source);
            proofs.push(proof);
        } else {
            let cancel = probe.cancellation_flag().map(crate::external_storage::contract::Cancellation::with_external_flag).unwrap_or_default();
            let mut file = tauri::async_runtime::block_on(crate::external_storage::lww_residency::spool_verified_remote_body_observed(
                root, &source.hash, catalog.directory.path(), &cancel, probe.backup_download_observer()))
                .map_err(|e| match e.kind {
                    crate::external_storage::contract::ErrorKind::NotFound => Error::PayloadMissing,
                    crate::external_storage::contract::ErrorKind::LocalStorageFull => Error::Io(io::ErrorKind::StorageFull.into()),
                    _ => unavailable(probe),
                })?.ok_or(Error::PayloadMissing)?;
            let size = file.as_file().metadata()?.len();
            save(catalog, &source, file.as_file_mut(), size, probe, &mut scratch)?;
        }
    }
    if !pending.is_empty() { fetch_group(catalog, root, &pending, &proofs, probe, &mut scratch)?; }
    drop(rows);
    drop(query);
    check(probe)?;
    if !last_hash.is_empty() {
        catalog.db.execute_batch("UPDATE files SET state='present', object_hash=unhex(expected_hash)
            WHERE (kind,logical_key) IN (SELECT kind,logical_key FROM missing_sources) AND state='missing';
            DELETE FROM diagnostics WHERE code='missing-file' AND subject IN (SELECT logical_key FROM missing_sources)")?;
    }
    catalog.db.execute_batch("DROP TABLE missing_sources")?;
    Ok(())
}

fn unavailable(probe: &dyn CancellationProbe) -> Error {
    if probe.is_cancelled() { Error::Cancelled } else { Error::RemotePayloadUnavailable }
}

fn source_error(error: crate::server_sync::SyncError, probe: &dyn CancellationProbe) -> Error {
    if error.code == "local-storage-full" { return Error::Io(io::ErrorKind::StorageFull.into()); }
    unavailable(probe)
}

fn check_size(expected: Option<u64>, actual: u64) -> Result<()> {
    if expected.is_some_and(|expected| expected != actual) {
        return Err(Error::Invalid("remote backup payload size mismatch"));
    }
    Ok(())
}

fn fetch_group(catalog: &Catalog, root: &Path, sources: &[Source], proofs: &[RemoteObject],
    probe: &dyn CancellationProbe, scratch: &mut [u8]) -> Result<()> {
    let check = || if probe.is_cancelled() { Err(crate::server_sync::SyncError::new("cancelled", 499)) } else { Ok(()) };
    let batch = TransientBatch::download(root, catalog.directory.path(), proofs, &check, probe.backup_download_observer())
        .map_err(|e| source_error(e, probe))?;
    for (source, proof) in sources.iter().zip(proofs) {
        let mut body = batch.open(proof, &check).map_err(|e| source_error(e, probe))?;
        save(catalog, source, &mut body, proof.size, probe, scratch)?;
    }
    Ok(())
}

fn save(catalog: &Catalog, source: &Source, body: &mut dyn Read, size: u64, probe: &dyn CancellationProbe,
    scratch: &mut [u8]) -> Result<()> {
    check(probe)?;
    check_size(source.expected_size, size)?;
    catalog.db.execute("DELETE FROM files WHERE kind=?1 AND logical_key=?2", params![source.kind, source.key])?;
    catalog.add_reader_buffered(&source.kind, &source.key, &source.metadata, body, size, &source.hash, probe, scratch)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::local_backup::NeverCancelled;
    use std::sync::{Arc, atomic::{AtomicUsize, Ordering}};

    #[test]
    fn temporary_download_storage_full_preserves_the_local_capacity_error() {
        let full = io::Error::from(io::ErrorKind::StorageFull);
        assert!(matches!(source_error(full.into(), &NeverCancelled), Error::Io(e) if e.kind() == io::ErrorKind::StorageFull));
        let remote = crate::server_sync::SyncError::new("server-storage-full", 507);
        assert!(matches!(source_error(remote, &NeverCancelled), Error::RemotePayloadUnavailable));
    }

    #[test]
    fn partial_resolution_preserves_missing_diagnostics_when_another_source_cannot_be_fetched() {
        let root = tempfile::tempdir().unwrap();
        let cas = PayloadCas::new(root.path()).unwrap();
        let catalog = Catalog::create(root.path(), "synthetic", 1).unwrap();
        catalog.begin_inventory().unwrap();
        let bytes = b"synthetic local source";
        let local = hex::encode(Sha256::digest(bytes));
        cas.prepare_bytes(bytes).unwrap();
        let remote = "f".repeat(64);
        crate::server_sync::residency::test_remote::hold(root.path(), &[(&remote, 10)]);
        for (key, hash) in [("local", &local), ("local-alias", &local), ("remote", &remote)] {
            catalog.add_file("asset", key, "{}", None, Some(hash), &NeverCancelled).unwrap();
        }
        assert!(matches!(resolve(&catalog, root.path(), &cas, &NeverCancelled), Err(Error::RemotePayloadUnavailable)));
        let state: String = catalog.db.query_row("SELECT state FROM files WHERE logical_key='local'", [], |r| r.get(0)).unwrap();
        assert_eq!(state, "present");
        let mut query = catalog.db.prepare("SELECT subject FROM diagnostics WHERE code='missing-file' ORDER BY subject").unwrap();
        let diagnostics = query.query_map([], |r| r.get::<_, String>(0)).unwrap().collect::<rusqlite::Result<Vec<_>>>().unwrap();
        assert_eq!(diagnostics, ["local", "local-alias", "remote"]);
        assert!(cas.stat_object(&remote).unwrap().is_none());
    }

    #[test]
    fn resolving_aliases_preserves_metadata_and_only_clears_matching_diagnostics() {
        fn resolve_aliases(count: usize) -> usize {
            let root = tempfile::tempdir().unwrap();
            let cas = PayloadCas::new(root.path()).unwrap();
            let catalog = Catalog::create(root.path(), "synthetic", 1).unwrap();
            catalog.begin_inventory().unwrap();
            let content = b"synthetic immutable source";
            let hash = hex::encode(Sha256::digest(content));
            catalog.add_reader("unit", &hash, "{}", &mut content.as_slice(), content.len() as u64, &hash, &NeverCancelled).unwrap();
            for i in 0..count {
                catalog.add_file("asset", &format!("asset-{i}"), &i.to_string(), None, Some(&hash), &NeverCancelled).unwrap();
            }
            catalog.db.execute_batch("INSERT INTO diagnostics VALUES ('other','asset-0'),('missing-file','unrelated')").unwrap();
            let steps = Arc::new(AtomicUsize::new(0));
            let sampled = steps.clone();
            catalog.db.progress_handler(64, Some(move || { sampled.fetch_add(64, Ordering::Relaxed); false })).unwrap();
            resolve(&catalog, root.path(), &cas, &NeverCancelled).unwrap();
            catalog.db.progress_handler(0, None::<fn() -> bool>).unwrap();
            let valid: i64 = catalog.db.query_row("SELECT count(*) FROM files WHERE kind='asset' AND state='present'
                AND logical_key='asset-'||metadata AND object_hash=unhex(?1)", [&hash], |r| r.get(0)).unwrap();
            assert_eq!(valid, count as i64);
            let mut statement = catalog.db.prepare("SELECT code,subject FROM diagnostics ORDER BY code").unwrap();
            let remaining = statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
                .unwrap().collect::<rusqlite::Result<Vec<_>>>().unwrap();
            assert_eq!(remaining, [("missing-file".into(), "unrelated".into()), ("other".into(), "asset-0".into())]);
            steps.load(Ordering::Relaxed)
        }
        let small = resolve_aliases(256);
        let large = resolve_aliases(512);
        eprintln!("remote alias resolution VM steps: 256={small}, 512={large}");
        assert!(large < 3 * small, "resolution work grew from {small} to {large} steps");
    }
}
