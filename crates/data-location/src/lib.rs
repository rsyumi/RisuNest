//! Checks a data folder chosen in a Windows installer and links a product's
//! default data path to it with a directory junction.
//!
//! Callers pass every path. The crate never derives a product root, so the
//! same code serves RisuNest and RisuNest Sync.

use std::ffi::{OsStr, OsString};
use std::fmt;
use std::io;
use std::path::{Path, PathBuf};
use std::str::FromStr;

/// The installer's environment variable that carries the raw input. Passing
/// the value outside the command line keeps a trailing backslash or a quote
/// from changing the argument list.
pub const INPUT_VARIABLE: &str = "RISUNEST_DATA_FOLDER";
/// The installer's environment variable that carries the installation folder.
pub const INSTALL_DIR_VARIABLE: &str = "RISUNEST_DATA_INSTALL_DIR";
/// The installer's environment variable that names a private file: a check
/// that accepts a new folder writes its [`Anchor`] there, and the link of the
/// same choice reads it.
pub const ANCHOR_VARIABLE: &str = "RISUNEST_DATA_ANCHOR";

/// One directory however a path reaches it: the volume serial number and file
/// ID on Windows, the device and inode elsewhere.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct DirectoryIdentity {
    volume: u64,
    file: [u8; 16],
}

/// Where a check found a new folder, so that linking the same choice later
/// refuses a folder that a changed alias, drive or directory now puts
/// elsewhere.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Anchor {
    /// The deepest directory of the folder that existed, resolved.
    existing: PathBuf,
    identity: DirectoryIdentity,
    /// The resolved folder.
    destination: PathBuf,
}

/// What one check or link concerns.
#[derive(Clone, Copy, Debug)]
pub struct Request<'a> {
    /// The product's default data path. It is inspected without following it.
    pub default_entry: &'a Path,
    /// The installation folder of this run.
    pub install_dir: &'a Path,
    /// Every other root the product owns: cache, WebView, cleanup, profiles
    /// and similar. The chosen folder may neither equal nor contain one.
    pub owned_roots: &'a [PathBuf],
    /// The most UTF-16 code units the resolved folder may have.
    pub limit: usize,
}

/// A usable answer.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Outcome {
    /// The input names the default path; nothing is linked.
    Default,
    /// The default path already links to the same folder; nothing is linked.
    AlreadyLinked { target: PathBuf },
    /// A folder the default path can link to, as a plain absolute path.
    Custom { destination: PathBuf },
}

/// Why a folder cannot be used. Each maps to one installer message.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Refusal {
    InvalidPath,
    Network,
    DriveMissing,
    FileSystem,
    TooLong,
    Unusable,
    InstallFolder,
    NotEmpty,
    Access,
    /// The default path holds data, a file or another link.
    Ineligible,
}

/// Why linking stopped.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum LinkFailure {
    /// A check failed before anything changed.
    Refused(Refusal),
    /// Applying failed, and the default path is back as it was.
    RolledBack(&'static str),
    /// Restoring the default path could not be verified.
    Unrecoverable(&'static str),
}

/// The process exit codes and stdout words both product commands use.
pub mod exit {
    pub const CUSTOM: i32 = 0;
    pub const DEFAULT: i32 = 10;
    pub const ALREADY_LINKED: i32 = 11;
    pub const ROLLED_BACK: i32 = 40;
    pub const UNRECOVERABLE: i32 = 41;
    pub const USAGE: i32 = 2;

    /// A link that is in place and verified.
    pub const LINKED_CODE: &str = "data-location-linked";
    /// A missing variable or an argument the command does not take.
    pub const USAGE_CODE: &str = "data-location-usage";
}

#[cfg(windows)]
mod windows;

impl Refusal {
    pub const fn exit_code(self) -> i32 {
        match self {
            Self::InvalidPath => 20,
            Self::Network => 21,
            Self::DriveMissing => 22,
            Self::FileSystem => 23,
            Self::TooLong => 24,
            Self::Unusable => 25,
            Self::InstallFolder => 26,
            Self::NotEmpty => 27,
            Self::Access => 28,
            Self::Ineligible => 29,
        }
    }

    pub const fn code(self) -> &'static str {
        match self {
            Self::InvalidPath => "data-location-invalid-path",
            Self::Network => "data-location-network",
            Self::DriveMissing => "data-location-drive-missing",
            Self::FileSystem => "data-location-file-system",
            Self::TooLong => "data-location-too-long",
            Self::Unusable => "data-location-unusable",
            Self::InstallFolder => "data-location-install-folder",
            Self::NotEmpty => "data-location-not-empty",
            Self::Access => "data-location-access",
            Self::Ineligible => "data-location-ineligible",
        }
    }
}

