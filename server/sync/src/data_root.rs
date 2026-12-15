//! Where a configured data directory leads. A junction or directory symlink is
//! followed only at the data directory itself; every path inside the store is
//! still checked for links before it is used.

use crate::{Error, Result};
use std::{
    fs, io,
    path::{Path, PathBuf},
};

/// What the configured data directory entry is.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataRoot {
    /// Nothing exists at the entry.
    Absent,
    /// The entry exists and is not a link.
    Ordinary,
    /// The entry is a link to this local directory, given by its canonical path.
    Linked(PathBuf),
    /// The entry is a link the server does not follow.
    Refused(LinkRefusal),
}

/// Why a link at the data directory is not followed.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum LinkRefusal {
    TargetMissing,
    /// SQLite's write-ahead log does not work on a network file system.
    NetworkTarget,
    NotDirectory,
}

impl LinkRefusal {
    pub fn code(self) -> &'static str {
        match self {
            Self::TargetMissing => "data-dir-link-target-missing",
            Self::NetworkTarget => "data-dir-link-network",
            Self::NotDirectory => "data-dir-link-not-directory",
        }
    }
}

impl From<LinkRefusal> for Error {
    fn from(refusal: LinkRefusal) -> Self {
        Error::new(refusal.code(), 409)
    }
}

/// Inspects the entry itself, so a link whose target is gone never looks absent.
pub fn inspect(entry: &Path) -> Result<DataRoot> {
    if !entry.is_absolute() {
        return Err(Error::new("absolute-data-dir-required", 400));
    }
    // A trailing separator or `.` would follow the link instead of naming it.
    let entry = &entry.components().collect::<PathBuf>();
    let metadata = match fs::symlink_metadata(entry) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(DataRoot::Absent),
        Err(error) => return Err(error.into()),
    };
    if !link_entry(entry, &metadata)? {
        return Ok(DataRoot::Ordinary);
    }
    let target = match fs::canonicalize(entry) {
        Ok(target) => target,
        Err(error) => return unresolved(entry, error),
    };
    if let Some(refusal) = remote(&target)? {
        return Ok(DataRoot::Refused(refusal));
    }
    match fs::metadata(&target) {
        Ok(metadata) if metadata.is_dir() => Ok(DataRoot::Linked(target)),
        Ok(_) => Ok(DataRoot::Refused(LinkRefusal::NotDirectory)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            Ok(DataRoot::Refused(LinkRefusal::TargetMissing))
        }
        Err(error) => Err(error.into()),
    }
}

/// The directory that holds the data of `entry`: the link's target for a
/// usable link, otherwise the entry exactly as given.
pub fn storage(entry: &Path) -> Result<PathBuf> {
    match inspect(entry)? {
        DataRoot::Absent | DataRoot::Ordinary => Ok(entry.to_owned()),
        DataRoot::Linked(target) => Ok(target),
        DataRoot::Refused(refusal) => Err(refusal.into()),
    }
}

/// Whether the entry is a link the server may follow. Other reparse points,
/// such as cloud placeholders, stay refused as before.
#[cfg(windows)]
fn link_entry(entry: &Path, metadata: &fs::Metadata) -> Result<bool> {
    use std::os::windows::{
        fs::{MetadataExt, OpenOptionsExt},
        io::AsRawHandle,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        FileAttributeTagInfo, GetFileInformationByHandleEx, FILE_ATTRIBUTE_DIRECTORY,
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_ATTRIBUTE_TAG_INFO, FILE_FLAG_BACKUP_SEMANTICS,
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES,
    };
    const MOUNT_POINT: u32 = 0xA000_0003;
    const SYMLINK: u32 = 0xA000_000C;
    if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0 {
        return Ok(false);
    }
    let file = fs::OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
        .open(entry)?;
    let mut info = FILE_ATTRIBUTE_TAG_INFO::default();
    // SAFETY: the handle stays open for the call and `info` is a buffer of the given size.
    let ok = unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle(),
            FileAttributeTagInfo,
            (&mut info as *mut FILE_ATTRIBUTE_TAG_INFO).cast(),
            std::mem::size_of_val(&info) as u32,
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error().into());
    }
    if info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT == 0 {
        return Ok(false);
    }
    if matches!(info.ReparseTag, MOUNT_POINT | SYMLINK)
        && info.FileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0
    {
        return Ok(true);
    }
    Err(Error::new("unsafe-storage-path", 400))
}

