use super::{
    character_json_export::{self, JsonAssetSource, FALLBACK_PORTRAIT},
    available_payload::open_available_payload,
    error::{
        asset_missing, cancelled, destination_error_with, invalid_input, io_error, job_error,
        store_error,
    },
    JobControl, JobPhase, JobProgress, JobResultSummary, NativeJobError,
};
use crate::asset_repository::PayloadCas;
use crate::import_export_jobs::png_card::PngCardLimits;
use crate::persistent_store::{
    export::{self, destination},
    PreparedRisuSaveExport, StoreResult,
};
#[cfg(test)]
use base64::Engine as _;
use base64::{engine::general_purpose::STANDARD, write::EncoderWriter};
use image::{metadata::Orientation, ImageDecoder, ImageEncoder};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::cell::RefCell;
use std::fs::{self, OpenOptions};
use std::io::{self, BufWriter, Cursor, Read, Write};
use std::path::Path;
use uuid::Uuid;

const PNG_SIGNATURE: &[u8; 8] = b"\x89PNG\r\n\x1a\n";
const MAX_PNG_CHUNK_BYTES: usize = i32::MAX as usize;

#[derive(Clone, Copy)]
struct PngExportLimits {
    max_input_bytes: usize,
    max_dimension: u32,
    max_pixels: u64,
    max_alloc: u64,
}

impl Default for PngExportLimits {
    fn default() -> Self {
        Self {
            max_input_bytes: 50 * 1024 * 1024,
            max_dimension: 8_192,
            max_pixels: 40_000_000,
            max_alloc: 256 * 1024 * 1024,
        }
    }
}

#[derive(Clone, Copy)]
struct ParsedPngChunk<'a> {
    kind: [u8; 4],
    data: &'a [u8],
}

fn parse_chunks(bytes: &[u8]) -> Result<Vec<ParsedPngChunk<'_>>, NativeJobError> {
    if bytes.len() < PNG_SIGNATURE.len() || &bytes[..PNG_SIGNATURE.len()] != PNG_SIGNATURE {
        return Err(invalid_input("character portrait is not a PNG"));
    }
    let mut offset = PNG_SIGNATURE.len();
    let mut chunks = Vec::new();
    let mut seen_ihdr = false;
    let mut seen_idat = false;
    while offset < bytes.len() {
        let header_end = offset
            .checked_add(8)
            .ok_or_else(|| invalid_input("PNG chunk offset overflow"))?;
        if header_end > bytes.len() {
            return Err(invalid_input("truncated PNG chunk header"));
        }
        let length = u32::from_be_bytes(bytes[offset..offset + 4].try_into().unwrap()) as usize;
        if length > MAX_PNG_CHUNK_BYTES {
            return Err(NativeJobError::too_large("card", "PNG chunk exceeds its length limit"));
        }
        let kind: [u8; 4] = bytes[offset + 4..header_end].try_into().unwrap();
        if !kind.iter().all(u8::is_ascii_alphabetic) {
            return Err(invalid_input("PNG chunk type contains non-letter bytes"));
        }
        let data_end = header_end
            .checked_add(length)
            .ok_or_else(|| invalid_input("PNG chunk length overflow"))?;
        let chunk_end = data_end
            .checked_add(4)
            .ok_or_else(|| invalid_input("PNG chunk length overflow"))?;
        if chunk_end > bytes.len() {
            return Err(invalid_input("truncated PNG chunk data"));
        }
        if chunks.is_empty() && kind != *b"IHDR" {
            return Err(invalid_input("PNG IHDR must be first"));
        }
        if kind == *b"IHDR" {
            if seen_ihdr || length != 13 {
                return Err(invalid_input("invalid PNG IHDR"));
            }
            seen_ihdr = true;
        }
        if kind == *b"IDAT" {
            seen_idat = true;
        }
        if kind == *b"IEND" && length != 0 {
            return Err(invalid_input("invalid PNG IEND"));
        }
        let mut crc = crc32fast::Hasher::new();
        crc.update(&kind);
        crc.update(&bytes[header_end..data_end]);
        let expected = u32::from_be_bytes(bytes[data_end..chunk_end].try_into().unwrap());
        if crc.finalize() != expected {
            return Err(invalid_input(format!(
                "PNG chunk CRC mismatch for {}",
                String::from_utf8_lossy(&kind)
            )));
        }
        chunks.push(ParsedPngChunk {
            kind,
            data: &bytes[header_end..data_end],
        });
        offset = chunk_end;
        if kind == *b"IEND" {
            if offset != bytes.len() {
                return Err(invalid_input("PNG contains data after IEND"));
            }
            break;
        }
    }
    if !seen_ihdr || !seen_idat || chunks.last().map(|chunk| chunk.kind) != Some(*b"IEND") {
        return Err(invalid_input("PNG is missing required image chunks"));
    }
    Ok(chunks)
}

