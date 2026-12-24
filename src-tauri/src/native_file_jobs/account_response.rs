//! How the account service refuses a request, read the same way by every
//! native account reader and writer.
use super::NativeJobError;
use reqwest::header::HeaderMap;

/// A Sionyw access token may be a signed token, which is longer than a legacy one.
pub(crate) const MAX_BEARER_BYTES: usize = 16 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AccountRefusal {
    /// The account moved to the Sionyw login, so signing in the old way cannot help.
    Moved,
    /// A warning that a new sign-in does not clear.
    Warning,
    /// A new sign-in, or a new access token, is needed.
    SignIn,
}

/// Reads a 403, and for a Sionyw access token also the 401 that refuses an
/// expired one. Every other status is not a refusal of the credential here.
pub(crate) fn account_refusal(status: u16, headers: &HeaderMap, bearer: bool) -> Option<AccountRefusal> {
    match status {
        403 => Some(match headers.get("x-risu-status").map(|value| value.as_bytes()) {
            Some(b"moved") => AccountRefusal::Moved,
            Some(b"warn") => AccountRefusal::Warning,
            _ => AccountRefusal::SignIn,
        }),
        401 if bearer => Some(AccountRefusal::SignIn),
        _ => None,
    }
}

/// The renderer offers the Sionyw login on this code instead of the old one.
pub(crate) fn account_moved() -> NativeJobError {
    NativeJobError::new("account-moved", "The official account requires the Sionyw login")
}
