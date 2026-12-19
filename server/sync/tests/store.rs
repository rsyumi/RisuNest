mod common;
use common::*;
use risunest_sync_server::{config::Config, store::Store};
use risunest_sync_wire::{
    canonical, descriptor::RecordDescriptor, hash, library_format, lww::UnitChange, unit::UnitValue,
};

#[test]
fn generated_identifiers_are_uuids_and_credentials_remain_full_length() {
    use risunest_sync_server::store::{ObjectIdentity, UploadManifest};

    let root = tempfile::tempdir().unwrap();
    let store = Store::init(root.path()).unwrap();
    let credential = store.add_device().unwrap();
    let device = store
        .authenticate(&credential.library_id, &credential.token)
        .unwrap();
    let head = store.head().unwrap();
    let pin = store.create_state_pin(&device).unwrap();
    let body = b"synthetic retained content";
    let digest = hash(body);
    let upload = store
        .begin_upload(
            &device,
            &UploadManifest {
                hash: digest.clone(),
                size: (body.len() as u64).into(),
            },
        )
        .unwrap();
    let ids = [
        &head.library_id,
        &head.epoch,
        &credential.device_id,
        &pin.pin_id,
        &upload,
    ];
    for value in ids {
        let id = uuid::Uuid::parse_str(value).unwrap();
        assert_eq!(id.get_version(), Some(uuid::Version::Random));
        assert_eq!(id.get_variant(), uuid::Variant::RFC4122);
        assert_eq!(id.to_string(), *value);
    }
    assert_eq!(
        ids.into_iter()
            .collect::<std::collections::BTreeSet<_>>()
            .len(),
        ids.len()
    );
    store.put_object(&device, &digest, body).unwrap();
    let retained = store
        .retain_objects(
            &device,
            &head.epoch,
            &[ObjectIdentity {
                hash: digest,
                size: Some((body.len() as u64).into()),
            }],
        )
        .unwrap();
    risunest_sync_wire::validate_hash(&credential.token).unwrap();
    risunest_sync_wire::validate_hash(&retained[0].retention_id).unwrap();
    store.rotate_restored_epoch().unwrap();
    let restored = store.head().unwrap();
    assert_eq!(restored.library_id, head.library_id);
    assert_ne!(restored.epoch, head.epoch);
    assert_eq!(
        uuid::Uuid::parse_str(&restored.epoch)
            .unwrap()
            .get_version(),
        Some(uuid::Version::Random)
    );
}

