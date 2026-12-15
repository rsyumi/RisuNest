//! A configured data directory names the instance, and the directory it leads
//! to holds the data. They differ only when the entry is a junction or a
//! directory symlink.

use crate::Result;
pub use risunest_sync_server::data_root::LinkRefusal;
use risunest_sync_server::data_root::{self, DataRoot};
use std::path::{Component, Path, PathBuf};

/// A data directory whose storage can be used.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DataDir {
    entry: PathBuf,
    storage: PathBuf,
    linked: bool,
}

impl DataDir {
    /// A data directory already known to have no link at its entry.
    pub fn plain(path: impl Into<PathBuf>) -> Self {
        let entry = path.into();
        Self {
            storage: entry.clone(),
            entry,
            linked: false,
        }
    }

    /// The configured path: instance names, registrations, schedules and
    /// `--data-dir` arguments use it.
    pub fn entry(&self) -> &Path {
        &self.entry
    }

    /// The directory that holds the data. For a link this is the canonical
    /// target, which keeps the `\\?\` prefix on Windows.
    pub fn storage(&self) -> &Path {
        &self.storage
    }

    pub fn is_linked(&self) -> bool {
        self.linked
    }
}

/// What a configured entry leads to, including a link that cannot be used.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DataLocation {
    Usable(DataDir),
    Refused {
        entry: PathBuf,
        refusal: LinkRefusal,
    },
}

impl DataLocation {
    pub fn entry(&self) -> &Path {
        match self {
            Self::Usable(data) => data.entry(),
            Self::Refused { entry, .. } => entry,
        }
    }

    pub fn usable(&self) -> Option<&DataDir> {
        match self {
            Self::Usable(data) => Some(data),
            Self::Refused { .. } => None,
        }
    }

    /// Whether the entry is a link, usable or not.
    pub fn is_linked(&self) -> bool {
        self.usable().is_none_or(DataDir::is_linked)
    }

    pub fn into_usable(self) -> Result<DataDir> {
        match self {
            Self::Usable(data) => Ok(data),
            Self::Refused { refusal, .. } => Err(refusal.code().into()),
        }
    }
}

/// The entry path with every existing ancestor canonicalized and missing
/// components kept as given. The final component is never followed.
fn normalized_entry(path: &Path) -> Result<PathBuf> {
    if !path.is_absolute() {
        return Err("absolute-data-dir-required".into());
    }
    if path
        .components()
        .any(|part| matches!(part, Component::ParentDir))
    {
        return Err("unsafe-storage-path".into());
    }
    let mut ancestor = path.parent().ok_or("invalid-data-dir")?;
    let mut missing = vec![path.file_name().ok_or("invalid-data-dir")?.to_owned()];
    loop {
        match std::fs::canonicalize(ancestor) {
            Ok(mut resolved) => {
                for name in missing.iter().rev() {
                    resolved.push(name);
                }
                return Ok(resolved);
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                match std::fs::symlink_metadata(ancestor) {
                    Ok(_) => return Err("unsafe-storage-path".into()),
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
                    Err(_) => return Err("storage-io".into()),
                }
                missing.push(ancestor.file_name().ok_or("invalid-data-dir")?.to_owned());
                ancestor = ancestor.parent().ok_or("invalid-data-dir")?;
            }
            Err(_) => return Err("storage-io".into()),
        }
    }
}

