//! Handles, directory identities, volumes and junctions.

use std::ffi::{OsStr, OsString};
use std::io;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::{Component, Path, PathBuf, Prefix};
use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::Storage::FileSystem::{
    CreateDirectoryW, CreateFileW, FileAttributeTagInfo, FileDispositionInfo, FileIdInfo, GetDriveTypeW,
    GetFileAttributesW, GetFileInformationByHandle, GetFileInformationByHandleEx, GetFinalPathNameByHandleW,
    GetFullPathNameW, GetVolumeInformationByHandleW, GetVolumePathNameW, MoveFileExW, SetFileInformationByHandle,
    BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_TAG_INFO, FILE_DISPOSITION_INFO, FILE_FLAG_BACKUP_SEMANTICS,
    FILE_FLAG_OPEN_REPARSE_POINT, FILE_ID_INFO, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
    INVALID_FILE_ATTRIBUTES, MAXIMUM_REPARSE_DATA_BUFFER_SIZE, OPEN_EXISTING, VOLUME_NAME_DOS, VOLUME_NAME_GUID,
};
use windows_sys::Win32::System::IO::DeviceIoControl;
use windows_sys::Win32::System::Ioctl::{FSCTL_DELETE_REPARSE_POINT, FSCTL_GET_REPARSE_POINT, FSCTL_SET_REPARSE_POINT};

pub(super) const MOUNT_POINT: u32 = 0xA000_0003;
pub(super) const SYMLINK: u32 = 0xA000_000C;
pub(super) const DRIVE_UNKNOWN: u32 = 0;
pub(super) const DRIVE_NO_ROOT_DIR: u32 = 1;
pub(super) const DRIVE_REMOTE: u32 = 4;
pub(super) const SHARE_ALL: u32 = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;
/// Others may read and write, but not rename or delete, while the handle is open.
pub(super) const SHARE_PINNED: u32 = FILE_SHARE_READ | FILE_SHARE_WRITE;

pub(super) fn wide(path: &Path) -> Vec<u16> {
    path.as_os_str().encode_wide().chain(Some(0)).collect()
}

fn last_error<T>() -> io::Result<T> {
    Err(io::Error::last_os_error())
}

/// The volume serial number and file ID, which name one directory however a
/// path reaches it.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) struct Identity {
    volume: u64,
    file: [u8; 16],
}

pub(super) struct Handle(HANDLE);

impl Drop for Handle {
    fn drop(&mut self) {
        // SAFETY: the handle is open and owned here.
        unsafe { CloseHandle(self.0) };
    }
}

impl Handle {
    /// Opens a file or directory. Unless `follow` is set, a link is opened
    /// itself rather than what it leads to.
    pub(super) fn open(path: &Path, access: u32, follow: bool) -> io::Result<Self> {
        Self::open_shared(path, access, SHARE_ALL, follow)
    }

    pub(super) fn open_shared(path: &Path, access: u32, share: u32, follow: bool) -> io::Result<Self> {
        let flags = FILE_FLAG_BACKUP_SEMANTICS | if follow { 0 } else { FILE_FLAG_OPEN_REPARSE_POINT };
        let name = wide(path);
        // SAFETY: `name` is NUL-terminated and outlives the call.
        let handle = unsafe { CreateFileW(name.as_ptr(), access, share, null(), OPEN_EXISTING, flags, null_mut()) };
        if handle == INVALID_HANDLE_VALUE { last_error() } else { Ok(Self(handle)) }
    }

    pub(super) fn raw(&self) -> HANDLE {
        self.0
    }
}

pub(super) fn identity(handle: HANDLE) -> io::Result<Identity> {
    let mut info = FILE_ID_INFO::default();
    // SAFETY: `info` is a FILE_ID_INFO of the size passed.
    if unsafe { GetFileInformationByHandleEx(handle, FileIdInfo, (&raw mut info).cast(), size_of::<FILE_ID_INFO>() as u32) } != 0 {
        return Ok(Identity { volume: info.VolumeSerialNumber, file: info.FileId.Identifier });
    }
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: `info` is writable for the call.
    if unsafe { GetFileInformationByHandle(handle, &mut info) } == 0 {
        return last_error();
    }
    let mut file = [0; 16];
    file[..4].copy_from_slice(&info.nFileIndexLow.to_le_bytes());
    file[4..8].copy_from_slice(&info.nFileIndexHigh.to_le_bytes());
    Ok(Identity { volume: u64::from(info.dwVolumeSerialNumber), file })
}

/// The attributes and, for a reparse point, its tag.
pub(super) fn attributes(handle: HANDLE) -> io::Result<(u32, u32)> {
    let mut info = FILE_ATTRIBUTE_TAG_INFO::default();
    // SAFETY: `info` is a FILE_ATTRIBUTE_TAG_INFO of the size passed.
    if unsafe {
        GetFileInformationByHandleEx(handle, FileAttributeTagInfo, (&raw mut info).cast(), size_of::<FILE_ATTRIBUTE_TAG_INFO>() as u32)
    } == 0 {
        return last_error();
    }
    Ok((info.FileAttributes, info.ReparseTag))
}