#[cfg(not(windows))]
fn link_entry(_: &Path, metadata: &fs::Metadata) -> Result<bool> {
    Ok(metadata.file_type().is_symlink())
}

/// Classifies a link that could not be followed. A loop, or a target that
/// exists but has no path, is refused as unsafe rather than called missing.
fn unresolved(entry: &Path, error: io::Error) -> Result<DataRoot> {
    #[cfg(windows)]
    match error.raw_os_error() {
        // ERROR_INVALID_DRIVE, ERROR_NOT_READY: a drive that is not connected.
        Some(15 | 21) => return Ok(DataRoot::Refused(LinkRefusal::TargetMissing)),
        // ERROR_BAD_NETPATH, ERROR_NETNAME_DELETED, ERROR_UNEXP_NET_ERR,
        // ERROR_BAD_NET_NAME, ERROR_NO_NET_OR_BAD_PATH, ERROR_NO_NETWORK,
        // ERROR_NETWORK_UNREACHABLE: a share that cannot be reached.
        Some(53 | 64 | 59 | 67 | 1203 | 1222 | 1231) => {
            return Ok(DataRoot::Refused(LinkRefusal::NetworkTarget))
        }
        // ERROR_CANT_RESOLVE_FILENAME: a link loop.
        Some(1921) => return Err(Error::new("unsafe-storage-path", 400)),
        _ => {}
    }
    #[cfg(unix)]
    if error.raw_os_error() == Some(libc::ELOOP) {
        return Err(Error::new("unsafe-storage-path", 400));
    }
    // A junction to a file fails with ERROR_DIRECTORY, a path through a file with ENOTDIR.
    if error.kind() == io::ErrorKind::NotADirectory {
        return Ok(DataRoot::Refused(LinkRefusal::NotDirectory));
    }
    if error.kind() == io::ErrorKind::NotFound {
        return match fs::metadata(entry) {
            Err(followed) if followed.kind() == io::ErrorKind::NotFound => {
                Ok(DataRoot::Refused(LinkRefusal::TargetMissing))
            }
            Err(followed) if followed.kind() == io::ErrorKind::NotADirectory => {
                Ok(DataRoot::Refused(LinkRefusal::NotDirectory))
            }
            _ => Err(Error::new("unsafe-storage-path", 400)),
        };
    }
    Err(error.into())
}

/// A canonical target on a network share or a mapped network drive is
/// refused. A target with neither a drive nor a share has no path the store
/// can check and is refused as unsafe.
#[cfg(windows)]
fn remote(target: &Path) -> Result<Option<LinkRefusal>> {
    match windows_location(target) {
        WindowsLocation::Drive(letter) => {
            use std::os::windows::ffi::OsStrExt;
            let root: Vec<u16> = std::ffi::OsStr::new(&format!("{}:\\", char::from(letter)))
                .encode_wide()
                .chain(Some(0))
                .collect();
            // SAFETY: `root` is a NUL-terminated wide string.
            let kind =
                unsafe { windows_sys::Win32::Storage::FileSystem::GetDriveTypeW(root.as_ptr()) };
            // DRIVE_REMOTE
            Ok((kind == 4).then_some(LinkRefusal::NetworkTarget))
        }
        WindowsLocation::Share => Ok(Some(LinkRefusal::NetworkTarget)),
        WindowsLocation::Other => Err(Error::new("unsafe-storage-path", 400)),
    }
}

