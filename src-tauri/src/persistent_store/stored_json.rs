//! Reads stored JSON text one value at a time and writes it as the parsed
//! `serde_json::Value` would be written, without building that value. A
//! converted `Uint8Array` is an object with one member per byte, so a tree of it
//! costs about two hundred bytes per byte while its text costs about twelve.
//!
//! Every result matches the value its decoder reads: the text is checked as a
//! parse checks it, a repeated object key keeps its first position and its last
//! value, and numbers are read as the parse reads them. `canonicalize` reads a
//! text as `payload_value::canonicalize` does instead, where a repeated key
//! fails and the raw value token is an ordinary key.

use super::{lww, StoreError, StoreResult};
use risunest_sync_wire::payload_value;
use serde::de::{self, DeserializeSeed, Deserializer, MapAccess, SeqAccess, Visitor};
use serde_json::value::RawValue;
use serde_json::Value;
use std::borrow::Cow;
use std::cell::Cell;
use std::cmp::Ordering;
use std::collections::HashMap;
use std::fmt;
use std::io::{BufRead, Write};
use std::marker::PhantomData;

/// The nesting a stored text's decoder accepts.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Depth {
    /// `serde_json::from_str`, which fails past 128 levels.
    Limited,
    /// A decoder whose recursion limit is disabled.
    Unlimited,
}

/// With serde_json's `raw_value` feature, a `Value` reads an object whose first
/// key is this token as the JSON text that the member's string holds.
pub(super) const RAW_VALUE_TOKEN: &str = "$serde_json::private::RawValue";

/// A stored JSON text that decodes as `Value`.
pub(super) struct Document<'a> {
    text: Cow<'a, str>,
}

impl<'a> Document<'a> {
    pub(super) fn parse(text: &'a str, depth: Depth) -> StoreResult<Self> {
        let token = Cell::new(false);
        match read_with(text, depth, Check { token: Some(&token) }) {
            Ok(()) => Ok(Self { text: Cow::Borrowed(text) }),
            // Such an object decodes to the value its string holds. Writing the
            // decoded value gives a text without one that decodes the same.
            Err(_) if token.get() => {
                let value: Value = read_with(text, depth, PhantomData)?;
                Ok(Self { text: Cow::Owned(serde_json::to_string(&value)?) })
            }
            Err(error) => Err(error),
        }
    }

    pub(super) fn value(&self) -> Raw<'_> {
        Raw(trim(&self.text))
    }
}

/// A checked text without the whitespace around its value.
fn trim(text: &str) -> &str {
    text.trim_matches(|c| matches!(c, ' ' | '\t' | '\n' | '\r'))
}

/// One value of a `Document`.
#[derive(Clone, Copy, Debug)]
pub(super) struct Raw<'a>(&'a str);

/// The members of an object as a parse keeps them.
pub(super) struct Object<'a> {
    members: Vec<(Cow<'a, str>, Raw<'a>)>,
}

impl<'a> Raw<'a> {
    fn first(self) -> u8 {
        self.0.as_bytes()[0]
    }

    pub(super) fn is_array(self) -> bool {
        self.first() == b'['
    }

    /// The value's text as the document holds it.
    pub(super) fn as_text(self) -> &'a str {
        self.0
    }

    /// The string this value is, or `None` for any other value.
    pub(super) fn as_str(self) -> StoreResult<Option<Cow<'a, str>>> {
        if self.first() != b'"' {
            return Ok(None);
        }
        read(self.0, Text).map(Some)
    }

    /// The members of an object, or `None` for any other value.
    pub(super) fn object(self) -> StoreResult<Option<Object<'a>>> {
        if self.first() != b'{' {
            return Ok(None);
        }
        read(self.0, Members { distinct: false }).map(Some)
    }

    /// The elements of an array, or `None` for any other value.
    pub(super) fn elements(self) -> StoreResult<Option<Vec<Raw<'a>>>> {
        if !self.is_array() {
            return Ok(None);
        }
        read(self.0, Elements).map(Some)
    }

    /// Appends what `payload_value::encode` writes for the parsed value.
    pub(super) fn write_canonical(self, out: &mut dyn Write) -> StoreResult<()> {
        write(self, out, 0, Mode::Canonical)
    }

    pub(super) fn write_canonical_member(self, out: &mut dyn Write) -> StoreResult<()> {
        write(self, out, 1, Mode::Canonical)
    }

    /// Appends what `serde_json::to_writer` writes for the parsed value.
    pub(super) fn write_json(self, out: &mut Vec<u8>) -> StoreResult<()> {
        write(self, out, 0, Mode::Json)
    }

    /// The parsed value, for a value small enough to hold as one.
    pub(super) fn parse_value(self) -> StoreResult<Value> {
        read(self.0, PhantomData)
    }
}

impl<'a> Object<'a> {
    pub(super) fn get(&self, name: &str) -> Option<Raw<'a>> {
        self.members.iter().find(|(key, _)| key == name).map(|(_, value)| *value)
    }

    pub(super) fn members(&self) -> impl Iterator<Item = (&str, Raw<'a>)> + '_ {
        self.members.iter().map(|(key, value)| (key.as_ref(), *value))
    }
}

/// One top-level member occurrence of an object text: its decoded name and the byte range of
/// its value token in that text.
pub(super) struct MemberSpan<'a> {
    pub(super) name: Cow<'a, str>,
    pub(super) value: std::ops::Range<usize>,
}

