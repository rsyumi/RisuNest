//! Carries the generation metadata of an image (NovelAI, ComfyUI, WebUI) over to its re-encoded copy.

use flate2::read::{GzDecoder, ZlibDecoder};
use image::{DynamicImage, ImageDecoder, ImageFormat, RgbaImage};
use serde::de::{Deserializer as _, Error as _, MapAccess, Visitor};
use serde::Serializer as _;
use serde_json::{value::RawValue, Map, Value};
use std::io::{self, Read, Write};

const PNG_SIGNATURE: &[u8] = b"\x89PNG\r\n\x1a\n";
/// The most metadata carried over from one image. Large ComfyUI workflows take a few megabytes.
pub(super) const MAX_METADATA_BYTES: usize = 16 * 1024 * 1024;
/// What each text counts beyond its bytes, so that a great many short texts reach the limit too.
const TEXT_OVERHEAD_BYTES: usize = 1024;
/// A JPEG segment counts its own two length bytes and the six byte Exif header.
const MAX_JPEG_EXIF_BYTES: usize = 0xffff - 2 - 6;
/// ComfyUI writes `prompt` to Model and every further text to the tag below the last one.
const COMFY_KEYS: [&str; 3] = ["prompt", "workflow", "workflow_api"];
const TAG_IMAGE_DESCRIPTION: u16 = 0x010e;
const TAG_MAKE: u16 = 0x010f;
const TAG_MODEL: u16 = 0x0110;
const TAG_EXIF_IFD: u16 = 0x8769;
const TAG_USER_COMMENT: u16 = 0x9286;
const TYPE_ASCII: u16 = 2;
const TYPE_LONG: u16 = 4;
const TYPE_UNDEFINED: u16 = 7;
const ASCII_COMMENT: &[u8] = b"ASCII\0\0\0";
const UNICODE_COMMENT: &[u8] = b"UNICODE\0";

#[derive(Default)]
pub(super) struct GenerationMetadata<'a> {
    texts: Map<String, Value>,
    /// Whole text chunks of a PNG source, which another PNG takes as they are.
    png_chunks: Vec<&'a [u8]>,
    /// The most bytes read from an image, and written to its copy.
    limit: usize,
    counted: usize,
}

impl<'a> GenerationMetadata<'a> {
    /// `decoder` reads `data`. An image with more metadata than `limit` gives none.
    pub(super) fn read(data: &'a [u8], decoder: &mut impl ImageDecoder, limit: usize) -> Self {
        let mut metadata = Self { limit, ..Self::default() };
        if data.starts_with(PNG_SIGNATURE) {
            metadata.read_png_texts(data);
        } else if let Ok(Some(exif)) = decoder.exif_metadata() {
            metadata.read_exif(exif.strip_prefix(b"Exif\0\0").unwrap_or(&exif));
        }
        if metadata.counted > limit {
            metadata.texts.clear();
            metadata.png_chunks.clear();
        }
        metadata
    }

    pub(super) fn is_empty(&self) -> bool {
        self.texts.is_empty() && self.png_chunks.is_empty()
    }

    /// Counts metadata before it is copied. False once there is more than the limit.
    fn count(&mut self, bytes: usize) -> bool {
        self.counted = self.counted.saturating_add(bytes);
        self.counted <= self.limit
    }

    /// Inflates no further than one byte past the limit.
    fn inflate(&mut self, reader: impl Read) -> Option<Vec<u8>> {
        let room = self.limit.saturating_sub(self.counted) as u64;
        let mut text = Vec::new();
        let complete = reader.take(room + 1).read_to_end(&mut text).is_ok();
        (self.count(text.len()) && complete).then_some(text)
    }

    fn insert(&mut self, key: &str, text: String) {
        self.texts.insert(key.to_owned(), Value::String(text));
    }

    /// Adds the members of a JSON object as texts. False if `json` is not one.
    fn insert_json(&mut self, json: &[u8]) -> bool {
        let mut deserializer = serde_json::Deserializer::from_slice(json);
        let texts = deserializer.deserialize_map(JsonTexts(self));
        let Ok(texts) = texts.and_then(|texts| deserializer.end().map(|()| texts)) else { return false };
        for (key, text) in texts {
            self.texts.insert(key, Value::String(text));
        }
        true
    }

