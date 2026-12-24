//! Carries the generation metadata of an image (NovelAI, ComfyUI, WebUI) over to its re-encoded copy.

use flate2::read::{GzDecoder, ZlibDecoder};
use image::{DynamicImage, ImageDecoder, ImageFormat, RgbaImage};
use serde_json::{Map, Value};
use std::io::Read;

const PNG_SIGNATURE: &[u8] = b"\x89PNG\r\n\x1a\n";
const MAX_INFLATED_TEXT_BYTES: u64 = 16 * 1024 * 1024;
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
}

impl<'a> GenerationMetadata<'a> {
    /// `decoder` reads `data`.
    pub(super) fn read(data: &'a [u8], decoder: &mut impl ImageDecoder) -> Self {
        let mut metadata = Self::default();
        if data.starts_with(PNG_SIGNATURE) {
            metadata.read_png_texts(data);
        } else if let Ok(Some(exif)) = decoder.exif_metadata() {
            metadata.read_exif(exif.strip_prefix(b"Exif\0\0").unwrap_or(&exif));
        }
        metadata
    }

    pub(super) fn is_empty(&self) -> bool {
        self.texts.is_empty() && self.png_chunks.is_empty()
    }

    fn insert(&mut self, key: &str, text: String) {
        self.texts.insert(key.to_owned(), Value::String(text));
    }

    fn insert_object(&mut self, object: Map<String, Value>) {
        for (key, value) in object {
            match value {
                Value::Null => {}
                Value::String(_) => {
                    self.texts.insert(key, value);
                }
                value => {
                    self.texts.insert(key, Value::String(value.to_string()));
                }
            }
        }
    }

    fn text(&self, key: &str) -> Option<&str> {
        self.texts.get(key).and_then(Value::as_str)
    }

    fn read_png_texts(&mut self, data: &'a [u8]) {
        let mut offset = PNG_SIGNATURE.len();
        while let Some((kind, chunk)) = png_chunk(data, offset) {
            let payload = &chunk[8..chunk.len() - 4];
            match kind {
                b"tEXt" => {
                    self.png_chunks.push(chunk);
                    if let Some((key, text)) = split_at_nul(payload) {
                        self.insert(&latin1(key), latin1(text));
                    }
                }
                b"iTXt" => {
                    self.png_chunks.push(chunk);
                    if let Some((key, text)) = international_text(payload) {
                        self.insert(&key, text);
                    }
                }
                b"IEND" => return,
                _ => {}
            }
            offset += chunk.len();
        }
    }

    /// NovelAI also hides its text in the lowest alpha bits, column by column.
    pub(super) fn read_stealth(&mut self, image: &DynamicImage) {
        if let Some(object) = image.as_rgba8().and_then(stealth_texts) {
            self.insert_object(object);
        }
    }

    fn read_exif(&mut self, data: &[u8]) {
        let Some(exif) = Exif::new(data) else { return };
        let mut exif_ifd = None;
        for (tag, value) in exif.entries(exif.u32(4)) {
            match tag {
                TAG_EXIF_IFD => exif_ifd = exif.u32_of(value),
                TAG_IMAGE_DESCRIPTION | TAG_MAKE | TAG_MODEL => {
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
        if let Ok(Value::Object(object)) = serde_json::from_str(&text) {
            self.insert_object(object);
        } else if text.contains("Steps: ") {
            // Cameras write other comments here.
            self.insert("parameters", text);
        }
    }

    /// Adds the metadata to an encoded image. A JPEG holds up to 64 KB, so a workflow that does
    /// not fit is left out, and then everything.
    pub(super) fn write_to(&self, encoded: &mut Vec<u8>, format: ImageFormat, width: u32, height: u32) {
        match format {
            ImageFormat::Png => self.write_png(encoded),
            ImageFormat::WebP => {
                if let Some(exif) = self.exif(true) {
                    write_webp_exif(encoded, &exif, width, height);
                }
            }
            ImageFormat::Jpeg => {
                let fits = |exif: &Vec<u8>| exif.len() <= MAX_JPEG_EXIF_BYTES;
                if let Some(exif) = self.exif(true).filter(fits).or_else(|| self.exif(false).filter(fits)) {
                    write_jpeg_exif(encoded, &exif);
                }
            }
            _ => {}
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
        let chunks = if self.png_chunks.is_empty() {
            self.texts
                .iter()
                .filter_map(|(key, value)| png_text_chunk(key, value.as_str()?))
                .flatten()
                .collect()
        } else {
            self.png_chunks.concat()
        };
        encoded.splice(offset..offset, chunks);
    }

    fn exif(&self, with_workflow: bool) -> Option<Vec<u8>> {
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

        let mut others = self.texts.clone();
        others.retain(|key, _| !COMFY_KEYS.contains(&key.as_str()));
        let novel_ai = others.contains_key("Comment") || self.text("Software") == Some("NovelAI");
        let comment = match self.text("parameters") {
            Some(parameters) if !novel_ai && parameters.is_ascii() => Some([ASCII_COMMENT, parameters.as_bytes()].concat()),
            Some(parameters) if !novel_ai => Some(
                UNICODE_COMMENT.iter().copied().chain(parameters.encode_utf16().flat_map(u16::to_be_bytes)).collect(),
            ),
            _ if others.is_empty() => None,
            _ => Some([ASCII_COMMENT, ascii_json(&Value::Object(others)).as_bytes()].concat()),
        };
        (!texts.is_empty() || comment.is_some()).then(|| tiff(&texts, comment.as_deref()))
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

fn inflate(reader: impl Read) -> Option<Vec<u8>> {
    let mut text = Vec::new();
    let read = reader.take(MAX_INFLATED_TEXT_BYTES + 1).read_to_end(&mut text).ok()?;
    (read as u64 <= MAX_INFLATED_TEXT_BYTES).then_some(text)
}

fn international_text(payload: &[u8]) -> Option<(String, String)> {
    let (key, rest) = split_at_nul(payload)?;
    let [compressed, method, rest @ ..] = rest else { return None };
    let mut names = rest.splitn(3, |byte| *byte == 0);
    let text = names.by_ref().nth(2)?;
    let text = match (compressed, method) {
        (0, _) => String::from_utf8_lossy(text).into_owned(),
        (1, 0) => String::from_utf8_lossy(&inflate(ZlibDecoder::new(text))?).into_owned(),
        _ => return None,
    };
    Some((latin1(key), text))
}

fn stealth_texts(image: &RgbaImage) -> Option<Map<String, Value>> {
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
    let text = inflate(GzDecoder::new(&bytes(length as usize / 8)[..]))?;
    match serde_json::from_slice(&text) {
        Ok(Value::Object(object)) => Some(object),
        _ => None,
    }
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
fn ascii_json(value: &Value) -> String {
    let mut out = String::new();
    for character in value.to_string().chars() {
        if character.is_ascii() {
            out.push(character);
        } else {
            for unit in character.encode_utf16(&mut [0; 2]) {
                out.push_str(&format!("\\u{unit:04x}"));
            }
        }
    }
    out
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