/// Every top-level member occurrence of an object text in physical order, repeated names
/// included, so a writer can replace value tokens and keep all other bytes. The text is
/// checked as `Document::parse` checks it. `None` when the text is not an object or holds the
/// raw value token, whose decoded value differs from its spelling.
pub(super) fn member_spans(text: &str, depth: Depth) -> StoreResult<Option<Vec<MemberSpan<'_>>>> {
    if holds_raw_value_token(text, depth)? {
        return Ok(None);
    }
    checked_member_spans(text)
}

/// The member occurrences `member_spans` gives, for a text already checked as
/// `Document::parse` checks it, with the raw value token left for the caller to judge. `None`
/// when the text is not an object.
pub(super) fn checked_member_spans(text: &str) -> StoreResult<Option<Vec<MemberSpan<'_>>>> {
    let value = trim(text);
    if value.as_bytes().first() != Some(&b'{') {
        return Ok(None);
    }
    let start = text.as_ptr() as usize;
    let spans = read(value, Spans)?
        .into_iter()
        .map(|(name, raw)| {
            let offset = raw.as_ptr() as usize - start;
            MemberSpan { name, value: offset..offset + raw.len() }
        })
        .collect();
    Ok(Some(spans))
}

/// Checks a text as `Document::parse` checks it and tells whether it holds the raw value
/// token anywhere, in which case its decoded value differs from its spelling.
pub(super) fn holds_raw_value_token(text: &str, depth: Depth) -> StoreResult<bool> {
    let token = Cell::new(false);
    match read_with(text, depth, Check { token: Some(&token) }) {
        Ok(()) => Ok(false),
        Err(_) if token.get() => {
            let _: Value = read_with(text, depth, PhantomData)?;
            Ok(true)
        }
        Err(error) => Err(error),
    }
}

/// Visits stored values in postorder down to three levels below the root. Each range excludes
/// surrounding whitespace. Compactness covers only this container's separators and key spellings.
/// Discard the observations on failure or when a raw-value token requires serde's decoded view.
pub(super) fn scan_reader(
    reader: impl std::io::Read,
    visit: &mut dyn FnMut(&[Option<&str>], u8, std::ops::Range<usize>, bool),
) -> StoreResult<bool> {
    scan_tokens(reader, visit, &mut |_, _| {})
}

/// A stored selector can reuse a token's decoded value instead of rereading the entire root.
/// Only tokens within the visited levels can affect the identity or shape of a root member.
pub(super) fn scan_tokens(
    reader: impl std::io::Read,
    visit: &mut dyn FnMut(&[Option<&str>], u8, std::ops::Range<usize>, bool),
    token: &mut dyn FnMut(&[Option<&str>], Value),
) -> StoreResult<bool> {
    let mut scan = Scan { input: std::io::BufReader::new(reader), offset: 0, raw: false, scratch: Vec::new(), token };
    scan.space()?;
    scan.value(0, &[], visit)?;
    scan.space()?;
    if scan.peek()?.is_some() {
        return Err(invalid_json());
    }
    Ok(scan.raw)
}

fn invalid_json() -> StoreError {
    StoreError::Validation { message: "The stored text is not valid JSON".to_owned() }
}

struct Scan<'a, R> {
    token: &'a mut dyn FnMut(&[Option<&str>], Value),
    input: std::io::BufReader<R>,
    offset: usize,
    raw: bool,
    scratch: Vec<u8>,
}

struct Scalar<'a, 'b, R>(&'a mut Scan<'b, R>);

impl<R: std::io::Read> std::io::Read for Scalar<'_, '_, R> {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        let bytes = self.0.input.fill_buf()?;
        let limit = bytes.len().min(out.len());
        let n = bytes[..limit].iter()
            .position(|b| !matches!(b, b'0'..=b'9' | b'a'..=b'z' | b'E' | b'-' | b'+' | b'.'))
            .unwrap_or(limit);
        out[..n].copy_from_slice(&bytes[..n]);
        self.0.input.consume(n);
        self.0.offset += n;
        Ok(n)
    }
}

