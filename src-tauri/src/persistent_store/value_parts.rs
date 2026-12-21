use super::{lww::error, message_pages, StoreError, StoreResult};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use risunest_sync_wire::{
    descriptor::RecordDescriptor,
    unit::{UnitKey, UnitValue, MAX_INLINE_UNIT_BYTES},
    value_parts::{self as format, BytesParts, PartList, Shape},
    WireError,
};
use rusqlite::{Connection, OptionalExtension};
use sha2::{Digest, Sha256};
use std::io::{self, Read, Write};

impl From<WireError> for StoreError {
    fn from(failure: WireError) -> Self { error(failure) }
}

pub(crate) fn is_parts(descriptor: &RecordDescriptor) -> bool {
    descriptor.scopes == [format::SCOPE]
}

pub(crate) fn is_scriptstate(key: &UnitKey) -> bool {
    matches!(key.components().as_slice(), [kind, _, _, field] if kind == "conversation" && field == "scriptstate")
}

pub(crate) fn dependencies_are_controls(key: &UnitKey, descriptor: &RecordDescriptor) -> bool {
    is_parts(descriptor) || matches!(key.components()[0].as_str(), "messages" | "plugin-local")
}

/// The list authenticates the expected reference root. Its pages must also be
/// present so a later backup or sweep can walk the received dependencies.
pub(super) fn require_reference_pages(db: &Connection, value: &UnitValue) -> StoreResult<()> {
    if let UnitValue::Object { descriptor, .. } = value {
        if descriptor.dependency_root.is_some() && is_parts(descriptor)
            && message_pages::dependency_objects(db, descriptor)?.is_none()
        {
            return Err(error("unit-object-body-required"));
        }
    }
    Ok(())
}

pub(super) fn store_part(db: &Connection, hash: &str, bytes: &[u8]) -> StoreResult<()> {
    if !message_pages::retained_object_present(db, hash)? {
        message_pages::put_object(db, hash, bytes)?;
    }
    Ok(())
}

pub(super) fn store_list(db: &Connection, list: &PartList, extra: &[String]) -> StoreResult<UnitValue> {
    let (descriptor, pages) = list.descriptor(extra)?;
    for (hash, bytes) in pages {
        store_part(db, &hash, &bytes)?;
    }
    store_part(db, &descriptor.object_hash, &list.encode()?)?;
    Ok(UnitValue::object(descriptor)?)
}

fn map_list(
    map: &serde_json::Map<String, serde_json::Value>,
    save: impl FnMut(&str, &[u8]) -> StoreResult<()>,
) -> StoreResult<PartList> {
    let mut entries = map.iter().collect::<Vec<_>>();
    entries.sort_unstable_by_key(|(key, _)| *key);
    let runs = format::build_map::<StoreError>(|visit| {
        for (key, value) in entries {
            let encoded = risunest_sync_wire::payload_value::encode(value)?;
            visit(key, encoded.len() as u64, &mut encoded.as_slice())?;
        }
        Ok(())
    }, save)?;
    Ok(PartList::map(&runs))
}

pub(super) fn encode_map(db: &Connection, value: &serde_json::Value) -> StoreResult<UnitValue> {
    let Some(map) = value.as_object().filter(|map| !map.is_empty()) else {
        return super::lww::unit_value(db, value);
    };
    let mut pending = Vec::new();
    let mut total = 0;
    let list = map_list(map, |hash, body| {
        total += body.len() as u64;
        if total <= format::MAP_ROW_LIMIT {
            pending.push((hash.to_owned(), body.to_owned()));
        } else {
            for (hash, body) in pending.drain(..) {
                store_part(db, &hash, &body)?;
            }
            store_part(db, hash, body)?;
        }
        Ok(())
    })?;
    if total <= format::MAP_ROW_LIMIT {
        return super::lww::unit_value(db, value);
    }
    store_list(db, &list, &[])
}

