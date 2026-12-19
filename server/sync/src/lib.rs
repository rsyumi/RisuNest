pub mod config;
pub mod connection;
pub mod data_root;
pub mod http;
pub mod identity;
pub mod management;
#[cfg(test)]
mod management_tests;
pub mod publication;
pub mod runtime;
#[cfg(all(test, feature = "source-observer"))]
mod source_observer;
#[cfg(all(test, feature = "source-observer"))]
mod source_observer_harness;
pub mod store;
pub mod tunnel;
#[cfg(windows)]
mod tunnel_job;
pub mod workload;

pub use risunest_sync_wire::PROTOCOL_ID;
pub const STORE_FORMAT_ID: &str = "risunest-sync-store/v1";
/// The highest library format level this server accepts.
pub const LIBRARY_FORMAT_MAX_LEVEL: u64 = 3;

/// The storage directory of a data directory entry. A usable link at the
/// entry leads to its canonical target; otherwise the entry's parent is
/// canonicalized and the entry's own name kept.
pub fn resolve_data_root(path: &std::path::Path) -> Result<std::path::PathBuf> {
    match data_root::inspect(path)? {
        data_root::DataRoot::Linked(target) => return Ok(target),
        data_root::DataRoot::Refused(refusal) => return Err(refusal.into()),
        data_root::DataRoot::Absent | data_root::DataRoot::Ordinary => (),
    }
    let parent = path.parent().ok_or(Error::new("invalid-data-dir", 400))?;
    let name = path
        .file_name()
        .ok_or(Error::new("invalid-data-dir", 400))?;
    Ok(std::fs::canonicalize(parent)?.join(name))
}

#[derive(Debug)]
pub struct Error {
    pub code: &'static str,
    pub status: u16,
    /// The unit whose validation failed, when the rejection names one.
    pub key: Option<String>,
    pub journal_floor: Option<(
        risunest_sync_wire::stamp::DecimalU64,
        risunest_sync_wire::stamp::DecimalU64,
    )>,
}
impl Error {
    pub fn new(code: &'static str, status: u16) -> Self {
        Self {
            code,
            status,
            key: None,
            journal_floor: None,
        }
    }
    pub fn for_key(mut self, key: &str) -> Self {
        self.key = Some(key.to_owned());
        self
    }
    pub fn with_floor(
        mut self,
        floor: risunest_sync_wire::stamp::DecimalU64,
        latest: risunest_sync_wire::stamp::DecimalU64,
    ) -> Self {
        self.journal_floor = Some((floor, latest));
        self
    }
}
impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.code)
    }
}
impl std::error::Error for Error {}
impl From<std::io::Error> for Error {
    fn from(_: std::io::Error) -> Self {
        Self::new("storage-io", 503)
    }
}
impl From<rusqlite::Error> for Error {
    fn from(_: rusqlite::Error) -> Self {
        Self::new("metadata-storage", 503)
    }
}
impl From<risunest_sync_wire::WireError> for Error {
    fn from(value: risunest_sync_wire::WireError) -> Self {
        let status = match value.0 {
            "metadata-too-large" | "batch-too-large" | "frame-too-large" => 413,
            _ => 400,
        };
        Self::new(value.0, status)
    }
}
pub type Result<T> = std::result::Result<T, Error>;

impl From<risunest_sync_connect::ConnectError> for Error {
    fn from(value: risunest_sync_connect::ConnectError) -> Self {
        Self::new(value.0, 400)
    }
}