impl<R: std::io::Read> Scan<'_, R> {
    fn peek(&mut self) -> StoreResult<Option<u8>> {
        Ok(self.input.fill_buf()?.first().copied())
    }

    fn byte(&mut self) -> StoreResult<u8> {
        let byte = self.peek()?.ok_or_else(invalid_json)?;
        self.input.consume(1);
        self.offset += 1;
        Ok(byte)
    }

    fn space(&mut self) -> StoreResult<bool> {
        let start = self.offset;
        while matches!(self.peek()?, Some(b' ' | b'\r' | b'\t' | b'\n')) {
            self.byte()?;
        }
        Ok(start != self.offset)
    }

    // Validate skipped strings in pieces, splitting only between UTF-8 characters and never
    // between an escape and its low surrogate. A reader-backed serde string would keep it all.
    fn string(&mut self, keep: bool) -> StoreResult<(String, bool)> {
        if self.byte()? != b'"' {
            return Err(invalid_json());
        }
        self.scratch.clear();
        self.scratch.push(b'"');
        let mut split = false;
        loop {
            let available = self.input.fill_buf()?;
            if available.is_empty() {
                return Err(invalid_json());
            }
            let count = available.iter().position(|b| matches!(b, b'"' | b'\\')).unwrap_or(available.len());
            let delimiter = count < available.len();
            self.scratch.extend_from_slice(&available[..count]);
            self.input.consume(count);
            self.offset += count;
            if !keep && self.scratch.len() >= 8192 {
                let end = match std::str::from_utf8(&self.scratch) {
                    Ok(_) => self.scratch.len(),
                    Err(error) if error.error_len().is_none() && !delimiter => error.valid_up_to(),
                    Err(_) => return Err(invalid_json()),
                };
                self.scratch.insert(end, b'"');
                serde_json::from_slice::<String>(&self.scratch[..=end]).map_err(|_| invalid_json())?;
                let retained = self.scratch.len() - end;
                self.scratch.copy_within(end + 1.., 1);
                self.scratch.truncate(retained);
                split = true;
            }
            if !delimiter {
                continue;
            }
            let byte = self.byte()?;
            self.scratch.push(byte);
            if byte == b'"' {
                break;
            }
            if byte == b'\\' {
                let escape = self.byte()?;
                self.scratch.push(escape);
                if escape == b'u' {
                    let start = self.scratch.len();
                    for _ in 0..4 {
                        let digit = self.byte()?;
                        self.scratch.push(digit);
                    }
                    if matches!(self.scratch[start], b'd' | b'D')
                        && matches!(self.scratch[start + 1], b'8' | b'9' | b'a' | b'A' | b'b' | b'B')
                    {
                        for _ in 0..6 {
                            let next = self.byte()?;
                            self.scratch.push(next);
                        }
                    }
                }
            }
        }
        let text = serde_json::from_slice::<String>(&self.scratch).map_err(|_| invalid_json())?;
        let compact = !keep || serde_json::to_vec(&text)? == self.scratch;
        Ok((if split { String::new() } else { text }, compact))
    }

    fn value(
        &mut self,
        depth: usize,
        path: &[Option<&str>],
        visit: &mut dyn FnMut(&[Option<&str>], u8, std::ops::Range<usize>, bool),
    ) -> StoreResult<()> {
        let start = self.offset;
        let lead = self.peek()?.ok_or_else(invalid_json)?;
        let mut compact = true;
        match lead {
            b'{' | b'[' => {
                if depth >= 127 {
                    return Err(invalid_json());
                }
                self.byte()?;
                let close = if lead == b'{' { b'}' } else { b']' };
                compact &= !self.space()?;
                if self.peek()? == Some(close) {
                    self.byte()?;
                } else {
                    let mut first = true;
                    loop {
                        let key = if lead == b'{' {
                            let (key, spelling) = self.string(depth < 3)?;
                            compact &= spelling;
                            compact &= !self.space()?;
                            if self.byte()? != b':' {
                                return Err(invalid_json());
                            }
                            compact &= !self.space()?;
                            Some(key)
                        } else {
                            None
                        };
                        let raw = first && key.as_deref() == Some(RAW_VALUE_TOKEN);
                        if raw {
                            let (inner, _) = self.string(true)?;
                            let value = serde_json::from_str::<Value>(&inner).map_err(|_| invalid_json())?;
                            if depth <= 3 {
                                (self.token)(path, value);
                            }
                            self.raw = true;
                        } else if depth < 3 {
                            let mut next = [None; 3];
                            next[..depth].copy_from_slice(path);
                            next[depth] = key.as_deref();
                            self.value(depth + 1, &next[..=depth], visit)?;
                        } else {
                            self.value(depth + 1, &[], visit)?;
                        }
                        compact &= !self.space()?;
                        match self.byte()? {
                            byte if byte == close => break,
                            b',' if !raw => compact &= !self.space()?,
                            _ => return Err(invalid_json()),
                        }
                        first = false;
                    }
                }
            }
            b'"' => { self.string(false)?; }
            b'-' | b'0'..=b'9' | b'n' | b't' | b'f' => {
                // Leave the delimiter in the buffer even when serde peeks past a number.
                serde_json::from_reader::<_, Value>(Scalar(self))
                    .map_err(|error| if error.is_io() { StoreError::from(error) } else { invalid_json() })?;
            }
            _ => return Err(invalid_json()),
        }
        if depth <= 3 {
            visit(path, lead, start..self.offset, compact);
        }
        Ok(())
    }
}

/// Appends what `payload_value::encode` writes for an object of `members`,
/// whose keys must be distinct.
pub(super) fn write_canonical_object<'k, 'r>(members: impl IntoIterator<Item = (&'k str, Raw<'r>)>, out: &mut dyn Write) -> StoreResult<()> {
    write_members(members.into_iter().collect(), out, 0, Mode::Canonical)
}

/// Appends what serde_json writes for an object of `members`, whose keys must
/// be distinct, with each member's value written by `write_member`.
pub(super) fn write_json_object<K: AsRef<str>, V, W: Write + ?Sized>(
    members: impl IntoIterator<Item = (K, V)>,
    out: &mut W,
    mut write_member: impl FnMut(&str, V, &mut W) -> StoreResult<()>,
) -> StoreResult<()> {
    out.write_all(b"{")?;
    for (index, (key, value)) in members.into_iter().enumerate() {
        if index > 0 {
            out.write_all(b",")?;
        }
        serde_json::to_writer(&mut *out, key.as_ref())?;
        out.write_all(b":")?;
        write_member(key.as_ref(), value, out)?;
    }
    out.write_all(b"}")?;
    Ok(())
}

/// Appends what serde_json writes for an array of `elements`.
pub(super) fn write_json_array<'r>(elements: impl IntoIterator<Item = Raw<'r>>, out: &mut Vec<u8>) -> StoreResult<()> {
    out.push(b'[');
    for (index, element) in elements.into_iter().enumerate() {
        if index > 0 {
            out.push(b',');
        }
        element.write_json(out)?;
    }
    out.push(b']');
    Ok(())
}

/// The text of a written value.
pub(super) fn text(out: Vec<u8>) -> StoreResult<String> {
    String::from_utf8(out).map_err(|_| invalid_payload())
}

