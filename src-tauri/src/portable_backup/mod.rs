//! Portable ZIP64/SQLite archive primitives. File jobs own capture, publication and activation.
mod capture;
mod catalog;
mod inventory;
mod reader;
mod restore_inventory;
mod validation;
mod writer;
#[cfg(test)]
pub(crate) mod source_io;

#[cfg(test)]
use capture::capture_library;
pub(crate) use capture::{capture_library_with_ready, capture_library_with_sections, CapturedLibrary};
pub(crate) use catalog::Catalog;
pub(crate) use reader::VerifiedArchive;
pub(crate) use validation::{
    registered_object_totals, scan_live_library, scan_registered_objects, validate_live_library,
    ObjectPage, ObjectTotals,
};
pub(crate) use restore_inventory::{
    preserved_source_bytes, remove_set_aside_preserved_sources, set_aside_preserved_sources,
    PreservationReport, RestoreInventory,
};

use crate::local_backup::CancellationProbe;
use crate::persistent_store::StoreError;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::{self, Read, Write};

const FORMAT: &str = "risunest-portable-backup";
const VERSION: u32 = 1;
const SMALL_DOCUMENT_LIMIT: u64 = 16 * 1024;
const PACK_BYTES: u64 = 256 * 1024 * 1024;
const OWNER_MANIFEST_BYTES: u64 = 64 * 1024 * 1024;
const BUFFER_BYTES: usize = 1024 * 1024;
const EMPTY_HASH: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

#[derive(Debug)]
pub(crate) enum Error {
    Io(io::Error),
    Sql(rusqlite::Error),
    Zip(zip::result::ZipError),
    Json(serde_json::Error),
    Store(StoreError),
    Invalid(&'static str),
    Cancelled,
    SourceNeedsPreservation,
    OwnerManifestTooLarge,
    /// A body the Sync server or an external storage connection holds could not be fetched.
    RemotePayloadUnavailable,
    /// A body is neither on this device nor held by any storage.
    PayloadMissing,
}
impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Io(e) => f.write_str(&io_summary(e)),
            Self::Sql(rusqlite::Error::FromSqlConversionFailure(index, _, inner)) => {
                if let Some(json) = inner.downcast_ref::<serde_json::Error>() {
                    write!(f, "column {index} is not readable: {}", json_summary(json))
                } else {
                    write!(f, "column {index} is not readable")
                }
            }
            Self::Sql(rusqlite::Error::SqliteFailure(code, _)) => {
                write!(f, "sqlite failure ({:?}, {})", code.code, code.extended_code)
            }
            Self::Sql(_) => f.write_str("sqlite failure"),
            Self::Zip(zip::result::ZipError::Io(e)) => write!(f, "archive {}", io_summary(e)),
            Self::Zip(_) => f.write_str("archive failure"),
            Self::Json(e) => f.write_str(&json_summary(e)),
            Self::Store(e) => e.fmt(f),
            Self::Invalid(e) => f.write_str(e),
            Self::Cancelled => f.write_str("portable backup cancelled"),
            Self::OwnerManifestTooLarge => f.write_str("owner manifest exceeds the portable backup size limit"),
            Self::SourceNeedsPreservation => {
                f.write_str("source requires a fresh preservation capture")
            }
            Self::RemotePayloadUnavailable => f.write_str("a remotely held backup payload could not be fetched"),
            Self::PayloadMissing => f.write_str("required backup payload is unavailable"),
        }
    }
}

fn json_summary(error: &serde_json::Error) -> String {
    if error.is_io() {
        format!("json-io ({:?})", error.io_error_kind())
    } else {
        crate::native_log::json_failure(error)
    }
}