fn prepare_png_portrait(
    bytes: Vec<u8>,
    limits: PngExportLimits,
    is_cancelled: impl Fn() -> bool,
) -> Result<Vec<u8>, NativeJobError> {
    if is_cancelled() {
        return Err(cancelled("PNG export cancelled before portrait decoding"));
    }
    if bytes.len() > limits.max_input_bytes {
        return Err(NativeJobError::too_large("card", "character portrait exceeds the PNG input limit"));
    }
    if bytes.starts_with(PNG_SIGNATURE) {
        // PNG card export changes metadata only. Validate every image row
        // without allocating a full decoded surface or limiting its pixel count.
        parse_chunks(&bytes)?;
        let mut decoder = png::Decoder::new(Cursor::new(bytes.as_slice()));
        decoder.set_limits(png::Limits { bytes: (limits.max_alloc / 2) as usize });
        decoder.set_ignore_text_chunk(true);
        decoder.set_ignore_iccp_chunk(true);
        let decode_error = |error: png::DecodingError| match error {
            png::DecodingError::LimitsExceeded => NativeJobError::too_large("card", "PNG validation exceeds its memory limit"),
            error => invalid_input(format!("character portrait is invalid: {error}")),
        };
        let mut reader = decoder.read_info().map_err(decode_error)?;
        if reader.output_line_size(reader.info().width).is_none_or(|bytes| bytes as u64 > limits.max_alloc / 4) {
            return Err(NativeJobError::too_large("card", "PNG row exceeds its memory limit"));
        }
        loop {
            if is_cancelled() { return Err(cancelled("PNG export cancelled during portrait validation")); }
            if reader.next_row().map_err(decode_error)?.is_none() { break; }
        }
        reader.finish().map_err(decode_error)?;
        drop(reader);
        return Ok(bytes);
    }
    let mut reader = image::ImageReader::new(Cursor::new(bytes.as_slice()))
        .with_guessed_format()
        .map_err(|error| invalid_input(format!("character portrait is invalid: {error}")))?;
    let format = reader.format().ok_or_else(|| invalid_input("character portrait format is unsupported"))?;
    // WebP metadata is allocated at its declared size before the decoder reads it.
    let has_metadata = format != image::ImageFormat::WebP
        || !crate::native_media::webp_declares_past_end(&mut Cursor::new(bytes.as_slice())).unwrap_or(true);
    let mut image_limits = image::Limits::default();
    image_limits.max_image_width = Some(limits.max_dimension);
    image_limits.max_image_height = Some(limits.max_dimension);
    image_limits.max_alloc = Some(limits.max_alloc);
    reader.limits(image_limits);
    let mut decoder = reader
        .into_decoder()
        .map_err(portrait_decode_error)?;
    let (width, height) = decoder.dimensions();
    if width == 0 || height == 0 { return Err(invalid_input("character portrait dimensions are invalid")); }
    if width > limits.max_dimension
        || height > limits.max_dimension
        || u64::from(width).saturating_mul(u64::from(height)) > limits.max_pixels
    {
        return Err(NativeJobError::too_large("card", "character portrait dimensions exceed the PNG limit"));
    }
    let (orientation, icc) = if has_metadata {
        (decoder.orientation().unwrap_or(Orientation::NoTransforms), decoder.icc_profile().ok().flatten())
    } else {
        (Orientation::NoTransforms, None)
    };
    let mut decoded = image::DynamicImage::from_decoder(decoder)
        .map_err(portrait_decode_error)?;
    if is_cancelled() {
        return Err(cancelled("PNG export cancelled before portrait encoding"));
    }
    decoded.apply_orientation(orientation);
    // A PNG of RGB pixels can only carry a profile for that color space.
    let icc = icc.filter(|profile| decoded.color().has_color() && profile.get(16..20) == Some(b"RGB "));
    let rgba = decoded.into_rgba8();
    let mut png = Vec::new();
    let mut encoder = image::codecs::png::PngEncoder::new(&mut png);
    if let Some(profile) = icc {
        encoder.set_icc_profile(profile)
            .map_err(|error| invalid_input(format!("character portrait cannot be encoded: {error}")))?;
    }
    encoder
        .write_image(
            rgba.as_raw(),
            rgba.width(),
            rgba.height(),
            image::ExtendedColorType::Rgba8,
        )
        .map_err(|error| invalid_input(format!("character portrait cannot be encoded: {error}")))?;
    if png.len() > limits.max_input_bytes {
        return Err(NativeJobError::too_large("card", "encoded PNG portrait exceeds its byte limit"));
    }
    Ok(png)
}

fn portrait_decode_error(error: image::ImageError) -> NativeJobError {
    if matches!(error, image::ImageError::Limits(_)) {
        NativeJobError::too_large("card", "character portrait exceeds the PNG decode limit")
    } else {
        invalid_input(format!("character portrait is invalid: {error}"))
    }
}