pub(super) fn attributes_of(path: &Path) -> io::Result<u32> {
    let name = wide(path);
    // SAFETY: `name` is NUL-terminated.
    match unsafe { GetFileAttributesW(name.as_ptr()) } {
        INVALID_FILE_ATTRIBUTES => last_error(),
        attributes => Ok(attributes),
    }
}

/// The path the system reports for an open file, with every link followed and
/// a `\\?\` prefix.
pub(super) fn final_path(handle: HANDLE) -> io::Result<PathBuf> {
    final_path_with(handle, VOLUME_NAME_DOS)
}

fn final_path_with(handle: HANDLE, flags: u32) -> io::Result<PathBuf> {
    let mut buffer = vec![0u16; 512];
    loop {
        // SAFETY: `buffer` is writable for the length passed.
        let length = unsafe { GetFinalPathNameByHandleW(handle, buffer.as_mut_ptr(), buffer.len() as u32, flags) } as usize;
        if length == 0 {
            return last_error();
        }
        if length < buffer.len() {
            buffer.truncate(length);
            return Ok(PathBuf::from(OsString::from_wide(&buffer)));
        }
        buffer.resize(length + 1, 0);
    }
}

pub(super) enum Place {
    /// A drive path without the `\\?\` prefix.
    Local(PathBuf),
    Network,
    Other,
}

/// What a final path names: a plain drive path, a network share or a form
/// with no plain spelling.
pub(super) fn place(verbatim: &Path) -> Place {
    let mut components = verbatim.components();
    match components.next() {
        Some(Component::Prefix(prefix)) => match prefix.kind() {
            Prefix::VerbatimDisk(drive) | Prefix::Disk(drive) => {
                let mut local = PathBuf::from(format!("{}:\\", char::from(drive)));
                for component in components {
                    match component {
                        Component::RootDir => {}
                        Component::Normal(name) => local.push(name),
                        _ => return Place::Other,
                    }
                }
                Place::Local(local)
            }
            Prefix::UNC(..) | Prefix::VerbatimUNC(..) => Place::Network,
            Prefix::Verbatim(_) | Prefix::DeviceNS(_) => Place::Other,
        },
        _ => Place::Other,
    }
}

pub(super) fn full_path(path: &OsStr) -> io::Result<PathBuf> {
    let input: Vec<u16> = path.encode_wide().chain(Some(0)).collect();
    let mut buffer = vec![0u16; input.len() + 16];
    loop {
        // SAFETY: `input` is NUL-terminated and `buffer` is writable for the length passed.
        let length = unsafe { GetFullPathNameW(input.as_ptr(), buffer.len() as u32, buffer.as_mut_ptr(), null_mut()) } as usize;
        if length == 0 {
            return last_error();
        }
        if length < buffer.len() {
            buffer.truncate(length);
            return Ok(PathBuf::from(OsString::from_wide(&buffer)));
        }
        buffer.resize(length, 0);
    }
}

/// The root of the volume that holds an open file, which can be a volume
/// mounted in a folder of another drive.
pub(super) fn volume_root(handle: HANDLE, path: &Path) -> Option<PathBuf> {
    if let Ok(guid) = final_path_with(handle, VOLUME_NAME_GUID) {
        let units: Vec<u16> = guid.as_os_str().encode_wide().collect();
        if let Some(end) = units.iter().skip(4).position(|&unit| unit == u16::from(b'\\')) {
            return Some(PathBuf::from(OsString::from_wide(&units[..4 + end + 1])));
        }
    }
    let name = wide(path);
    let mut buffer = vec![0u16; name.len().max(261) + 1];
    // SAFETY: `name` is NUL-terminated and `buffer` is writable for the length passed.
    if unsafe { GetVolumePathNameW(name.as_ptr(), buffer.as_mut_ptr(), buffer.len() as u32) } == 0 {
        return None;
    }
    let length = buffer.iter().position(|&unit| unit == 0)?;
    Some(PathBuf::from(OsString::from_wide(&buffer[..length])))
}

pub(super) fn drive_type(root: &Path) -> u32 {
    let name = wide(root);
    // SAFETY: `name` is NUL-terminated.
    unsafe { GetDriveTypeW(name.as_ptr()) }
}

/// The file system name and flags of the volume that holds an open file.
pub(super) fn file_system(handle: HANDLE) -> io::Result<(String, u32)> {
    let mut name = [0u16; 64];
    let mut flags = 0;
    // SAFETY: `name` and `flags` are writable; the other outputs are not requested.
    if unsafe {
        GetVolumeInformationByHandleW(handle, null_mut(), 0, null_mut(), null_mut(), &mut flags, name.as_mut_ptr(), name.len() as u32)
    } == 0 {
        return last_error();
    }
    let length = name.iter().position(|&unit| unit == 0).unwrap_or(name.len());
    Ok((String::from_utf16_lossy(&name[..length]), flags))
}

