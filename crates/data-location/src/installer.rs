//! The Windows installer's check and link commands, shared by both products.
use crate::{check_anchored, exit, link, Anchor, LinkFailure, Outcome, Request};
use std::ffi::{OsStr, OsString};
use std::io::{self, Write};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::{Path, PathBuf};

/// Exit code, stdout word and optional stderr detail.
pub struct Report(i32, &'static str, Option<String>);

impl Report {
    pub const USAGE: Self = Self(exit::USAGE, exit::USAGE_CODE, None);

    pub fn failed(error: String) -> Self {
        Self(1, "data-location-failed", Some(error))
    }

    pub fn write(self, out: &mut dyn Write, diagnostics: &mut dyn Write) -> i32 {
        let Self(code, word, detail) = self;
        if let Some(detail) = detail {
            let _ = writeln!(diagnostics, "{detail}");
        }
        // A broken pipe must not change the exit code the installer reads.
        let _ = writeln!(out, "{word}").and_then(|()| out.flush());
        code
    }
}

/// The product supplies its own roots and the resolver it uses at startup.
pub fn run(
    apply: bool,
    input: &OsStr,
    request: &Request<'_>,
    anchor: Option<&Path>,
    verify: &dyn Fn(&Path) -> Result<PathBuf, String>,
) -> Report {
    if !apply {
        let checked = check_anchored(input, request);
        let found = checked.as_ref().ok().and_then(|(_, anchor)| anchor.as_ref());
        let kept = anchor.map_or(Ok(()), |path| Anchor::replace_file(path, found));
        return match (checked, kept) {
            (Err(refusal), _) => Report(refusal.exit_code(), refusal.code(), None),
            (Ok((outcome, _)), Ok(())) => Report(outcome.exit_code(), outcome.code(), None),
            (Ok(_), Err(error)) => Report::failed(format!("data-location-anchor-unwritable: {error}")),
        };
    }
    let anchor = anchor.and_then(|path| Anchor::from_bytes(&std::fs::read(path).ok()?));
    match link(input, request, anchor.as_ref(), verify) {
        Ok(Outcome::Custom { .. }) => Report(exit::CUSTOM, exit::LINKED_CODE, None),
        Ok(outcome) => Report(outcome.exit_code(), outcome.code(), None),
        Err(failure) => {
            let detail = match failure {
                LinkFailure::RolledBack(cause) | LinkFailure::Unrecoverable(cause) => Some(cause.to_owned()),
                LinkFailure::Refused(_) => None,
            };
            Report(failure.exit_code(), failure.code(), detail)
        }
    }
}

const ANCHOR_FORMAT: &str = "risunest-data-anchor-1";
const LINE: u16 = b'\n' as u16;

impl Anchor {
    // UTF-16LE preserves the exact Windows paths, including unpaired surrogates.
    fn to_bytes(&self) -> Vec<u8> {
        let mut text = OsString::from(format!("{ANCHOR_FORMAT}\n{}\n", self.identity));
        text.push(&self.existing);
        text.push("\n");
        text.push(&self.destination);
        text.encode_wide().flat_map(u16::to_le_bytes).collect()
    }

    fn from_bytes(bytes: &[u8]) -> Option<Self> {
        let (pairs, rest) = bytes.as_chunks::<2>();
        if !rest.is_empty() {
            return None;
        }
        let wide: Vec<_> = pairs.iter().copied().map(u16::from_le_bytes).collect();
        let mut lines = wide.split(|&unit| unit == LINE);
        if !lines.next()?.iter().copied().eq(ANCHOR_FORMAT.encode_utf16()) {
            return None;
        }
        let identity = String::from_utf16(lines.next()?).ok()?.parse().ok()?;
        let existing = PathBuf::from(OsString::from_wide(lines.next()?));
        let destination = PathBuf::from(OsString::from_wide(lines.next()?));
        let complete = lines.next().is_none() && existing.is_absolute() && destination.is_absolute();
        complete.then_some(Self { existing, identity, destination })
    }

    // A refused check must not leave an earlier choice for a later link.
    fn replace_file(path: &Path, anchor: Option<&Self>) -> io::Result<()> {
        match std::fs::remove_file(path) {
            Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error),
            _ => {}
        }
        anchor.map_or(Ok(()), |anchor| std::fs::write(path, anchor.to_bytes()))
    }
}

#[test]
fn an_anchor_and_an_identity_survive_their_text_forms() {
    use crate::DirectoryIdentity;
    let base = std::env::temp_dir().join("데이터 😀");
    let anchor = Anchor {
        existing: base.clone(),
        identity: DirectoryIdentity { volume: 0x0123_4567_89ab_cdef, file: *b"0123456789abcdef" },
        destination: base.join("Data"),
    };
    let bytes = anchor.to_bytes();
    assert_eq!(Anchor::from_bytes(&bytes), Some(anchor.clone()));
    assert_eq!(anchor.identity.to_string().parse(), Ok(anchor.identity));
    assert_eq!(Anchor::from_bytes(&bytes[2..]), None, "another format");
    assert_eq!(Anchor::from_bytes(&bytes[..bytes.len() - 1]), None, "a torn unit");
    let extra: Vec<u8> = [LINE, u16::from(b'x')].into_iter().flat_map(u16::to_le_bytes).collect();
    assert_eq!(Anchor::from_bytes(&[bytes.as_slice(), &extra].concat()), None, "an extra line");
    assert_eq!("0123-00".parse::<DirectoryIdentity>(), Err(()));
}