#[cfg(windows)]
#[derive(Debug, Eq, PartialEq)]
enum WindowsLocation {
    Drive(u8),
    Share,
    Other,
}

#[cfg(windows)]
fn windows_location(path: &Path) -> WindowsLocation {
    use std::path::{Component, Prefix};
    match path.components().next() {
        Some(Component::Prefix(prefix)) => match prefix.kind() {
            Prefix::Disk(letter) | Prefix::VerbatimDisk(letter) => WindowsLocation::Drive(letter),
            Prefix::UNC(..) | Prefix::VerbatimUNC(..) => WindowsLocation::Share,
            Prefix::Verbatim(_) | Prefix::DeviceNS(_) => WindowsLocation::Other,
        },
        _ => WindowsLocation::Other,
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn remote(target: &Path) -> Result<Option<LinkRefusal>> {
    use std::os::unix::ffi::OsStrExt;
    let name = std::ffi::CString::new(target.as_os_str().as_bytes())
        .map_err(|_| Error::new("unsafe-storage-path", 400))?;
    let mut stat = std::mem::MaybeUninit::<libc::statfs>::uninit();
    // SAFETY: `name` is NUL-terminated and statfs fills `stat` when it succeeds.
    if unsafe { libc::statfs(name.as_ptr(), stat.as_mut_ptr()) } != 0 {
        let error = io::Error::last_os_error();
        if error.kind() == io::ErrorKind::NotFound {
            return Ok(Some(LinkRefusal::TargetMissing));
        }
        return Err(error.into());
    }
    // SAFETY: statfs succeeded above.
    let stat = unsafe { stat.assume_init() };
    #[cfg(target_os = "macos")]
    let network = network_mount_flags(stat.f_flags);
    #[cfg(target_os = "linux")]
    let network = network_file_system(stat.f_type as u32);
    Ok(network.then_some(LinkRefusal::NetworkTarget))
}

#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
fn remote(_: &Path) -> Result<Option<LinkRefusal>> {
    Ok(None)
}

/// macOS marks every mount it does not consider local, network shares and
/// unmarked FUSE mounts alike.
#[cfg(any(target_os = "macos", test))]
fn network_mount_flags(flags: u32) -> bool {
    flags & 0x0000_1000 == 0 // MNT_LOCAL
}

/// The Linux `statfs` magic numbers of network file systems. FUSE and 9p are
/// left out because local file systems use them too.
#[cfg(any(target_os = "linux", test))]
fn network_file_system(magic: u32) -> bool {
    matches!(
        magic,
        0x6969 // NFS
        | 0x517B // SMB
        | 0xFF53_4D42 // CIFS
        | 0xFE53_4D42 // SMB2
        | 0x5346_414F | 0x6B41_4653 // AFS
        | 0x7375_7245 // Coda
        | 0x564C // NCP
        | 0x00C3_6400 // Ceph
    )
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// Creates a directory junction on Windows and a symlink elsewhere. The
    /// arguments name only the calling test's temporary directories.
    pub(crate) fn link(target: &Path, link: &Path) {
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, link).unwrap();
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            let result = std::process::Command::new("cmd.exe")
                .creation_flags(0x08000000)
                .args(["/c", "mklink", "/J"])
                .arg(link)
                .arg(target)
                .output()
                .unwrap();
            assert!(
                result.status.success(),
                "synthetic junction creation failed: {}",
                String::from_utf8_lossy(&result.stderr)
            );
        }
    }

    #[test]
    fn a_link_at_the_data_directory_leads_to_its_canonical_target() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("target");
        fs::create_dir(&target).unwrap();
        let entry = dir.path().join("entry");
        link(&target, &entry);
        let canonical = fs::canonicalize(&target).unwrap();
        assert_eq!(
            inspect(&entry).unwrap(),
            DataRoot::Linked(canonical.clone())
        );
        assert_eq!(storage(&entry).unwrap(), canonical);
        assert_eq!(crate::resolve_data_root(&entry).unwrap(), canonical);
        // A trailing separator or `.` names the same entry.
        for spelling in [entry.join(""), entry.join(".")] {
            assert_eq!(storage(&spelling).unwrap(), canonical, "{spelling:?}");
        }

        let plain = dir.path().join("plain");
        assert_eq!(inspect(&plain).unwrap(), DataRoot::Absent);
        assert_eq!(storage(&plain).unwrap(), plain);
        fs::create_dir(&plain).unwrap();
        assert_eq!(inspect(&plain).unwrap(), DataRoot::Ordinary);
        assert_eq!(storage(&plain).unwrap(), plain);
        assert_eq!(
            inspect(Path::new("relative")).unwrap_err().code,
            "absolute-data-dir-required"
        );
    }

    #[test]
    fn missing_and_file_targets_are_refused_with_their_own_codes() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("target");
        fs::create_dir(&target).unwrap();
        let entry = dir.path().join("entry");
        link(&target, &entry);
        fs::remove_dir(&target).unwrap();
        assert_eq!(
            inspect(&entry).unwrap(),
            DataRoot::Refused(LinkRefusal::TargetMissing)
        );
        assert_eq!(
            crate::resolve_data_root(&entry).unwrap_err().code,
            "data-dir-link-target-missing"
        );
        assert_eq!(
            storage(&entry).unwrap_err().code,
            "data-dir-link-target-missing"
        );
        for spelling in [entry.join(""), entry.join(".")] {
            assert_eq!(
                inspect(&spelling).unwrap(),
                DataRoot::Refused(LinkRefusal::TargetMissing),
                "{spelling:?}"
            );
        }

        fs::write(&target, b"file").unwrap();
        assert_eq!(
            inspect(&entry).unwrap(),
            DataRoot::Refused(LinkRefusal::NotDirectory)
        );
        assert_eq!(
            storage(&entry).unwrap_err().code,
            "data-dir-link-not-directory"
        );
        assert_eq!(fs::read(&target).unwrap(), b"file");
    }

    #[test]
    fn a_link_loop_is_refused_as_unsafe() {
        let dir = tempfile::tempdir().unwrap();
        let first = dir.path().join("first");
        let second = dir.path().join("second");
        link(&second, &first);
        link(&first, &second);
        assert_eq!(inspect(&first).unwrap_err().code, "unsafe-storage-path");
    }

    #[test]
    fn network_locations_are_recognized_on_every_platform() {
        assert!(network_file_system(0x6969));
        assert!(network_file_system(0xFF53_4D42));
        assert!(network_file_system(0x00C3_6400));
        assert!(!network_file_system(0xEF53)); // ext4
        assert!(!network_file_system(0x6573_5546)); // FUSE
        assert!(network_mount_flags(0));
        assert!(!network_mount_flags(0x0000_1000));
        #[cfg(windows)]
        {
            for share in [r"\\?\UNC\server\share\data", r"\\server\share\data"] {
                assert_eq!(windows_location(Path::new(share)), WindowsLocation::Share);
            }
            assert_eq!(
                windows_location(Path::new(r"\\?\C:\data")),
                WindowsLocation::Drive(b'C')
            );
            assert_eq!(
                windows_location(Path::new(
                    r"\\?\Volume{00000000-0000-0000-0000-000000000000}\x"
                )),
                WindowsLocation::Other
            );
            assert_eq!(
                remote(Path::new(r"\\?\UNC\server\share\data")).unwrap(),
                Some(LinkRefusal::NetworkTarget)
            );
            assert_eq!(
                remote(Path::new(r"\\?\GLOBALROOT\Device\X"))
                    .unwrap_err()
                    .code,
                "unsafe-storage-path"
            );
        }
    }
}