    fn text(&self, key: &str) -> Option<&str> {
        self.texts.get(key).and_then(Value::as_str)
    }

    fn read_png_texts(&mut self, data: &'a [u8]) {
        let mut offset = PNG_SIGNATURE.len();
        while let Some((kind, chunk)) = png_chunk(data, offset) {
            let payload = &chunk[8..chunk.len() - 4];
            match kind {
                b"tEXt" | b"iTXt" => {
                    if !self.count(payload.len() + TEXT_OVERHEAD_BYTES) {
                        return;
                    }
                    self.png_chunks.push(chunk);
                    let text = if kind == b"tEXt" {
                        split_at_nul(payload).map(|(key, text)| (latin1(key), latin1(text)))
                    } else {
                        self.international_text(payload)
                    };
                    if let Some((key, text)) = text {
                        self.insert(&key, text);
                    }
                }
                b"IEND" => return,
                _ => {}
            }
            offset += chunk.len();
        }
    }

    fn international_text(&mut self, payload: &[u8]) -> Option<(String, String)> {
        let (key, rest) = split_at_nul(payload)?;
        let [compressed, method, rest @ ..] = rest else { return None };
        let mut names = rest.splitn(3, |byte| *byte == 0);
        let text = names.by_ref().nth(2)?;
        let text = match (compressed, method) {
            (0, _) => String::from_utf8_lossy(text).into_owned(),
            (1, 0) => String::from_utf8_lossy(&self.inflate(ZlibDecoder::new(text))?).into_owned(),
            _ => return None,
        };
        Some((latin1(key), text))
    }

    /// NovelAI also hides its text in the lowest alpha bits, column by column.
    pub(super) fn read_stealth(&mut self, image: &DynamicImage) {
        let hidden = image.as_rgba8().and_then(stealth_bytes);
        if let Some(json) = hidden.and_then(|hidden| self.inflate(GzDecoder::new(&hidden[..]))) {
            self.insert_json(&json);
        }
    }

    fn read_exif(&mut self, data: &[u8]) {
        let Some(exif) = Exif::new(data) else { return };
        let mut exif_ifd = None;
        for (tag, value) in exif.entries(exif.u32(4)) {
            match tag {
                TAG_EXIF_IFD => exif_ifd = exif.u32_of(value),
                TAG_IMAGE_DESCRIPTION | TAG_MAKE | TAG_MODEL => {
                    if !self.count(value.len() + TEXT_OVERHEAD_BYTES) {
                        return;
                    }
                    let text = String::from_utf8_lossy(value);
                    if let Some((key, text)) = text.trim_end_matches('\0').split_once(':') {
                        if COMFY_KEYS.contains(&key) {
                            self.insert(key, text.to_owned());
                        }
                    }
                }
                _ => {}
            }
        }
        for (tag, value) in exif.entries(exif_ifd) {
            if tag == TAG_USER_COMMENT {
                if !self.count(value.len() + TEXT_OVERHEAD_BYTES) {
                    return;
                }
                self.read_user_comment(value);
            }
        }
    }

    fn read_user_comment(&mut self, value: &[u8]) {
        let text = if let Some(text) = value.strip_prefix(ASCII_COMMENT) {
            String::from_utf8_lossy(text).into_owned()
        } else if let Some(text) = value.strip_prefix(UNICODE_COMMENT) {
            let units: Vec<u16> = text.chunks_exact(2).map(|unit| u16::from_be_bytes([unit[0], unit[1]])).collect();
            String::from_utf16_lossy(&units)
        } else {
            return;
        };
        if !self.insert_json(text.as_bytes()) && text.contains("Steps: ") {
            // Cameras write other comments here.
            self.insert("parameters", text);
        }
    }

    /// Adds the metadata to an encoded image. A JPEG holds up to 64 KB, so a workflow that does
    /// not fit is left out, and then everything.
    pub(super) fn write_to(&self, encoded: &mut Vec<u8>, format: ImageFormat, width: u32, height: u32) {
        let limit = match format {
            ImageFormat::Png => return self.write_png(encoded),
            ImageFormat::WebP => self.limit,
            ImageFormat::Jpeg => self.limit.min(MAX_JPEG_EXIF_BYTES),
            _ => return,
        };
        let Some(exif) = self.exif(true, limit).or_else(|| self.exif(false, limit)) else { return };
        if format == ImageFormat::WebP {
            write_webp_exif(encoded, &exif, width, height);
        } else {
            write_jpeg_exif(encoded, &exif);
        }
    }

