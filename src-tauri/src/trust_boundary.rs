//! Shared trust-boundary primitives.
//!
//! These helpers guard filesystem and identifier validation at process
//! boundaries and were previously copied per subsystem; every consumer must
//! keep the exact same semantics, so they live here once.

use std::fs::Metadata;
use std::io;
use std::path::{Component, Path, PathBuf};

/// Open a regular source without following a final symlink/reparse point. Callers that spool
/// mutable data compare handle identity and modification metadata before and after the copy.
pub(crate) fn open_regular_source(path: &Path) -> io::Result<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000);
    }
    let file = options.open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() || is_link_like(&metadata) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "source is not a regular file",
        ));
    }
    Ok(file)
}

/// A byte of the canonical lowercase hexadecimal alphabet.
pub(crate) fn is_lower_hex_byte(byte: u8) -> bool {
    byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)
}

/// A canonical lowercase SHA-256 hex string (64 lowercase hex characters).
pub(crate) fn is_lower_hex_256(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(is_lower_hex_byte)
}

/// Whether the metadata describes a symlink or, on Windows, any reparse
/// point (junctions included) that could redirect a trusted path.
#[cfg(windows)]
pub(crate) fn is_link_like(metadata: &Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    metadata.file_type().is_symlink()
        || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

#[cfg(not(windows))]
pub(crate) fn is_link_like(metadata: &Metadata) -> bool {
    metadata.file_type().is_symlink()
}

/// Durably syncs a directory's entries where the platform supports it.
/// Returns whether a sync actually happened (Windows directory handles do
/// not support fsync, so entry durability rides on the volume there).
#[cfg(unix)]
pub(crate) fn sync_directory(path: &Path) -> io::Result<bool> {
    std::fs::File::open(path)?.sync_all()?;
    Ok(true)
}

#[cfg(not(unix))]
pub(crate) fn sync_directory(_path: &Path) -> io::Result<bool> {
    Ok(false)
}

/// The name `tempfile` gives with `prefix` and its default six random characters.
pub(crate) fn is_tempfile_name(name: &str, prefix: &str) -> bool {
    name.strip_prefix(prefix)
        .is_some_and(|random| random.len() == 6 && random.bytes().all(|byte| byte.is_ascii_alphanumeric()))
}

/// A canonical lowercase hyphenated UUID.
pub(crate) fn is_uuid_name(name: &str) -> bool {
    uuid::Uuid::parse_str(name).is_ok_and(|parsed| parsed.to_string() == name)
}

/// `<uuid>.tmp`, the temporary beside a published file.
pub(crate) fn is_uuid_tmp_name(name: &str) -> bool {
    name.strip_suffix(".tmp").is_some_and(is_uuid_name)
}

fn redirected(reason: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, reason.to_owned())
}

/// Every directory from `base` down to `directory` is a real directory, not a link or
/// reparse point. `false` when one of them does not exist.
fn owned_directory(base: &Path, directory: &Path) -> io::Result<bool> {
    let relative = directory
        .strip_prefix(base)
        .map_err(|_| redirected("cleanup directory is outside its managed directory"))?;
    let mut current = base.to_path_buf();
    for component in std::iter::once(None).chain(relative.components().map(Some)) {
        match component {
            None => {}
            Some(Component::Normal(part)) => current.push(part),
            Some(_) => return Err(redirected("cleanup directory is outside its managed directory")),
        }
        match std::fs::symlink_metadata(&current) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
            Err(error) => return Err(error),
            Ok(metadata) if is_link_like(&metadata) || !metadata.is_dir() => {
                return Err(redirected("cleanup directory is redirected"));
            }
            Ok(_) => {}
        }
    }
    Ok(true)
}

