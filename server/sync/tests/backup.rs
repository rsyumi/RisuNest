mod common;
use risunest_sync_server::store::Store;
use risunest_sync_wire::hash;
#[test]
fn cold_backup_restores_exact_objects_under_a_new_epoch_and_rejects_corruption() {
    let directory = tempfile::tempdir().unwrap();
    let source = directory.path().join("source");
    let backup = directory.path().join("backup");
    let restored = directory.path().join("restored");
    let store = Store::init(&source).unwrap();
    let credential = store.add_device().unwrap();
    let device = store
        .authenticate(&credential.library_id, &credential.token)
        .unwrap();
    let bytes = b"synthetic exact bytes\0\xff";
    let digest = hash(bytes);
    store.put_object(&device, &digest, bytes).unwrap();
    // Large enough to be a file, so one backup carries both an inline body and
    // a published one.
    let published = vec![b'p'; 128 * 1024];
    let published_digest = hash(&published);
    store
        .put_object(&device, &published_digest, &published)
        .unwrap();
    let request = common::request(
        &store,
        common::WRITER_A,
        "backup-write",
        vec![common::inline("key", common::WRITER_A, 1, "synthetic")],
    );
    store.push(&device, &request).unwrap();
    let original_head = store.head().unwrap();
    // A stage that a killed backup left in the folder goes with the next
    // backup there, and a finished backup under a stage's name stays unless
    // it is the stage of this destination, left by a backup killed before it
    // took the name.
    let killed = directory.path().join(".risunest-backup-killed");
    std::fs::create_dir_all(killed.join("objects")).unwrap();
    std::fs::write(killed.join("metadata.sqlite"), b"partial").unwrap();
    let finished = directory.path().join(".risunest-backup-finished");
    std::fs::create_dir(&finished).unwrap();
    std::fs::write(finished.join("backup.json"), b"{}").unwrap();
    let own = directory.path().join(".risunest-backup-backup");
    std::fs::create_dir(&own).unwrap();
    std::fs::write(own.join("backup.json"), b"{}").unwrap();
    let manifest = store.backup(&backup).unwrap();
    assert_eq!(manifest.head, original_head);
    assert!(!killed.exists() && finished.join("backup.json").exists());
    assert!(!own.exists());
    assert!(!directory.path().join(".risunest-backup.lock").exists());
    assert!(store.backup(&backup).is_err());
    // One backup at a time builds in a folder, and a stage's name is never a
    // destination.
    let held = std::fs::File::create(directory.path().join(".risunest-backup.lock")).unwrap();
    held.try_lock().unwrap();
    assert_eq!(
        store
            .backup(&directory.path().join("third"))
            .err()
            .unwrap()
            .code,
        "backup-in-progress"
    );
    drop(held);
    assert_eq!(
        store
            .backup(&directory.path().join(".risunest-restore-third"))
            .err()
            .unwrap()
            .code,
        "invalid-backup-path"
    );
    let restored = Store::restore_backup(&backup, &restored).unwrap();
    assert_eq!(restored.get_object(&digest).unwrap(), bytes);
    assert_eq!(restored.get_object(&published_digest).unwrap(), published);
    assert!(restored
        .authenticate(&credential.library_id, &credential.token)
        .is_err());
    let replacement = common::device(&restored);
    let new_body = vec![b'n'; 128 * 1024];
    restored
        .put_object(&replacement, &hash(&new_body), &new_body)
        .unwrap();
    assert_eq!(restored.get_object(&hash(&new_body)).unwrap(), new_body);
    // The incremental setting travels with the metadata copy, so collection on
    // a restored store can still return the pages it frees.
    assert_eq!(
        rusqlite::Connection::open(directory.path().join("restored").join("metadata.sqlite"))
            .unwrap()
            .query_row("PRAGMA auto_vacuum", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        2
    );
    // The inline body travelled inside the metadata copy rather than as a file
    // the backup had to write out and read back.
    assert!(!backup
        .join("objects")
        .join(&digest[..2])
        .join(&digest)
        .exists());
    assert_eq!(restored.head().unwrap().seq, original_head.seq);
    assert_ne!(restored.head().unwrap().epoch, original_head.epoch);
    assert_eq!(
        restored.head().unwrap().library_id,
        original_head.library_id
    );
    assert!(restored.operation(&device, &request.operation_id).is_err());
    let db = rusqlite::Connection::open(restored.data_path().join("metadata.sqlite")).unwrap();
    assert_eq!(
        db.query_row("SELECT count(*) FROM operations", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
    std::fs::write(
        backup
            .join("objects")
            .join(&published_digest[..2])
            .join(&published_digest),
        b"corrupt",
    )
    .unwrap();
    assert!(Store::restore_backup(&backup, &directory.path().join("bad-restore")).is_err());
    // An altered inline body changes the metadata copy the manifest hashes, so
    // it is refused by the same check that covers every other row.
    let second = directory.path().join("second");
    store.backup(&second).unwrap();
    rusqlite::Connection::open(second.join("metadata.sqlite"))
        .unwrap()
        .execute(
            "UPDATE small_objects SET body=?1 WHERE hash=?2",
            (b"corrupt".as_slice(), &digest),
        )
        .unwrap();
    assert!(Store::restore_backup(&second, &directory.path().join("bad-inline-restore")).is_err());
}

#[test]
fn backup_rejects_equal_length_inline_corruption_before_completion_marker() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::init(&dir.path().join("store")).unwrap();
    let device = common::device(&store);
    store
        .put_object(&device, &hash(b"healthy"), b"healthy")
        .unwrap();
    rusqlite::Connection::open(store.data_path().join("metadata.sqlite"))
        .unwrap()
        .execute("UPDATE small_objects SET body=?1", [b"corrupt".as_slice()])
        .unwrap();
    let backup = dir.path().join("backup");
    assert_eq!(
        store.backup(&backup).err().unwrap().code,
        "corrupt-backup-object"
    );
    // The failed backup leaves no partial copy behind.
    assert!(!backup.exists());
    assert!(!dir.path().join(".risunest-backup-backup").exists());
}

#[test]
fn failed_restore_after_staging_does_not_publish_a_destination() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::init(&dir.path().join("store")).unwrap();
    let backup = dir.path().join("backup");
    let mut manifest = store.backup(&backup).unwrap();
    manifest.objects = 1.into();
    std::fs::write(
        backup.join("backup.json"),
        risunest_sync_wire::canonical::encode(&manifest).unwrap(),
    )
    .unwrap();
    let destination = dir.path().join("restored");
    let stage = dir.path().join(".risunest-restore-restored");
    assert!(Store::restore_backup(&backup, &destination).is_err());
    assert!(!destination.exists());
    assert!(!stage.exists());
    // A link at a stage's name is refused and left in place.
    let outside = dir.path().join("outside");
    std::fs::create_dir(&outside).unwrap();
    let linked = dir.path().join(".risunest-restore-linked");
    common::link_directory(&linked, &outside);
    let refused = Store::restore_backup(&backup, &dir.path().join("linked"));
    assert_eq!(
        refused.err().map(|error| error.code),
        Some("unsafe-storage-path")
    );
    assert!(std::fs::symlink_metadata(&linked).is_ok());
    // A backup published under the stage's name before such names were
    // refused is never taken for a stage.
    let named = dir.path().join(".risunest-restore-named");
    let published = dir.path().join("published");
    store.backup(&published).unwrap();
    std::fs::rename(&published, &named).unwrap();
    let refused = Store::restore_backup(&named, &dir.path().join("named"));
    assert_eq!(
        refused.err().map(|error| error.code),
        Some("invalid-backup-path")
    );
    assert!(named.join("backup.json").exists());
    manifest.objects = 0.into();
    std::fs::write(
        backup.join("backup.json"),
        risunest_sync_wire::canonical::encode(&manifest).unwrap(),
    )
    .unwrap();
    // Stages that killed restores left in the folder go with the next restore
    // there, also the randomly named ones of released servers. While another
    // restore holds them, a restore fails and leaves them.
    std::fs::create_dir_all(stage.join("objects")).unwrap();
    std::fs::write(stage.join("metadata.sqlite"), b"partial").unwrap();
    let released = dir.path().join(".risunest-restore-Ab12Cd");
    std::fs::create_dir_all(released.join("objects")).unwrap();
    let lock = dir.path().join(".risunest-restore.lock");
    let held = std::fs::File::create(&lock).unwrap();
    held.try_lock().unwrap();
    assert_eq!(
        Store::restore_backup(&backup, &destination)
            .err()
            .map(|error| error.code),
        Some("restore-in-progress")
    );
    assert!(stage.exists() && released.exists());
    drop(held);
    assert!(Store::restore_backup(&backup, &destination).is_ok());
    assert!(!stage.exists() && !released.exists() && !lock.exists());
    assert!(named.join("backup.json").exists());
    assert!(std::fs::symlink_metadata(&linked).is_ok());
    // The folder a restore reads is never taken for a stage, even when it is
    // not a backup.
    let source = dir.path().join(".risunest-restore-source");
    std::fs::create_dir(&source).unwrap();
    std::fs::write(source.join("notes"), b"kept").unwrap();
    assert!(Store::restore_backup(&source, &dir.path().join("other")).is_err());
    assert!(source.join("notes").exists());
    // The stages that killed restores left beside a store go at its next
    // start, also the randomly named ones of released servers.
    std::fs::create_dir_all(stage.join("objects")).unwrap();
    drop(Store::open(&destination).unwrap());
    assert!(!stage.exists() && !lock.exists());
    std::fs::create_dir_all(released.join("objects")).unwrap();
    drop(Store::open(&destination).unwrap());
    assert!(!released.exists() && !lock.exists());
}

#[test]
fn restore_failure_after_metadata_copy_never_exposes_the_old_epoch() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::init(&dir.path().join("store")).unwrap();
    let backup = dir.path().join("backup");
    let mut manifest = store.backup(&backup).unwrap();
    let metadata = backup.join("metadata.sqlite");
    let db = rusqlite::Connection::open(&metadata).unwrap();
    db.execute_batch(
        "CREATE TABLE synthetic_incompatible(value TEXT); PRAGMA wal_checkpoint(TRUNCATE);",
    )
    .unwrap();
    drop(db);
    manifest.metadata_hash = hash(&std::fs::read(&metadata).unwrap());
    std::fs::write(
        backup.join("backup.json"),
        risunest_sync_wire::canonical::encode(&manifest).unwrap(),
    )
    .unwrap();
    let destination = dir.path().join("restored");
    assert_eq!(
        Store::restore_backup(&backup, &destination)
            .err()
            .unwrap()
            .code,
        "incompatible-store"
    );
    assert!(!destination.exists());
    assert!(Store::open(&destination).is_err());
    let db = rusqlite::Connection::open(&metadata).unwrap();
    db.execute_batch("DROP TABLE synthetic_incompatible; PRAGMA wal_checkpoint(TRUNCATE);")
        .unwrap();
    drop(db);
    manifest.metadata_hash = hash(&std::fs::read(&metadata).unwrap());
    std::fs::write(
        backup.join("backup.json"),
        risunest_sync_wire::canonical::encode(&manifest).unwrap(),
    )
    .unwrap();
    let restored = Store::restore_backup(&backup, &destination).unwrap();
    assert_ne!(restored.head().unwrap().epoch, manifest.head.epoch);
}