/// What `payload_value::canonicalize` returns for `text`, without building the
/// value it parses.
pub(super) fn canonicalize(text: &str) -> risunest_sync_wire::Result<Vec<u8>> {
    let canonical = || -> StoreResult<Vec<u8>> {
        read_with(text, Depth::Limited, Check { token: None })?;
        let mut out = Vec::new();
        write(Raw(trim(text)), &mut out, 0, Mode::Strict)?;
        Ok(out)
    };
    // `payload_value::canonicalize` rejects every text it cannot encode with
    // this error.
    canonical().map_err(|_| risunest_sync_wire::WireError("invalid-payload-json"))
}

fn invalid_payload() -> StoreError {
    lww::error(risunest_sync_wire::WireError("invalid-payload-json"))
}

fn read<'a, S: DeserializeSeed<'a>>(text: &'a str, seed: S) -> StoreResult<S::Value> {
    // The document was checked as a whole, so its parts nest within its limit.
    read_with(text, Depth::Unlimited, seed)
}

fn read_with<'a, S: DeserializeSeed<'a>>(text: &'a str, depth: Depth, seed: S) -> StoreResult<S::Value> {
    let mut decoder = serde_json::Deserializer::from_str(text);
    if depth == Depth::Unlimited {
        decoder.disable_recursion_limit();
    }
    let value = seed.deserialize(&mut decoder)?;
    decoder.end()?;
    Ok(value)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Canonical,
    Json,
    /// `Canonical`, failing at a repeated object key.
    Strict,
}

/// Check before writing: bytes already stored in a part cannot be rewound.
/// A converted binary's keys are already ordered, so it needs no member table.
struct Ordered;

impl<'de> DeserializeSeed<'de> for Ordered {
    type Value = bool;
    fn deserialize<D: serde::Deserializer<'de>>(self, decoder: D) -> Result<bool, D::Error> {
        decoder.deserialize_map(self)
    }
}

impl<'de> Visitor<'de> for Ordered {
    type Value = bool;
    fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("an object")
    }
    fn visit_map<A: MapAccess<'de>>(self, mut entries: A) -> Result<bool, A::Error> {
        let mut previous: Option<Cow<'de, str>> = None;
        let mut ordered = true;
        while let Some(key) = entries.next_key_seed(Key)? {
            if previous.as_ref().is_some_and(|p| payload_value::key_order(p, &key) != Ordering::Less) {
                ordered = false;
            }
            entries.next_value::<de::IgnoredAny>()?;
            previous = Some(key);
        }
        Ok(ordered)
    }
}

fn write(value: Raw<'_>, out: &mut dyn Write, depth: usize, mode: Mode) -> StoreResult<()> {
    if value.first() == b'"' && !value.0.contains('\\') {
        out.write_all(value.0.as_bytes())?;
        return Ok(());
    }
    if mode != Mode::Json && depth >= payload_value::DEPTH_LIMIT && matches!(value.first(), b'{' | b'[') {
        return Err(invalid_payload());
    }
    if value.first() == b'{' && !read(value.0, Ordered)? {
        let object = read(value.0, Members { distinct: mode == Mode::Strict })?;
        return write_members(object.members().collect(), out, depth, mode);
    }
    let failure = Cell::new(None);
    read(value.0, Inline { out, depth, mode, failure: &failure })
        .map_err(|error| failure.take().unwrap_or(error))
}

fn write_members(mut members: Vec<(&str, Raw<'_>)>, out: &mut dyn Write, depth: usize, mode: Mode) -> StoreResult<()> {
    if mode != Mode::Json {
        members.sort_by(|a, b| payload_value::key_order(a.0, b.0));
    }
    write_json_object(members, out, |_, member, out| write(member, out, depth + 1, mode))
}

/// Checks a text as a parse would. With `token`, it stops at and notes an object
/// whose first key is the raw value token, which a `Value` parse reads apart.
struct Check<'c> {
    token: Option<&'c Cell<bool>>,
}

impl<'de> DeserializeSeed<'de> for Check<'_> {
    type Value = ();
    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<(), D::Error> {
        deserializer.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for Check<'_> {
    type Value = ();
    fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("a JSON value")
    }
    fn visit_bool<E: de::Error>(self, _: bool) -> Result<(), E> {
        Ok(())
    }
    fn visit_i64<E: de::Error>(self, _: i64) -> Result<(), E> {
        Ok(())
    }
    fn visit_u64<E: de::Error>(self, _: u64) -> Result<(), E> {
        Ok(())
    }
    fn visit_f64<E: de::Error>(self, _: f64) -> Result<(), E> {
        Ok(())
    }
    fn visit_unit<E: de::Error>(self) -> Result<(), E> {
        Ok(())
    }
    fn visit_str<E: de::Error>(self, _: &str) -> Result<(), E> {
        Ok(())
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut values: A) -> Result<(), A::Error> {
        while values.next_element_seed(Check { token: self.token })?.is_some() {}
        Ok(())
    }
    fn visit_map<A: MapAccess<'de>>(self, mut entries: A) -> Result<(), A::Error> {
        let mut first = true;
        while let Some(key) = entries.next_key_seed(Key)? {
            if let Some(token) = self.token.filter(|_| first && key == RAW_VALUE_TOKEN) {
                token.set(true);
                return Err(de::Error::custom("raw value token"));
            }
            first = false;
            entries.next_value_seed(Check { token: self.token })?;
        }
        Ok(())
    }
}

/// Streams arrays and objects whose keys are already distinct and ordered.
struct Inline<'o, 'c> {
    out: &'o mut dyn Write,
    depth: usize,
    mode: Mode,
    failure: &'c Cell<Option<StoreError>>,
}