    fn write_png(&self, encoded: &mut Vec<u8>) {
        let mut offset = PNG_SIGNATURE.len();
        loop {
            match png_chunk(encoded, offset) {
                Some((b"IDAT" | b"IEND", _)) => break,
                Some((_, chunk)) => offset += chunk.len(),
                None => return,
            }
        }
        let chunks: Vec<u8> = if self.png_chunks.is_empty() {
            self.texts
                .iter()
                .filter_map(|(key, value)| png_text_chunk(key, value.as_str()?))
                .flatten()
                .collect()
        } else {
            self.png_chunks.concat()
        };
        if chunks.len() <= self.limit {
            encoded.splice(offset..offset, chunks);
        }
    }

    /// The texts as an EXIF block, or none if it takes more than `limit`.
    fn exif(&self, with_workflow: bool, limit: usize) -> Option<Vec<u8>> {
        let mut texts = Vec::new();
        let mut comfy = |tag: u16, key: &str| {
            let text = self.text(key)?;
            texts.push((tag, format!("{key}:{text}\0").into_bytes()));
            Some(())
        };
        comfy(TAG_MODEL, "prompt");
        if with_workflow {
            let workflow = comfy(TAG_MAKE, "workflow");
            comfy(if workflow.is_some() { TAG_IMAGE_DESCRIPTION } else { TAG_MAKE }, "workflow_api");
        }
        texts.sort_by_key(|(tag, _)| *tag);

        let mut others = self.texts.iter().filter(|(key, _)| !COMFY_KEYS.contains(&key.as_str())).peekable();
        let novel_ai = self.texts.contains_key("Comment") || self.text("Software") == Some("NovelAI");
        let comment = match self.text("parameters") {
            Some(parameters) if !novel_ai && parameters.is_ascii() => Some([ASCII_COMMENT, parameters.as_bytes()].concat()),
            Some(parameters) if !novel_ai => Some(
                UNICODE_COMMENT.iter().copied().chain(parameters.encode_utf16().flat_map(u16::to_be_bytes)).collect(),
            ),
            _ if others.peek().is_none() => None,
            _ => Some(json_comment(others, limit)?),
        };
        (!texts.is_empty() || comment.is_some())
            .then(|| tiff(&texts, comment.as_deref()))
            .filter(|exif| exif.len() <= limit)
    }
}

/// Reads each member of an object as text, without building the values inside it.
struct JsonTexts<'m, 'a>(&'m mut GenerationMetadata<'a>);

impl<'de> Visitor<'de> for JsonTexts<'_, '_> {
    type Value = Vec<(String, String)>;

    fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("a JSON object")
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
        let mut texts = Vec::new();
        while let Some((key, value)) = map.next_entry::<String, &'de RawValue>()? {
            if !self.0.count(TEXT_OVERHEAD_BYTES) {
                return Err(A::Error::custom("too much metadata"));
            }
            match value.get() {
                "null" => {}
                json if json.starts_with('"') => {
                    texts.push((key, serde_json::from_str(json).map_err(A::Error::custom)?));
                }
                json => texts.push((key, json.to_owned())),
            }
        }
        Ok(texts)
    }
}

/// The kind of the chunk at `offset`, and the chunk with its length and checksum.
fn png_chunk(data: &[u8], offset: usize) -> Option<(&[u8; 4], &[u8])> {
    let header = data.get(offset..offset.checked_add(8)?)?;
    let length = u32::from_be_bytes(header[..4].try_into().ok()?) as usize;
    let chunk = data.get(offset..offset.checked_add(length)?.checked_add(12)?)?;
    Some((header[4..].try_into().ok()?, chunk))
}

fn split_at_nul(data: &[u8]) -> Option<(&[u8], &[u8])> {
    let end = data.iter().position(|byte| *byte == 0)?;
    Some((&data[..end], &data[end + 1..])).filter(|_| end > 0)
}

fn latin1(data: &[u8]) -> String {
    data.iter().map(|byte| char::from(*byte)).collect()
}