/// Resolves a path that must not be a link itself, such as the instance registry.
pub(crate) fn unlinked(path: &Path) -> Result<PathBuf> {
    if !path.is_absolute() {
        return Err("absolute-data-dir-required".into());
    }
    match std::fs::symlink_metadata(path) {
        Ok(metadata) => {
            #[cfg(windows)]
            let linked = {
                use std::os::windows::fs::MetadataExt;
                metadata.file_attributes() & 0x400 != 0
            };
            #[cfg(not(windows))]
            let linked = metadata.file_type().is_symlink();
            if linked {
                return Err("unsafe-storage-path".into());
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
        Err(_) => return Err("storage-io".into()),
    }
    normalized_entry(path)
}

/// Locates a configured data directory once for an operation. A link at the
/// entry is inspected without following anything inside it.
pub fn locate(path: &Path) -> Result<DataLocation> {
    locate_entry(normalized_entry(path)?)
}

/// Locates an entry exactly as recorded, without normalizing its spelling.
pub(crate) fn locate_entry(entry: impl Into<PathBuf>) -> Result<DataLocation> {
    let entry = entry.into();
    Ok(
        match data_root::inspect(&entry).map_err(|error| error.code.to_owned())? {
            DataRoot::Absent | DataRoot::Ordinary => DataLocation::Usable(DataDir::plain(entry)),
            DataRoot::Linked(storage) => DataLocation::Usable(DataDir {
                entry,
                storage,
                linked: true,
            }),
            DataRoot::Refused(refusal) => DataLocation::Refused { entry, refusal },
        },
    )
}

/// Resolves a configured data directory whose storage an operation will use.
pub fn resolve(path: &Path) -> Result<DataDir> {
    locate(path)?.into_usable()
}

/// Fails when `data`, located earlier, no longer leads to the same storage:
/// its link now leads nowhere usable or to another directory. A manager that
/// stays open checks this before it writes, so it never recreates a link's
/// target that went away.
pub fn unchanged(data: &DataDir) -> Result<()> {
    match locate(data.entry())? {
        DataLocation::Usable(now) if now.storage == data.storage => Ok(()),
        DataLocation::Usable(_) => Err("manager-restart-required".into()),
        DataLocation::Refused { refusal, .. } => Err(refusal.code().into()),
    }
}

/// Verifies a link just placed at a data directory entry and returns the
/// canonical directory it leads to (`\\?\`-prefixed on Windows). An entry that
/// is absent or not a link fails with `data-dir-not-linked`; a link that
/// cannot be used fails with `data-dir-link-target-missing`,
/// `data-dir-link-network` or `data-dir-link-not-directory`; other failures
/// return `unsafe-storage-path`, `storage-io` or a path validation code.
pub fn verify_link(entry: &Path) -> std::result::Result<PathBuf, String> {
    match locate(entry)? {
        DataLocation::Usable(data) if data.linked => Ok(data.storage),
        DataLocation::Usable(_) => Err("data-dir-not-linked".into()),
        DataLocation::Refused { refusal, .. } => Err(refusal.code().into()),
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::fs;

    /// Creates a directory junction on Windows and a symlink elsewhere. The
    /// arguments name only the calling test's temporary directories.
    pub(crate) fn link(target: &Path, link: &Path) {
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, link).unwrap();
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            let plain = |path: &Path| {
                let text = path.to_str().unwrap();
                PathBuf::from(text.strip_prefix(r"\\?\").unwrap_or(text))
            };
            let result = std::process::Command::new("cmd.exe")
                .creation_flags(0x08000000)
                .args(["/c", "mklink", "/J"])
                .arg(plain(link))
                .arg(plain(target))
                .output()
                .unwrap();
            assert!(
                result.status.success(),
                "synthetic junction creation failed: {}",
                String::from_utf8_lossy(&result.stderr)
            );
        }
    }

    /// UTF-16 code units of a resolved path, without the `\\?\` prefix.
    pub(crate) fn units(path: &Path) -> usize {
        let text = path.to_str().unwrap();
        text.strip_prefix(r"\\?\")
            .unwrap_or(text)
            .encode_utf16()
            .count()
    }

    /// A directory under the canonical `base` whose resolved path is exactly
    /// `length` UTF-16 code units, whatever the length of the temporary directory.
    pub(crate) fn padded_directory(base: &Path, length: usize) -> PathBuf {
        let prefix = "데이터 😀 ";
        let fill = length - units(base) - 1 - prefix.encode_utf16().count();
        let path = base.join(format!("{prefix}{}", "x".repeat(fill)));
        assert_eq!(units(&path), length);
        fs::create_dir(&path).unwrap();
        path
    }

    #[test]
    fn a_plain_entry_keeps_the_resolved_spelling_for_both_paths() {
        let temp = tempfile::tempdir().unwrap();
        let canonical = temp.path().canonicalize().unwrap();
        for path in [temp.path().join("missing/data"), temp.path().join("data")] {
            let data = resolve(&path).unwrap();
            let expected = canonical.join(path.strip_prefix(temp.path()).unwrap());
            assert_eq!(data, DataDir::plain(&expected));
            assert!(!data.is_linked());
        }
        fs::create_dir(temp.path().join("data")).unwrap();
        assert_eq!(
            resolve(&temp.path().join("data")).unwrap(),
            DataDir::plain(canonical.join("data"))
        );
        assert!(!temp.path().join("missing").exists());
        assert_eq!(
            resolve(Path::new("relative")).unwrap_err(),
            "absolute-data-dir-required"
        );
        assert_eq!(
            resolve(&temp.path().join("missing/../data")).unwrap_err(),
            "unsafe-storage-path"
        );
    }

    #[test]
    fn a_linked_entry_keeps_its_name_and_stores_in_the_target() {
        let temp = tempfile::tempdir().unwrap();
        let canonical = temp.path().canonicalize().unwrap();
        let target = temp.path().join("target");
        fs::create_dir(&target).unwrap();
        link(&target, &temp.path().join("entry"));
        let data = resolve(&temp.path().join("entry")).unwrap();
        assert_eq!(data.entry(), canonical.join("entry"));
        assert_eq!(data.storage(), target.canonicalize().unwrap());
        assert!(data.is_linked());
        assert_eq!(unchanged(&data), Ok(()));
        assert_eq!(
            verify_link(&temp.path().join("entry")).unwrap(),
            target.canonicalize().unwrap()
        );
        assert_eq!(
            unlinked(&temp.path().join("entry")).unwrap_err(),
            "unsafe-storage-path"
        );
        assert_eq!(
            verify_link(&temp.path().join("target")).unwrap_err(),
            "data-dir-not-linked"
        );
        assert_eq!(
            verify_link(&temp.path().join("absent")).unwrap_err(),
            "data-dir-not-linked"
        );

        fs::rename(&target, temp.path().join("moved")).unwrap();
        let location = locate(&temp.path().join("entry")).unwrap();
        assert_eq!(
            location,
            DataLocation::Refused {
                entry: canonical.join("entry"),
                refusal: LinkRefusal::TargetMissing
            }
        );
        assert!(location.is_linked());
        // A directory located earlier is not used once its link leads nowhere.
        assert_eq!(
            unchanged(&data).unwrap_err(),
            "data-dir-link-target-missing"
        );
        assert_eq!(
            resolve(&temp.path().join("entry")).unwrap_err(),
            "data-dir-link-target-missing"
        );
        assert_eq!(
            verify_link(&temp.path().join("entry")).unwrap_err(),
            "data-dir-link-target-missing"
        );
        fs::write(&target, b"file").unwrap();
        assert_eq!(
            verify_link(&temp.path().join("entry")).unwrap_err(),
            "data-dir-link-not-directory"
        );
        assert!(!temp.path().join("moved/manager-update").exists());

        // Nor once it leads to another directory.
        #[cfg(windows)]
        fs::remove_dir(temp.path().join("entry")).unwrap();
        #[cfg(unix)]
        fs::remove_file(temp.path().join("entry")).unwrap();
        link(&temp.path().join("moved"), &temp.path().join("entry"));
        assert_eq!(unchanged(&data).unwrap_err(), "manager-restart-required");
    }
}
