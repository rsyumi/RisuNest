//! Large Sync values as content-addressed parts named by one part list.
//! Joining the parts in order gives the JSON text of the value. A map is cut
//! between its entries in key order, so an edit re-encodes only the parts
//! around it. Any other value is cut by its bytes.
use crate::{
    canonical,
    descriptor::{build_reference_tree, inline_references, RecordDescriptor},
    hash,
    payload::Chunker,
    payload_value,
    stamp::DecimalU64,
    unit::MAX_INLINE_UNIT_BYTES,
    validate_hash, Result, WireError,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    io::{Read, Write},
    ops::Range,
};

pub const SCHEMA: &str = "risunest.value-parts/v1";
/// The descriptor scope of a value in parts.
pub const SCOPE: &str = "value-parts";
/// An object `scriptstate` above this many bytes is stored in parts.
pub const MAP_ROW_LIMIT: u64 = 65_536;
/// Any other value above this many bytes is stored in parts.
pub const BYTES_ROW_LIMIT: u64 = MAX_INLINE_UNIT_BYTES as u64;
pub const MAX_PART_BYTES: usize = SIZES.max;

/// A part closes from `min` bytes on, about `expected` bytes later on
/// average, and never above `max`.
#[derive(Clone, Copy, Debug)]
struct Sizes {
    min: usize,
    expected: usize,
    max: usize,
}
const SIZES: Sizes = Sizes {
    min: 32 * 1024,
    expected: 32 * 1024,
    max: 128 * 1024,
};
impl Sizes {
    /// Entries fill a map part up to one byte below the maximum, so that the
    /// closing brace always fits into the last part.
    fn map_limit(self) -> usize {
        self.max - 1
    }
    fn bytes(self) -> Chunker {
        Chunker::new(self.min, self.max, self.expected as u64 - 1)
    }
    fn entry_bytes(self) -> Chunker {
        Chunker::new(self.min, self.map_limit(), self.expected as u64 - 1)
    }
    /// Whether a map part that holds `held` bytes closes after an entry of
    /// `len` bytes with this key.
    fn closes_after(self, key: &str, held: usize, len: usize) -> bool {
        if held < self.min {
            return false;
        }
        let digest = Sha256::digest(key.as_bytes());
        let value = u64::from_be_bytes(<[u8; 8]>::try_from(&digest[..8]).unwrap());
        value % (self.expected as u64) < len as u64
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Shape {
    Map,
    Bytes,
}
impl Shape {
    /// The longest value of this shape that stays in its row.
    pub fn row_limit(self) -> u64 {
        match self {
            Self::Map => MAP_ROW_LIMIT,
            Self::Bytes => BYTES_ROW_LIMIT,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ListPart {
    pub hash: String,
    pub byte_length: DecimalU64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry_count: Option<DecimalU64>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PartList {
    pub schema: String,
    pub shape: Shape,
    pub byte_length: DecimalU64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry_count: Option<DecimalU64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_hash: Option<String>,
    pub parts: Vec<ListPart>,
}
impl PartList {
    /// The part list of a map from the runs of its local index.
    pub fn map(runs: &[Run]) -> Self {
        let mut parts = Vec::new();
        let (mut bytes, mut entries) = (0, 0);
        for run in runs {
            entries += run.entry_count;
            for (index, part) in run.parts.iter().enumerate() {
                bytes += part.byte_length;
                parts.push(ListPart {
                    hash: part.hash.clone(),
                    byte_length: DecimalU64(part.byte_length),
                    entry_count: Some(DecimalU64(if index == 0 { run.entry_count } else { 0 })),
                });
            }
        }
        Self {
            schema: SCHEMA.into(),
            shape: Shape::Map,
            byte_length: DecimalU64(bytes),
            entry_count: Some(DecimalU64(entries)),
            content_hash: None,
            parts,
        }
    }
    pub fn encode(&self) -> Result<Vec<u8>> {
        canonical::encode(self)
    }
    pub fn hash(&self) -> Result<String> {
        Ok(hash(&self.encode()?))
    }
    /// Reads a stored or received part list. `scriptstate` says whether the
    /// value is a conversation `scriptstate`, the only kind with the map shape.
    pub fn decode(bytes: &[u8], scriptstate: bool) -> Result<Self> {
        let list: Self = canonical::decode(bytes, bytes.len())?;
        if list.encode()? != bytes {
            return Err(WireError("invalid-value-parts"));
        }
        list.validate(scriptstate)?;
        Ok(list)
    }
    pub fn validate(&self, scriptstate: bool) -> Result<()> {
        self.validate_with(SIZES, scriptstate)
    }
    fn validate_with(&self, sizes: Sizes, scriptstate: bool) -> Result<()> {
        if self.schema != SCHEMA {
            return Err(WireError("unsupported-value-parts"));
        }
        if self.shape == Shape::Map && !scriptstate {
            return Err(WireError("value-parts-wrong-shape"));
        }
        if self.byte_length.0 <= self.shape.row_limit() {
            return Err(WireError("value-parts-below-limit"));
        }
        let invalid = Err(WireError("invalid-value-parts"));
        if self.parts.is_empty() {
            return invalid;
        }
        let (mut bytes, mut entries) = (0u64, 0u64);
        for (index, part) in self.parts.iter().enumerate() {
            validate_hash(&part.hash)?;
            let len = part.byte_length.0;
            if len > sizes.max as u64 {
                return Err(WireError("value-parts-part-too-large"));
            }
            if len == 0 {
                return invalid;
            }
            bytes = bytes.checked_add(len).ok_or(WireError("payload-too-large"))?;
            match (self.shape, part.entry_count) {
                (Shape::Map, Some(count)) => entries = entries.saturating_add(count.0),
                (Shape::Bytes, None) => {
                    if index + 1 < self.parts.len() && len < sizes.min as u64 {
                        return Err(WireError("value-parts-invalid-cut"));
                    }
                }
                _ => return invalid,
            }
        }
        if bytes != self.byte_length.0 {
            return Err(WireError("value-parts-length-mismatch"));
        }
        match self.shape {
            Shape::Bytes => match (&self.content_hash, self.entry_count) {
                (Some(content), None) => validate_hash(content),
                _ => invalid,
            },
            Shape::Map => {
                if self.content_hash.is_some() {
                    return invalid;
                }
                if self.entry_count != Some(DecimalU64(entries))
                    || self.parts[0].entry_count == Some(DecimalU64(0))
                {
                    return Err(WireError("value-parts-count-mismatch"));
                }
                // A run of several parts is one entry above the part limit.
                // Only the last run carries the closing brace.
                let runs = self.runs();
                for (index, run) in runs.iter().enumerate() {
                    let parts = &self.parts[run.clone()];
                    let held = parts.iter().map(|p| p.byte_length.0).sum::<u64>()
                        - u64::from(index + 1 == runs.len());
                    let huge = held > sizes.map_limit() as u64;
                    if huge != (parts.len() > 1) || (huge && parts[0].entry_count != Some(DecimalU64(1))) {
                        return Err(WireError("value-parts-invalid-cut"));
                    }
                }
                Ok(())
            }
        }
    }
    /// The ranges of parts that a reader parses as one unit: from a part that
    /// starts an entry up to the next one. Every part of the byte shape is
    /// its own run.
    pub fn runs(&self) -> Vec<Range<usize>> {
        let mut runs = Vec::new();
        let mut start = 0;
        for index in 1..=self.parts.len() {
            if index == self.parts.len() || self.parts[index].entry_count != Some(DecimalU64(0)) {
                runs.push(start..index);
                start = index;
            }
        }
        runs
    }
    /// The descriptor of the value and the reference pages it needs. `extra`
    /// names other objects the value depends on, such as the binary parts of
    /// a `plugin-local` value.
    pub fn descriptor(&self, extra: &[String]) -> Result<(RecordDescriptor, Pages)> {
        let mut descriptor = RecordDescriptor::content(self.hash()?);
        descriptor.scopes = vec![SCOPE.into()];
        let mut hashes: Vec<String> =
            self.parts.iter().map(|p| p.hash.clone()).chain(extra.iter().cloned()).collect();
        hashes.sort();
        hashes.dedup();
        let pages = if inline_references(&hashes)? {
            descriptor.dependencies = hashes;
            Vec::new()
        } else {
            let (root, pages) = build_reference_tree(&hashes, false)?;
            descriptor.dependency_root = root;
            pages
        };
        descriptor.validate()?;
        Ok((descriptor, pages))
    }
    /// Rejects a descriptor that is not the one this list and `extra` give.
    pub fn check_descriptor(&self, descriptor: &RecordDescriptor, extra: &[String]) -> Result<()> {
        let (expected, _) = self.descriptor(extra)?;
        if expected.object_hash != descriptor.object_hash
            || expected.scopes != descriptor.scopes
            || descriptor.relation_root.is_some()
            || !descriptor.relations.is_empty()
        {
            return Err(WireError("invalid-value-parts-descriptor"));
        }
        if expected != *descriptor {
            return Err(WireError("value-parts-dependency-mismatch"));
        }
        Ok(())
    }
}

/// One row of the local part index of a map: a part that starts an entry and
/// the parts that continue its last entry.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Run {
    pub first_key: String,
    pub entry_count: u64,
    pub parts: Vec<RunPart>,
}
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RunPart {
    pub hash: String,
    pub byte_length: u64,
}
impl Run {
    pub fn byte_length(&self) -> u64 {
        self.parts.iter().map(|p| p.byte_length).sum()
    }
}

/// Receives one entry of a map in key order: the key, the length of its
/// encoded value and the value. Returns whether the source should go on.
pub type Visit<'a, E> = dyn FnMut(&str, u64, &mut dyn Read) -> std::result::Result<bool, E> + 'a;
type Save<'a, E> = dyn FnMut(&str, &[u8]) -> std::result::Result<(), E> + 'a;
type Source<'a, E> = dyn FnMut(&str, &mut Visit<'_, E>) -> std::result::Result<(), E> + 'a;
/// Reference pages as hash and body.
pub type Pages = Vec<(String, Vec<u8>)>;

/// The bytes an entry takes in a part: separator, key, colon and value.
pub fn entry_len(key: &str, value_len: u64) -> u64 {
    serde_json::to_vec(key).map_or(0, |key| key.len() as u64) + value_len + 2
}

struct MapEncoder<'s, E> {
    sizes: Sizes,
    save: &'s mut Save<'s, E>,
    /// The next entry opens the map.
    first: bool,
    floor: String,
    previous: Option<String>,
    part: Vec<u8>,
    run: Option<Run>,
    /// The open part takes no further entry.
    closed: bool,
    runs: Vec<Run>,
    encoded: u64,
}
impl<'s, E: From<WireError>> MapEncoder<'s, E> {
    fn new(sizes: Sizes, first: bool, floor: &str, save: &'s mut Save<'s, E>) -> Self {
        Self {
            sizes,
            save,
            first,
            floor: floor.into(),
            previous: None,
            part: Vec::new(),
            run: None,
            closed: false,
            runs: Vec::new(),
            encoded: 0,
        }
    }
    /// Whether an entry of `len` bytes starts a new part.
    fn starts_part(&self, len: u64) -> bool {
        self.run.is_none() || self.closed || self.part.len() as u64 + len > self.sizes.map_limit() as u64
    }
    fn push(&mut self, key: &str, value_len: u64, value: &mut dyn Read) -> std::result::Result<(), E> {
        if key < self.floor.as_str() || self.previous.as_deref().is_some_and(|p| key <= p) {
            return Err(WireError("value-parts-unordered-entries").into());
        }
        let key_json = serde_json::to_vec(key).map_err(|_| WireError("invalid-payload-json"))?;
        let len = key_json.len() as u64 + value_len + 2;
        if self.starts_part(len) {
            self.end_run()?;
        }
        let separator = if std::mem::take(&mut self.first) { b'{' } else { b',' };
        let read_failed = |_| WireError("value-parts-read-failed");
        if len > self.sizes.map_limit() as u64 {
            // An entry above the part limit is cut by its bytes and ends its
            // last part.
            self.run = Some(Run { first_key: key.into(), entry_count: 1, parts: Vec::new() });
            let mut cuts = self.sizes.entry_bytes();
            let mut cut = false;
            self.cut_into(&mut cuts, &mut cut, &[separator])?;
            self.cut_into(&mut cuts, &mut cut, &key_json)?;
            self.cut_into(&mut cuts, &mut cut, b":")?;
            let mut buffer = vec![0; 64 * 1024];
            let mut left = value_len;
            while left > 0 {
                let want = left.min(buffer.len() as u64) as usize;
                let n = value.read(&mut buffer[..want]).map_err(read_failed)?;
                if n == 0 {
                    return Err(WireError("value-parts-read-failed").into());
                }
                self.cut_into(&mut cuts, &mut cut, &buffer[..n])?;
                left -= n as u64;
            }
            self.closed = true;
        } else {
            let run = self.run.get_or_insert_with(|| Run {
                first_key: key.into(),
                entry_count: 0,
                parts: Vec::new(),
            });
            run.entry_count += 1;
            self.part.push(separator);
            self.part.extend_from_slice(&key_json);
            self.part.push(b':');
            let start = self.part.len();
            self.part.resize(start + value_len as usize, 0);
            value.read_exact(&mut self.part[start..]).map_err(read_failed)?;
            self.closed = self.sizes.closes_after(key, self.part.len(), len as usize);
        }
        if value.read(&mut [0]).map_err(read_failed)? != 0 {
            return Err(WireError("value-parts-read-failed").into());
        }
        self.encoded += len;
        self.previous = Some(key.into());
        Ok(())
    }
    fn cut_into(&mut self, cuts: &mut Chunker, cut: &mut bool, bytes: &[u8]) -> std::result::Result<(), E> {
        for &byte in bytes {
            // A finished piece waits for the next byte, so that the closing
            // brace can still join the last one.
            if std::mem::take(cut) {
                self.save_part()?;
            }
            self.part.push(byte);
            *cut = cuts.push(byte);
        }
        Ok(())
    }
    fn save_part(&mut self) -> std::result::Result<(), E> {
        let digest = hash(&self.part);
        (self.save)(&digest, &self.part)?;
        if let Some(run) = &mut self.run {
            run.parts.push(RunPart { hash: digest, byte_length: self.part.len() as u64 });
        }
        self.part.clear();
        Ok(())
    }
    fn end_run(&mut self) -> std::result::Result<(), E> {
        if self.run.is_some() {
            self.save_part()?;
            self.runs.extend(self.run.take());
        }
        self.closed = false;
        Ok(())
    }
    /// Ends the map: the closing brace joins the last part.
    fn finish(mut self) -> std::result::Result<(Vec<Run>, u64), E> {
        if self.run.is_none() {
            return Err(WireError("value-parts-empty-map").into());
        }
        self.part.push(b'}');
        self.encoded += 1;
        self.end_run()?;
        Ok((self.runs, self.encoded))
    }
    /// Ends before an entry that starts an unchanged old run.
    fn stop(mut self) -> std::result::Result<(Vec<Run>, u64), E> {
        self.end_run()?;
        Ok((self.runs, self.encoded))
    }
}

/// Encodes a whole map. `entries` visits every entry in the UTF-8 byte order
/// of the keys, `save` receives every part.
pub fn build_map<E: From<WireError>>(
    entries: impl FnOnce(&mut Visit<'_, E>) -> std::result::Result<(), E>,
    mut save: impl FnMut(&str, &[u8]) -> std::result::Result<(), E>,
) -> std::result::Result<Vec<Run>, E> {
    build_map_with(SIZES, entries, &mut save)
}
fn build_map_with<'s, E: From<WireError>>(
    sizes: Sizes,
    entries: impl FnOnce(&mut Visit<'_, E>) -> std::result::Result<(), E>,
    save: &'s mut Save<'s, E>,
) -> std::result::Result<Vec<Run>, E> {
    let mut encoder = MapEncoder::new(sizes, true, "", save);
    entries(&mut |key, len, value| {
        encoder.push(key, len, value)?;
        Ok(true)
    })?;
    Ok(encoder.finish()?.0)
}

/// The new local index of a map after an edit, and the old runs it replaced.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MapUpdate {
    pub runs: Vec<Run>,
    pub replaced: Vec<Splice>,
    pub entries_read: u64,
    pub bytes_encoded: u64,
}
/// Old runs `old` became new runs `new`, both as ranges of their index.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Splice {
    pub old: Range<usize>,
    pub new: Range<usize>,
}

/// Re-encodes a map after the entries with the `changed` keys were set or
/// deleted. `old` is the index before the edit. `entries_from` visits the
/// entries after the edit in key order, from the first key that is not below
/// the given one. Encoding starts one run before each change and ends where a
/// new cut meets an old one.
pub fn reencode_map<E: From<WireError>>(
    old: &[Run],
    changed: &[&str],
    mut entries_from: impl FnMut(&str, &mut Visit<'_, E>) -> std::result::Result<(), E>,
    mut save: impl FnMut(&str, &[u8]) -> std::result::Result<(), E>,
) -> std::result::Result<MapUpdate, E> {
    reencode_map_with(SIZES, old, changed, &mut entries_from, &mut save)
}
fn reencode_map_with<E: From<WireError>>(
    sizes: Sizes,
    old: &[Run],
    changed: &[&str],
    entries_from: &mut Source<'_, E>,
    save: &mut Save<'_, E>,
) -> std::result::Result<MapUpdate, E> {
    let mut changed = changed.to_vec();
    changed.sort_unstable();
    changed.dedup();
    let count = old.len();
    let start_of = |key: &str| {
        let run = old.partition_point(|r| r.first_key.as_str() <= key).saturating_sub(1);
        // A size cut depends on the next entry, so encoding starts one run
        // earlier, except after an entry that always ends its part.
        if run > 0 && old[run - 1].parts.len() == 1 {
            run - 1
        } else {
            run
        }
    };
    let mut update = MapUpdate { runs: Vec::new(), replaced: Vec::new(), entries_read: 0, bytes_encoded: 0 };
    let (mut kept, mut next) = (0, 0);
    while next < changed.len() {
        let mut start = start_of(changed[next]);
        let (runs, stop, pending) = loop {
            let floor = if start == 0 { "" } else { old[start].first_key.as_str() };
            let mut encoder = MapEncoder::new(sizes, start == 0, floor, &mut *save);
            let (mut pending, mut border, mut stop) = (next, start, None);
            entries_from(floor, &mut |key, value_len, value| {
                update.entries_read += 1;
                while pending < changed.len() && changed[pending] < key {
                    pending += 1;
                }
                if !encoder.first && encoder.starts_part(entry_len(key, value_len)) {
                    while border < count && old[border].first_key.as_str() < key {
                        border += 1;
                    }
                    if border > start && border < count && old[border].first_key == key {
                        let resume = changed.get(pending).map_or(count, |key| start_of(key));
                        if resume > border {
                            stop = Some(border);
                            return Ok(false);
                        }
                    }
                }
                encoder.push(key, value_len, value)?;
                Ok(true)
            })?;
            if stop.is_none() && encoder.run.is_none() && start > 0 {
                // The map now ends with the entry that ended the previous
                // run, whose last part takes the closing brace.
                start -= 1;
                continue;
            }
            let (runs, encoded) = if stop.is_some() { encoder.stop()? } else { encoder.finish()? };
            update.bytes_encoded += encoded;
            break (runs, stop, pending);
        };
        update.runs.extend_from_slice(&old[kept..start]);
        let new_start = update.runs.len();
        update.runs.extend(runs);
        kept = stop.unwrap_or(count);
        update.replaced.push(Splice { old: start..kept, new: new_start..update.runs.len() });
        next = if stop.is_some() { pending } else { changed.len() };
    }
    update.runs.extend_from_slice(&old[kept..]);
    Ok(update)
}

/// Cuts a value of the byte shape into parts while it is encoded.
pub struct BytesParts {
    cuts: Chunker,
    cut: bool,
    part: Vec<u8>,
    whole: Sha256,
    total: u64,
    parts: Vec<ListPart>,
}
impl Default for BytesParts {
    fn default() -> Self {
        Self::with(SIZES)
    }
}
impl BytesParts {
    fn with(sizes: Sizes) -> Self {
        Self {
            cuts: sizes.bytes(),
            cut: false,
            part: Vec::new(),
            whole: Sha256::new(),
            total: 0,
            parts: Vec::new(),
        }
    }
    pub fn write<E: From<WireError>>(
        &mut self,
        bytes: &[u8],
        save: &mut impl FnMut(&str, &[u8]) -> std::result::Result<(), E>,
    ) -> std::result::Result<(), E> {
        self.whole.update(bytes);
        self.total = self.total.checked_add(bytes.len() as u64).ok_or(WireError("payload-too-large"))?;
        for &byte in bytes {
            if std::mem::take(&mut self.cut) {
                self.save_part(save)?;
            }
            self.part.push(byte);
            self.cut = self.cuts.push(byte);
        }
        Ok(())
    }
    pub fn finish<E: From<WireError>>(
        mut self,
        save: &mut impl FnMut(&str, &[u8]) -> std::result::Result<(), E>,
    ) -> std::result::Result<PartList, E> {
        if !self.part.is_empty() {
            self.save_part(save)?;
        }
        Ok(PartList {
            schema: SCHEMA.into(),
            shape: Shape::Bytes,
            byte_length: DecimalU64(self.total),
            entry_count: None,
            content_hash: Some(hex::encode(self.whole.finalize())),
            parts: self.parts,
        })
    }
    fn save_part<E>(
        &mut self,
        save: &mut impl FnMut(&str, &[u8]) -> std::result::Result<(), E>,
    ) -> std::result::Result<(), E> {
        let digest = hash(&self.part);
        save(&digest, &self.part)?;
        self.parts.push(ListPart {
            hash: digest,
            byte_length: DecimalU64(self.part.len() as u64),
            entry_count: None,
        });
        self.part.clear();
        Ok(())
    }
}

/// One entry of a run, as ranges of the run's text.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RunEntry {
    pub key: String,
    pub entry: Range<usize>,
    pub value: Range<usize>,
}
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CheckedRun {
    pub entries: Vec<RunEntry>,
    /// Set when the run did not close after its own last entry. The cut after
    /// it is then valid only when the next entry is longer than this.
    pub room: Option<u64>,
}

/// Checks the joined text of one run of a map, as `PartList::runs` gives it,
/// against the cut rules, and returns its entries. `first` and `last` say
/// whether the run opens and closes the map.
pub fn check_run(text: &[u8], parts: &[ListPart], first: bool, last: bool) -> Result<CheckedRun> {
    check_run_with(SIZES, text, parts, first, last)
}
fn check_run_with(sizes: Sizes, text: &[u8], parts: &[ListPart], first: bool, last: bool) -> Result<CheckedRun> {
    let lengths: Vec<u64> = parts.iter().map(|p| p.byte_length.0).collect();
    if parts.is_empty() || lengths.iter().sum::<u64>() != text.len() as u64 {
        return Err(WireError("value-parts-length-mismatch"));
    }
    let end = match (last, text.last()) {
        (false, _) => text.len(),
        (true, Some(b'}')) => text.len() - 1,
        (true, _) => return Err(JSON),
    };
    let mut entries: Vec<RunEntry> = Vec::new();
    let mut pos = 0;
    while pos < end {
        let start = pos;
        let separator = if first && entries.is_empty() { b'{' } else { b',' };
        if text[pos] != separator || text.get(pos + 1) != Some(&b'"') {
            return Err(JSON);
        }
        let key_end = string_end(text, pos + 1, end).ok_or(JSON)?;
        let key: String = serde_json::from_slice(&text[pos + 1..key_end]).map_err(|_| JSON)?;
        if serde_json::to_vec(&key).ok().as_deref() != Some(&text[pos + 1..key_end]) || text.get(key_end) != Some(&b':') {
            return Err(JSON);
        }
        if entries.last().is_some_and(|e| e.key.as_bytes() >= key.as_bytes()) {
            return Err(WireError("value-parts-unordered-entries"));
        }
        let value_end = value_end(text, key_end + 1, end).ok_or(JSON)?;
        if !payload_value::is_canonical(&text[key_end + 1..value_end]) {
            return Err(JSON);
        }
        entries.push(RunEntry { key, entry: start..value_end, value: key_end + 1..value_end });
        pos = value_end;
    }
    if entries.is_empty() {
        return Err(JSON);
    }
    if parts[0].entry_count != Some(DecimalU64(entries.len() as u64))
        || parts[1..].iter().any(|p| p.entry_count != Some(DecimalU64(0)))
    {
        return Err(WireError("value-parts-count-mismatch"));
    }
    let invalid = Err(WireError("value-parts-invalid-cut"));
    let limit = sizes.map_limit();
    if entries.iter().any(|e| e.entry.len() > limit) {
        let [entry] = entries.as_slice() else {
            return invalid;
        };
        let mut cuts = sizes.entry_bytes();
        let (mut expected, mut current) = (Vec::new(), 0);
        for (index, &byte) in text[entry.entry.clone()].iter().enumerate() {
            current += 1;
            if cuts.push(byte) && index + 1 < entry.entry.len() {
                expected.push(current);
                current = 0;
            }
        }
        expected.push(current + u64::from(last));
        if expected != lengths {
            return invalid;
        }
        return Ok(CheckedRun { entries, room: None });
    }
    if parts.len() != 1 {
        return invalid;
    }
    let (mut held, mut closed) = (0, false);
    for entry in &entries {
        if closed {
            return invalid;
        }
        held += entry.entry.len();
        closed = sizes.closes_after(&entry.key, held, entry.entry.len());
    }
    if held > limit {
        return invalid;
    }
    let room = (!last && !closed).then(|| (limit - held) as u64);
    Ok(CheckedRun { entries, room })
}
const JSON: WireError = WireError("invalid-value-parts-json");
/// The end of the JSON string that starts at `pos`.
fn string_end(text: &[u8], mut pos: usize, end: usize) -> Option<usize> {
    pos += 1;
    while pos < end {
        match text[pos] {
            b'\\' => pos += 2,
            b'"' => return Some(pos + 1),
            _ => pos += 1,
        }
    }
    None
}
/// The end of the JSON value that starts at `pos`. The value is validated
/// separately.
fn value_end(text: &[u8], mut pos: usize, end: usize) -> Option<usize> {
    let mut depth = 0usize;
    while pos < end {
        match text[pos] {
            b'"' => {
                pos = string_end(text, pos, end)?;
                if depth == 0 {
                    return Some(pos);
                }
                continue;
            }
            b'{' | b'[' => depth += 1,
            b'}' | b']' if depth == 0 => return Some(pos),
            b'}' | b']' => {
                depth -= 1;
                if depth == 0 {
                    return Some(pos + 1);
                }
            }
            b',' if depth == 0 => return Some(pos),
            _ => {}
        }
        pos += 1;
    }
    (depth == 0).then_some(pos)
}

/// Writes the JSON text of a value in parts and checks every rule of the
/// form on the way. Nothing written may be used when this fails.
pub fn join<E: From<WireError>>(
    list: &PartList,
    scriptstate: bool,
    load: impl FnMut(&str) -> std::result::Result<Vec<u8>, E>,
    out: &mut impl Write,
) -> std::result::Result<(), E> {
    join_with(SIZES, list, scriptstate, load, out)
}
fn join_with<E: From<WireError>>(
    sizes: Sizes,
    list: &PartList,
    scriptstate: bool,
    mut load: impl FnMut(&str) -> std::result::Result<Vec<u8>, E>,
    out: &mut impl Write,
) -> std::result::Result<(), E> {
    list.validate_with(sizes, scriptstate)?;
    let mut part_bytes = |part: &ListPart| -> std::result::Result<Vec<u8>, E> {
        let bytes = load(&part.hash)?;
        if hash(&bytes) != part.hash {
            return Err(WireError("hash-mismatch").into());
        }
        if bytes.len() as u64 != part.byte_length.0 {
            return Err(WireError("value-parts-length-mismatch").into());
        }
        Ok(bytes)
    };
    let write_failed = |_| WireError("value-parts-write-failed");
    match list.shape {
        Shape::Bytes => {
            let mut cuts = sizes.bytes();
            let mut whole = Sha256::new();
            for (index, part) in list.parts.iter().enumerate() {
                let bytes = part_bytes(part)?;
                // An object `scriptstate` has the map shape.
                if index == 0 && scriptstate && bytes.first() == Some(&b'{') {
                    return Err(WireError("value-parts-wrong-shape").into());
                }
                let last = index + 1 == list.parts.len();
                for (offset, &byte) in bytes.iter().enumerate() {
                    let cut = cuts.push(byte);
                    let at_end = offset + 1 == bytes.len();
                    if cut != at_end && !(last && at_end) {
                        return Err(WireError("value-parts-invalid-cut").into());
                    }
                }
                whole.update(&bytes);
                out.write_all(&bytes).map_err(write_failed)?;
            }
            if list.content_hash.as_deref() != Some(hex::encode(whole.finalize()).as_str()) {
                return Err(WireError("value-parts-content-mismatch").into());
            }
        }
        Shape::Map => {
            let runs = list.runs();
            let mut previous: Option<(String, Option<u64>)> = None;
            for (index, run) in runs.iter().enumerate() {
                let parts = &list.parts[run.clone()];
                let mut text = Vec::new();
                for part in parts {
                    text.extend(part_bytes(part)?);
                }
                let checked = check_run_with(sizes, &text, parts, index == 0, index + 1 == runs.len())?;
                let first = &checked.entries[0];
                if let Some((key, room)) = &previous {
                    if key.as_bytes() >= first.key.as_bytes() {
                        return Err(WireError("value-parts-unordered-entries").into());
                    }
                    if room.is_some_and(|room| first.entry.len() as u64 <= room) {
                        return Err(WireError("value-parts-invalid-cut").into());
                    }
                }
                let last = &checked.entries[checked.entries.len() - 1];
                previous = Some((last.key.clone(), checked.room));
                out.write_all(&text).map_err(write_failed)?;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        collections::{BTreeMap, HashSet},
        ops::Bound,
    };

    type Map = BTreeMap<String, Vec<u8>>;
    struct Random(u64);
    impl Random {
        fn below(&mut self, n: u64) -> u64 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            self.0 % n
        }
        fn text(&mut self, len: usize) -> Vec<u8> {
            let text: String = (0..len).map(|_| char::from(b'a' + self.below(26) as u8)).collect();
            payload_value::encode(&serde_json::Value::String(text)).unwrap()
        }
        fn hangul(&mut self, len: usize) -> Vec<u8> {
            let text: String = (0..len).map(|_| char::from_u32(0xac00 + self.below(11_172) as u32).unwrap()).collect();
            payload_value::encode(&serde_json::Value::String(text)).unwrap()
        }
    }
    fn build(sizes: Sizes, map: &Map, save: &mut Save<'_, WireError>) -> Vec<Run> {
        build_map_with(
            sizes,
            |visit| {
                for (key, value) in map {
                    visit(key, value.len() as u64, &mut value.as_slice())?;
                }
                Ok(())
            },
            save,
        )
        .unwrap()
    }
    fn reencode(sizes: Sizes, old: &[Run], changed: &[&str], map: &Map, save: &mut Save<'_, WireError>) -> MapUpdate {
        let mut entries_from = |from: &str, visit: &mut Visit<'_, WireError>| {
            for (key, value) in map.range::<str, _>((Bound::Included(from), Bound::Unbounded)) {
                if !visit(key, value.len() as u64, &mut value.as_slice())? {
                    break;
                }
            }
            Ok(())
        };
        reencode_map_with(sizes, old, changed, &mut entries_from, save).unwrap()
    }

    #[test]
    fn random_edits_give_the_parts_of_a_full_build_at_small_sizes() {
        const SMALL: Sizes = Sizes { min: 256, expected: 256, max: 1024 };
        const PIECES: [&str; 8] = ["", "a", "9", "10", "가", "é", "\u{e000}", "😀"];
        for seed in 1..=6u64 {
            let mut random = Random(seed.wrapping_mul(0x9e37_79b9_7f4a_7c15));
            let value = |random: &mut Random| {
                let len = if random.below(20) == 0 { 1024 + random.below(3000) } else { random.below(400) };
                random.text(len as usize)
            };
            let key = |random: &mut Random| {
                let prefix: String = (0..random.below(3)).map(|_| PIECES[random.below(8) as usize]).collect();
                format!("{prefix}{}", random.below(5000))
            };
            let mut map = Map::new();
            while map.len() < 300 {
                map.insert(key(&mut random), value(&mut random));
            }
            let store = std::cell::RefCell::new(Map::new());
            let mut save = |hash: &str, bytes: &[u8]| -> std::result::Result<(), WireError> {
                store.borrow_mut().insert(hash.into(), bytes.into());
                Ok(())
            };
            let mut runs = build(SMALL, &map, &mut save);
            for round in 0..40 {
                let mut changed = Vec::new();
                for _ in 0..1 + random.below(6) {
                    let existing = map.keys().nth(random.below(map.len() as u64) as usize).unwrap().clone();
                    let first = map.keys().next().unwrap().clone();
                    let key = match random.below(7) {
                        0 | 1 => existing,
                        2 | 3 => key(&mut random),
                        // A first entry above the part limit is a run of its own.
                        4 => {
                            map.insert(first.clone(), random.text(2000));
                            changed.push(first);
                            continue;
                        }
                        kind => {
                            let deleted = if kind == 5 { first } else { existing };
                            map.remove(&deleted);
                            changed.push(deleted);
                            continue;
                        }
                    };
                    map.insert(key.clone(), value(&mut random));
                    changed.push(key);
                }
                let changed: Vec<&str> = changed.iter().map(String::as_str).collect();
                let update = reencode(SMALL, &runs, &changed, &map, &mut save);
                assert_eq!(update.runs, build(SMALL, &map, &mut save), "seed {seed} round {round}");
                let mut spliced = Vec::new();
                let mut kept = 0;
                for splice in &update.replaced {
                    spliced.extend_from_slice(&runs[kept..splice.old.start]);
                    assert_eq!(spliced.len(), splice.new.start);
                    spliced.extend_from_slice(&update.runs[splice.new.clone()]);
                    kept = splice.old.end;
                }
                spliced.extend_from_slice(&runs[kept..]);
                assert_eq!(spliced, update.runs, "seed {seed} round {round}");
                runs = update.runs;
            }
            let list = PartList::map(&runs);
            assert!(list.byte_length.0 > MAP_ROW_LIMIT);
            let mut text = Vec::new();
            join_with(SMALL, &list, true, |hash| Ok::<_, WireError>(store.borrow()[hash].clone()), &mut text).unwrap();
            let entries: Vec<String> = map.iter().map(|(k, v)| format!("{}:{}", serde_json::to_string(k).unwrap(), String::from_utf8_lossy(v))).collect();
            assert_eq!(String::from_utf8(text).unwrap(), format!("{{{}}}", entries.join(",")));
            let bytes = random.text(300_000);
            let mut parts = BytesParts::with(SMALL);
            let mut rest = bytes.as_slice();
            while !rest.is_empty() {
                let (chunk, tail) = rest.split_at((1 + random.below(5000) as usize).min(rest.len()));
                parts.write(chunk, &mut save).unwrap();
                rest = tail;
            }
            let list = parts.finish(&mut save).unwrap();
            let mut text = Vec::new();
            join_with(SMALL, &list, false, |hash| Ok::<_, WireError>(store.borrow()[hash].clone()), &mut text).unwrap();
            assert!(text == bytes);
        }
    }

    /// What one changed value writes at three size settings: new parts, the
    /// part list, the descriptor and new reference pages, as the mean of
    /// random edits.
    #[test]
    #[ignore = "measurement, run with --release --ignored --nocapture"]
    fn part_size_comparison() {
        const KIB: usize = 1024;
        const MIB: usize = 1024 * KIB;
        let settings = [
            ("16/16/64", Sizes { min: 16 * KIB, expected: 16 * KIB, max: 64 * KIB }),
            ("32/32/128", SIZES),
            ("64/64/256", Sizes { min: 64 * KIB, expected: 64 * KIB, max: 256 * KIB }),
        ];
        println!("value | size | setting | parts | list KiB | written KiB mean | max | re-encoded KiB mean | parts rewritten | tree pages rewritten | entries read");
        let cases: [(&str, usize, usize); 5] = [
            ("map, 39,000 small keys", MIB, 39_000),
            ("map, about 10 KiB per key", MIB, MIB / 10_250),
            ("map, about 10 KiB per key", 12 * MIB, 12 * MIB / 10_250),
            ("map, about 10 KiB per key", 33 * MIB, 33 * MIB / 10_250),
            ("map, about 10 KiB per key", 58 * MIB, 58 * MIB / 10_250),
        ];
        for (label, size, count) in cases {
            let value_len = size / count - 12;
            for (name, sizes) in settings {
                let mut random = Random(0x2545_f491_4f6c_dd1d);
                let mut map = Map::new();
                for index in 0..count {
                    map.insert(format!("v{index:06}"), random.text(value_len - 2));
                }
                let mut known = HashSet::new();
                let saved = std::cell::RefCell::new(Vec::new());
                let mut save = |hash: &str, bytes: &[u8]| -> std::result::Result<(), WireError> {
                    saved.borrow_mut().push((hash.to_owned(), bytes.len()));
                    Ok(())
                };
                let mut runs = build(sizes, &map, &mut save);
                let parts = runs.iter().map(|r| r.parts.len()).sum::<usize>();
                let (_, pages) = PartList::map(&runs).descriptor(&[]).unwrap();
                known.extend(saved.borrow_mut().drain(..).map(|(hash, _)| hash).chain(pages.into_iter().map(|(hash, _)| hash)));
                let edits = if size > 20 * MIB { 50 } else { 100 };
                let (mut written, mut most, mut encoded, mut rewritten, mut pages_new, mut read, mut list_len) = (0, 0, 0, 0, 0, 0, 0);
                for _ in 0..edits {
                    let key = format!("v{:06}", random.below(count as u64));
                    let len = (value_len as u64 * 8 / 10 + random.below(value_len as u64 * 4 / 10)) as usize;
                    map.insert(key.clone(), random.text(len.max(2) - 2));
                    let update = reencode(sizes, &runs, &[&key], &map, &mut save);
                    let list = PartList::map(&update.runs);
                    let (descriptor, pages) = list.descriptor(&[]).unwrap();
                    list_len = list.encode().unwrap().len();
                    let mut bytes = list_len + descriptor.bytes().unwrap().len();
                    for (hash, len) in saved.borrow_mut().drain(..) {
                        if known.insert(hash) {
                            bytes += len;
                            rewritten += 1;
                        }
                    }
                    for (hash, body) in pages {
                        if known.insert(hash) {
                            bytes += body.len();
                            pages_new += 1;
                        }
                    }
                    written += bytes;
                    most = most.max(bytes);
                    encoded += update.bytes_encoded as usize;
                    read += update.entries_read as usize;
                    runs = update.runs;
                }
                println!(
                    "{label} | {} MiB | {name} | {parts} | {:.1} | {} | {} | {} | {:.1} | {:.1} | {:.0}",
                    size / MIB,
                    list_len as f64 / KIB as f64,
                    written / edits / KIB,
                    most / KIB,
                    encoded / edits / KIB,
                    rewritten as f64 / edits as f64,
                    pages_new as f64 / edits as f64,
                    read as f64 / edits as f64
                );
            }
        }
        for (kind, hangul) in [("a-z", false), ("Hangul", true)] {
            for size in [2 * MIB, 12 * MIB, 38 * MIB] {
                for (name, sizes) in settings {
                    let mut random = Random(0x2545_f491_4f6c_dd1d);
                    let mut text = if hangul { random.hangul(size / 3) } else { random.text(size - 2) };
                    let mut known = HashSet::new();
                    let cut = |text: &[u8], known: &mut HashSet<String>| {
                        let mut saved = Vec::new();
                        let mut save = |hash: &str, bytes: &[u8]| -> std::result::Result<(), WireError> {
                            saved.push((hash.to_owned(), bytes.len()));
                            Ok(())
                        };
                        let mut parts = BytesParts::with(sizes);
                        parts.write(text, &mut save).unwrap();
                        let list = parts.finish(&mut save).unwrap();
                        let (descriptor, pages) = list.descriptor(&[]).unwrap();
                        let list_len = list.encode().unwrap().len();
                        let mut bytes = list_len + descriptor.bytes().unwrap().len();
                        let (mut new, mut pages_new) = (0, 0);
                        for (hash, len) in saved {
                            if known.insert(hash) {
                                bytes += len;
                                new += 1;
                            }
                        }
                        for (hash, body) in pages {
                            if known.insert(hash) {
                                bytes += body.len();
                                pages_new += 1;
                            }
                        }
                        (list.parts.len(), list_len, bytes, new, pages_new)
                    };
                    let (parts, list_len, _, _, _) = cut(&text, &mut known);
                    let edits = 30;
                    let (mut written, mut most, mut rewritten, mut pages_rewritten) = (0, 0, 0, 0);
                    for _ in 0..edits {
                        if hangul {
                            let at = 1 + 3 * random.below(text.len() as u64 / 3 - 10) as usize;
                            let edit = random.hangul(5);
                            text[at..at + 15].copy_from_slice(&edit[1..16]);
                        } else {
                            let at = 1 + random.below(text.len() as u64 - 40) as usize;
                            for byte in &mut text[at..at + 16] {
                                *byte = b'a' + random.below(26) as u8;
                            }
                        }
                        let (_, _, bytes, new, pages_new) = cut(&text, &mut known);
                        written += bytes;
                        most = most.max(bytes);
                        rewritten += new;
                        pages_rewritten += pages_new;
                    }
                    println!(
                        "bytes ({kind}), one edit inside | {} MiB | {name} | {parts} | {:.1} | {} | {} | {} | {:.1} | {:.1} | -",
                        size / MIB,
                        list_len as f64 / KIB as f64,
                        written / edits / KIB,
                        most / KIB,
                        text.len() / KIB,
                        rewritten as f64 / edits as f64,
                        pages_rewritten as f64 / edits as f64
                    );
                }
            }
        }
    }
}