/// Deletes the entry `name` of `directory`, which lies at or below `base`, a directory the
/// caller manages. Only a name that `accepts` allows and that stays inside `directory` is
/// deleted, and a link or reparse point (a Windows junction too) at the entry or on the way
/// to it stops the deletion with an error. A directory goes with its contents; a link inside
/// it is removed as a link, never followed. Returns whether something was deleted.
pub(crate) fn remove_owned_entry(
    base: &Path,
    directory: &Path,
    name: &str,
    accepts: fn(&str) -> bool,
) -> io::Result<bool> {
    if !accepts(name) {
        return Ok(false);
    }
    let mut components = Path::new(name).components();
    if !matches!((components.next(), components.next()), (Some(Component::Normal(part)), None) if part == name) {
        return Err(redirected("cleanup entry is outside its managed directory"));
    }
    if !owned_directory(base, directory)? {
        return Ok(false);
    }
    let entry = directory.join(name);
    let metadata = match std::fs::symlink_metadata(&entry) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
        result => result?,
    };
    if is_link_like(&metadata) {
        return Err(redirected("cleanup entry is a link"));
    }
    // remove_dir_all removes nested links without following them.
    let removed = if metadata.is_dir() { std::fs::remove_dir_all(&entry) } else { std::fs::remove_file(&entry) };
    match removed {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

/// An entry a start sweep found, deleted later through `remove_owned_entry`.
pub(crate) struct OwnedEntry {
    base: PathBuf,
    directory: PathBuf,
    name: String,
    accepts: fn(&str) -> bool,
}

impl OwnedEntry {
    pub(crate) fn new(base: &Path, directory: &Path, name: &str, accepts: fn(&str) -> bool) -> Self {
        Self { base: base.to_owned(), directory: directory.to_owned(), name: name.to_owned(), accepts }
    }

    pub(crate) fn remove(&self) -> io::Result<bool> {
        remove_owned_entry(&self.base, &self.directory, &self.name, self.accepts)
    }

    pub(crate) fn path(&self) -> PathBuf {
        self.directory.join(&self.name)
    }

    pub(crate) fn name(&self) -> &str {
        &self.name
    }
}

/// The entries of `directory` whose names `accepts` allows. A start sweep lists them before
/// any work of this run can create one, so deleting them later never takes this run's files.
pub(crate) fn list_owned_entries(
    base: &Path,
    directory: &Path,
    accepts: fn(&str) -> bool,
) -> io::Result<Vec<OwnedEntry>> {
    if !owned_directory(base, directory)? {
        return Ok(Vec::new());
    }
    let mut found = Vec::new();
    for entry in std::fs::read_dir(directory)? {
        if let Some(name) = entry?.file_name().to_str().filter(|name| accepts(name)) {
            found.push(OwnedEntry::new(base, directory, name, accepts));
        }
    }
    Ok(found)
}

/// Deletes what a start sweep listed beside startup. A failure is logged and the entry is
/// found again at the next start.
pub(crate) fn remove_owned_entries_later(entries: Vec<OwnedEntry>, label: &'static str) {
    if entries.is_empty() {
        return;
    }
    let spawned = std::thread::Builder::new().name("start-cleanup".into()).spawn(move || {
        for entry in entries {
            if let Err(error) = entry.remove() {
                crate::nlog!("warn", "{label} leftover was not removed: {error}");
            }
        }
    });
    if let Err(error) = spawned {
        crate::nlog!("warn", "{label} leftovers were not removed: {error}");
    }
}

/// Android forbids app hard links. Move a completed file atomically while
/// preserving an existing destination, including a dangling symlink.
/// Callers must sync the source and destination directories after success.
#[cfg(target_os = "android")]
pub(crate) fn rename_without_replace(source: &Path, destination: &Path) -> io::Result<()> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};

    let source = CString::new(source.as_os_str().as_bytes())?;
    let destination = CString::new(destination.as_os_str().as_bytes())?;
    // Use the syscall without depending on bionic's API 30 renameat2 wrapper.
    // SAFETY: both C strings remain valid for the duration of the syscall.
    let result = unsafe {
        libc::syscall(
            libc::SYS_renameat2,
            libc::AT_FDCWD,
            source.as_ptr(),
            libc::AT_FDCWD,
            destination.as_ptr(),
            libc::RENAME_NOREPLACE,
        )
    };
    if result == 0 {
        Ok(())
    } else {
        // Do not fall back to rename(), which would overwrite a live object.
        Err(io::Error::last_os_error())
    }
}