#[cfg(test)]
fn write_png_card(
    portrait: &mut impl Read,
    output: &mut impl Write,
    metadata: &[u8],
    assets: &[(String, Vec<u8>)],
    is_cancelled: impl Fn() -> bool,
) -> Result<(), NativeJobError> {
    let mut bytes = Vec::new();
    portrait
        .take((PngExportLimits::default().max_input_bytes + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(io_error)?;
    let bytes = prepare_png_portrait(bytes, PngExportLimits::default(), &is_cancelled)?;
    let chunks = parse_chunks(&bytes)?;
    output.write_all(PNG_SIGNATURE).map_err(io_error)?;
    for chunk in chunks {
        if is_cancelled() {
            return Err(cancelled("PNG export cancelled while writing chunks"));
        }
        if chunk.kind == *b"IEND" {
            write_base64_text_chunk(output, "ccv3", metadata, &is_cancelled)?;
            for (reference, payload) in assets {
                if reference.is_empty() || reference.as_bytes().len() > 60 {
                    return Err(invalid_input("PNG asset reference is invalid"));
                }
                write_text_chunk(
                    output,
                    &format!("chara-ext-asset_:{reference}"),
                    &STANDARD.encode(payload),
                )?;
            }
            write_chunk(output, &chunk.kind, chunk.data)?;
            continue;
        }
        if chunk.kind == *b"tEXt" && owned_text_chunk(chunk.data) {
            continue;
        }
        write_chunk(output, &chunk.kind, chunk.data)?;
    }
    Ok(())
}

pub(crate) fn export_character_png(
    prepared: PreparedRisuSaveExport,
    character_id: &str,
    metadata: Value,
    owned_directory: &Path,
    handoff_directory: &Path,
    destination_path: Option<&Path>,
    job: &JobControl,
    rendition: Option<&super::portrait_rendition::PortraitRendition>,
) -> Result<JobResultSummary, NativeJobError> {
    export_character_png_with_release(
        prepared,
        character_id,
        metadata,
        owned_directory,
        handoff_directory,
        destination_path,
        job,
        PngCardLimits::default(),
        PreparedRisuSaveExport::release_reader,
        rendition,
    )
}

#[allow(clippy::too_many_arguments)]
fn export_character_png_with_release<F>(
    mut prepared: PreparedRisuSaveExport,
    character_id: &str,
    mut metadata: Value,
    owned_directory: &Path,
    handoff_directory: &Path,
    destination_path: Option<&Path>,
    job: &JobControl,
    limits: PngCardLimits,
    release_reader: F,
    rendition: Option<&super::portrait_rendition::PortraitRendition>,
) -> Result<JobResultSummary, NativeJobError>
where
    F: FnOnce(&mut PreparedRisuSaveExport) -> StoreResult<()>,
{
    let mut release_reader = Some(release_reader);
    let outcome = (|| {
        if job.is_cancel_requested() {
            return Err(cancelled("PNG export cancelled before encoding"));
        }
        job.start(JobPhase::WritingExport).map_err(job_error)?;
        let repository =
            PayloadCas::new(prepared.repository_root().map_err(store_error)?).map_err(io_error)?;
        let (portrait, mut sources) = {
            let reader = prepared.reader().map_err(store_error)?;
            let projected = export::projected_character(
                &reader.connection,
                &prepared.snapshots_dir,
                &reader.target,
                character_id,
            )
            .map_err(store_error)?;
            character_json_export::validate_metadata(&projected.value, character_id, &metadata)?;
            let sources = character_json_export::json_asset_sources(
                &projected.value,
                projected.additional_asset_entries.as_deref(),
                &metadata,
                reader,
                &repository,
                job,
            )?;
            let portrait = portrait_bytes(&projected.value, reader, &repository, job)?;
            let portrait = super::portrait_rendition::apply(portrait, rendition)?;
            (portrait, sources)
        };
        let assets = metadata
            .pointer_mut("/data/assets")
            .and_then(Value::as_array_mut)
            .ok_or_else(|| invalid_input("CCv3 assets must be an array"))?;
        for (asset, source) in assets.iter().zip(&mut sources) {
            if asset.get("uri").and_then(Value::as_str) == Some("ccdefault:") {
                *source = None;
            }
        }
        let mut next_reference = 0_u64;
        let references = sources
            .iter()
            .enumerate()
            .map(|(index, source)| {
                let Some(_) = source else { return Ok(None) };
                next_reference = next_reference
                    .checked_add(1)
                    .ok_or_else(|| invalid_input("PNG asset reference overflow"))?;
                let reference = next_reference.to_string();
                assets[index]
                    .as_object_mut()
                    .ok_or_else(|| invalid_input("CCv3 asset must be an object"))?
                    .insert(
                        "uri".to_owned(),
                        Value::String(format!("__asset:{reference}")),
                    );
                Ok(Some(reference))
            })
            .collect::<Result<Vec<_>, NativeJobError>>()?;
        if next_reference > limits.max_embedded_asset_count as u64 {
            return Err(NativeJobError::too_large("card", "PNG embedded asset count exceeds its limit"));
        }
        let embedded_asset_bytes = sources.iter().flatten().try_fold(
            0_u64,
            |total, source| -> Result<u64, NativeJobError> {
                let size = match source {
                    JsonAssetSource::Cas { size, .. } => *size,
                    JsonAssetSource::FallbackPortrait => FALLBACK_PORTRAIT.len() as u64,
                };
                if size > limits.max_embedded_asset_bytes {
                    return Err(NativeJobError::too_large("card", "PNG embedded asset exceeds the importer limit"));
                }
                total
                    .checked_add(size)
                    .ok_or_else(|| invalid_input("PNG embedded asset total length overflow"))
            },
        )?;
        if embedded_asset_bytes > limits.max_embedded_asset_total_bytes {
            return Err(NativeJobError::too_large("card", "PNG embedded asset total exceeds its limit"));
        }
        let metadata_length = serialized_json_length(&metadata)?;
        if metadata_length as u64 > limits.max_card_metadata_bytes {
            return Err(NativeJobError::too_large("card", "PNG card metadata exceeds the importer limit"));
        }
        let portrait = prepare_png_portrait(portrait, PngExportLimits::default(), || {
            job.is_cancel_requested()
        })?;
        let source = owned_directory.join("character.png");
        let file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&source)
            .map_err(io_error)?;
        let mut output = BufWriter::new(super::export::ProgressWriter::new(file, job));
        let chunks = parse_chunks(&portrait)?;
        output.write_all(PNG_SIGNATURE).map_err(io_error)?;
        let mut completed_items = 0_u64;
        let total_items = next_reference;
        for chunk in chunks {
            if job.is_cancel_requested() {
                return Err(cancelled("PNG export cancelled while writing chunks"));
            }
            if chunk.kind == *b"IEND" {
                write_base64_json_text_chunk(
                    &mut output,
                    "ccv3",
                    &metadata,
                    metadata_length,
                    &|| job.is_cancel_requested(),
                )?;
                for (source, reference) in sources.iter().zip(&references) {
                    let (Some(source), Some(reference)) = (source, reference) else {
                        continue;
                    };
                    write_asset_text_chunk(&mut output, reference, source, &repository, job)?;
                    completed_items += 1;
                    job.set_progress(JobProgress {
                        completed_bytes: 0,
                        total_bytes: None,
                        completed_items,
                        total_items: Some(total_items),
                    })
                    .map_err(job_error)?;
                }
                write_chunk(&mut output, &chunk.kind, chunk.data)?;
            } else if chunk.kind != *b"tEXt" || !owned_text_chunk(chunk.data) {
                write_chunk(&mut output, &chunk.kind, chunk.data)?;
            }
        }
        output.flush().map_err(io_error)?;
        output.get_ref().sync_all().map_err(io_error)?;
        drop(output);
        let source_bytes = fs::metadata(&source).map_err(io_error)?.len();
        if job.is_cancel_requested() {
            return Err(cancelled(
                "PNG export cancelled before destination publication",
            ));
        }
        release_reader.take().ok_or_else(|| {
            NativeJobError::new("store-error", "revision release was already used")
        })?(&mut prepared)
        .map_err(store_error)?;
        job.set_phase(JobPhase::PublishingDestination)
            .map_err(job_error)?;
        let (destination_root, destination_path, handoff_path) = match destination_path {
            Some(destination_path) => (
                destination_path.parent().ok_or_else(|| {
                    NativeJobError::new(
                        "invalid-destination",
                        "PNG destination directory is unavailable",
                    )
                })?,
                destination_path.to_owned(),
                None,
            ),
            None => {
                fs::create_dir_all(handoff_directory).map_err(io_error)?;
                let path =
                    handoff_directory.join(format!("risu-character-card-{}.png", Uuid::new_v4()));
                (
                    handoff_directory,
                    path.clone(),
                    Some(path.to_string_lossy().into_owned()),
                )
            }
        };
        let phase_failure = RefCell::new(None);
        let published = destination::write_character_card_destination_controlled(
            owned_directory,
            &source,
            destination_root,
            &destination_path,
            || job.is_cancel_requested() || phase_failure.borrow().is_some(),
            |progress| {
                if let Err(error) = job.set_export_bytes(progress.copied_bytes, Some(source_bytes)) {
                    *phase_failure.borrow_mut() = Some(error);
                }
            },
            || {
                if job.is_cancel_requested() || phase_failure.borrow().is_some() {
                    return Err(destination::DestinationWriteError::Cancelled);
                }
                job.set_phase(JobPhase::FinalizingExport).map_err(|error| {
                    *phase_failure.borrow_mut() = Some(error);
                    destination::DestinationWriteError::Cancelled
                })
            },
        )
        .map_err(|error| {
            phase_failure
                .into_inner()
                .map(job_error)
                .unwrap_or_else(|| destination_error(error))
        })?;
        Ok(JobResultSummary {
            export_exclusions: None,
            revision: prepared.revision,
            source_bytes: published.bytes,
            source_sha256: published.sha256,
            source_fingerprint_kind: crate::native_file_jobs::SourceFingerprintKind::WholeFileSha256,
            character_count: 1,
            preset_count: 0,
            warning_codes: Vec::new(),
            handoff_path,
            publication: None,
        })
    })();
    match release_reader.take() {
        Some(release_reader) => super::error::finish_with_release(
            outcome,
            release_reader(&mut prepared),
            "revision release failed",
        ),
        None => outcome,
    }
}

fn portrait_bytes(
    character: &Value,
    reader: &crate::persistent_store::RevisionReadLease,
    repository: &PayloadCas,
    job: &JobControl,
) -> Result<Vec<u8>, NativeJobError> {
    let Some(key) = character_json_export::available_portrait_key(character, reader, repository, job)? else {
        return Ok(FALLBACK_PORTRAIT.to_vec());
    };
    let alias =
        export::pinned_asset_alias(&reader.connection, &reader.target, key).map_err(store_error)?;
    let hash = alias
        .object_hash
        .ok_or_else(|| invalid_input("pinned character portrait has no native payload"))?;
    let size = u64::try_from(alias.size)
        .map_err(|_| invalid_input("pinned character portrait size is invalid"))?;
    if size > PngExportLimits::default().max_input_bytes as u64 {
        return Err(NativeJobError::too_large("card", "character portrait exceeds the PNG input limit"));
    }
    read_verified_object(repository, &hash, size, job)
}

fn read_verified_object(
    repository: &PayloadCas,
    hash: &str,
    size: u64,
    job: &JobControl,
) -> Result<Vec<u8>, NativeJobError> {
    let mut source = open_available_payload(repository, hash, job, io_error)?
        .ok_or_else(|| asset_missing("pinned character asset payload is missing"))?;
    super::verified_read::read_verified_bytes(
        &mut source,
        hash,
        size,
        job,
        &super::verified_read::VerifiedReadLabels {
            cancelled: "PNG export cancelled while reading an asset",
            capacity: "asset size does not fit this platform",
            size_changed: "pinned character asset size changed",
            hash_changed: "pinned character asset payload hash changed",
        },
    )
}

fn write_asset_text_chunk(
    output: &mut impl Write,
    reference: &str,
    source: &JsonAssetSource,
    repository: &PayloadCas,
    job: &JobControl,
) -> Result<(), NativeJobError> {
    let keyword = format!("chara-ext-asset_:{reference}");
    let (size, expected_hash, mut input): (u64, Option<&str>, Box<dyn Read>) = match source {
        JsonAssetSource::Cas { hash, size, .. } => (
            *size,
            Some(hash),
            Box::new(
                open_available_payload(repository, hash, job, io_error)?
                    .ok_or_else(|| asset_missing("pinned character asset payload is missing"))?,
            ),
        ),
        JsonAssetSource::FallbackPortrait => (
            FALLBACK_PORTRAIT.len() as u64,
            None,
            Box::new(Cursor::new(FALLBACK_PORTRAIT)),
        ),
    };
    if size > PngCardLimits::default().max_embedded_asset_bytes {
        return Err(NativeJobError::too_large("card", "PNG embedded asset exceeds the importer limit"));
    }
    let encoded = size
        .checked_add(2)
        .map(|value| value / 3)
        .and_then(|value| value.checked_mul(4))
        .ok_or_else(|| invalid_input("PNG embedded asset length overflow"))?;
    let data_length = u64::try_from(keyword.len() + 1)
        .unwrap()
        .checked_add(encoded)
        .and_then(|value| u32::try_from(value).ok())
        .ok_or_else(|| NativeJobError::too_large("card", "PNG embedded asset chunk exceeds its limit"))?;
    output
        .write_all(&data_length.to_be_bytes())
        .map_err(io_error)?;
    output.write_all(b"tEXt").map_err(io_error)?;
    let mut crc = crc32fast::Hasher::new();
    crc.update(b"tEXt");
    output.write_all(keyword.as_bytes()).map_err(io_error)?;
    output.write_all(&[0]).map_err(io_error)?;
    crc.update(keyword.as_bytes());
    crc.update(&[0]);
    let mut hasher = Sha256::new();
    let mut copied = 0_u64;
    let mut buffer = [0_u8; 64 * 1024];
    {
        let mut verifier = HashingWriter {
            output,
            crc: &mut crc,
        };
        let mut encoder = EncoderWriter::new(&mut verifier, &STANDARD);
        loop {
            if job.is_cancel_requested() {
                return Err(cancelled("PNG export cancelled while writing an asset"));
            }
            let read = input.read(&mut buffer).map_err(io_error)?;
            if read == 0 {
                break;
            }
            copied = copied
                .checked_add(read as u64)
                .ok_or_else(|| invalid_input("PNG asset size overflow"))?;
            if copied > size {
                return Err(invalid_input("pinned character asset size changed"));
            }
            hasher.update(&buffer[..read]);
            encoder.write_all(&buffer[..read]).map_err(io_error)?;
        }
        encoder.finish().map_err(io_error)?;
    }
    if copied != size || expected_hash.is_some_and(|hash| hex::encode(hasher.finalize()) != hash) {
        return Err(invalid_input("pinned character asset payload hash changed"));
    }
    output
        .write_all(&crc.finalize().to_be_bytes())
        .map_err(io_error)
}

struct HashingWriter<'a, W> {
    output: &'a mut W,
    crc: &'a mut crc32fast::Hasher,
}

