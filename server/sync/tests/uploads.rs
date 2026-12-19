mod common;
use common::*;
use risunest_sync_server::store::{Store, UploadManifest, UPLOAD_CHUNK_BYTES};
use risunest_sync_wire::hash;

#[test]
fn large_finalization_reservation_survives_restart_and_completes_exactly_once() {
    use sha2::{Digest, Sha256};
    let dir = tempfile::tempdir().unwrap();
    let store = Store::init(dir.path()).unwrap();
    let a = device(&store);
    let chunk = vec![0x93; UPLOAD_CHUNK_BYTES as usize];
    let chunks = 64 * 1024 * 1024 / UPLOAD_CHUNK_BYTES;
    let mut whole = Sha256::new();
    for _ in 0..chunks {
        whole.update(&chunk);
    }
    let digest = hex::encode(whole.finalize());
    let id = store
        .begin_upload(
            &a,
            &UploadManifest {
                hash: digest.clone(),
                size: (chunks * UPLOAD_CHUNK_BYTES).into(),
            },
        )
        .unwrap();
    assert_eq!(
        store.submit_upload(&a, &id).unwrap_err().code,
        "upload-incomplete"
    );
    for index in 0..chunks {
        store
            .put_upload_chunk(&a, &id, index, &hash(&chunk), &chunk)
            .unwrap();
    }
    assert!(store.submit_upload(&a, &id).unwrap().is_none());
    assert!(store.submit_upload(&a, &id).unwrap().is_none());
    assert!(store.upload_progress(&a, &id, None).unwrap().finishing);
    assert_eq!(
        store
            .put_upload_chunk(&a, &id, 0, &hash(&chunk), &chunk)
            .unwrap_err()
            .code,
        "upload-not-open"
    );
    // Model a daemon exiting after claiming the persisted finalization.
    rusqlite::Connection::open(dir.path().join("metadata.sqlite"))
        .unwrap()
        .execute("UPDATE uploads SET state='finalizing' WHERE id=?1", [&id])
        .unwrap();
    drop(store);
    let store = Store::open(dir.path()).unwrap();
    assert!(store.run_pending_upload().unwrap());
    assert!(!store.run_pending_upload().unwrap());
    assert!(store.upload_progress(&a, &id, None).unwrap().complete);
    // Completion itself removes the chunks, without waiting for maintenance.
    assert_eq!(
        std::fs::read_dir(dir.path().join("staging"))
            .unwrap()
            .count(),
        0
    );
    assert_eq!(
        rusqlite::Connection::open(dir.path().join("metadata.sqlite"))
            .unwrap()
            .query_row(
                "SELECT (SELECT count(*) FROM upload_chunks)+(SELECT count(*) FROM staging_trash)",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
        0
    );
    assert_eq!(store.submit_upload(&a, &id).unwrap(), Some(digest.clone()));
    assert_eq!(
        store.object_size(&digest).unwrap(),
        Some(chunks * UPLOAD_CHUNK_BYTES)
    );
    assert_eq!(
        store
            .read_object_range(
                &digest,
                (chunks - 1) * UPLOAD_CHUNK_BYTES,
                UPLOAD_CHUNK_BYTES
            )
            .unwrap(),
        chunk
    );
    store.maintain().unwrap();
    assert!(store.upload_progress(&a, &id, None).unwrap().complete);
    assert_eq!(
        std::fs::read_dir(dir.path().join("staging"))
            .unwrap()
            .count(),
        0
    );
    assert_eq!(
        store.object_size(&digest).unwrap(),
        Some(chunks * UPLOAD_CHUNK_BYTES)
    );
}

#[test]
fn verified_chunks_restart_exact_resume_and_device_isolation() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::init(dir.path()).unwrap();
    let a = device(&store);
    let b = device(&store);
    let bytes = (0..UPLOAD_CHUNK_BYTES as usize + 17)
        .map(|i| (i % 251) as u8)
        .collect::<Vec<_>>();
    let digest = hash(&bytes);
    let id = store
        .begin_upload(
            &a,
            &UploadManifest {
                hash: digest.clone(),
                size: (bytes.len() as u64).into(),
            },
        )
        .unwrap();
    let chunk = &bytes[..UPLOAD_CHUNK_BYTES as usize];
    store
        .put_upload_chunk(&a, &id, 0, &hash(chunk), chunk)
        .unwrap();
    assert_eq!(
        store.finish_upload(&a, &id).unwrap_err().code,
        "upload-incomplete"
    );
    assert_eq!(
        store.upload_progress(&b, &id, None).err().unwrap().code,
        "upload-not-found"
    );
    drop(store);
    let store = Store::open(dir.path()).unwrap();
    assert_eq!(
        store.upload_progress(&a, &id, None).unwrap().verified,
        vec![0.into()]
    );
    store
        .put_upload_chunk(&a, &id, 0, &hash(chunk), chunk)
        .unwrap();
    let bad = vec![0; chunk.len()];
    assert_eq!(
        store
            .put_upload_chunk(&a, &id, 0, &hash(&bad), &bad)
            .unwrap_err()
            .code,
        "chunk-intent-conflict"
    );
    let tail = &bytes[UPLOAD_CHUNK_BYTES as usize..];
    store
        .put_upload_chunk(&a, &id, 1, &hash(tail), tail)
        .unwrap();
    assert_eq!(store.finish_upload(&a, &id).unwrap(), digest);
    assert_eq!(store.finish_upload(&a, &id).unwrap(), digest);
    assert_eq!(
        store.object_size(&digest).unwrap(),
        Some(bytes.len() as u64)
    );
    assert_eq!(
        store
            .read_object_range(&digest, UPLOAD_CHUNK_BYTES, 17)
            .unwrap(),
        tail
    );
    store.cancel_upload(&a, &id).unwrap();
    assert_eq!(
        store.object_size(&digest).unwrap(),
        Some(bytes.len() as u64)
    );
}