fn io_summary(error: &io::Error) -> String {
    match error.get_ref().and_then(|inner| inner.downcast_ref::<serde_json::Error>()) {
        Some(json) => json_summary(json),
        None => format!("io failure ({:?})", error.kind()),
    }
}
impl std::error::Error for Error {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io(error) => Some(error), Self::Sql(error) => Some(error),
            Self::Zip(error) => Some(error), Self::Json(error) => Some(error),
            Self::Store(error) => Some(error), _ => None,
        }
    }
}
pub(crate) fn storage_full(mut error: &(dyn std::error::Error + 'static)) -> bool {
    loop {
        if matches!(error.downcast_ref::<StoreError>(), Some(StoreError::DiskFull { .. }))
            || error.downcast_ref::<io::Error>().is_some_and(|e| e.kind() == io::ErrorKind::StorageFull)
            || error.downcast_ref::<serde_json::Error>().is_some_and(|e| e.io_error_kind() == Some(io::ErrorKind::StorageFull))
            || error.downcast_ref::<rusqlite::Error>().is_some_and(|e| e.sqlite_error_code() == Some(rusqlite::ErrorCode::DiskFull)) {
            return true;
        }
        match error.source() { Some(source) => error = source, None => return false }
    }
}
impl From<io::Error> for Error {
    fn from(e: io::Error) -> Self {
        Self::Io(e)
    }
}
impl From<rusqlite::Error> for Error {
    fn from(e: rusqlite::Error) -> Self {
        Self::Sql(e)
    }
}
impl From<zip::result::ZipError> for Error {
    fn from(e: zip::result::ZipError) -> Self {
        Self::Zip(e)
    }
}
impl From<serde_json::Error> for Error {
    fn from(e: serde_json::Error) -> Self {
        Self::Json(e)
    }
}
impl From<StoreError> for Error {
    fn from(e: StoreError) -> Self {
        Self::Store(e)
    }
}
type Result<T> = std::result::Result<T, Error>;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Format {
    magic: String,
    format_version: u32,
    sqlite_schema_version: u32,
    source_app_build: String,
    capture_id: String,
    created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Manifest {
    capture_id: String,
    catalog_bytes: String,
    pub(crate) catalog_sha256: String,
    pack_count: String,
    object_count: String,
    file_count: String,
    /// Container integrity is separate from application activation eligibility.
    pub(crate) repair_required: bool,
    pub(crate) library_included: bool,
    pub(crate) device_included: bool,
    pub(crate) profile: Profile,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Profile {
    Portable,
    SourceSqlite,
}

#[derive(Clone, Debug, Default, Eq, PartialEq, Ord, PartialOrd, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PluginKey {
    pub(crate) owner: String,
    pub(crate) key: String,
}
impl PluginKey {
    pub(crate) fn identity(&self) -> String {
        serde_json::to_string(self).expect("plugin identity serialization")
    }
}

fn check(probe: &dyn CancellationProbe) -> Result<()> {
    if probe.is_cancelled() {
        Err(Error::Cancelled)
    } else {
        Ok(())
    }
}
fn decimal(value: &str) -> Result<u64> {
    if value.is_empty()
        || value.len() > 19
        || value.len() > 1 && value.starts_with('0')
        || !value.bytes().all(|v| v.is_ascii_digit())
    {
        return Err(Error::Invalid("noncanonical archive decimal"));
    }
    let parsed = value
        .parse::<u64>()
        .map_err(|_| Error::Invalid("archive decimal overflow"))?;
    if parsed > i64::MAX as u64 {
        return Err(Error::Invalid("archive decimal exceeds SQLite range"));
    }
    Ok(parsed)
}
fn sql_u64(value: i64) -> Result<u64> {
    u64::try_from(value).map_err(|_| Error::Invalid("negative archive count or range"))
}

#[cfg(test)]
thread_local! { pub(crate) static OWNER_MANIFEST_TEST_LIMIT: std::cell::Cell<u64> = const { std::cell::Cell::new(OWNER_MANIFEST_BYTES) }; }

fn read_owner_manifest(input: impl Read, size: u64, verify_hash: Option<&str>, limit: u64)
    -> Result<Vec<crate::asset_repository::owner_manifest_codec::OwnerManifestEntry>>
{
    #[cfg(test)]
    let limit = limit.min(OWNER_MANIFEST_TEST_LIMIT.get());
    if size > limit { return Err(Error::OwnerManifestTooLarge); }
    let mut bytes = Vec::with_capacity(size as usize);
    input.take(size + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 != size || verify_hash.is_some_and(|hash| hex::encode(Sha256::digest(&bytes)) != hash) {
        return Err(Error::Invalid("owner manifest identity differs"));
    }
    crate::asset_repository::owner_manifest_codec::decode_owner_manifest(&bytes)
        .map_err(|_| Error::Invalid("invalid owner manifest"))
}
fn hash_valid(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|v| v.is_ascii_digit() || (b'a'..=b'f').contains(&v))
}

pub(crate) fn copy_hash(
    input: &mut (impl Read + ?Sized),
    output: &mut (impl Write + ?Sized),
    length: u64,
    probe: &dyn CancellationProbe,
) -> Result<String> {
    copy_hash_observed(input,output,length,probe,|_|{})
}

fn copy_hash_observed(input:&mut (impl Read+?Sized),output:&mut (impl Write+?Sized),length:u64,probe:&dyn CancellationProbe,mut observe:impl FnMut(usize))->Result<String> {
    copy_hash_buffered(input, output, length, probe, &mut vec![0; BUFFER_BYTES], &mut observe)
}

fn copy_hash_buffered(input: &mut (impl Read + ?Sized), output: &mut (impl Write + ?Sized),
    length: u64, probe: &dyn CancellationProbe, buffer: &mut [u8], mut observe: impl FnMut(usize)) -> Result<String> {
    let mut hash = Sha256::new();
    let mut remaining = length;
    while remaining > 0 {
        check(probe)?;
        let size = remaining.min(buffer.len() as u64) as usize;
        input.read_exact(&mut buffer[..size])?;
        output.write_all(&buffer[..size])?;
        hash.update(&buffer[..size]);
        observe(size);
        remaining -= size as u64;
        probe.backup_bytes_processed(size as u64);
    }
    check(probe)?;
    probe.backup_item_processed();
    Ok(hex::encode(hash.finalize()))
}

#[cfg(test)]
mod tests;