impl<W: Write> Write for HashingWriter<'_, W> {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        let written = self.output.write(buffer)?;
        self.crc.update(&buffer[..written]);
        Ok(written)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.output.flush()
    }
}

fn destination_error(error: destination::DestinationWriteError) -> NativeJobError {
    destination_error_with(
        error,
        "PNG source is invalid",
        "PNG destination is invalid",
        "PNG export cancelled before destination replacement",
    )
}

fn owned_text_chunk(data: &[u8]) -> bool {
    let keyword = data.split(|byte| *byte == 0).next().unwrap_or_default();
    keyword == b"chara" || keyword == b"ccv3" || keyword.starts_with(b"chara-ext-asset_")
}

#[cfg(test)]
fn write_text_chunk(
    output: &mut impl Write,
    keyword: &str,
    value: &str,
) -> Result<(), NativeJobError> {
    if keyword.is_empty() || keyword.as_bytes().len() > 79 || keyword.as_bytes().contains(&0) {
        return Err(invalid_input("PNG text keyword is invalid"));
    }
    let mut data = Vec::with_capacity(keyword.len() + 1 + value.len());
    data.extend_from_slice(keyword.as_bytes());
    data.push(0);
    data.extend_from_slice(value.as_bytes());
    write_chunk(output, b"tEXt", &data)
}