impl Outcome {
    /// The exit code of a successful check. A link that is in place and
    /// verified reports [`exit::CUSTOM`] too.
    pub const fn exit_code(&self) -> i32 {
        match self {
            Self::Default => exit::DEFAULT,
            Self::AlreadyLinked { .. } => exit::ALREADY_LINKED,
            Self::Custom { .. } => exit::CUSTOM,
        }
    }

    pub const fn code(&self) -> &'static str {
        match self {
            Self::Default => "data-location-default",
            Self::AlreadyLinked { .. } => "data-location-already-linked",
            Self::Custom { .. } => "data-location-custom",
        }
    }
}

impl LinkFailure {
    pub const fn exit_code(self) -> i32 {
        match self {
            Self::Refused(refusal) => refusal.exit_code(),
            Self::RolledBack(_) => exit::ROLLED_BACK,
            Self::Unrecoverable(_) => exit::UNRECOVERABLE,
        }
    }

    pub const fn code(self) -> &'static str {
        match self {
            Self::Refused(refusal) => refusal.code(),
            Self::RolledBack(_) => "data-location-rolled-back",
            Self::Unrecoverable(_) => "data-location-unrecoverable",
        }
    }
}

/// UTF-16 code units of a path as Windows counts them: no terminating NUL and
/// no `\\?\` prefix unless the path itself carries one.
pub fn utf16_len(path: &Path) -> usize {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        path.as_os_str().encode_wide().count()
    }
    #[cfg(not(windows))]
    {
        path.as_os_str().to_string_lossy().encode_utf16().count()
    }
}

/// Checks the input without changing anything.
pub fn check(input: &OsStr, request: &Request<'_>) -> Result<Outcome, Refusal> {
    check_anchored(input, request).map(|(outcome, _)| outcome)
}

/// Checks the input without changing anything and, for a new folder, returns
/// the anchor that [`link`] needs.
pub fn check_anchored(input: &OsStr, request: &Request<'_>) -> Result<(Outcome, Option<Anchor>), Refusal> {
    #[cfg(windows)]
    return windows::check(input, request);
    #[cfg(not(windows))]
    {
        let _ = (input, request);
        Err(Refusal::Unusable)
    }
}

/// Repeats every check, then creates the folder and links the default path to
/// it. A new folder must still be the one the check anchored; without a
/// matching anchor it is refused as unusable. `verify` is the product's own
/// resolver of its data path; it returns the folder the path resolves to.
pub fn link(
    input: &OsStr,
    request: &Request<'_>,
    anchor: Option<&Anchor>,
    verify: &dyn Fn(&Path) -> Result<PathBuf, String>,
) -> Result<Outcome, LinkFailure> {
    #[cfg(windows)]
    return windows::link(input, request, anchor, verify);
    #[cfg(not(windows))]
    {
        let _ = (input, request, anchor, verify);
        Err(LinkFailure::Refused(Refusal::Unusable))
    }
}

/// The identity of the directory `path` leads to, following links.
pub fn directory_identity(path: &Path) -> io::Result<DirectoryIdentity> {
    #[cfg(windows)]
    return windows::directory_identity(path);
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let metadata = std::fs::metadata(path)?;
        if !metadata.is_dir() {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "not a directory"));
        }
        let mut file = [0; 16];
        file[..8].copy_from_slice(&metadata.ino().to_le_bytes());
        Ok(DirectoryIdentity { volume: metadata.dev(), file })
    }
    #[cfg(not(any(windows, unix)))]
    {
        let _ = path;
        Err(io::ErrorKind::Unsupported.into())
    }
}

impl fmt::Display for DirectoryIdentity {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{:016x}-", self.volume)?;
        self.file.iter().try_for_each(|byte| write!(formatter, "{byte:02x}"))
    }
}

impl FromStr for DirectoryIdentity {
    type Err = ();

