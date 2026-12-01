use risunest_sync_wire::{
    canonical, hash,
    transfer::{self, Frame},
    RecordVersion, RemoteHead, Sequence,
};
use serde_json::{json, Value};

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