fn stealth_bytes(image: &RgbaImage) -> Option<Vec<u8>> {
    let (width, height) = image.dimensions();
    let pixels = u64::from(width) * u64::from(height);
    // A 15 byte signature and a 32 bit length come before the text.
    if height < 120 || pixels < 152 {
        return None;
    }
    let mut bits = (0..width).flat_map(|x| (0..height).map(move |y| image.get_pixel(x, y)[3] & 1));
    let mut bytes = |count: usize| -> Vec<u8> {
        (0..count).map(|_| bits.by_ref().take(8).fold(0, |byte, bit| byte << 1 | bit)).collect()
    };
    if bytes(15) != b"stealth_pngcomp" {
        return None;
    }
    let length = u32::from_be_bytes(bytes(4).try_into().ok()?);
    if length == 0 || length % 8 != 0 || 152 + u64::from(length) > pixels {
        return None;
    }
    Some(bytes(length as usize / 8))
}

struct Exif<'a> {
    data: &'a [u8],
    little_endian: bool,
}

impl<'a> Exif<'a> {
    fn new(data: &'a [u8]) -> Option<Self> {
        let little_endian = match data.get(..4)? {
            b"II\x2a\0" => true,
            b"MM\0\x2a" => false,
            _ => return None,
        };
        Some(Self { data, little_endian })
    }

    fn u16(&self, offset: usize) -> Option<u16> {
        let bytes = self.data.get(offset..offset.checked_add(2)?)?.try_into().ok()?;
        Some(if self.little_endian { u16::from_le_bytes(bytes) } else { u16::from_be_bytes(bytes) })
    }

    fn u32_of(&self, value: &[u8]) -> Option<u32> {
        let bytes = value.get(..4)?.try_into().ok()?;
        Some(if self.little_endian { u32::from_le_bytes(bytes) } else { u32::from_be_bytes(bytes) })
    }

    fn u32(&self, offset: usize) -> Option<u32> {
        self.u32_of(self.data.get(offset..)?)
    }

    /// The tags of a directory that hold bytes, text or one number.
    fn entries(&self, directory: Option<u32>) -> Vec<(u16, &'a [u8])> {
        let Some(directory) = directory.map(|offset| offset as usize) else { return Vec::new() };
        let count = self.u16(directory).unwrap_or(0) as usize;
        (0..count)
            .filter_map(|index| {
                let entry = directory + 2 + index * 12;
                let count = self.u32(entry + 4)? as usize;
                let size = match self.u16(entry + 2)? {
                    TYPE_LONG if count == 1 => 4,
                    1 | TYPE_ASCII | TYPE_UNDEFINED => count,
                    _ => return None,
                };
                let start = if size <= 4 { entry + 8 } else { self.u32(entry + 8)? as usize };
                Some((self.u16(entry)?, self.data.get(start..start.checked_add(size)?)?))
            })
            .collect()
    }
}

/// `texts` go to the first directory in tag order, `comment` to the Exif directory.
fn tiff(texts: &[(u16, Vec<u8>)], comment: Option<&[u8]>) -> Vec<u8> {
    fn entry(out: &mut Vec<u8>, tag: u16, kind: u16, count: usize, value: usize) {
        out.extend(tag.to_le_bytes());
        out.extend(kind.to_le_bytes());
        out.extend((count as u32).to_le_bytes());
        out.extend((value as u32).to_le_bytes());
    }
    fn padded(out: &mut Vec<u8>, data: &[u8]) {
        out.extend(data);
        out.resize(out.len().next_multiple_of(2), 0);
    }
    let count = texts.len() + usize::from(comment.is_some());
    let mut out = b"II\x2a\0\x08\0\0\0".to_vec();
    out.extend((count as u16).to_le_bytes());
    let mut value = 8 + 2 + count * 12 + 4;
    for (tag, text) in texts {
        entry(&mut out, *tag, TYPE_ASCII, text.len(), value);
        value += text.len().next_multiple_of(2);
    }
    if comment.is_some() {
        entry(&mut out, TAG_EXIF_IFD, TYPE_LONG, 1, value);
    }
    out.extend([0; 4]);
    for (_, text) in texts {
        padded(&mut out, text);
    }
    if let Some(comment) = comment {
        out.extend(1u16.to_le_bytes());
        entry(&mut out, TAG_USER_COMMENT, TYPE_UNDEFINED, comment.len(), value + 2 + 12 + 4);
        out.extend([0; 4]);
        padded(&mut out, comment);
    }
    out
}