#[test]
fn corrupt_final_hash_expiry_empty_and_cancel_never_publish_partial_content() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::init(dir.path()).unwrap();
    let a = device(&store);
    let id = store
        .begin_upload(
            &a,
            &UploadManifest {
                hash: hash(b"good"),
                size: 4.into(),
            },
        )
        .unwrap();
    store
        .put_upload_chunk(&a, &id, 0, &hash(b"evil"), b"evil")
        .unwrap();
    assert_eq!(
        store.finish_upload(&a, &id).unwrap_err().code,
        "hash-mismatch"
    );
    assert!(store.object_size(&hash(b"good")).unwrap().is_none());
    store.cancel_upload(&a, &id).unwrap();
    let id = store
        .begin_upload(
            &a,
            &UploadManifest {
                hash: hash(b""),
                size: 0.into(),
            },
        )
        .unwrap();
    store.finish_upload(&a, &id).unwrap();
    assert_eq!(store.get_object(&hash(b"")).unwrap(), b"");
    let id = store
        .begin_upload(
            &a,
            &UploadManifest {
                hash: hash(b"x"),
                size: 1.into(),
            },
        )
        .unwrap();
    let db = rusqlite::Connection::open(dir.path().join("metadata.sqlite")).unwrap();
    db.execute("UPDATE uploads SET expires=0 WHERE id=?1", [&id])
        .unwrap();
    assert_eq!(
        store.upload_progress(&a, &id, None).err().unwrap().code,
        "upload-expired"
    );
    assert!(store
        .put_upload_chunk(&a, &id, 0, &hash(b"x"), b"x")
        .is_err());
}
#[test]
fn retryable_finalization_failure_is_visible_and_clears_after_recovery() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::init(dir.path()).unwrap();
    let a = device(&store);
    let id = store
        .begin_upload(
            &a,
            &UploadManifest {
                hash: hash(b"x"),
                size: 1.into(),
            },
        )
        .unwrap();
    store
        .put_upload_chunk(&a, &id, 0, &hash(b"x"), b"x")
        .unwrap();
    let db = rusqlite::Connection::open(dir.path().join("metadata.sqlite")).unwrap();
    db.execute("INSERT INTO upload_jobs(upload) VALUES(?1)", [&id])
        .unwrap();
    db.execute("UPDATE uploads SET state='queued' WHERE id=?1", [&id])
        .unwrap();
    std::fs::write(
        dir.path().join("staging").join(format!("{id}-0.chunk")),
        b"broken",
    )
    .unwrap();

    assert_eq!(
        store.run_pending_upload().unwrap_err().code,
        "corrupt-chunk"
    );
    let progress = store.upload_progress(&a, &id, None).unwrap();
    assert!(progress.finishing);
    assert_eq!(progress.failure, None);
    assert_eq!(progress.retryable_failure.as_deref(), Some("corrupt-chunk"));

    std::fs::write(
        dir.path().join("staging").join(format!("{id}-0.chunk")),
        b"x",
    )
    .unwrap();
    db.execute(
        "UPDATE upload_jobs SET retry_after=0 WHERE upload=?1",
        [&id],
    )
    .unwrap();
    assert!(store.run_pending_upload().unwrap());
    let progress = store.upload_progress(&a, &id, None).unwrap();
    assert!(progress.complete);
    assert_eq!(progress.retryable_failure, None);
}

#[test]
fn an_upload_of_an_already_inline_body_publishes_no_second_copy() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::init(dir.path()).unwrap();
    let a = device(&store);
    let bytes = b"synthetic already inline body".to_vec();
    let digest = hash(&bytes);
    store.put_object(&a, &digest, &bytes).unwrap();
    let id = store
        .begin_upload(
            &a,
            &UploadManifest {
                hash: digest.clone(),
                size: (bytes.len() as u64).into(),
            },
        )
        .unwrap();
    store.put_upload_chunk(&a, &id, 0, &digest, &bytes).unwrap();
    if store.submit_upload(&a, &id).unwrap().is_none() {
        while store.run_pending_upload().unwrap() {}
    }
    assert_eq!(store.submit_upload(&a, &id).unwrap(), Some(digest.clone()));
    // The body stays where the metadata files it, so the upload leaves no file
    // under the same identity for collection to miss.
    assert!(!dir
        .path()
        .join("objects")
        .join(&digest[..2])
        .join(&digest)
        .exists());
    assert_eq!(store.get_object(&digest).unwrap(), bytes);
    assert_eq!(
        store.read_object_range(&digest, 10, 7).unwrap(),
        bytes[10..17]
    );
    store.maintain().unwrap();
    assert_eq!(
        std::fs::read_dir(dir.path().join("staging"))
            .unwrap()
            .count(),
        0
    );
}