#[cfg(test)]
fn write_base64_text_chunk(
    output: &mut impl Write,
    keyword: &str,
    value: &[u8],
    is_cancelled: &impl Fn() -> bool,
) -> Result<(), NativeJobError> {
    if keyword.is_empty() || keyword.as_bytes().len() > 79 || keyword.as_bytes().contains(&0) {
        return Err(invalid_input("PNG text keyword is invalid"));
    }
    let encoded = u64::try_from(value.len())
        .map_err(|_| invalid_input("PNG text payload length does not fit this platform"))?
        .checked_add(2)
        .map(|length| length / 3)
        .and_then(|length| length.checked_mul(4))
        .ok_or_else(|| invalid_input("PNG text payload length overflow"))?;
    let data_length = u64::try_from(keyword.len() + 1)
        .unwrap()
        .checked_add(encoded)
        .and_then(|length| u32::try_from(length).ok())
        .ok_or_else(|| NativeJobError::too_large("card", "PNG text chunk is too large"))?;
    output
        .write_all(&data_length.to_be_bytes())
        .map_err(io_error)?;
    output.write_all(b"tEXt").map_err(io_error)?;
    let mut crc = crc32fast::Hasher::new();
    crc.update(b"tEXt");
    output.write_all(keyword.as_bytes()).map_err(io_error)?;
    output.write_all(&[0]).map_err(io_error)?;
    crc.update(keyword.as_bytes());
    crc.update(&[0]);
    {
        let mut hashing = HashingWriter {
            output,
            crc: &mut crc,
        };
        let mut encoder = EncoderWriter::new(&mut hashing, &STANDARD);
        for chunk in value.chunks(64 * 1024) {
            if is_cancelled() {
                return Err(cancelled("PNG export cancelled while writing metadata"));
            }
            encoder.write_all(chunk).map_err(io_error)?;
        }
        encoder.finish().map_err(io_error)?;
    }
    output
        .write_all(&crc.finalize().to_be_bytes())
        .map_err(io_error)
}

#[derive(Default)]
struct CountingWriter {
    bytes: usize,
}