    fn from_str(text: &str) -> Result<Self, ()> {
        let (volume, file_text) = text.split_once('-').ok_or(())?;
        if !text.is_ascii() || volume.len() != 16 || file_text.len() != 32 {
            return Err(());
        }
        let mut file = [0; 16];
        for (index, byte) in file.iter_mut().enumerate() {
            *byte = u8::from_str_radix(&file_text[index * 2..index * 2 + 2], 16).map_err(|_| ())?;
        }
        Ok(Self { volume: u64::from_str_radix(volume, 16).map_err(|_| ())?, file })
    }
}

const ANCHOR_FORMAT: &str = "risunest-data-anchor-1";
const LINE: u16 = b'\n' as u16;

impl Anchor {
    /// The anchor as UTF-16LE text, one value per line, so that any Windows
    /// path survives.
    pub fn to_bytes(&self) -> Vec<u8> {
        let mut text = OsString::from(ANCHOR_FORMAT);
        for value in [OsString::from(self.identity.to_string()), self.existing.clone().into(), self.destination.clone().into()] {
            text.push("\n");
            text.push(value);
        }
        units(&text).into_iter().flat_map(u16::to_le_bytes).collect()
    }

    pub fn from_bytes(bytes: &[u8]) -> Option<Self> {
        if !bytes.len().is_multiple_of(2) {
            return None;
        }
        let wide: Vec<u16> = bytes.chunks_exact(2).map(|pair| u16::from_le_bytes([pair[0], pair[1]])).collect();
        let mut lines = wide.split(|&unit| unit == LINE);
        if lines.next()? != units(OsStr::new(ANCHOR_FORMAT)).as_slice() {
            return None;
        }
        let identity = String::from_utf16(lines.next()?).ok()?.parse().ok()?;
        let existing = PathBuf::from(text(lines.next()?));
        let destination = PathBuf::from(text(lines.next()?));
        let complete = lines.next().is_none() && existing.is_absolute() && destination.is_absolute();
        complete.then_some(Self { existing, identity, destination })
    }

    /// Leaves `anchor` in the file the installer named, or no file when a check
    /// accepted no new folder, so a later link never reads a stale anchor.
    pub fn replace_file(path: &Path, anchor: Option<&Self>) -> io::Result<()> {
        match std::fs::remove_file(path) {
            Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error),
            _ => {}
        }
        anchor.map_or(Ok(()), |anchor| std::fs::write(path, anchor.to_bytes()))
    }

    /// The anchor a check left in the file, if any.
    pub fn read_file(path: &Path) -> Option<Self> {
        Self::from_bytes(&std::fs::read(path).ok()?)
    }
}

fn units(text: &OsStr) -> Vec<u16> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        text.encode_wide().collect()
    }
    #[cfg(not(windows))]
    {
        text.to_string_lossy().encode_utf16().collect()
    }
}

fn text(units: &[u16]) -> OsString {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStringExt;
        OsString::from_wide(units)
    }
    #[cfg(not(windows))]
    {
        OsString::from(String::from_utf16_lossy(units))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(not(windows))]
    #[test]
    fn other_platforms_refuse_every_folder() {
        let entry = PathBuf::from("/synthetic/entry");
        let request = Request { default_entry: &entry, install_dir: &entry, owned_roots: &[], limit: 96 };
        assert_eq!(check(OsStr::new("/synthetic/data"), &request), Err(Refusal::Unusable));
        assert_eq!(link(OsStr::new("/synthetic/data"), &request, None, &|_| Err(String::new())),
            Err(LinkFailure::Refused(Refusal::Unusable)));
    }

    #[test]
    fn an_anchor_and_an_identity_survive_their_text_forms() {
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

    #[test]
    fn a_directory_identity_follows_its_path_and_tells_directories_apart() {
        let root = tempfile::tempdir().unwrap();
        let (first, second) = (root.path().join("first"), root.path().join("second"));
        std::fs::create_dir(&first).unwrap();
        std::fs::create_dir(&second).unwrap();
        let identity = directory_identity(&first).unwrap();
        assert_eq!(directory_identity(&second.join("..").join("first")).unwrap(), identity);
        assert_ne!(directory_identity(&second).unwrap(), identity);
        std::fs::write(root.path().join("file"), b"synthetic").unwrap();
        assert!(directory_identity(&root.path().join("file")).is_err());
        assert!(directory_identity(&root.path().join("missing")).is_err());
    }
}
