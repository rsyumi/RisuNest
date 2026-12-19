//! Format-independent sync protocol. Content bytes are never JSON-normalized.
#[cfg(feature = "body-codec")]
pub mod body;
pub mod canonical;
pub mod changes;
pub mod delta;
pub mod descriptor;
pub mod head;
pub mod library_format;
pub mod payload;
pub mod stream_delta;
pub mod transfer;
#[cfg(test)]
mod transfer_tests;
pub mod stamp;
pub mod unit;
pub mod order;
pub mod payload_value;
pub mod lww;
pub mod value_parts;

pub use changes::*;
pub use head::*;
use sha2::{Digest, Sha256};

/// Identifies the wire contract both sides speak. A release raises it only when
/// an older peer must recognize that it cannot talk to this one.
pub const PROTOCOL_ID: &str = "risunest-sync/v1";

pub type Result<T> = std::result::Result<T, WireError>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireError(pub &'static str);
impl std::fmt::Display for WireError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}
impl std::error::Error for WireError {}

pub fn hash(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}
pub fn validate_hash(value: &str) -> Result<()> {
    if value.len() != 64
        || !value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err(WireError("invalid-hash"));
    }
    Ok(())
}