#[test]
fn owner_lock_and_reinitialization_protect_the_store() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::init(dir.path()).unwrap();
    assert_eq!(Store::open(dir.path()).err().unwrap().code, "data-dir-busy");
    let head = store.head().unwrap();
    drop(store);
    assert_eq!(
        Store::init(dir.path()).err().unwrap().code,
        "already-initialized"
    );
    assert_eq!(Store::open(dir.path()).unwrap().head().unwrap(), head);
}
#[test]
fn explicit_interface_listeners_and_absolute_storage_are_allowed() {
    let dir = tempfile::tempdir().unwrap();
    for listen in ["0.0.0.0:14319", "192.168.1.2:14319", "[::]:14319"] {
        assert!(Config {
            data_dir: dir.path().into(),
            listen: listen.parse().unwrap(),
            https_proxy: true
        }
        .validate()
        .is_ok());
    }
    assert!(Config {
        data_dir: "relative".into(),
        listen: "127.0.0.1:0".parse().unwrap(),
        https_proxy: false
    }
    .validate()
    .is_err());
}
#[test]
fn tokens_are_scoped_verifiers_and_revocation_is_checked_on_mutations() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::init(dir.path()).unwrap();
    let c = store.add_device().unwrap();
    assert_eq!(c.token.len(), 64);
    assert!(store.authenticate("other-library", &c.token).is_err());
    assert!(store.authenticate(&c.library_id, &"0".repeat(64)).is_err());
    let a = store.authenticate(&c.library_id, &c.token).unwrap();
    store.revoke_device(&a.id).unwrap();
    assert!(store.authenticate(&c.library_id, &c.token).is_err());
    assert!(store.put_object(&a, &hash(b"x"), b"x").is_err());
    assert!(store
        .push(
            &a,
            &request(
                &store,
                WRITER_A,
                "revoked",
                vec![inline("a", WRITER_A, 1, "x")]
            )
        )
        .is_err());
    drop(store);
    // Synthetic credential only. Never print token bytes.
    let bytes = std::fs::read(dir.path().join("metadata.sqlite")).unwrap();
    assert!(!bytes
        .windows(c.token.len())
        .any(|w| w == c.token.as_bytes()));
}
#[test]
fn objects_publish_before_metadata_and_raw_content_is_preserved() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::init(dir.path()).unwrap();
    let a = device(&store);
    let head = store.head().unwrap();
    assert!(store.put_object(&a, &hash(b"x"), b"wrong").is_err());
    assert!(store.put_object(&a, "../../metadata.sqlite", b"x").is_err());
    assert_eq!(store.head().unwrap(), head);
    for body in [b"".as_slice(), br#"{ "x":1.0 }"#, &[0xff, 0]] {
        store.put_object(&a, &hash(body), body).unwrap();
        assert_eq!(store.get_object(&hash(body)).unwrap(), body);
    }
    assert_eq!(store.head().unwrap(), head);
}
fn link_directory(link: &std::path::Path, target: &std::path::Path) {
    #[cfg(windows)]
    {
        // Directory junctions require no symlink privilege. Arguments refer
        // only to this test's temporary directories; no cleanup shell runs.
        let plain = |path: &std::path::Path| {
            let text = path.to_str().unwrap();
            std::path::PathBuf::from(text.strip_prefix(r"\\?\").unwrap_or(text))
        };
        let output = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(plain(link))
            .arg(plain(target))
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "synthetic junction creation failed"
        );
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link).unwrap();
}

/// UTF-16 code units of a resolved path, without the `\\?\` prefix.
fn units(path: &std::path::Path) -> usize {
    let text = path.to_str().unwrap();
    text.strip_prefix(r"\\?\")
        .unwrap_or(text)
        .encode_utf16()
        .count()
}

#[test]
fn a_linked_data_directory_at_the_installer_length_limit_keeps_objects_and_uploads() {
    use risunest_sync_server::store::{UploadManifest, UPLOAD_CHUNK_BYTES};
    let parent = tempfile::tempdir().unwrap();
    let base = std::fs::canonicalize(parent.path()).unwrap();
    let prefix = "데이터 😀 ";
    let fill = 200 - units(&base) - 1 - prefix.encode_utf16().count();
    let target = base.join(format!("{prefix}{}", "x".repeat(fill)));
    assert_eq!(units(&target), 200);
    std::fs::create_dir(&target).unwrap();
    let linked = parent.path().join("linked-root");
    link_directory(&linked, &target);
    let store = Store::init(&linked).unwrap();
    assert_eq!(store.data_path(), target);
    let a = device(&store);
    let body = vec![b'l'; 128 * 1024];
    let digest = hash(&body);
    store.put_object(&a, &digest, &body).unwrap();
    let object = target.join("objects").join(&digest[..2]).join(&digest);
    assert_eq!(units(&object), 276);
    assert!(object.is_file());
    let bytes = (0..UPLOAD_CHUNK_BYTES as usize + 17)
        .map(|i| (i % 251) as u8)
        .collect::<Vec<_>>();
    let uploaded = hash(&bytes);
    let id = store
        .begin_upload(
            &a,
            &UploadManifest {
                hash: uploaded.clone(),
                size: (bytes.len() as u64).into(),
            },
        )
        .unwrap();
    let (head, tail) = bytes.split_at(UPLOAD_CHUNK_BYTES as usize);
    store
        .put_upload_chunk(&a, &id, 0, &hash(head), head)
        .unwrap();
    drop(store);
    let store = Store::open(&linked).unwrap();
    store
        .put_upload_chunk(&a, &id, 1, &hash(tail), tail)
        .unwrap();
    assert_eq!(store.finish_upload(&a, &id).unwrap(), uploaded);
    assert_eq!(store.get_object(&digest).unwrap(), body);
    assert_eq!(
        store
            .read_object_range(&uploaded, UPLOAD_CHUNK_BYTES, 17)
            .unwrap(),
        tail
    );
}

#[test]
fn linked_data_directory_is_followed_but_a_cas_shard_cannot_escape_private_storage() {
    let parent = tempfile::tempdir().unwrap();
    let external = tempfile::tempdir().unwrap();
    let target = parent.path().join("target");
    std::fs::create_dir(&target).unwrap();
    let linked = parent.path().join("linked-root");
    link_directory(&linked, &target);
    let store = Store::init(&linked).unwrap();
    assert_eq!(store.data_path(), std::fs::canonicalize(&target).unwrap());
    assert!(target.join("metadata.sqlite").is_file());
    let root = target;
    let a = device(&store);
    // Only a body large enough to become a file reaches the shard layout at
    // all, so that is what the escape has to be attempted with.
    let body = vec![b'e'; 128 * 1024];
    let digest = hash(&body);
    let shard = root.join("objects").join(&digest[..2]);
    link_directory(&shard, external.path());
    assert_eq!(
        store.put_object(&a, &digest, &body).unwrap_err().code,
        "unsafe-storage-path"
    );
    assert!(!external.path().join(&digest).exists());
}

fn level(writer: &str, physical: u64, level: u64) -> UnitChange {
    unit(
        &["library-format"],
        writer,
        physical,
        library_format::value(level).unwrap(),
    )
}

#[test]
fn the_library_format_rises_by_level_and_stops_clients_behind_it_in_store_operations() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::init(dir.path()).unwrap();
    let mut aware = device(&store);
    aware.format_level = Some(2);
    let released = device(&store);
    let content = request(
        &store,
        WRITER_A,
        "content",
        vec![inline("key", WRITER_A, 10, "value")],
    );
    store.push(&aware, &content).unwrap();
    // The level applies by level, so an older stamp still raises it.
    let switch = request(&store, WRITER_A, "switch", vec![level(WRITER_A, 1, 2)]);
    assert_eq!(
        store.push(&aware, &switch).unwrap().accepted_keys,
        vec![library_format::key()]
    );
    assert_eq!(store.library_format(), 2);
    let again = request(&store, WRITER_A, "again", vec![level(WRITER_A, 20, 2)]);
    assert!(store.push(&aware, &again).unwrap().accepted_keys.is_empty());
    let refused = |operation: &str, value: UnitValue| {
        let change = unit(&["library-format"], WRITER_A, 30, value);
        store
            .push(&aware, &request(&store, WRITER_A, operation, vec![change]))
            .unwrap_err()
            .code
    };
    assert_eq!(
        refused("delete", UnitValue::Deleted),
        "library-format-downgrade"
    );
    let extended = UnitValue::inline(br#"{"level":2,"next":1}"#).unwrap();
    assert_eq!(refused("extended", extended), "invalid-library-format");
    let later = library_format::value(4).unwrap();
    assert_eq!(refused("later", later), "sync-server-update-required");
    // Only a level this server does not know stays out of the operation's answer.
    assert!(store.operation(&aware, "delete").is_ok());
    assert_eq!(
        store.operation(&aware, "later").unwrap_err().code,
        "operation-not-found"
    );

    // Each operation reads the level itself, whatever the request was admitted at.
    let behind = risunest_sync_server::store::Device {
        format_level: Some(1),
        ..released.clone()
    };
    for (client, code) in [
        (&released, "server-incompatible"),
        (&behind, "app-update-required"),
    ] {
        assert_eq!(
            store.changes(client, 0u64.into(), 10).unwrap_err().code,
            code
        );
        assert_eq!(store.create_state_pin(client).unwrap_err().code, code);
        let late = request(
            &store,
            WRITER_B,
            "late",
            vec![inline("other", WRITER_B, 40, "x")],
        );
        assert_eq!(store.push(client, &late).unwrap_err().code, code);
        assert_eq!(
            store
                .put_object(client, &hash(b"late"), b"late")
                .unwrap_err()
                .code,
            code
        );
    }
    // A refused client that updates retries the same operation from scratch.
    let updated = risunest_sync_server::store::Device {
        format_level: Some(2),
        ..released.clone()
    };
    assert_eq!(
        store.operation(&updated, "late").unwrap_err().code,
        "operation-not-found"
    );
    let items = store.changes(&aware, 0u64.into(), 10).unwrap().items;
    assert!(items.iter().any(|item| library_format::is_key(&item.key)));
    drop(store);
    assert_eq!(Store::open(dir.path()).unwrap().library_format(), 2);
}

#[test]
fn an_empty_library_switches_only_while_it_holds_no_other_unit() {
    // A client starts an empty library at its own level, 2 or 3.
    for target in [2, 3] {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::init(dir.path()).unwrap();
        let mut a = device(&store);
        let mut b = device(&store);
        (a.format_level, b.format_level) = (Some(target), Some(target));
        let first = request(&store, WRITER_A, "a", vec![level(WRITER_A, 1, target)]);
        store.push_to_empty_library(&a, &first).unwrap();
        // A second client racing on the same empty library ends at the same level.
        let second = request(&store, WRITER_B, "b", vec![level(WRITER_B, 1, target)]);
        assert!(store
            .push_to_empty_library(&b, &second)
            .unwrap()
            .accepted_keys
            .is_empty());
        assert_eq!(store.library_format(), target);
    }

    let dir = tempfile::tempdir().unwrap();
    let store = Store::init(dir.path()).unwrap();
    let mut aware = device(&store);
    aware.format_level = Some(2);
    let released = device(&store);
    let content = request(
        &store,
        WRITER_B,
        "first",
        vec![inline("key", WRITER_B, 1, "value")],
    );
    store.push(&released, &content).unwrap();
    let switch = request(&store, WRITER_A, "switch", vec![level(WRITER_A, 2, 2)]);
    assert_eq!(
        store
            .push_to_empty_library(&aware, &switch)
            .unwrap_err()
            .code,
        "library-not-empty"
    );
    // The refusal is the operation's answer, so a lost reply is retried safely.
    assert_eq!(
        store
            .push_to_empty_library(&aware, &switch)
            .unwrap_err()
            .code,
        "library-not-empty"
    );
    assert_eq!(store.library_format(), 1);
    let mixed = request(
        &store,
        WRITER_A,
        "mixed",
        vec![level(WRITER_A, 3, 2), inline("key", WRITER_A, 3, "other")],
    );
    assert_eq!(
        store
            .push_to_empty_library(&aware, &mixed)
            .unwrap_err()
            .code,
        "invalid-precondition"
    );
    assert_eq!(store.library_format(), 1);
}

#[test]
fn a_library_refuses_values_in_parts_below_the_level_that_holds_them() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::init(dir.path()).unwrap();
    let mut aware = device(&store);
    aware.format_level = Some(3);
    let (body, part) = (br#""structure""#.as_slice(), b"part".as_slice());
    for bytes in [body, part] {
        store.put_object(&aware, &hash(bytes), bytes).unwrap();
    }
    let plain = RecordDescriptor::content(hash(body));
    let parted = RecordDescriptor {
        dependencies: vec![hash(part)],
        ..plain.clone()
    };
    // Any scope marks a level 3 value, whatever its kind.
    let scoped = RecordDescriptor {
        scopes: vec!["value-parts".into()],
        ..parted.clone()
    };
    for descriptor in [&plain, &parted, &scoped] {
        let encoded = canonical::encode(descriptor).unwrap();
        store
            .put_object(&aware, &descriptor.hash().unwrap(), &encoded)
            .unwrap();
    }
    let plugin = ["plugin-local", "plugin", "json", "key"];
    let variables = ["conversation", "character", "chat", "scriptstate"];
    let push = |operation: &str, physical: u64, key: &[&str], descriptor: &RecordDescriptor| {
        let change = unit(
            key,
            WRITER_A,
            physical,
            UnitValue::object(descriptor.clone()).unwrap(),
        );
        store.push(&aware, &request(&store, WRITER_A, operation, vec![change]))
    };
    let switch = |operation: &str, physical: u64, to: u64| {
        let change = level(WRITER_A, physical, to);
        let receipt = store
            .push(&aware, &request(&store, WRITER_A, operation, vec![change]))
            .unwrap();
        assert_eq!(receipt.accepted_keys, vec![library_format::key()]);
    };
    for (operation, physical, key, descriptor) in [
        ("parted", 1, &plugin[..], &parted),
        ("scoped", 2, &variables[..], &scoped),
    ] {
        assert_eq!(
            push(operation, physical, key, descriptor).unwrap_err().code,
            "library-format-switch-required"
        );
    }
    assert_eq!(
        push("plain", 3, &plugin, &plain)
            .unwrap()
            .accepted_keys
            .len(),
        1
    );
    switch("level-2", 4, 2);
    assert_eq!(
        push("parted-2", 5, &plugin, &parted)
            .unwrap()
            .accepted_keys
            .len(),
        1
    );
    assert_eq!(
        push("scoped-2", 6, &variables, &scoped).unwrap_err().code,
        "library-format-switch-required"
    );
    switch("level-3", 7, 3);
    assert_eq!(
        push("scoped-3", 8, &variables, &scoped)
            .unwrap()
            .accepted_keys
            .len(),
        1
    );
    // A client that reads only level 2 is stopped at once.
    let behind = risunest_sync_server::store::Device {
        format_level: Some(2),
        ..aware.clone()
    };
    assert_eq!(
        store.changes(&behind, 0u64.into(), 10).unwrap_err().code,
        "app-update-required"
    );
}