/// Delay cutting until the value has outgrown its inline representation.
pub(super) fn encode_bytes(
    db: &Connection,
    extra: &[String],
    encode: impl FnOnce(&mut dyn Write) -> StoreResult<()>,
) -> StoreResult<UnitValue> {
    struct Sink<'a> {
        db: &'a Connection,
        row: Vec<u8>,
        parts: Option<BytesParts>,
        failure: Option<StoreError>,
    }
    impl Sink<'_> {
        fn append(&mut self, bytes: &[u8]) -> StoreResult<()> {
            let mut save = |hash: &str, bytes: &[u8]| store_part(self.db, hash, bytes);
            if self.parts.is_none() {
                if bytes.len() <= MAX_INLINE_UNIT_BYTES - self.row.len() {
                    self.row.extend_from_slice(bytes);
                    return Ok(());
                }
                let mut parts = BytesParts::default();
                parts.write(&std::mem::take(&mut self.row), &mut save)?;
                self.parts = Some(parts);
            }
            self.parts.as_mut().unwrap().write(bytes, &mut save)
        }
    }
    impl Write for Sink<'_> {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            self.append(bytes).map_err(|failure| {
                self.failure = Some(failure);
                io::Error::other("value part write failed")
            })?;
            Ok(bytes.len())
        }
        fn flush(&mut self) -> io::Result<()> { Ok(()) }
    }
    let mut sink = Sink { db, row: Vec::new(), parts: None, failure: None };
    let result = encode(&mut sink);
    if let Some(failure) = sink.failure { return Err(failure); }
    result?;
    if let Some(parts) = sink.parts {
        let list = parts.finish(&mut |hash, bytes| store_part(db, hash, bytes))?;
        #[cfg(test)]
        crate::persistent_store::hash_work::observe("native_large_unit_identity", list.byte_length.0 as usize);
        return store_list(db, &list, extra);
    }
    if extra.is_empty() {
        return Ok(UnitValue::Inline { bytes: URL_SAFE_NO_PAD.encode(sink.row) });
    }
    // Level 2 plugin structures name the binary bodies even for short text.
    let mut descriptor = RecordDescriptor::content(risunest_sync_wire::hash(&sink.row));
    descriptor.dependencies = extra.to_vec();
    descriptor.dependencies.sort();
    descriptor.dependencies.dedup();
    store_part(db, &descriptor.object_hash, &sink.row)?;
    Ok(UnitValue::object(descriptor)?)
}

pub(crate) fn decode_list(
    body: &[u8], descriptor: &RecordDescriptor, scriptstate: bool, extra: &[String],
) -> StoreResult<Option<PartList>> {
    if descriptor.scopes.is_empty() { return Ok(None); }
    if !is_parts(descriptor) { return Err(error("invalid-large-unit")); }
    let list = PartList::decode(body, scriptstate)?;
    list.check_descriptor(descriptor, extra)?;
    Ok(Some(list))
}

fn load_object(db: &Connection, hash: &str) -> StoreResult<Vec<u8>> {
    message_pages::object_body(db, hash)?.ok_or_else(|| error("unit-object-body-required"))
}

pub(crate) fn stream_stored_db(db: &Connection, value: &UnitValue, out: &mut impl Write) -> StoreResult<()> {
    if let UnitValue::Object { descriptor, .. } = value {
        if descriptor.scopes.is_empty() {
            let hash = &descriptor.object_hash;
            let row = db.query_row("SELECT rowid FROM message_page_objects WHERE hash=?1", [hash], |r| r.get(0))
                .optional()?.ok_or_else(|| error("unit-object-body-required"))?;
            let mut blob = db.blob_open(rusqlite::MAIN_DB, "message_page_objects", "body", row, true)?;
            let mut digest = Sha256::new();
            let mut buffer = [0; 64 * 1024];
            loop {
                let n = blob.read(&mut buffer)?;
                if n == 0 { break; }
                digest.update(&buffer[..n]);
                out.write_all(&buffer[..n])?;
            }
            if hex::encode(digest.finalize()) != *hash { return Err(error("message object hash mismatch")); }
            return Ok(());
        }
    }
    stream_stored(value, |hash| load_object(db, hash), out)
}