/// NovelAI and Pillow read an ASCII comment, so other characters are escaped.
fn json_comment<'t>(texts: impl Iterator<Item = (&'t String, &'t Value)>, limit: usize) -> Option<Vec<u8>> {
    let mut comment = Limited { data: ASCII_COMMENT.to_vec(), limit };
    serde_json::Serializer::with_formatter(&mut comment, AsciiFormatter).collect_map(texts).ok()?;
    Some(comment.data)
}

struct AsciiFormatter;

impl serde_json::ser::Formatter for AsciiFormatter {
    fn write_string_fragment<W: ?Sized + Write>(&mut self, writer: &mut W, fragment: &str) -> io::Result<()> {
        for character in fragment.chars() {
            if character.is_ascii() {
                writer.write_all(&[character as u8])?;
            } else {
                for unit in character.encode_utf16(&mut [0; 2]) {
                    write!(writer, "\\u{unit:04x}")?;
                }
            }
        }
        Ok(())
    }
}

/// Fails instead of growing past `limit`, which escaped text can do many times over.
struct Limited {
    data: Vec<u8>,
    limit: usize,
}

impl Write for Limited {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        if self.data.len() + data.len() > self.limit {
            return Err(io::ErrorKind::OutOfMemory.into());
        }
        self.data.extend(data);
        Ok(data.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn png_text_chunk(key: &str, text: &str) -> Option<Vec<u8>> {
    if key.is_empty() || key.len() > 79 || !key.is_ascii() {
        return None;
    }
    let (kind, separator): (_, &[u8]) = if text.is_ascii() { (b"tEXt", &[0]) } else { (b"iTXt", &[0; 5]) };
    let body = [kind, key.as_bytes(), separator, text.as_bytes()].concat();
    let length = u32::try_from(body.len() - 4).ok()?;
    Some([&length.to_be_bytes()[..], &body, &crc32fast::hash(&body).to_be_bytes()].concat())
}

fn write_webp_exif(encoded: &mut Vec<u8>, exif: &[u8], width: u32, height: u32) {
    if encoded.len() < 30 || &encoded[..4] != b"RIFF" || &encoded[8..12] != b"WEBP" || width == 0 || height == 0 {
        return;
    }
    if &encoded[12..16] == b"VP8X" {
        encoded[20] |= 0x08;
    } else {
        // Only the extended container holds an EXIF chunk.
        let mut header = b"VP8X\x0a\0\0\0\x08\0\0\0".to_vec();
        header.extend(&(width - 1).to_le_bytes()[..3]);
        header.extend(&(height - 1).to_le_bytes()[..3]);
        encoded.splice(12..12, header);
    }
    encoded.resize(encoded.len().next_multiple_of(2), 0);
    encoded.extend(b"EXIF");
    encoded.extend((exif.len() as u32).to_le_bytes());
    encoded.extend(exif);
    encoded.resize(encoded.len().next_multiple_of(2), 0);
    let size = (encoded.len() - 8) as u32;
    encoded[4..8].copy_from_slice(&size.to_le_bytes());
}

fn write_jpeg_exif(encoded: &mut Vec<u8>, exif: &[u8]) {
    if !encoded.starts_with(&[0xff, 0xd8]) {
        return;
    }
    // The JFIF segment stays first.
    let offset = match encoded.get(2..6) {
        Some([0xff, 0xe0, high, low]) => 4 + usize::from(u16::from_be_bytes([*high, *low])),
        _ => 2,
    };
    if offset > encoded.len() {
        return;
    }
    let length = (exif.len() + 2 + 6) as u16;
    let segment = [&[0xff, 0xe1], &length.to_be_bytes()[..], b"Exif\0\0", exif].concat();
    encoded.splice(offset..offset, segment);
}

#[cfg(test)]
mod tests {
    use super::*;

    struct PastLimit;

    impl Read for PastLimit {
        fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
            panic!("inflated past the limit");
        }
    }

    #[test]
    fn inflating_stops_at_the_limit() {
        let mut metadata = GenerationMetadata { limit: 100, ..Default::default() };
        assert!(metadata.count(40));
        assert!(metadata.inflate((&[0; 61][..]).chain(PastLimit)).is_none());
        assert!(!metadata.count(0));
    }
}
