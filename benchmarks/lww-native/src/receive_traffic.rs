//! Synthetic receive accounting through the real loopback client and native preparation.
use crate::server_sync::{cache::Cache, client::TestTraffic, lww_tests::{local, save, drain_publications, receive_cycle, LocalServerFixture}};
use risunest_sync_wire::{payload_value, transfer::{self, Frame}, unit::{UnitKey, UnitValue, MAX_INLINE_UNIT_BYTES}};

fn own_publication(missing_body: bool) -> TestTraffic {
    let server = LocalServerFixture::new();
    let (_root, mut store) = local();
    let client = server.client(&store);
    let cached = serde_json::json!("c".repeat(MAX_INLINE_UNIT_BYTES));
    let recoverable = serde_json::json!("r".repeat(MAX_INLINE_UNIT_BYTES));
    save(&mut store, &["root", "language"], serde_json::json!("en"));
    save(&mut store, &["root", "customCSS"], cached.clone());
    save(&mut store, &["root", "customGUI"], recoverable.clone());
    let pending = store.lww_read_outbox(store.lww_binding_authority().unwrap(), 256).unwrap().entries;
    assert_eq!(pending.len(), 3, "the fixture must publish one inline and two object units");
    let value = |field: &str| &pending.iter().find(|entry| entry.key == UnitKey::new(&["root", field]).unwrap())
        .expect("every fixture field must be a published root unit").value;
    assert!(matches!(value("language"), UnitValue::Inline { .. }));
    let controls = |field: &str, expected: &serde_json::Value| {
        let unit = value(field);
        let UnitValue::Object { descriptor, .. } = unit else { panic!("expected object unit") };
        assert!(descriptor.dependency_root.is_none(), "the fixture fits in one descriptor");
        let mut joined = Vec::new();
        crate::persistent_store::value_parts::stream_stored(
            unit, |hash| Ok(store.lww_object_body(hash)?.unwrap()), &mut joined,
        ).unwrap();
        assert_eq!(joined, payload_value::encode(expected).unwrap());
        std::iter::once(&descriptor.object_hash).chain(&descriptor.dependencies).cloned().collect::<Vec<_>>()
    };
    let cached_hashes = controls("customCSS", &cached);
    let recovery_hashes = controls("customGUI", &recoverable);
    for hash in cached_hashes.iter().chain(&recovery_hashes) {
        assert!(store.lww_verified_object_present(hash).unwrap());
    }
    // Recover one distinct payload while the list and every other part remain local.
    let (recovery_hash, recovery_body) = recovery_hashes.iter()
        .filter(|hash| !cached_hashes.contains(hash))
        .map(|hash| (hash, store.lww_object_body(hash).unwrap().unwrap()))
        .max_by_key(|(_, bytes)| bytes.len()).unwrap();
    drain_publications(&client, &mut store, &[]).unwrap();
    assert!(store.lww_receive_progress(store.lww_binding_authority().unwrap()).unwrap().is_empty(), "a push receipt never advances receive");
    if missing_body {
        // Remove only this synthetic published body, retaining its authoritative unit.
        store.connection.execute("DELETE FROM message_page_objects WHERE hash=?1", [recovery_hash]).unwrap();
        Cache::open(&store.repository_root().join("server-sync/lww-cache/receive")).unwrap().remove_derived_batch(&[recovery_hash]).unwrap();
        assert!(!store.lww_verified_object_present(recovery_hash).unwrap());
    }
    let counters = client.client.test_io.as_ref().unwrap();
    counters.reset();
    let received = receive_cycle(&client, &mut store, &[]).unwrap();
    let traffic = counters.traffic.lock().unwrap().clone();
    // The fixture units and the library format unit the first send set.
    assert_eq!(received.received_units, 4, "every published fixture unit must reconcile");
    assert_eq!(traffic.prepared_units, received.received_units as u64);
    assert_eq!(traffic.journal_requests, 1);
    assert!(traffic.journal_response_raw_bytes > traffic.journal_inline_decoded_bytes);
    assert!(traffic.journal_inline_decoded_bytes > 0);
    for hash in cached_hashes.iter().chain(&recovery_hashes) {
        assert!(store.lww_verified_object_present(hash).unwrap());
    }
    assert_eq!(store.read_root(None).unwrap().value["customGUI"], recoverable);
    assert_eq!(store.read_root(None).unwrap().value["customCSS"], cached);
    assert!(!store.lww_receive_progress(store.lww_binding_authority().unwrap()).unwrap().is_empty());
    if missing_body {
        assert!(traffic.object_transfer_requests + traffic.object_part_requests > 0, "missing body is fetched through normal recovery");
        assert!(traffic.object_transfer_response_bytes + traffic.object_part_response_bytes > 0);
        assert_eq!(traffic.object_transfer_response_raw_bytes,
            transfer::encoded_len(&[Frame::Full(recovery_body)]).unwrap() as u64);
        assert_eq!(traffic.object_part_requests, 0);
    } else {
        assert_eq!((traffic.object_part_requests, traffic.object_transfer_requests), (0, 0), "verified cached bodies need neither GETs nor framed transfers");
        assert_eq!((traffic.object_part_response_bytes, traffic.object_transfer_response_bytes), (0, 0));
    }
    traffic
}

#[test]
fn own_publication_attributes_journal_inline_cached_and_missing_bodies() {
    let cached = own_publication(false);
    let missing = own_publication(true);
    println!("{}", serde_json::json!({
        "schema": "risunest.receive-traffic/v1",
        "wireBytes": "response bodies only; HTTP headers and TLS excluded",
        "inlineBytes": "decoded subset of journal values; never add to wire bytes",
        "preparedUnits": "local validated units, not object downloads",
        "cached": cached,
        "missingBodyControl": missing,
    }));
}