impl Inline<'_, '_> {
    fn fail<E: de::Error>(&self, error: impl Into<StoreError>) -> E {
        self.failure.set(Some(error.into()));
        E::custom("stored JSON write stopped")
    }

    fn bytes<E: de::Error>(&mut self, bytes: &[u8]) -> Result<(), E> {
        self.out.write_all(bytes).map_err(|error| self.fail(error))
    }

    fn number<E: de::Error>(mut self, number: f64, json: impl serde::Serialize) -> Result<(), E> {
        match self.mode {
            Mode::Canonical | Mode::Strict => payload_value::write_number(number, &mut self.out)
                .map_err(|error| self.fail(lww::error(error))),
            Mode::Json => serde_json::to_writer(&mut *self.out, &json).map_err(|error| self.fail(error)),
        }
    }

    fn member<E: de::Error>(&mut self, value: &RawValue) -> Result<(), E> {
        write(Raw(value.get()), self.out, self.depth + 1, self.mode).map_err(|error| self.fail(error))
    }
}

impl<'de> DeserializeSeed<'de> for Inline<'_, '_> {
    type Value = ();
    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<(), D::Error> {
        deserializer.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for Inline<'_, '_> {
    type Value = ();
    fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("a JSON value")
    }
    fn visit_bool<E: de::Error>(mut self, value: bool) -> Result<(), E> {
        self.bytes(if value { b"true" } else { b"false" })
    }
    fn visit_unit<E: de::Error>(mut self) -> Result<(), E> {
        self.bytes(b"null")
    }
    fn visit_i64<E: de::Error>(self, value: i64) -> Result<(), E> {
        self.number(value as f64, value)
    }
    fn visit_u64<E: de::Error>(self, value: u64) -> Result<(), E> {
        self.number(value as f64, value)
    }
    fn visit_f64<E: de::Error>(self, value: f64) -> Result<(), E> {
        self.number(value, value)
    }
    fn visit_str<E: de::Error>(self, value: &str) -> Result<(), E> {
        serde_json::to_writer(&mut *self.out, value).map_err(|error| self.fail(error))
    }
    fn visit_seq<A: SeqAccess<'de>>(mut self, mut values: A) -> Result<(), A::Error> {
        self.bytes(b"[")?;
        let mut first = true;
        while let Some(value) = values.next_element::<&'de RawValue>()? {
            if !first { self.bytes(b",")?; }
            self.member(value)?;
            first = false;
        }
        self.bytes(b"]")
    }
    fn visit_map<A: MapAccess<'de>>(mut self, mut entries: A) -> Result<(), A::Error> {
        self.bytes(b"{")?;
        let mut first = true;
        while let Some(key) = entries.next_key_seed(Key)? {
            if !first { self.bytes(b",")?; }
            serde_json::to_writer(&mut *self.out, key.as_ref()).map_err(|error| self.fail(error))?;
            self.bytes(b":")?;
            self.member(entries.next_value::<&'de RawValue>()?)?;
            first = false;
        }
        self.bytes(b"}")
    }
}

struct Key;

impl<'de> DeserializeSeed<'de> for Key {
    type Value = Cow<'de, str>;
    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        deserializer.deserialize_str(self)
    }
}

impl<'de> Visitor<'de> for Key {
    type Value = Cow<'de, str>;
    fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("an object key")
    }
    fn visit_borrowed_str<E: de::Error>(self, key: &'de str) -> Result<Self::Value, E> {
        Ok(Cow::Borrowed(key))
    }
    fn visit_str<E: de::Error>(self, key: &str) -> Result<Self::Value, E> {
        Ok(Cow::Owned(key.to_owned()))
    }
}

struct Text;

impl<'de> DeserializeSeed<'de> for Text {
    type Value = Cow<'de, str>;
    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        deserializer.deserialize_str(Key)
    }
}

/// Reads an object's members. With `distinct`, a repeated key fails as it fails
/// `payload_value::parse`.
struct Members {
    distinct: bool,
}

impl<'de> DeserializeSeed<'de> for Members {
    type Value = Object<'de>;
    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        deserializer.deserialize_map(self)
    }
}

impl<'de> Visitor<'de> for Members {
    type Value = Object<'de>;
    fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("an object")
    }
    fn visit_map<A: MapAccess<'de>>(self, mut entries: A) -> Result<Self::Value, A::Error> {
        let mut members: Vec<(Cow<'de, str>, Raw<'de>)> = Vec::new();
        let mut positions: HashMap<Cow<'de, str>, usize> = HashMap::new();
        while let Some(key) = entries.next_key_seed(Key)? {
            let value = Raw(entries.next_value::<&'de RawValue>()?.get());
            match positions.get(&key) {
                Some(_) if self.distinct => return Err(de::Error::custom("duplicate-key")),
                Some(&position) => members[position].1 = value,
                None => {
                    positions.insert(key.clone(), members.len());
                    members.push((key, value));
                }
            }
        }
        Ok(Object { members })
    }
}

/// Reads every member occurrence of an object in text order, repeated keys included, with
/// the text of its value.
struct Spans;

impl<'de> DeserializeSeed<'de> for Spans {
    type Value = Vec<(Cow<'de, str>, &'de str)>;
    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        deserializer.deserialize_map(self)
    }
}

impl<'de> Visitor<'de> for Spans {
    type Value = Vec<(Cow<'de, str>, &'de str)>;
    fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("an object")
    }
    fn visit_map<A: MapAccess<'de>>(self, mut entries: A) -> Result<Self::Value, A::Error> {
        let mut members = Vec::new();
        while let Some(key) = entries.next_key_seed(Key)? {
            members.push((key, entries.next_value::<&'de RawValue>()?.get()));
        }
        Ok(members)
    }
}