/// The plugin decoder discovers the binary dependencies in the text itself.
/// Check the byte shape before decoding and the complete descriptor afterwards.
pub(super) fn stream_plugin_text(db: &Connection, value: &UnitValue, out: &mut impl Write) -> StoreResult<()> {
    if matches!(value, UnitValue::Object { descriptor, .. } if is_parts(descriptor)) {
        stream_text(value, Some(false), None, |hash| load_object(db, hash), out)
    } else {
        stream_stored_db(db, value, out)
    }
}

/// Only a local edit may compare representations. Stamp and replay checks
/// always compare the original wire identities.
pub(super) fn same_content(db: &Connection, a: &UnitValue, b: &UnitValue) -> StoreResult<bool> {
    if a == b { return Ok(true); }
    let parts = |v: &UnitValue| matches!(v, UnitValue::Object { descriptor, .. } if is_parts(descriptor));
    let (split, whole) = match (parts(a), parts(b)) {
        (true, false) => (a, b),
        (false, true) => (b, a),
        _ => return Ok(false),
    };
    if matches!(whole, UnitValue::Deleted) { return Ok(false); }
    let UnitValue::Object { descriptor, .. } = split else { unreachable!() };
    let list = PartList::decode(&load_object(db, &descriptor.object_hash)?, true)?;
    if let Some(hash) = list.content_hash {
        return Ok(matches!(whole, UnitValue::Object { descriptor, .. } if descriptor.object_hash == hash));
    }
    // A map's UTF-8 key order can differ from the order of an older whole value.
    let mut text = Vec::new();
    stream_stored_db(db, whole, &mut text)?;
    if text.len() as u64 != list.byte_length.0 { return Ok(false); }
    let old = risunest_sync_wire::payload_value::parse(&text)?;
    drop(text);
    let Some(map) = old.as_object().filter(|map| !map.is_empty()) else { return Ok(false) };
    Ok(map_list(map, |_, _| Ok(()))? == list)
}

pub(super) fn read_list(
    db: &Connection, descriptor: &RecordDescriptor, scriptstate: bool, extra: &[String],
) -> StoreResult<Option<PartList>> {
    if descriptor.scopes.is_empty() { return Ok(None); }
    decode_list(&load_object(db, &descriptor.object_hash)?, descriptor, scriptstate, extra)
}

pub(crate) fn stream(
    value: &UnitValue, scriptstate: bool, extra: &[String],
    load: impl FnMut(&str) -> StoreResult<Vec<u8>>, out: &mut impl Write,
) -> StoreResult<()> {
    stream_text(value, Some(scriptstate), Some(extra), load, out)
}

/// Stored units already passed admission, including a plugin's binary dependencies.
pub(crate) fn stream_stored(
    value: &UnitValue, load: impl FnMut(&str) -> StoreResult<Vec<u8>>, out: &mut impl Write,
) -> StoreResult<()> {
    stream_text(value, None, None, load, out)
}

fn stream_text(
    value: &UnitValue, scriptstate: Option<bool>, extra: Option<&[String]>,
    mut load: impl FnMut(&str) -> StoreResult<Vec<u8>>, out: &mut impl Write,
) -> StoreResult<()> {
    match value {
        UnitValue::Deleted => return Ok(()),
        UnitValue::Inline { bytes } => out.write_all(&URL_SAFE_NO_PAD.decode(bytes).map_err(error)?)?,
        UnitValue::Object { descriptor, .. } => {
            let body = load(&descriptor.object_hash)?;
            if risunest_sync_wire::hash(&body) != descriptor.object_hash {
                return Err(error("invalid-large-unit"));
            }
            if descriptor.scopes.is_empty() {
                out.write_all(&body)?;
            } else {
                let list = match extra {
                    Some(extra) => decode_list(&body, descriptor, scriptstate.unwrap_or(false), extra)?
                        .ok_or_else(|| error("invalid-large-unit"))?,
                    None if is_parts(descriptor) => PartList::decode(&body, scriptstate.unwrap_or(true))?,
                    None => return Err(error("invalid-large-unit")),
                };
                format::join(&list, scriptstate.unwrap_or(list.shape == Shape::Map), load, out)?;
            }
        }
    }
    Ok(())
}