impl Write for CountingWriter {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        self.bytes = self
            .bytes
            .checked_add(buffer.len())
            .ok_or_else(|| io::Error::other("serialized JSON length overflow"))?;
        Ok(buffer.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn serialized_json_length(value: &Value) -> Result<usize, NativeJobError> {
    let mut counter = CountingWriter::default();
    serde_json::to_writer(&mut counter, value)
        .map_err(|error| invalid_input(format!("CCv3 metadata cannot be encoded: {error}")))?;
    Ok(counter.bytes)
}

fn write_base64_json_text_chunk(
    output: &mut impl Write,
    keyword: &str,
    value: &Value,
    value_length: usize,
    is_cancelled: &impl Fn() -> bool,
) -> Result<(), NativeJobError> {
    if keyword.is_empty() || keyword.as_bytes().len() > 79 || keyword.as_bytes().contains(&0) {
        return Err(invalid_input("PNG text keyword is invalid"));
    }
    let encoded = u64::try_from(value_length)
        .map_err(|_| invalid_input("PNG text payload length does not fit this platform"))?
        .checked_add(2)
        .map(|length| length / 3)
        .and_then(|length| length.checked_mul(4))
        .ok_or_else(|| invalid_input("PNG text payload length overflow"))?;
    let data_length = u64::try_from(keyword.len() + 1)
        .unwrap()
        .checked_add(encoded)
        .and_then(|length| u32::try_from(length).ok())
        .ok_or_else(|| NativeJobError::too_large("card", "PNG text chunk is too large"))?;
    output
        .write_all(&data_length.to_be_bytes())
        .map_err(io_error)?;
    output.write_all(b"tEXt").map_err(io_error)?;
    let mut crc = crc32fast::Hasher::new();
    crc.update(b"tEXt");
    output.write_all(keyword.as_bytes()).map_err(io_error)?;
    output.write_all(&[0]).map_err(io_error)?;
    crc.update(keyword.as_bytes());
    crc.update(&[0]);
    {
        if is_cancelled() {
            return Err(cancelled("PNG export cancelled while writing metadata"));
        }
        let mut hashing = HashingWriter {
            output,
            crc: &mut crc,
        };
        let mut encoder = EncoderWriter::new(&mut hashing, &STANDARD);
        serde_json::to_writer(&mut encoder, value).map_err(|error| {
            if let Some(kind) = error.io_error_kind() {
                io_error(io::Error::new(kind, error))
            } else {
                invalid_input(format!("CCv3 metadata cannot be encoded: {error}"))
            }
        })?;
        encoder.finish().map_err(io_error)?;
        if is_cancelled() {
            return Err(cancelled("PNG export cancelled while writing metadata"));
        }
    }
    output
        .write_all(&crc.finalize().to_be_bytes())
        .map_err(io_error)
}

fn write_chunk(output: &mut impl Write, kind: &[u8; 4], data: &[u8]) -> Result<(), NativeJobError> {
    let length = u32::try_from(data.len()).map_err(|_| NativeJobError::too_large("card", "PNG chunk is too large"))?;
    output.write_all(&length.to_be_bytes()).map_err(io_error)?;
    output.write_all(kind).map_err(io_error)?;
    output.write_all(data).map_err(io_error)?;
    let mut crc = crc32fast::Hasher::new();
    crc.update(kind);
    crc.update(data);
    output
        .write_all(&crc.finalize().to_be_bytes())
        .map_err(io_error)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::asset_repository::PayloadCas;
    use crate::import_export_jobs::png_card::{parse_png_card, PngCardLimits};
    use crate::native_file_jobs::{JobKind, JobRegistry};
    use crate::persistent_store::{AssetAlias, PersistentStore, StoreError};
    use base64::engine::general_purpose::STANDARD;
    use serde_json::json;
    use std::cell::Cell;
    use std::io::Cursor;
    use tempfile::TempDir;

    fn chunk(kind: &[u8; 4], data: &[u8]) -> Vec<u8> {
        let mut bytes = Vec::new();
        bytes.extend_from_slice(&(data.len() as u32).to_be_bytes());
        bytes.extend_from_slice(kind);
        bytes.extend_from_slice(data);
        let mut crc = crc32fast::Hasher::new();
        crc.update(kind);
        crc.update(data);
        bytes.extend_from_slice(&crc.finalize().to_be_bytes());
        bytes
    }

    fn synthetic_png() -> Vec<u8> {
        let mut bytes = Vec::new();
        image::codecs::png::PngEncoder::new(&mut bytes)
            .write_image(&[17, 34, 51, 255], 1, 1, image::ExtendedColorType::Rgba8)
            .unwrap();
        bytes
    }

    fn before_iend(mut png: Vec<u8>, additions: &[Vec<u8>]) -> Vec<u8> {
        let iend = png.len() - 12;
        let tail = png.split_off(iend);
        for addition in additions {
            png.extend_from_slice(addition);
        }
        png.extend_from_slice(&tail);
        png
    }

    #[test]
    fn replaces_only_owned_text_chunks_and_writes_valid_ordered_crcs() {
        let base = before_iend(
            synthetic_png(),
            &[
                chunk(b"tEXt", b"keep\0safe"),
                chunk(b"tEXt", b"chara\0old"),
                chunk(b"tEXt", b"ccv3\0old"),
                chunk(b"tEXt", b"chara-ext-asset_:old\0b2xk"),
            ],
        );
        let metadata = br#"{"spec":"chara_card_v3","spec_version":"3.0","data":{"name":"Card"}}"#;
        let assets = vec![
            ("7".to_owned(), b"first".to_vec()),
            ("8".to_owned(), Vec::new()),
        ];

        let mut output = Vec::new();
        write_png_card(
            &mut Cursor::new(base),
            &mut output,
            metadata,
            &assets,
            || false,
        )
        .unwrap();

        let parsed = parse_chunks(&output).unwrap();
        let texts = parsed
            .iter()
            .filter(|chunk| chunk.kind == *b"tEXt")
            .map(|chunk| chunk.data.to_vec())
            .collect::<Vec<_>>();
        assert_eq!(texts[0], b"keep\0safe");
        assert_eq!(
            texts[1],
            [b"ccv3\0".as_slice(), STANDARD.encode(metadata).as_bytes()].concat()
        );
        assert_eq!(
            texts[2],
            [
                b"chara-ext-asset_:7\0".as_slice(),
                STANDARD.encode(b"first").as_bytes()
            ]
            .concat()
        );
        assert_eq!(texts[3], b"chara-ext-asset_:8\0");
        assert_eq!(parsed.last().unwrap().kind, *b"IEND");
    }

    #[test]
    fn boundedly_reencodes_a_non_png_portrait() {
        let image = image::RgbaImage::from_pixel(2, 2, image::Rgba([9, 8, 7, 255]));
        let mut webp = Vec::new();
        image::DynamicImage::ImageRgba8(image)
            .write_to(&mut Cursor::new(&mut webp), image::ImageFormat::WebP)
            .unwrap();
        let refused = prepare_png_portrait(webp.clone(), PngExportLimits { max_dimension: 1, ..PngExportLimits::default() }, || false).unwrap_err();
        assert_eq!(refused.code, "payload-too-large");
        let png = prepare_png_portrait(webp, PngExportLimits::default(), || false).unwrap();
        assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");
        assert!(parse_chunks(&png).is_ok());
    }

    #[test]
    fn a_reencoded_portrait_stays_upright_and_keeps_its_color_profile() {
        let picture = image::RgbImage::from_fn(24, 16, |x, y| image::Rgb([(x * 10) as u8, (y * 15) as u8, 90]));
        // Larger than one JPEG segment, and it does not compress.
        let mut profile: Vec<u8> = (0..300_000_u32).map(|i| (i.wrapping_mul(2_654_435_761) >> 24) as u8).collect();
        profile[16..20].copy_from_slice(b"RGB ");
        let mut jpeg = Vec::new();
        let mut encoder = image::codecs::jpeg::JpegEncoder::new(&mut jpeg);
        encoder.set_icc_profile(profile.clone()).unwrap();
        encoder.write_image(picture.as_raw(), 24, 16, image::ExtendedColorType::Rgb8).unwrap();
        let upright = image::imageops::rotate90(&image::load_from_memory(&jpeg).unwrap().into_rgb8());
        let portrait = crate::native_media::tests::with_exif_orientation(jpeg, 6);

        let png = prepare_png_portrait(portrait, PngExportLimits::default(), || false).unwrap();
        assert_eq!(image::load_from_memory(&png).unwrap().into_rgb8(), upright);
        let mut decoder = image::codecs::png::PngDecoder::new(Cursor::new(png.as_slice())).unwrap();
        assert_eq!(decoder.icc_profile().unwrap(), Some(profile));
    }

    #[test]
    fn valid_png_portrait_reuses_its_owned_buffer() {
        let png = synthetic_png();
        let pointer = png.as_ptr();
        let limits = PngExportLimits { max_pixels: 1, max_dimension: 1, ..PngExportLimits::default() };
        let prepared = prepare_png_portrait(png, limits, || false).unwrap();
        assert_eq!(prepared.as_ptr(), pointer);
        assert!(parse_chunks(&prepared).is_ok());
    }

    #[test]
    fn png_row_validation_keeps_memory_and_cancellation_limits() {
        let checks = std::cell::Cell::new(0);
        let error = prepare_png_portrait(synthetic_png(), PngExportLimits::default(), || {
            checks.set(checks.get() + 1);
            checks.get() > 1
        }).unwrap_err();
        assert_eq!(error.code, "cancelled");
        let limits = PngExportLimits { max_alloc: 1, ..PngExportLimits::default() };
        assert!(prepare_png_portrait(synthetic_png(), limits, || false).is_err());
    }

    #[test]
    fn valid_png_passthrough_still_rejects_corrupt_image_data() {
        let mut png = synthetic_png();
        let mut offset = PNG_SIGNATURE.len();
        loop {
            let length = u32::from_be_bytes(png[offset..offset + 4].try_into().unwrap()) as usize;
            let kind: [u8; 4] = png[offset + 4..offset + 8].try_into().unwrap();
            let data_start = offset + 8;
            let data_end = data_start + length;
            if kind == *b"IDAT" {
                png[data_start] ^= 0xff;
                let mut crc = crc32fast::Hasher::new();
                crc.update(&kind);
                crc.update(&png[data_start..data_end]);
                png[data_end..data_end + 4].copy_from_slice(&crc.finalize().to_be_bytes());
                break;
            }
            offset = data_end + 4;
        }
        assert!(parse_chunks(&png).is_ok());
        assert!(prepare_png_portrait(png, PngExportLimits::default(), || false).is_err());
    }

    fn alias(key: &str, bytes: &[u8], ext: &str, cas: &PayloadCas) -> AssetAlias {
        let payload = cas.prepare_bytes(bytes).unwrap();
        AssetAlias {
            key: key.to_owned(),
            object_hash: Some(payload.content_hash),
            kind: "asset".to_owned(),
            size: payload.byte_size as i64,
            mime: "image/png".to_owned(),
            name: key.to_owned(),
            ext: ext.to_owned(),
            inlay_type: None,
            width: None,
            height: None,
            metadata: json!({}),
        }
    }

    fn publication_fixture() -> (TempDir, PersistentStore, i64, Value) {
        let directory = TempDir::new().unwrap();
        let mut store = PersistentStore::open(directory.path()).unwrap();
        let cas = PayloadCas::new(directory.path()).unwrap();
        let portrait = alias("assets/portrait.png", &synthetic_png(), "png", &cas);
        let character = json!({
            "type": "character", "chaId": "png-publication", "name": "PNG Card",
            "image": portrait.key, "ccAssets": [], "additionalAssets": [],
            "emotionImages": [], "triggerscript": [], "customscript": [], "chats": []
        });
        let staging = store.replace_begin().unwrap().staging_id;
        store.replace_put_root(&staging, &json!({})).unwrap();
        store.replace_put_presets(&staging, &[]).unwrap();
        store
            .replace_add_characters(&staging, &[character])
            .unwrap();
        store
            .replace_put_asset_aliases(&staging, &[portrait])
            .unwrap();
        let revision = store.replace_commit(&staging, Some(0)).unwrap().revision;
        let metadata = json!({
            "spec": "chara_card_v3", "spec_version": "3.0",
            "data": {
                "name": "PNG Card",
                "extensions": {"risuai": {"triggerscript": [], "customScripts": []}},
                "assets": [{"type": "icon", "uri": "ccdefault:", "name": "main", "ext": "png"}]
            }
        });
        (directory, store, revision, metadata)
    }

    #[test]
    fn png_release_failure_prevents_desktop_and_handoff_publication_exactly_once() {
        for portable in [false, true] {
            let (directory, mut store, revision, metadata) = publication_fixture();
            let prepared = store.prepare_risu_save_export(revision).unwrap();
            let owned = directory.path().join("owned");
            let chosen = directory.path().join("chosen");
            let handoffs = directory.path().join("handoffs");
            fs::create_dir(&owned).unwrap();
            fs::create_dir(&chosen).unwrap();
            let destination = chosen.join("card.png");
            fs::write(&destination, b"previous PNG").unwrap();
            let job = JobRegistry::default()
                .create(JobKind::ExportCharacterCard)
                .unwrap();
            let release_calls = Cell::new(0);

            let error = export_character_png_with_release(
                prepared,
                "png-publication",
                metadata,
                &owned,
                &handoffs,
                (!portable).then_some(destination.as_path()),
                &job,
                PngCardLimits::default(),
                |prepared| {
                    release_calls.set(release_calls.get() + 1);
                    prepared.release_reader()?;
                    Err(StoreError::Store {
                        message: "injected checkpoint failure".to_owned(),
                    })
                },
                None,
            )
            .unwrap_err();

            assert_eq!(error.code, "store-error");
            assert_eq!(release_calls.get(), 1);
            assert_eq!(fs::read(&destination).unwrap(), b"previous PNG");
            assert!(!handoffs.exists());
        }
    }

    #[test]
    fn png_cancellation_and_stale_revision_do_not_publish() {
        let (directory, mut store, revision, metadata) = publication_fixture();
        assert!(matches!(
            store.prepare_risu_save_export(revision + 1).err().unwrap(),
            StoreError::RevisionConflict { .. }
        ));
        let prepared = store.prepare_risu_save_export(revision).unwrap();
        let owned = directory.path().join("owned");
        let chosen = directory.path().join("chosen");
        fs::create_dir(&owned).unwrap();
        fs::create_dir(&chosen).unwrap();
        let destination = chosen.join("card.png");
        fs::write(&destination, b"previous PNG").unwrap();
        let job = JobRegistry::default()
            .create(JobKind::ExportCharacterCard)
            .unwrap();
        job.request_cancel().unwrap();

        let error = export_character_png(
            prepared,
            "png-publication",
            metadata,
            &owned,
            &directory.path().join("handoffs"),
            Some(&destination),
            &job,
            None,
        )
        .unwrap_err();
        assert_eq!(error.code, "cancelled");
        assert_eq!(fs::read(destination).unwrap(), b"previous PNG");

        // A cancel requested while a portrait only the Sync server holds downloads stops it.
        use crate::server_sync::residency::test_remote;
        let (directory, mut store, revision, metadata) = publication_fixture();
        let cas = PayloadCas::new(directory.path()).unwrap();
        let held = cas.prepare_bytes(&synthetic_png()).unwrap().content_hash;
        test_remote::keep_only_on_server(directory.path(), &held);
        let prepared = store.prepare_risu_save_export(revision).unwrap();
        let owned = directory.path().join("owned");
        fs::create_dir(&owned).unwrap();
        let job = JobRegistry::default()
            .create(JobKind::ExportCharacterCard)
            .unwrap();
        let cancelling = job.clone();
        test_remote::on_fetch(directory.path(), move || {
            cancelling.request_cancel().unwrap();
        });
        let error = export_character_png(
            prepared,
            "png-publication",
            metadata,
            &owned,
            &directory.path().join("handoffs"),
            None,
            &job,
            None,
        )
        .unwrap_err();
        assert_eq!(error.code, "cancelled");
        assert_eq!(test_remote::fetched(directory.path()), 1);
        assert!(cas.stat_object(&held).unwrap().is_none());
    }

    #[test]
    fn native_png_writer_roundtrips_exact_metadata_and_payload_hashes() {
        let directory = TempDir::new().unwrap();
        let mut store = PersistentStore::open(directory.path()).unwrap();
        let cas = PayloadCas::new(directory.path()).unwrap();
        let portrait_bytes = synthetic_png();
        let portrait = alias("assets/portrait.png", &portrait_bytes, "png", &cas);
        let asset = alias("assets/exact.bin", b"exact embedded payload", "bin", &cas);
        let character = json!({
            "type": "character", "chaId": "png-character", "name": "PNG Card",
            "image": portrait.key, "ccAssets": [],
            "additionalAssets": [["exact", asset.key, "bin"]],
            "emotionImages": [], "triggerscript": [], "customscript": [], "chats": []
        });
        let staging = store.replace_begin().unwrap().staging_id;
        store.replace_put_root(&staging, &json!({})).unwrap();
        store.replace_put_presets(&staging, &[]).unwrap();
        store
            .replace_add_characters(&staging, &[character])
            .unwrap();
        store
            .replace_put_asset_aliases(&staging, &[portrait, asset.clone()])
            .unwrap();
        let revision = store.replace_commit(&staging, Some(0)).unwrap().revision;
        let metadata = json!({
            "spec": "chara_card_v3", "spec_version": "3.0",
            "data": {
                "name": "PNG Card",
                "extensions": {"risuai": {"triggerscript": [], "customScripts": []}},
                "assets": [
                    {"type": "x-risu-asset", "uri": asset.key, "name": "exact", "ext": "bin"},
                    {"type": "icon", "uri": "ccdefault:", "name": "main", "ext": "png"}
                ]
            }
        });
        let prepared = store.prepare_risu_save_export(revision).unwrap();
        let owned = directory.path().join("owned");
        let chosen = directory.path().join("chosen");
        fs::create_dir(&owned).unwrap();
        fs::create_dir(&chosen).unwrap();
        let destination = chosen.join("card.png");
        let job = JobRegistry::default()
            .create(JobKind::ExportCharacterCard)
            .unwrap();
        let limits = PngCardLimits {
            max_embedded_asset_count: 1,
            max_embedded_asset_bytes: asset.size as u64,
            max_embedded_asset_total_bytes: asset.size as u64,
            ..PngCardLimits::default()
        };
        for refused_limits in [
            PngCardLimits { max_embedded_asset_count: 0, ..limits },
            PngCardLimits { max_embedded_asset_bytes: asset.size as u64 - 1, ..limits },
            PngCardLimits { max_embedded_asset_total_bytes: asset.size as u64 - 1, ..limits },
        ] {
            let refused = export_character_png_with_release(
                store.prepare_risu_save_export(revision).unwrap(), "png-character", metadata.clone(),
                &owned, &directory.path().join("handoffs"), Some(&destination),
                &JobRegistry::default().create(JobKind::ExportCharacterCard).unwrap(),
                refused_limits, PreparedRisuSaveExport::release_reader,
                None,
            ).unwrap_err();
            assert_eq!(refused.code, "payload-too-large");
            assert!(!destination.exists());
        }
        export_character_png_with_release(
            prepared,
            "png-character",
            metadata,
            &owned,
            &directory.path().join("handoffs"),
            Some(&destination),
            &job,
            limits,
            PreparedRisuSaveExport::release_reader,
            None,
        )
        .unwrap();
        let parse_root = directory.path().join("parse");
        fs::create_dir(&parse_root).unwrap();
        let parsed = parse_png_card(
            &mut fs::File::open(destination).unwrap(),
            &parse_root,
            limits,
            || false,
        )
        .unwrap();
        assert_eq!(
            parsed.base_image.sha256,
            hex::encode(Sha256::digest(&portrait_bytes))
        );
        assert_eq!(parsed.embedded_assets.len(), 1);
        assert_eq!(parsed.embedded_assets[0].sha256, asset.object_hash.unwrap());
        let card = STANDARD.decode(parsed.ccv3.unwrap()).unwrap();
        let card: Value = serde_json::from_slice(&card).unwrap();
        assert_eq!(card["data"]["assets"][0]["uri"], "__asset:1");
        assert_eq!(card["data"]["assets"][1]["uri"], "ccdefault:");
    }

    #[test]
    fn unreadable_portrait_exports_the_fallback_portrait() {
        let exported_portrait = |state: &str| {
            let directory = TempDir::new().unwrap();
            let mut store = PersistentStore::open(directory.path()).unwrap();
            let cas = PayloadCas::new(directory.path()).unwrap();
            let portrait = alias("assets/portrait.png", &synthetic_png(), "png", &cas);
            let (image, aliases) = match state {
                "unset" => ("", vec![]),
                "missing-alias" => (portrait.key.as_str(), vec![]),
                "missing-payload" => (portrait.key.as_str(), vec![AssetAlias {
                    object_hash: Some(hex::encode(Sha256::digest(b"never stored"))),
                    ..portrait.clone()
                }]),
                _ => unreachable!(),
            };
            let character = json!({
                "type": "character", "chaId": "png-publication", "name": "PNG Card",
                "image": image, "ccAssets": [], "additionalAssets": [],
                "emotionImages": [], "triggerscript": [], "customscript": [], "chats": []
            });
            let staging = store.replace_begin().unwrap().staging_id;
            store.replace_put_root(&staging, &json!({})).unwrap();
            store.replace_put_presets(&staging, &[]).unwrap();
            store.replace_add_characters(&staging, &[character]).unwrap();
            store.replace_put_asset_aliases(&staging, &aliases).unwrap();
            let revision = store.replace_commit(&staging, Some(0)).unwrap().revision;
            let metadata = json!({
                "spec": "chara_card_v3", "spec_version": "3.0",
                "data": {
                    "name": "PNG Card",
                    "extensions": {"risuai": {"triggerscript": [], "customScripts": []}},
                    "assets": [{"type": "icon", "uri": "ccdefault:", "name": "main", "ext": "png"}]
                }
            });
            let owned = directory.path().join("owned");
            fs::create_dir(&owned).unwrap();
            let destination = directory.path().join("card.png");
            export_character_png_with_release(
                store.prepare_risu_save_export(revision).unwrap(), "png-publication", metadata,
                &owned, &directory.path().join("handoffs"), Some(&destination),
                &JobRegistry::default().create(JobKind::ExportCharacterCard).unwrap(),
                PngCardLimits::default(), PreparedRisuSaveExport::release_reader, None,
            )
            .unwrap_or_else(|error| panic!("{state}: {}", error.message));
            let parse_root = directory.path().join("parse");
            fs::create_dir(&parse_root).unwrap();
            parse_png_card(
                &mut fs::File::open(destination).unwrap(),
                &parse_root,
                PngCardLimits::default(),
                || false,
            )
            .unwrap()
            .base_image
            .sha256
        };
        let fallback = exported_portrait("unset");
        assert_eq!(exported_portrait("missing-alias"), fallback);
        assert_eq!(exported_portrait("missing-payload"), fallback);
    }

    #[test]
    fn native_png_writer_accepts_metadata_within_the_native_reader_limit() {
        let (directory, mut store, revision, mut metadata) = publication_fixture();
        metadata["data"]["description"] = Value::String("x".repeat(6 * 1024 * 1024));
        let prepared = store.prepare_risu_save_export(revision).unwrap();
        let owned = directory.path().join("owned");
        let chosen = directory.path().join("chosen");
        fs::create_dir(&owned).unwrap();
        fs::create_dir(&chosen).unwrap();
        let destination = chosen.join("large-metadata.png");
        let parse_root = directory.path().join("parse-large-metadata");
        fs::create_dir(&parse_root).unwrap();
        let job = JobRegistry::default()
            .create(JobKind::ExportCharacterCard)
            .unwrap();

        export_character_png(
            prepared,
            "png-publication",
            metadata,
            &owned,
            &directory.path().join("handoffs"),
            Some(&destination),
            &job,
            None,
        )
        .unwrap();
        let parsed = parse_png_card(
            &mut fs::File::open(destination).unwrap(),
            &parse_root,
            PngCardLimits::default(),
            || false,
        )
        .unwrap();
        let card = STANDARD.decode(parsed.ccv3.unwrap()).unwrap();
        let card: Value = serde_json::from_slice(&card).unwrap();
        assert_eq!(
            card["data"]["description"].as_str().unwrap().len(),
            6 * 1024 * 1024
        );
    }
}