struct Elements;

impl<'de> DeserializeSeed<'de> for Elements {
    type Value = Vec<Raw<'de>>;
    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        deserializer.deserialize_seq(self)
    }
}

impl<'de> Visitor<'de> for Elements {
    type Value = Vec<Raw<'de>>;
    fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("an array")
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut values: A) -> Result<Self::Value, A::Error> {
        let mut elements = Vec::new();
        while let Some(value) = values.next_element::<&'de RawValue>()? {
            elements.push(Raw(value.get()));
        }
        Ok(elements)
    }
}

/// Check the reassembled document while its original row is still available.
pub(super) fn verify_source(
    reader: &mut (impl std::io::Read + std::io::Seek),
    emit: impl FnOnce(&mut dyn Write) -> StoreResult<()>,
) -> StoreResult<()> {
    use std::io::{self, BufRead, BufReader};

    struct Compare<R>(BufReader<R>, bool);

    impl<R: io::Read> Write for Compare<R> {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            if self.1 || bytes.is_empty() {
                return Ok(bytes.len());
            }
            let expected = self.0.fill_buf()?;
            let n = expected.len().min(bytes.len());
            if n == 0 || expected[..n] != bytes[..n] {
                self.1 = true;
                return Ok(bytes.len());
            }
            self.0.consume(n);
            Ok(n)
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    reader.rewind()?;
    let mut compare = Compare(BufReader::with_capacity(64 * 1024, reader), false);
    emit(&mut compare)?;
    if compare.1 || !compare.0.fill_buf()?.is_empty() {
        return Err(StoreError::Validation { message: "Stored bytes differ from the source".to_owned() });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    type Written = (StoreResult<Vec<u8>>, StoreResult<Vec<u8>>);

    /// What the parsed value encodes to and serializes to.
    fn parsed(text: &str, depth: Depth) -> Written {
        let parse = || -> StoreResult<Value> {
            let mut decoder = serde_json::Deserializer::from_str(text);
            if depth == Depth::Unlimited {
                decoder.disable_recursion_limit();
            }
            let value = Value::deserialize(&mut decoder)?;
            decoder.end()?;
            Ok(value)
        };
        match parse() {
            Ok(value) => (
                payload_value::encode(&value).map_err(lww::error),
                Ok(serde_json::to_vec(&value).unwrap()),
            ),
            Err(error) => (Err(error), parse().map(|_| Vec::new())),
        }
    }

    fn written(text: &str, depth: Depth) -> Written {
        let document = match Document::parse(text, depth) {
            Ok(document) => document,
            Err(error) => return (Err(error), Document::parse(text, depth).map(|_| Vec::new())),
        };
        let mut canonical = Vec::new();
        let mut json = Vec::new();
        (
            document.value().write_canonical(&mut canonical).map(|()| canonical),
            document.value().write_json(&mut json).map(|()| json),
        )
    }

    fn assert_same(text: &str) {
        let expected = holds_raw_value_token(text, Depth::Limited).ok();
        assert_eq!(scan_reader(text.as_bytes(), &mut |_, _, _, _| {}).ok(), expected, "{text}");
        for depth in [Depth::Limited, Depth::Unlimited] {
            assert_eq!(written(text, depth), parsed(text, depth), "{depth:?} {text}");
        }
    }

    #[test]
    fn streamed_member_ranges_keep_occurrences_and_local_spelling() {
        let source = br#" {"p":[{"id": "m"} ],"\u0070":{"k":[ 1 ]}} "#;
        let mut parts = Vec::new();
        assert!(!scan_reader(&source[..], &mut |path, lead, range, compact| {
            assert_eq!(lead, source[range.start]);
            parts.push((path.iter().map(|name| name.unwrap_or("[]")).collect::<Vec<_>>().join("."), &source[range], compact));
        }).unwrap());
        assert_eq!(parts, [
            ("p.[].id".into(), &br#""m""#[..], true),
            ("p.[]".into(), br#"{"id": "m"}"#, false),
            ("p".into(), br#"[{"id": "m"} ]"#, false),
            ("p.k.[]".into(), b"1", true),
            ("p.k".into(), b"[ 1 ]", false),
            ("p".into(), br#"{"k":[ 1 ]}"#, true),
            ("".into(), br#"{"p":[{"id": "m"} ],"\u0070":{"k":[ 1 ]}}"#, false),
        ]);
        for suffix in [r#"\ud83d\ude00"#, "한", r#"\ud800"#, r#"\u001z"#] {
            let text = format!(r#""{}{suffix}{}""#, "x".repeat(8189), "y".repeat(8192));
            let expected = holds_raw_value_token(&text, Depth::Limited).ok();
            assert_eq!(scan_reader(text.as_bytes(), &mut |_, _, _, _| {}).ok(), expected, "{suffix}");
        }
        for invalid in [b"\"\xff\"".as_slice(), b"{} \x0b", br#"{"a":1e400}"#] {
            assert!(matches!(scan_reader(invalid, &mut |_, _, _, _| {}), Err(StoreError::Validation { .. })));
        }
    }

    fn nested(depth: usize, open: &str, close: &str) -> String {
        format!("{}0{}", open.repeat(depth), close.repeat(depth))
    }

    /// Texts whose encodings differ from them, and texts a parse rejects.
    fn edge_texts() -> Vec<String> {
        let binary = (0..300).map(|index| format!("\"{index}\":{}", index % 256)).collect::<Vec<_>>().join(",");
        let shuffled = (0..300).rev().map(|index| format!("\"{index}\":{}", index % 256)).collect::<Vec<_>>().join(",");
        let mut texts: Vec<String> = vec![
            // Converted binaries, in ascending and other key orders.
            format!("{{{binary}}}"),
            format!("{{{shuffled}}}"),
            format!("{{\"id\":\"module\",\"binary\":{{{binary}}},\"assets\":[]}}"),
            format!("[{{{binary}}},{{{shuffled}}},{{}}]"),
            r#"{"0":1,"1":2,"10":3,"2":4}"#.into(),
            r#"{"0":1,"0":2}"#.into(),
            // Nesting and empty containers.
            "{}".into(),
            "[]".into(),
            r#"[[],{},[{}],{"a":[]}]"#.into(),
            r#"{"a":{"b":{"c":[1,[2,[3]]]}}}"#.into(),
            "  {\"a\" : [ 1 , 2 ] , \"b\" :\t{ } }\r\n".into(),
            // Numbers.
            "[0,-0,0.0,-0.0,1.0,1,-1,1.5,1e21,1e-7,1E5,2.5E-3,123e-2]".into(),
            "[18446744073709551615,18446744073709551616,-9223372036854775808,-9223372036854775809]".into(),
            "[9007199254740993,123456789012345678901234567890,5e-324,1.7976931348623157e308]".into(),
            r#"{"n":-0}"#.into(),
            "1e400".into(),
            "[1e400]".into(),
            "-".into(),
            // Strings and escapes.
            r#""plain""#.into(),
            r#""\n\t\"\\\/\u0000\u001f\u007f ""#.into(),
            "[\"\u{d55c}\u{ae00}\",\"\\ud83d\\ude00\",\"\u{1f600}\",\"/\"]".into(),
            r#""\ud800""#.into(),
            r#""é""#.into(),
            "[true,false,null]".into(),
            "12".into(),
            // Member order and repeated keys.
            "{\"b\":1,\"a\":2,\"10\":3,\"9\":4,\"01\":5,\"4294967295\":6,\"4294967294\":7,\"\":8,\"\u{e9}\":9,\"\\ud83d\\ude00\":10,\"\u{ff5a}\":11}".into(),
            r#"{"a":1,"b":2,"a":3}"#.into(),
            r#"{"a":{"x":1},"a":[2]}"#.into(),
            r#"{"a":1,"a":2}"#.into(),
            // A first member named by serde_json's raw value token.
            r#"{"$serde_json::private::RawValue":"{\"x\":[1,2],\"a\":-0}"}"#.into(),
            r#"[{"$serde_json::private::RawValue":"5"},{"b":{"$serde_json::private::RawValue":"[1e400]"}}]"#.into(),
            r#"{"a":1,"$serde_json::private::RawValue":"x"}"#.into(),
            r#"{"$serde_json::private::RawValue":5}"#.into(),
            r#"{"$serde_json::private::RawValue":"{}","b":1}"#.into(),
            r#"["\"$serde_json::private::RawValue\""]"#.into(),
            // Malformed text.
            r#"{"a":1,}"#.into(),
            "[1 2]".into(),
            r#"{"a":1} x"#.into(),
        ];
        for depth in [126, 127, 128, 129, 200] {
            texts.push(nested(depth, "[", "]"));
            texts.push(nested(depth, "{\"a\":", "}"));
        }
        texts
    }

    #[test]
    fn writes_what_the_parsed_value_writes() {
        for text in &edge_texts() {
            assert_same(text);
        }
    }

    struct Generator(u64);

    impl Generator {
        fn below(&mut self, bound: u64) -> u64 {
            self.0 = self.0.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            (self.0 >> 33) % bound
        }

        fn pick<'a>(&mut self, values: &[&'a str]) -> &'a str {
            values[self.below(values.len() as u64) as usize]
        }

        fn value(&mut self, depth: usize, out: &mut String) {
            const NUMBERS: &[&str] = &["0", "-0", "7", "-12", "1.0", "-0.0", "3.25e2", "1e-7", "18446744073709551616", "255"];
            const STRINGS: &[&str] = &[r#""""#, r#""x""#, r#""\n""#, r#""\u0000""#, "\"\u{d55c}\"", r#""😀""#, r#""a\"b""#];
            const KEYS: &[&str] = &["0", "1", "2", "10", "9", "01", "a", "b", "id", "", "\u{e9}", r"😀", "\u{ff5a}", "4294967294", "4294967295"];
            const SPACE: &[&str] = &["", "", " ", "\n"];
            out.push_str(self.pick(SPACE));
            match self.below(if depth > 5 { 5 } else { 9 }) {
                0 => out.push_str(self.pick(&["null", "true", "false"])),
                1 | 2 => out.push_str(self.pick(NUMBERS)),
                3 | 4 => out.push_str(self.pick(STRINGS)),
                5 | 6 => {
                    out.push('{');
                    let count = self.below(6);
                    // Ascending numeric keys, as a converted binary has, or any keys.
                    let ascending = self.below(2) == 0;
                    for index in 0..count {
                        if index > 0 {
                            out.push(',');
                        }
                        let key = if ascending { index.to_string() } else { self.pick(KEYS).to_owned() };
                        out.push_str(&format!("\"{key}\":"));
                        self.value(depth + 1, out);
                    }
                    out.push('}');
                }
                _ => {
                    out.push('[');
                    for index in 0..self.below(5) {
                        if index > 0 {
                            out.push(',');
                        }
                        self.value(depth + 1, out);
                    }
                    out.push(']');
                }
            }
            out.push_str(self.pick(SPACE));
        }
    }

    #[test]
    fn generated_values_write_what_their_parsed_values_write() {
        let mut generator = Generator(0x5eed);
        for _ in 0..3000 {
            let mut text = String::new();
            generator.value(0, &mut text);
            assert_same(&text);
        }
    }

    fn assert_canonicalizes(text: &str) {
        assert_eq!(canonicalize(text), payload_value::canonicalize(text.as_bytes()), "{text}");
    }

    #[test]
    fn canonicalizes_as_the_strict_parse_does() {
        let binary = (0..65_536).map(|index| format!("\"{index}\":{}", index % 256)).collect::<Vec<_>>().join(",");
        let mut texts = edge_texts();
        texts.extend([
            // Repeated keys: among ascending keys, spelled with an escape, and
            // under objects and arrays in and out of key order.
            r#"{"0":1,"1":2,"1":3}"#.to_owned(),
            r#"{"a":1,"\u0061":2}"#.to_owned(),
            r#"[{"b":1},{"a":{"x":1,"x":1}}]"#.to_owned(),
            r#"{"z":{"a":1,"a":2},"a":0}"#.to_owned(),
            r#"{"z":0,"a":{"0":1,"0":2}}"#.to_owned(),
            r#"{"a":{"b":[{"c":1,"c":1}]},"b":1}"#.to_owned(),
            // Other texts a parse rejects.
            String::new(),
            " \n".to_owned(),
            "NaN".to_owned(),
            "undefined".to_owned(),
            "[1,]".to_owned(),
            "\"\u{1}\"".to_owned(),
            r#"{"a":1}}"#.to_owned(),
            r#"["\ud800\u0041"]"#.to_owned(),
            format!("{{\"b\":0,\"a\":{}}}", nested(100_000, "[", "]")),
            // A converted binary, alone and under keys out of order.
            format!("{{{binary}}}"),
            format!("{{\"role\":\"user\",\"blob\":{{{binary}}},\"data\":\"x\"}}"),
        ]);
        for text in &texts {
            assert_canonicalizes(text);
        }
        let mut generator = Generator(0xca70);
        for _ in 0..3000 {
            let mut text = String::new();
            generator.value(0, &mut text);
            assert_canonicalizes(&text);
        }
    }

    /// What `member_spans` must return for `text`: the parse's error, `None` where the parse
    /// sees no object or decodes the raw value token, otherwise every occurrence in order.
    fn assert_spans(text: &str) {
        for depth in [Depth::Limited, Depth::Unlimited] {
            let spans = member_spans(text, depth);
            let document = match Document::parse(text, depth) {
                Ok(document) => document,
                Err(_) => {
                    assert!(spans.is_err(), "{depth:?} {text}");
                    continue;
                }
            };
            let object = document.value().object().unwrap();
            let Some(spans) = spans.unwrap() else {
                assert!(object.is_none() || matches!(document.text, Cow::Owned(_)), "{depth:?} {text}");
                continue;
            };
            assert!(matches!(document.text, Cow::Borrowed(_)), "{depth:?} {text}");
            let mut end = 0;
            let mut last: Vec<(String, &str)> = Vec::new();
            for span in &spans {
                assert!(span.value.start >= end && text[end..span.value.start].trim_end().ends_with(':'), "{text}");
                end = span.value.end;
                let value = &text[span.value.clone()];
                match last.iter_mut().find(|(name, _)| *name == span.name) {
                    Some(member) => member.1 = value,
                    None => last.push((span.name.to_string(), value)),
                }
            }
            let parsed: Vec<(String, &str)> = object.unwrap().members().map(|(name, raw)| (name.to_owned(), raw.0)).collect();
            assert_eq!(last, parsed, "{depth:?} {text}");
        }
    }

    #[test]
    fn member_spans_locate_every_occurrence_the_parse_reads() {
        let mut texts = edge_texts();
        texts.extend([
            "\t{ \"a\" :\n1 ,\"\\u0061\":[ 2 ] , \"\":{\"x\":null} }\r\n".to_owned(),
            r#"{"\u0000":"\u001F","\u001f":0,"a\"b":"\ud83d\ude00"}"#.to_owned(),
            r#"{"b":{"$serde_json::private::RawValue":"1"}}"#.to_owned(),
            r#"{"a":1e400}"#.to_owned(),
            r#"{"a":"\ud800"}"#.to_owned(),
            format!("{{\"a\":{}}}", nested(128, "[", "]")),
        ]);
        for text in &texts {
            assert_spans(text);
        }
        let mut generator = Generator(0x5ba7);
        for _ in 0..3000 {
            let mut text = String::new();
            generator.value(0, &mut text);
            assert_spans(&text);
        }
    }

    #[test]
    fn reads_members_and_elements_as_the_parsed_value_holds_them() {
        let text = r#"{"b":[1,{"x":2}],"a":"A","b":[3],"c":{}}"#;
        let document = Document::parse(text, Depth::Limited).unwrap();
        let object = document.value().object().unwrap().unwrap();
        let members: Vec<_> = object.members().map(|(key, value)| (key.to_owned(), value.parse_value().unwrap())).collect();
        let value: Value = serde_json::from_str(text).unwrap();
        assert_eq!(members, value.as_object().unwrap().iter().map(|(key, value)| (key.clone(), value.clone())).collect::<Vec<_>>());
        assert_eq!(object.get("a").unwrap().as_str().unwrap().as_deref(), Some("A"));
        assert_eq!(object.get("c").unwrap().as_str().unwrap(), None);
        assert!(object.get("b").unwrap().is_array());
        assert_eq!(object.get("b").unwrap().elements().unwrap().unwrap().len(), 1);
        assert!(object.get("c").unwrap().elements().unwrap().is_none());
        assert!(document.value().elements().unwrap().is_none());
    }
}