/// Same-volume move with no replacement. Unlike hard-link + unlink, this updates
/// the staging name in one operation and also works on Windows filesystems without links.
#[cfg(windows)]
pub(crate) fn rename_without_replace(source: &Path, destination: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::MoveFileExW;
    let source: Vec<u16> = source.as_os_str().encode_wide().chain(Some(0)).collect();
    let destination: Vec<u16> = destination
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect();
    // SAFETY: both paths are NUL terminated and live throughout the call. Flags 0
    // neither replace an existing destination nor copy across volumes.
    if unsafe { MoveFileExW(source.as_ptr(), destination.as_ptr(), 0) } != 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    fn link_directory(target: &Path, link: &Path) {
        std::os::unix::fs::symlink(target, link).unwrap();
    }

    #[cfg(windows)]
    fn link_directory(target: &Path, link: &Path) {
        use std::os::windows::process::CommandExt;
        let output = std::process::Command::new("cmd")
            .creation_flags(0x08000000)
            .args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .output()
            .unwrap();
        assert!(output.status.success(), "create junction: {output:?}");
    }

    fn write(path: &Path) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, b"synthetic").unwrap();
    }

    fn scratch(name: &str) -> bool {
        is_tempfile_name(name, "scratch-")
    }

    #[test]
    fn owned_entry_removal_keeps_to_its_names_and_directory_and_never_follows_a_link() {
        let root = tempfile::tempdir().unwrap();
        let base = root.path().join("managed");
        let directory = base.join("area");
        let outside = tempfile::tempdir().unwrap();
        write(&outside.path().join("kept"));

        write(&directory.join("scratch-a1B2c3").join("nested").join("body"));
        write(&directory.join("scratch-long-name"));
        write(&directory.join("other"));
        let listed = list_owned_entries(&base, &directory, scratch).unwrap();
        assert_eq!(listed.iter().map(OwnedEntry::path).collect::<Vec<_>>(), [directory.join("scratch-a1B2c3")]);
        // A link inside a deleted tree goes as a link; what it points at stays.
        link_directory(outside.path(), &directory.join("scratch-a1B2c3").join("linked"));
        assert!(listed[0].remove().unwrap());
        assert!(!directory.join("scratch-a1B2c3").exists());
        assert!(outside.path().join("kept").is_file());

        // A name the caller does not write stays.
        assert!(!remove_owned_entry(&base, &directory, "scratch-long-name", scratch).unwrap());
        assert!(!remove_owned_entry(&base, &directory, "other", scratch).unwrap());
        assert!(directory.join("scratch-long-name").is_file() && directory.join("other").is_file());

        // A name or a directory that leaves the managed directory is refused.
        write(&root.path().join("escaped"));
        for name in ["..", "../escaped", "nested/escaped", "/escaped"] {
            assert!(remove_owned_entry(&base, &directory, name, |_| true).is_err(), "{name}");
        }
        #[cfg(windows)]
        for name in ["nested\\escaped", "C:escaped"] {
            assert!(remove_owned_entry(&base, &directory, name, |_| true).is_err(), "{name}");
        }
        assert!(remove_owned_entry(&base, &directory.join(".."), "escaped", |_| true).is_err());
        assert!(remove_owned_entry(&base, root.path(), "escaped", |_| true).is_err());
        assert!(root.path().join("escaped").is_file());

        // A link at the entry or on the way to it stops the removal.
        link_directory(outside.path(), &directory.join("scratch-L1nked"));
        let refused = remove_owned_entry(&base, &directory, "scratch-L1nked", scratch).unwrap_err();
        assert_eq!(refused.kind(), io::ErrorKind::InvalidData);
        assert!(list_owned_entries(&base, &directory, scratch).unwrap()[0].remove().is_err());
        assert!(std::fs::symlink_metadata(directory.join("scratch-L1nked")).is_ok());
        let linked_area = base.join("linked-area");
        link_directory(outside.path(), &linked_area);
        assert!(remove_owned_entry(&base, &linked_area, "kept", |_| true).is_err());
        assert!(list_owned_entries(&base, &linked_area, |_| true).is_err());
        assert!(outside.path().join("kept").is_file());

        // Nothing there is not an error.
        assert!(!remove_owned_entry(&base, &base.join("missing"), "scratch-a1B2c3", scratch).unwrap());
        assert!(list_owned_entries(&base, &base.join("missing"), scratch).unwrap().is_empty());
    }
}