use risunest_sync_server::store::backup::{self, take_snapshot, BackupSettings, Change, Trigger};
use std::{cell::Cell, fs};

fn push(store: &Store, device: &risunest_sync_server::store::Device, n: u64) {
    store
        .push(
            device,
            &common::request(
                store,
                common::WRITER_A,
                &format!("backup-{n}"),
                vec![common::inline(
                    "key",
                    common::WRITER_A,
                    n,
                    &format!("value-{n}"),
                )],
            ),
        )
        .unwrap();
}
fn snapshot(store: &Store, settings: &BackupSettings) -> Option<String> {
    take_snapshot(store, settings, Trigger::Manual, &|| Ok(()), &|_| {})
        .unwrap()
        .0
}
#[test]
fn online_snapshots_share_files_but_restore_distinct_pushes() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("data");
    let store = Store::init(&root).unwrap();
    let credential = store.add_device().unwrap();
    let device = store
        .authenticate(&credential.library_id, &credential.token)
        .unwrap();
    let settings = BackupSettings::default();
    let set = settings
        .folder_for(&root)
        .unwrap()
        .join(&credential.library_id);
    let body = vec![17; 192 * 1024];
    for bytes in [body.as_slice(), b"inline"] {
        store.put_object(&device, &hash(bytes), bytes).unwrap();
    }
    push(&store, &device, 1);
    let first = store.head().unwrap();
    let pushed = Cell::new(false);
    let (id, _) = take_snapshot(&store, &settings, Trigger::Scheduled, &|| Ok(()), &|p| {
        if p.phase == Some("files") && !pushed.replace(true) {
            assert_eq!(
                take_snapshot(&store, &settings, Trigger::Manual, &|| Ok(()), &|_| {})
                    .unwrap_err()
                    .code,
                "backup-in-progress"
            );
            push(&store, &device, 2);
        }
    })
    .unwrap();
    let second = store.head().unwrap();
    assert!(second.seq > first.seq);
    let (next, _) = take_snapshot(&store, &settings, Trigger::Manual, &|| Ok(()), &|p| {
        if p.phase == Some("files") {
            assert_eq!(p.total, 0)
        }
    })
    .unwrap();
    assert!(snapshot(&store, &settings).is_none());
    let file = set
        .join("objects")
        .join(&hash(&body)[..2])
        .join(hash(&body));
    let first_path = set.join("snapshots").join(id.unwrap());
    let second_path = set.join("snapshots").join(next.unwrap());
    for (i, path, head) in [(1, &first_path, &first), (2, &second_path, &second)] {
        let dest = dir.path().join(format!("restored{i}"));
        let restored = Store::restore_backup(path, &dest).unwrap();
        let db = rusqlite::Connection::open(dest.join("metadata.sqlite")).unwrap();
        let value: String = db
            .query_row(
                "SELECT body FROM units WHERE key=?1",
                [common::inline("key", common::WRITER_A, 1, "").key.as_str()],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&value).unwrap(),
            serde_json::to_value(common::inline(
                "key",
                common::WRITER_A,
                i,
                &format!("value-{i}")
            ))
            .unwrap()
        );
        assert_eq!(restored.head().unwrap().seq, head.seq);
        assert_ne!(restored.head().unwrap().epoch, head.epoch);
        assert!(restored
            .authenticate(&credential.library_id, &credential.token)
            .is_err());
        assert_eq!(restored.get_object(&hash(&body)).unwrap(), body);
        assert_eq!(restored.get_object(&hash(b"inline")).unwrap(), b"inline");
    }
    let tightened = BackupSettings {
        max_count: Some(1),
        ..settings.clone()
    };
    push(&store, &device, 3);
    fs::remove_file(
        root.join("objects")
            .join(&hash(&body)[..2])
            .join(hash(&body)),
    )
    .unwrap();
    assert_eq!(
        take_snapshot(&store, &tightened, Trigger::Manual, &|| Ok(()), &|_| {})
            .unwrap_err()
            .code,
        "backup-source-object-missing"
    );
    let save = |confirmed| {
        backup::change(
            &root,
            Some(&credential.library_id),
            Change::Settings {
                settings: tightened.clone(),
                confirmed,
            },
        )
        .unwrap()
    };
    assert_eq!(save(None)["deleteCount"], 1);
    assert!(first_path.exists());
    fs::write(first_path.join("user-file"), "keep").unwrap();
    save(Some(1));
    assert!(!first_path.join("backup.json").exists() && second_path.exists() && file.exists());
    assert_eq!(fs::read(first_path.join("user-file")).unwrap(), b"keep");
    drop(store);
    fs::write(root.join("connection-state"), "synthetic").unwrap();
    fs::write(root.join("network.json"), "synthetic").unwrap();
    fs::create_dir(root.join("manager-update")).unwrap();
    fs::write(root.join("metadata.sqlite"), "broken").unwrap();
    fs::write(&file, vec![5; body.len()]).unwrap();
    assert!(Store::restore_in_place(&second_path, &root).is_err());
    assert_eq!(fs::read(root.join("metadata.sqlite")).unwrap(), b"broken");
    fs::write(file, &body).unwrap();
    let head = Store::restore_in_place(&second_path, &root).unwrap();
    assert_eq!(head.seq, second.seq);
    assert_eq!(BackupSettings::load(&root).unwrap(), tightened);
    for name in ["connection-state", "network.json"] {
        assert_eq!(fs::read(root.join(name)).unwrap(), b"synthetic");
    }
    assert!(root.join("manager-update").is_dir());
    assert_eq!(Store::open(&root).unwrap().head().unwrap(), head);
}
#[test]
fn a_snapshot_dated_ahead_neither_hides_nor_outlives_newer_ones() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("data");
    let store = Store::init(&root).unwrap();
    let device = common::device(&store);
    let id = store.head().unwrap().library_id;
    let keep = |max| BackupSettings {
        max_count: Some(max),
        ..Default::default()
    };
    let snapshots = keep(1)
        .folder_for(&root)
        .unwrap()
        .join(&id)
        .join("snapshots");
    let list = || backup::list(&root, Some(id.clone())).unwrap().snapshots;

    push(&store, &device, 1);
    let made = snapshots.join(snapshot(&store, &keep(1)).unwrap());
    let ahead = snapshots.join("20991231T235959Z");
    let created = list()[0]["createdAt"].as_u64().unwrap();
    fs::rename(&made, &ahead).unwrap();
    let marker = fs::read_to_string(ahead.join("backup.json")).unwrap();
    let dated = marker.replace(&format!("\"{created}\""), "\"4102444799\"");
    fs::write(ahead.join("backup.json"), dated).unwrap();
    assert_eq!(list()[0]["createdAt"], 4102444799u64);

    push(&store, &device, 2);
    let second = snapshot(&store, &keep(2)).unwrap();
    assert_eq!(list().len(), 2);
    assert_eq!(list()[0]["id"], second);
    assert!((created..created + 600).contains(&list()[0]["createdAt"].as_u64().unwrap()));
    assert!(snapshot(&store, &keep(2)).is_none());

    push(&store, &device, 3);
    let third = snapshot(&store, &keep(1)).unwrap();
    assert_eq!(list().len(), 1);
    assert_eq!(list()[0]["id"], third);
}
#[test]
fn limits_cancellation_collection_and_uninstall_protect_unowned_files() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("data");
    let store = Store::init(&root).unwrap();
    let device = common::device(&store);
    let id = store.head().unwrap().library_id;
    let settings = BackupSettings::default();
    assert_eq!(settings, BackupSettings::load(&root).unwrap());
    assert!(!settings.enabled);
    for path in [&root, dir.path(), &root.join("inside")] {
        assert_eq!(
            BackupSettings {
                folder: Some(path.into()),
                ..settings.clone()
            }
            .folder_for(&root)
            .unwrap_err()
            .code,
            "backup-folder-overlaps-data"
        );
    }
    let folder = settings.folder_for(&root).unwrap();
    let set = folder.join(&id);
    let body = vec![72; 200 * 1024];
    store.put_object(&device, &hash(&body), &body).unwrap();
    let cancelled = Cell::new(false);
    let result = take_snapshot(
        &store,
        &settings,
        Trigger::Manual,
        &|| {
            if cancelled.get() {
                Err(risunest_sync_server::Error::new("cancel", 409))
            } else {
                Ok(())
            }
        },
        &|p| {
            if p.phase == Some("files") && p.copied > 0 {
                cancelled.set(true)
            }
        },
    );
    assert!(result.is_err());
    assert!(backup::list(&root, Some(id.clone()))
        .unwrap()
        .snapshots
        .is_empty());
    let first = snapshot(&store, &settings).unwrap();
    assert!(!fs::read_dir(&set).unwrap().any(|e| e
        .unwrap()
        .file_name()
        .to_string_lossy()
        .starts_with(".risunest-backup-")));
    push(&store, &device, 1);
    let tiny = BackupSettings {
        max_bytes: Some(1),
        max_count: None,
        ..settings.clone()
    };
    let (second, warning) =
        take_snapshot(&store, &tiny, Trigger::Manual, &|| Ok(()), &|_| {}).unwrap();
    assert_eq!(warning, Some("backup-larger-than-limit"));
    assert!(!set.join("snapshots").join(first).exists());
    let snapshots = set.join("snapshots");
    let second = snapshots.join(second.unwrap());
    let [middle, third] = [2, 3].map(|n| {
        push(&store, &device, n);
        snapshots.join(snapshot(&store, &settings).unwrap())
    });
    let extra = set.join("user.txt");
    fs::write(&extra, "keep").unwrap();
    let orphan = hash(b"unused");
    let shard = set.join("objects").join(&orphan[..2]);
    fs::create_dir_all(&shard).unwrap();
    fs::write(shard.join(&orphan), "unused").unwrap();
    fs::write(third.join("metadata.sqlite"), "broken").unwrap();
    let list = || backup::list(&root, Some(id.clone())).unwrap();
    assert!(list().snapshots[0]["createdAt"].is_null());
    assert_eq!(
        backup::inspect_backup(&third).unwrap_err().code,
        "invalid-backup"
    );
    let three = BackupSettings {
        max_count: Some(3),
        ..settings.clone()
    };
    // The head has not changed, but no readable snapshot holds it.
    let (newest, warning) =
        take_snapshot(&store, &three, Trigger::Manual, &|| Ok(()), &|_| {}).unwrap();
    let newest = snapshots.join(newest.unwrap());
    assert_eq!(warning, Some("backup-snapshot-unreadable"));
    assert!(!second.exists() && third.exists() && shard.join(&orphan).exists());

    // Keeping the unreadable snapshot also keeps the orphan. One byte below
    // the actual size drops it, never the older readable one.
    let size = list().size_bytes.unwrap();
    let save = |bytes, confirmed| {
        let mut settings = tiny.clone();
        settings.max_bytes = Some(bytes);
        let action = Change::Settings {
            settings,
            confirmed,
        };
        backup::change(&root, Some(&id), action).unwrap()
    };
    assert_eq!(save(size, None)["warning"], "backup-snapshot-unreadable");
    assert_eq!(save(size - 1, None)["deleteCount"], 1);
    assert!(third.exists() && shard.join(&orphan).exists());
    save(size - 1, Some(1));
    assert!(!third.exists() && !shard.join(orphan).exists() && middle.exists());

    // Damaged settings hide the old limits, so saving asks before deleting.
    for n in 4..10 {
        push(&store, &device, n);
        let unlimited = BackupSettings {
            max_count: Some(1000),
            ..settings.clone()
        };
        snapshot(&store, &unlimited);
    }
    fs::write(root.join("backup-settings.json"), "{").unwrap();
    let recover = |confirmed| {
        let action = Change::Settings {
            settings: settings.clone(),
            confirmed,
        };
        backup::change(&root, Some(&id), action).unwrap()
    };
    assert_eq!(recover(None)["deleteCount"], 1);
    assert_eq!(recover(Some(1))["saved"], true);
    assert!(!middle.exists());
    assert_eq!(
        backup::remove_backups(&root).unwrap_err().code,
        "removal-unowned-backup-files"
    );
    assert!(extra.exists() && newest.exists());
    fs::remove_file(extra).unwrap();
    fs::write(folder.join("other"), "keep").unwrap();
    backup::remove_backups(&root).unwrap();
    assert!(!set.exists() && folder.join("other").exists());

    // A detached drive must not keep automatic backup on.
    let drive = folder.join("drive");
    let toggle = |enabled| {
        let action = Change::Settings {
            settings: BackupSettings {
                enabled,
                folder: Some(drive.clone()),
                ..settings.clone()
            },
            confirmed: None,
        };
        backup::change(&root, Some(&id), action)
    };
    toggle(true).unwrap();
    fs::remove_dir(&drive).unwrap();
    fs::write(&drive, "").unwrap();
    assert_eq!(toggle(true).unwrap_err().code, "backup-folder-unavailable");
    assert_eq!(toggle(false).unwrap()["saved"], true);
}

