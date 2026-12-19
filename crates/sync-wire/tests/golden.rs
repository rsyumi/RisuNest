use risunest_sync_wire::{
    canonical, hash, payload_value,
    stamp::DecimalU64,
    transfer::{self, Frame},
    value_parts::{self, MapUpdate, PartList, Run},
    RecordVersion, RemoteHead, Sequence, WireError,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, ops::Bound};

#[test]
fn shared_jcs_vectors_match_exact_utf8() {
    let vectors: Vec<Value> = serde_json::from_str(include_str!("golden.json")).unwrap();
    for vector in vectors {
        let expected = vector["canonical"].as_str().unwrap().as_bytes();
        assert_eq!(canonical::encode(&vector["input"]).unwrap(), expected);
        let decoded: Value = canonical::decode(expected, 1024).unwrap();
        assert_eq!(decoded, vector["input"]);
    }
}
#[test]
fn rejects_ambiguous_or_out_of_profile_control_json() {
    for bad in [
        r#"{"a":"x","a":"y"}"#,
        r#"{"nested":{"a":null,"a":true}}"#,
        r#""\ud800""#,
        r#""\udc00""#,
        "1",
        "1.0",
        "-0",
        "1e0",
        "9007199254740993",
        "NaN",
        "{}{}",
    ] {
        assert!(
            canonical::decode::<Value>(bad.as_bytes(), 1024).is_err(),
            "{bad}"
        );
    }
    assert!(canonical::decode::<Value>(&[0xff], 1024).is_err());
    assert!(canonical::decode::<Value>(b"{}", 1).is_err());
    assert!(canonical::encode(&json!({"size":1})).is_err());
}
#[test]
fn sequence_is_decimal_not_a_local_revision_or_js_number() {
    let a: Sequence = "9007199254740993".to_string().try_into().unwrap();
    assert_eq!(a.next().unwrap().as_str(), "9007199254740994");
    assert!(Sequence::from(10) > Sequence::from(9));
    assert_eq!(Sequence::from(999).next().unwrap(), Sequence::from(1000));
    for bad in ["", "01", "-1", "1.0", "1e1", " 1", "+1"] {
        assert!(Sequence::try_from(bad.to_string()).is_err());
    }
    assert!(Sequence::try_from("9".repeat(64)).unwrap().next().is_err());
}
#[test]
fn record_versions_reject_surplus_fields_and_bad_hashes() {
    assert!(
        canonical::decode::<RecordVersion>(br#"{"state":"absent","extra":true}"#, 1024).is_err()
    );
    assert!(RecordVersion::Live {
        object_hash: "../bad".into(),
        descriptor_hash: None
    }
    .validate()
    .is_err());
    assert!(RecordVersion::Live {
        object_hash: hash(b"x"),
        descriptor_hash: Some("invalid".into())
    }
    .validate()
    .is_err());
}
#[test]
fn full_frames_preserve_opaque_bytes_including_empty_and_noncanonical_json() {
    let raw = br#"{ "b":1.0, "a":9007199254740993 }"#;
    let objects: &[&[u8]] = &[b"", raw, &[0xff, 0, 7]];
    let frames = objects
        .iter()
        .map(|bytes| Frame::Full(bytes.to_vec()))
        .collect::<Vec<_>>();
    let encoded = transfer::encode(&frames).unwrap();
    let verified = objects
        .iter()
        .map(|bytes| {
            Frame::Full(transfer::VerifiedBody::check(bytes.to_vec(), &hash(bytes)).unwrap())
        })
        .collect::<Vec<_>>();
    assert_eq!(transfer::encode_verified(&verified).unwrap(), encoded);
    assert_eq!(
        transfer::encoded_len_verified(&verified).unwrap(),
        encoded.len()
    );
    let incoming = transfer::decode_verified(&encoded).unwrap();
    for (frame, expected) in incoming.iter().zip(objects) {
        let Frame::Full(body) = frame else {
            panic!("expected full frame")
        };
        assert_eq!(body.digest(), hash(expected));
        assert_eq!(body.as_slice(), *expected);
    }
    let decoded = transfer::decode(&encoded).unwrap();
    assert_eq!(decoded.len(), objects.len());
    for (frame, expected) in decoded.iter().zip(objects) {
        let Frame::Full(bytes) = frame else {
            panic!("expected full frame")
        };
        assert_eq!(bytes, expected);
        assert_eq!(hash(bytes), hash(expected));
    }
}
#[test]
fn frames_reject_every_truncated_prefix_trailing_bytes_corruption_and_unknown_codec() {
    let encoded = transfer::encode(&[Frame::Full(b"data".to_vec())]).unwrap();
    for end in 0..encoded.len() {
        assert!(transfer::decode(&encoded[..end]).is_err(), "prefix {end}");
    }
    let mut bad = encoded.clone();
    bad.push(0);
    assert!(transfer::decode(&bad).is_err());
    let mut bad = encoded.clone();
    *bad.last_mut().unwrap() ^= 1;
    assert!(transfer::decode(&bad).is_err());
    assert_eq!(
        transfer::decode_verified(&bad).unwrap_err().0,
        "hash-mismatch"
    );
    assert_eq!(
        transfer::VerifiedBody::check(b"changed".to_vec(), &hash(b"data"))
            .unwrap_err()
            .0,
        "hash-mismatch"
    );
    let mut bad = encoded.clone();
    bad[12] = 255;
    assert!(transfer::decode(&bad).is_err());
    let mut bad = encoded.clone();
    bad[45..53].fill(255);
    assert!(transfer::decode(&bad).is_err());
    for length in [0u32, 40, 44, 46, u32::MAX] {
        let mut bad = encoded.clone();
        bad[8..12].copy_from_slice(&length.to_be_bytes());
        assert!(transfer::decode(&bad).is_err(), "payload length {length}");
    }
    let mut bad = encoded.clone();
    bad[8..12].copy_from_slice(&46u32.to_be_bytes());
    bad.push(0);
    assert!(transfer::decode(&bad).is_err());
    let mut bad = encoded;
    bad[..4].copy_from_slice(b"RNSF");
    assert!(transfer::decode(&bad).is_err());
}
#[test]
fn full_frame_limits_include_count_and_framing() {
    let full = Frame::Full(vec![0; transfer::MAX_BATCH_BYTES - 53]);
    let encoded = transfer::encode(&[full]).unwrap();
    assert_eq!(encoded.len(), transfer::MAX_BATCH_BYTES);
    assert!(matches!(
        transfer::decode(&encoded).unwrap().as_slice(),
        [Frame::Full(_)]
    ));
    let mut oversized = encoded;
    oversized.push(0);
    assert!(transfer::decode(&oversized).is_err());
    assert!(transfer::encode(&[Frame::Full(vec![0; transfer::MAX_BATCH_BYTES - 52])]).is_err());
    let mut frames = (0..transfer::MAX_BATCH_OBJECTS)
        .map(|_| Frame::Full(Vec::new()))
        .collect::<Vec<_>>();
    let mut encoded = transfer::encode(&frames).unwrap();
    assert_eq!(
        transfer::decode(&encoded).unwrap().len(),
        transfer::MAX_BATCH_OBJECTS
    );
    frames.push(Frame::Full(Vec::new()));
    assert!(transfer::encode(&frames).is_err());
    encoded[4..8].copy_from_slice(&((transfer::MAX_BATCH_OBJECTS + 1) as u32).to_be_bytes());
    assert!(transfer::decode(&encoded).is_err());
}
#[test]
fn full_required_preserves_exact_hash_and_u64_size_without_materializing() {
    let digest = hash(b"synthetic large object");
    let encoded = transfer::encode(&[Frame::FullRequired {
        hash: digest.clone(),
        size: u64::MAX,
    }])
    .unwrap();
    assert_eq!(encoded.len(), 53);
    let decoded = transfer::decode(&encoded).unwrap();
    assert!(
        matches!(&decoded[0], Frame::FullRequired { hash, size } if hash == &digest && *size == u64::MAX)
    );
    for end in 0..encoded.len() {
        assert!(transfer::decode(&encoded[..end]).is_err(), "prefix {end}");
    }
    let mut trailing = encoded;
    trailing[8..12].copy_from_slice(&42u32.to_be_bytes());
    trailing.push(0);
    assert!(transfer::decode(&trailing).is_err());
}
#[test]
fn full_frame_goldens_match_the_javascript_harness() {
    #[derive(serde::Deserialize)]
    struct Golden {
        name: String,
        objects: Vec<String>,
        encoded: String,
    }
    let vectors: Vec<Golden> = serde_json::from_str(include_str!("transfer-golden.json")).unwrap();
    assert_eq!(vectors.len(), 3);
    for vector in vectors {
        let frames = vector
            .objects
            .iter()
            .map(|hex| {
                assert_eq!(hex.len() % 2, 0);
                Frame::Full(
                    (0..hex.len())
                        .step_by(2)
                        .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
                        .collect(),
                )
            })
            .collect::<Vec<_>>();
        let encoded = transfer::encode(&frames).unwrap();
        let hex = encoded
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        assert_eq!(hex, vector.encoded, "{}", vector.name);
        assert_eq!(transfer::decode(&encoded).unwrap().len(), frames.len());
    }
}

#[test]
fn heads_carry_one_sequence_and_no_section_state() {
    let head = RemoteHead::genesis("library".into(), "epoch".into()).unwrap();
    head.validate().unwrap();
    let encoded = canonical::encode(&head).unwrap();
    assert_eq!(
        canonical::decode::<RemoteHead>(&encoded, 4096).unwrap(),
        head
    );
    let mut value: Value = serde_json::from_slice(&encoded).unwrap();
    assert_eq!(
        value
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect::<Vec<_>>(),
        ["epoch", "headId", "libraryId", "minRetainedSeq", "seq"]
    );
    value["sections"] = json!({});
    assert_eq!(
        canonical::decode::<RemoteHead>(&serde_json::to_vec(&value).unwrap(), 4096),
        Err(risunest_sync_wire::WireError("invalid-control-schema"))
    );
    let mut reclaimed = head.clone();
    reclaimed.min_retained_seq = 1.into();
    assert!(reclaimed.validate().is_err());
}


type Entries = BTreeMap<String, Vec<u8>>;
type Store = BTreeMap<String, Vec<u8>>;

/// Deterministic content for the value-parts vectors: SHA-256 of the seed
/// and a block counter.
fn vector_value(spec: &Value, key: &str) -> Vec<u8> {
    let seed = match spec.get("seed") {
        Some(seed) => format!("{key}/{}", seed.as_str().unwrap()),
        None => key.to_owned(),
    };
    let mut random = (0u64..).flat_map(|block| Sha256::digest(format!("{seed}:{block}")).to_vec());
    let value = if let Some(value) = spec.get("json") {
        value.clone()
    } else if let Some(len) = spec.get("ascii").and_then(Value::as_u64) {
        const ALPHABET: &[u8] = b"abcdefghijklmnopqrstuvwxyz0123456789 ";
        let text = (2..len).map(|_| ALPHABET[random.next().unwrap() as usize % ALPHABET.len()] as char);
        Value::String(text.collect())
    } else if let Some(count) = spec.get("hangul").and_then(Value::as_u64) {
        let text = (0..count).map(|_| {
            let n = u16::from_be_bytes([random.next().unwrap(), random.next().unwrap()]) % 11_172;
            char::from_u32(0xac00 + u32::from(n)).unwrap()
        });
        Value::String(text.collect())
    } else {
        Value::String(spec["repeat"].as_str().unwrap().repeat(spec["count"].as_u64().unwrap() as usize))
    };
    payload_value::encode(&value).unwrap()
}
fn vector_entries(items: Option<&Vec<Value>>, entries: &mut Entries) -> Vec<String> {
    let mut keys = Vec::new();
    for item in items.into_iter().flatten() {
        if let Some(prefix) = item.get("prefix").and_then(Value::as_str) {
            for index in 0..item["count"].as_u64().unwrap() {
                keys.push(format!("{prefix}{index:05}"));
                entries.insert(keys[keys.len() - 1].clone(), vector_value(&item["value"], &keys[keys.len() - 1]));
            }
        } else {
            keys.push(item[0].as_str().unwrap().to_owned());
            entries.insert(keys[keys.len() - 1].clone(), vector_value(&item[1], &keys[keys.len() - 1]));
        }
    }
    keys
}
fn build_value_map(entries: &Entries, store: &mut Store) -> Result<Vec<Run>, WireError> {
    value_parts::build_map(
        |visit| {
            for (key, value) in entries {
                if !visit(key, value.len() as u64, &mut value.as_slice())? {
                    break;
                }
            }
            Ok(())
        },
        |hash, bytes| {
            store.insert(hash.into(), bytes.into());
            Ok(())
        },
    )
}
fn reencode_value_map(old: &[Run], changed: &[&str], entries: &Entries, store: &mut Store) -> Result<MapUpdate, WireError> {
    value_parts::reencode_map(
        old,
        changed,
        |from, visit| {
            for (key, value) in entries.range::<str, _>((Bound::Included(from), Bound::Unbounded)) {
                if !visit(key, value.len() as u64, &mut value.as_slice())? {
                    break;
                }
            }
            Ok(())
        },
        |hash, bytes| {
            store.insert(hash.into(), bytes.into());
            Ok(())
        },
    )
}
fn join_value(list: &PartList, scriptstate: bool, store: &Store) -> Result<Vec<u8>, WireError> {
    let mut text = Vec::new();
    value_parts::join(list, scriptstate, |hash| store.get(hash).cloned().ok_or(WireError("missing-part")), &mut text)?;
    Ok(text)
}
/// Compares a built map with its vector: the stored list or error, the
/// joined text in UTF-8 key order and the part lengths derived by hand.
fn check_vector_map(case: &Value, entries: &Entries, runs: Result<Vec<Run>, WireError>, store: &Store) -> Option<Vec<Run>> {
    let name = case["name"].as_str().unwrap();
    let runs = match runs {
        Err(error) => {
            assert_eq!(case["error"].as_str(), Some(error.0), "{name}");
            return None;
        }
        Ok(runs) => runs,
    };
    let list = PartList::map(&runs);
    assert_eq!(serde_json::to_value(&list).unwrap(), case["list"], "{name}");
    if list.byte_length.0 <= value_parts::MAP_ROW_LIMIT {
        assert_eq!(list.validate(true), Err(WireError("value-parts-below-limit")), "{name}");
        return Some(runs);
    }
    assert_eq!(PartList::decode(&list.encode().unwrap(), true).unwrap(), list, "{name}");
    let text = join_value(&list, true, store).unwrap();
    let mut expected = Vec::new();
    for (index, (key, value)) in entries.iter().enumerate() {
        expected.push(if index == 0 { b'{' } else { b',' });
        expected.extend(serde_json::to_vec(key).unwrap());
        expected.push(b':');
        expected.extend(value);
    }
    expected.push(b'}');
    assert!(text == expected, "{name}: joined text");
    if case["wholeValueOrderDiffers"] == json!(true) {
        let whole: Value = serde_json::from_slice(&text).unwrap();
        assert_ne!(payload_value::encode(&whole).unwrap(), text, "{name}");
    }
    if let Some(hand) = case.get("handParts") {
        let lengths: Vec<u64> = list.parts.iter().map(|p| p.byte_length.0).collect();
        let (head, tail) = (hand["head"].as_array().unwrap(), hand["tail"].as_array().unwrap());
        assert_eq!(lengths[..head.len()], head.iter().map(|v| v.as_u64().unwrap()).collect::<Vec<_>>()[..], "{name}");
        assert_eq!(lengths[lengths.len() - tail.len()..], tail.iter().map(|v| v.as_u64().unwrap()).collect::<Vec<_>>()[..], "{name}");
    }
    Some(runs)
}
#[test]
fn value_parts_vectors_give_their_part_lists_in_full_and_incremental_builds() {
    let vectors: Value = serde_json::from_str(include_str!("value-parts-golden.json")).unwrap();
    for case in vectors["maps"].as_array().unwrap() {
        let mut entries = Entries::new();
        vector_entries(case["entries"].as_array(), &mut entries);
        let mut store = Store::new();
        let built = build_value_map(&entries, &mut store);
        let Some(base) = check_vector_map(case, &entries, built, &store) else {
            continue;
        };
        let total: u64 = base.iter().map(Run::byte_length).sum();
        let part_count: usize = base.iter().map(|run| run.parts.len()).sum();
        for edit in case["edits"].as_array().into_iter().flatten() {
            let name = format!("{} / {}", case["name"].as_str().unwrap(), edit["name"].as_str().unwrap());
            let mut edited = entries.clone();
            let mut changed = vector_entries(edit["set"].as_array(), &mut edited);
            for key in edit["delete"].as_array().into_iter().flatten() {
                edited.remove(key.as_str().unwrap());
                changed.push(key.as_str().unwrap().into());
            }
            let changed: Vec<&str> = changed.iter().map(String::as_str).collect();
            let full = build_value_map(&edited, &mut store);
            match (&full, reencode_value_map(&base, &changed, &edited, &mut store)) {
                (Ok(full), Ok(update)) => {
                    assert_eq!(update.runs, *full, "{name}");
                    if part_count >= 8 {
                        assert!(update.bytes_encoded * 2 < total, "{name}: re-encoded {} of {total} bytes", update.bytes_encoded);
                    }
                }
                (Err(full), Err(update)) => assert_eq!(full, &update, "{name}"),
                (full, update) => panic!("{name}: {full:?} and {update:?}"),
            }
            let mut edit = edit.clone();
            edit["name"] = json!(name);
            check_vector_map(&edit, &edited, full, &store);
        }
    }
    for case in vectors["bytes"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let bytes = vector_value(&case["value"], "value");
        let mut store = Store::new();
        let mut save = |hash: &str, bytes: &[u8]| -> Result<(), WireError> {
            store.insert(hash.into(), bytes.into());
            Ok(())
        };
        let mut parts = value_parts::BytesParts::default();
        for chunk in bytes.chunks(10_000) {
            parts.write(chunk, &mut save).unwrap();
        }
        let list = parts.finish(&mut save).unwrap();
        assert_eq!(serde_json::to_value(&list).unwrap(), case["list"], "{name}");
        assert_eq!(list.content_hash, Some(hash(&bytes)), "{name}");
        assert_eq!(PartList::decode(&list.encode().unwrap(), false).unwrap(), list, "{name}");
        // A `scriptstate` that is not an object also takes the byte shape.
        assert!(join_value(&list, true, &store).unwrap() == bytes, "{name}");
        if case["cutInsideCharacter"] == json!(true) {
            assert!(list.parts[1..].iter().any(|p| (0x80..0xc0).contains(&store[&p.hash][0])), "{name}");
        }
    }
}
#[test]
fn value_parts_readers_refuse_forms_that_do_not_add_up() {
    let mut store = Store::new();
    let mut entries = Entries::new();
    let spec = |key: &str, len: u64| json!([key, {"ascii": len}]);
    let map = |lens: &[(&str, u64)], entries: &mut Entries, store: &mut Store| {
        entries.clear();
        vector_entries(Some(&lens.iter().map(|(key, len)| spec(key, *len)).collect()), entries);
        PartList::map(&build_value_map(entries, store).unwrap())
    };
    let reject = |list: &PartList| list.validate(true).unwrap_err().0;
    // A map of exactly the row limit stays in its row; one byte more takes parts.
    assert_eq!(reject(&map(&[("a", 19_995), ("b", 45_530)], &mut entries, &mut store)), "value-parts-below-limit");
    map(&[("a", 19_995), ("b", 45_531)], &mut entries, &mut store).validate(true).unwrap();
    // a, cut, d and e fill one part, which e closes; f and the brace follow.
    let list = map(&[("a", 19_995), ("cut", 22_931), ("d", 95), ("e", 59_995), ("f", 25)], &mut entries, &mut store);
    let text = join_value(&list, true, &store).unwrap();
    assert_eq!(list.validate(false), Err(WireError("value-parts-wrong-shape")));
    let altered = |change: &dyn Fn(&mut PartList)| {
        let mut list = list.clone();
        change(&mut list);
        list
    };
    for (list, error) in [
        (altered(&|l| l.schema = "risunest.value-parts/v2".into()), "unsupported-value-parts"),
        (altered(&|l| l.byte_length = DecimalU64(l.byte_length.0 + 1)), "value-parts-length-mismatch"),
        (altered(&|l| l.entry_count = Some(DecimalU64(6))), "value-parts-count-mismatch"),
        (altered(&|l| l.content_hash = Some(hash(b"x"))), "invalid-value-parts"),
        (altered(&|l| l.parts[1].entry_count = None), "invalid-value-parts"),
        (altered(&|l| {
            l.parts[0].byte_length = DecimalU64(131_073);
            l.byte_length = DecimalU64(131_104);
        }), "value-parts-part-too-large"),
    ] {
        assert_eq!(reject(&list), error);
    }
    let encoded = list.encode().unwrap();
    assert_eq!(PartList::decode(&[b" ", &encoded[..]].concat(), true), Err(WireError("invalid-value-parts")));
    let numeric = String::from_utf8(encoded.clone()).unwrap().replace("\"103069\"", "103069");
    assert!(PartList::decode(numeric.as_bytes(), true).is_err());
    // Dependencies are exactly the sorted parts, with the binary parts of a
    // `plugin-local` value beside them.
    let (descriptor, pages) = list.descriptor(&[]).unwrap();
    assert_eq!((descriptor.scopes.as_slice(), pages.len()), (&["value-parts".to_owned()][..], 0));
    list.check_descriptor(&descriptor, &[]).unwrap();
    let mut fewer = descriptor.clone();
    fewer.dependencies.pop();
    assert_eq!(list.check_descriptor(&fewer, &[]), Err(WireError("value-parts-dependency-mismatch")));
    let mut unmarked = descriptor.clone();
    unmarked.scopes.clear();
    assert_eq!(list.check_descriptor(&unmarked, &[]), Err(WireError("invalid-value-parts-descriptor")));
    let binary = [hash(b"binary part")];
    let (with_binary, _) = list.descriptor(&binary).unwrap();
    list.check_descriptor(&with_binary, &binary).unwrap();
    assert_eq!(list.check_descriptor(&with_binary, &[]), Err(WireError("value-parts-dependency-mismatch")));
    // Joining refuses a missing part, a wrong hash, a wrong order, counts or
    // lengths that do not match the bytes, and cuts the rules do not make.
    let pieces = |pieces: &[(&[u8], u64)], store: &mut Store| {
        let parts = pieces.iter().map(|&(bytes, entries)| {
            store.insert(hash(bytes), bytes.to_vec());
            value_parts::ListPart {
                hash: hash(bytes),
                byte_length: DecimalU64(bytes.len() as u64),
                entry_count: Some(DecimalU64(entries)),
            }
        });
        PartList {
            byte_length: DecimalU64(pieces.iter().map(|(bytes, _)| bytes.len() as u64).sum()),
            entry_count: Some(DecimalU64(pieces.iter().map(|(_, entries)| entries).sum())),
            parts: parts.collect(),
            ..list.clone()
        }
    };
    let cut = |text: &[u8], bounds: &[(usize, u64)], store: &mut Store| {
        let mut start = 0;
        let bounds: Vec<(&[u8], u64)> = bounds
            .iter()
            .map(|&(end, entries)| (&text[std::mem::replace(&mut start, end)..end], entries))
            .collect();
        pieces(&bounds, store)
    };
    let mut missing = store.clone();
    missing.remove(&list.parts[1].hash);
    assert_eq!(join_value(&list, true, &missing), Err(WireError("missing-part")));
    let mut wrong = store.clone();
    wrong.insert(list.parts[1].hash.clone(), b"other".to_vec());
    assert_eq!(join_value(&list, true, &wrong), Err(WireError("hash-mismatch")));
    let swapped = altered(&|l| l.parts.swap(0, 1));
    swapped.validate(true).unwrap();
    assert_eq!(join_value(&swapped, true, &store), Err(WireError("invalid-value-parts-json")));
    for (bounds, error) in [
        (&[(103_038, 3), (103_069, 2)][..], "value-parts-count-mismatch"),
        (&[(20_000, 1), (103_038, 3), (103_069, 1)][..], "value-parts-invalid-cut"),
        (&[(103_069, 5)][..], "value-parts-invalid-cut"),
    ] {
        let mut store = store.clone();
        let recut = cut(&text, bounds, &mut store);
        recut.validate(true).unwrap();
        assert_eq!(join_value(&recut, true, &store), Err(WireError(error)), "{bounds:?}");
    }
    // Keys out of order across parts, or not in canonical form.
    let tail = String::from_utf8(text[103_038..].to_vec()).unwrap();
    assert!(tail.starts_with(",\"f\":"));
    for (key, error) in [("\"0\"", "value-parts-unordered-entries"), ("\"\\u0066\"", "invalid-value-parts-json")] {
        let changed = tail.replacen("\"f\"", key, 1);
        let mut store = store.clone();
        let list = pieces(&[(&text[..103_038], 4), (changed.as_bytes(), 1)], &mut store);
        assert_eq!(join_value(&list, true, &store), Err(WireError(error)), "{key}");
    }
    // An entry above the part limit is cut by the byte rule.
    let huge = map(&[("a", 300_000)], &mut entries, &mut store);
    assert!(huge.parts.len() > 1);
    let huge_text = join_value(&huge, true, &store).unwrap();
    let mut end = 0;
    let mut bounds: Vec<(usize, u64)> = huge.parts.iter().map(|part| {
        end += part.byte_length.0 as usize;
        (end, 0)
    }).collect();
    bounds[0] = (bounds[0].0 + 1, 1);
    let moved = cut(&huge_text, &bounds, &mut store);
    moved.validate(true).unwrap();
    assert_eq!(join_value(&moved, true, &store), Err(WireError("value-parts-invalid-cut")));
    let lying = altered(&|l| {
        l.parts[0].byte_length = DecimalU64(103_037);
        l.parts[1].byte_length = DecimalU64(32);
    });
    assert_eq!(join_value(&lying, true, &store), Err(WireError("value-parts-length-mismatch")));
    // The byte shape: exactly the row limit stays in its row, the content
    // hash and every cut must match, an object `scriptstate` takes the map
    // shape, and more than 64 parts move the dependencies into a tree.
    let bytes_list = |value: &[u8], store: &mut Store| {
        let mut save = |hash: &str, bytes: &[u8]| -> Result<(), WireError> {
            store.insert(hash.into(), bytes.into());
            Ok(())
        };
        let mut parts = value_parts::BytesParts::default();
        parts.write(value, &mut save).unwrap();
        parts.finish(&mut save).unwrap()
    };
    let at_limit = payload_value::encode(&json!("x".repeat(262_142))).unwrap();
    assert_eq!(bytes_list(&at_limit, &mut store).validate(false), Err(WireError("value-parts-below-limit")));
    let text = vector_value(&json!({"hangul": 1_500_000}), "value");
    let list = bytes_list(&text, &mut store);
    assert!(list.parts.len() > 64);
    let (descriptor, pages) = list.descriptor(&[]).unwrap();
    assert!(descriptor.dependencies.is_empty() && descriptor.dependency_root.is_some() && !pages.is_empty());
    list.check_descriptor(&descriptor, &[]).unwrap();
    assert_eq!(list.check_descriptor(&descriptor, &binary), Err(WireError("value-parts-dependency-mismatch")));
    let wrong_content = PartList { content_hash: Some(hash(b"x")), ..list.clone() };
    assert_eq!(join_value(&wrong_content, false, &store), Err(WireError("value-parts-content-mismatch")));
    let first = list.parts[0].byte_length.0 as usize;
    let second = list.parts[1].byte_length.0 as usize;
    let mut moved = list.clone();
    for (index, range) in [(0, 0..first + 1), (1, first + 1..first + second)] {
        store.insert(hash(&text[range.clone()]), text[range.clone()].to_vec());
        moved.parts[index].hash = hash(&text[range.clone()]);
        moved.parts[index].byte_length = DecimalU64(range.len() as u64);
    }
    assert_eq!(join_value(&moved, false, &store), Err(WireError("value-parts-invalid-cut")));
    let object = payload_value::encode(&json!({"text": "가".repeat(100_000)})).unwrap();
    let list = bytes_list(&object, &mut store);
    assert_eq!(join_value(&list, true, &store), Err(WireError("value-parts-wrong-shape")));
    assert!(join_value(&list, false, &store).unwrap() == object);
}