/// Whether a directory has no entries at all, hidden and system ones included.
pub(super) fn is_empty(path: &Path) -> io::Result<bool> {
    Ok(std::fs::read_dir(path)?.next().transpose()?.is_none())
}

pub(super) fn create_directory(path: &Path) -> io::Result<()> {
    let name = wide(path);
    // SAFETY: `name` is NUL-terminated; the directory takes inherited permissions.
    if unsafe { CreateDirectoryW(name.as_ptr(), null()) } == 0 { last_error() } else { Ok(()) }
}

/// Renames without replacing an existing entry.
pub(super) fn rename(from: &Path, to: &Path) -> io::Result<()> {
    let (from, to) = (wide(from), wide(to));
    // SAFETY: both names are NUL-terminated. Flags 0 never replace.
    if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), 0) } == 0 { last_error() } else { Ok(()) }
}

/// Deletes the file or empty directory the handle names when the handle
/// closes. A directory with entries is refused, so nothing is removed
/// recursively. The handle needs `DELETE` access.
pub(super) fn mark_deleted(handle: HANDLE) -> io::Result<()> {
    let info = FILE_DISPOSITION_INFO { DeleteFile: true };
    // SAFETY: `info` is a FILE_DISPOSITION_INFO of the size passed.
    if unsafe { SetFileInformationByHandle(handle, FileDispositionInfo, (&raw const info).cast(), size_of::<FILE_DISPOSITION_INFO>() as u32) } == 0 {
        last_error()
    } else {
        Ok(())
    }
}

fn control(handle: HANDLE, code: u32, input: &[u8], output: &mut [u8]) -> io::Result<usize> {
    let mut returned = 0;
    // SAFETY: both buffers are valid for the lengths passed and the call is synchronous.
    if unsafe {
        DeviceIoControl(handle, code, input.as_ptr().cast(), input.len() as u32, output.as_mut_ptr().cast(), output.len() as u32, &mut returned, null_mut())
    } == 0 {
        return last_error();
    }
    Ok(returned as usize)
}

/// The reparse data of a link opened without following it.
pub(super) fn reparse_data(handle: HANDLE) -> io::Result<Vec<u8>> {
    let mut buffer = vec![0u8; MAXIMUM_REPARSE_DATA_BUFFER_SIZE as usize];
    let length = control(handle, FSCTL_GET_REPARSE_POINT, &[], &mut buffer)?;
    buffer.truncate(length);
    Ok(buffer)
}

/// The folder a junction names in its substitute name, or `None` for any
/// other reparse point.
pub(super) fn mount_point_target(handle: HANDLE) -> io::Result<Option<PathBuf>> {
    let data = reparse_data(handle)?;
    let read = |at: usize| data.get(at..at + 2).map(|bytes| usize::from(u16::from_le_bytes([bytes[0], bytes[1]])));
    if data.get(..4) != Some(&MOUNT_POINT.to_le_bytes()[..]) {
        return Ok(None);
    }
    let (Some(offset), Some(length)) = (read(8), read(10)) else { return Ok(None) };
    let Some(name) = data.get(16 + offset..16 + offset + length) else { return Ok(None) };
    let units: Vec<u16> = name.chunks_exact(2).map(|pair| u16::from_le_bytes([pair[0], pair[1]])).collect();
    let prefix: Vec<u16> = r"\??\".encode_utf16().collect();
    Ok(units.strip_prefix(&prefix[..]).map(|rest| PathBuf::from(OsString::from_wide(rest))))
}

/// Makes the empty directory the handle names a junction to `target`, which
/// must be a plain absolute drive path. The handle needs write access and must
/// be opened without following a link.
pub(super) fn set_mount_point(handle: HANDLE, target: &Path) -> io::Result<()> {
    let print: Vec<u16> = target.as_os_str().encode_wide().collect();
    let substitute: Vec<u16> = r"\??\".encode_utf16().chain(print.iter().copied()).collect();
    let names = (substitute.len() + print.len() + 2) * 2;
    let length = u16::try_from(8 + names).map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))?;
    let mut buffer = Vec::with_capacity(8 + usize::from(length));
    buffer.extend_from_slice(&MOUNT_POINT.to_le_bytes());
    let substitute_length = (substitute.len() * 2) as u16;
    for value in [length, 0, 0, substitute_length, substitute_length + 2, (print.len() * 2) as u16] {
        buffer.extend_from_slice(&value.to_le_bytes());
    }
    for unit in substitute.iter().chain(&[0]).chain(&print).chain(&[0]) {
        buffer.extend_from_slice(&unit.to_le_bytes());
    }
    control(handle, FSCTL_SET_REPARSE_POINT, &buffer, &mut []).map(drop)
}

/// Turns a junction back into the empty directory it was set on.
pub(super) fn delete_mount_point(handle: HANDLE) -> io::Result<()> {
    let mut buffer = MOUNT_POINT.to_le_bytes().to_vec();
    buffer.extend_from_slice(&[0; 4]);
    control(handle, FSCTL_DELETE_REPARSE_POINT, &buffer, &mut []).map(drop)
}