#[test]
fn in_place_v1_and_removal_of_default_and_custom_sets_across_libraries() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("server");
    let version_one = temp.path().join("standalone");
    let first = Store::init(&root).unwrap();
    let old = first.backup(&version_one).unwrap();
    let settings = BackupSettings::default();
    let default = settings.folder_for(&root).unwrap();
    snapshot(&first, &settings);
    let other = Store::init(&temp.path().join("other")).unwrap();
    let custom = temp.path().join("chosen");
    let chosen = BackupSettings {
        folder: Some(custom.clone()),
        ..settings
    };
    snapshot(&other, &chosen);
    fs::write(custom.join("keep"), "unrelated").unwrap();
    let edit = Some(Change::Settings {
        settings: chosen,
        confirmed: None,
    });
    assert_eq!(backup::offline(&root, None).unwrap()["count"], 1);
    assert_eq!(
        backup::offline(&root, edit.clone()).unwrap_err().code,
        "data-dir-busy"
    );
    drop(first);
    backup::offline(&root, edit).unwrap();
    let status = backup::offline(&root, None).unwrap();
    assert_eq!(status["count"], 0);
    assert_eq!(status["otherSnapshots"].as_array().unwrap().len(), 1);
    let restored = Store::restore_in_place(&version_one, &root).unwrap();
    assert_eq!(restored.library_id, old.head.library_id);
    assert_ne!(restored.epoch, old.head.epoch);
    assert!(backup::has_backups(&root).unwrap());
    backup::remove_backups(&root).unwrap();
    assert!(!backup::has_backups(&root).unwrap());
    assert!(!default.exists());
    assert!(custom.join("keep").is_file() && version_one.join("backup.json").is_file());
}
