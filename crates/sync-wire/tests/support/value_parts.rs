type Entries = std::collections::BTreeMap<String, Vec<u8>>;

fn map_vectors() -> Value {
    serde_json::from_str(include_str!("../value-parts-golden.json")).unwrap()
}

/// Deterministic content for the value-parts vectors: SHA-256 of the seed
/// and a block counter.
fn vector_value(spec: &Value, key: &str) -> Vec<u8> {
    use sha2::{Digest, Sha256};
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
    risunest_sync_wire::payload_value::encode(&value).unwrap()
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
