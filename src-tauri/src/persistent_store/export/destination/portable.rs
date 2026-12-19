use super::{
    atomic_replace, io_error, validated_destination, DestinationWriteError, RecordedTemporary,
};
use crate::asset_repository::{exact_file_identity, ExactFileIdentity};
#[cfg(not(windows))]
use crate::trust_boundary::open_regular_source as open_candidate_identity;
use std::{
    fs::{self, File, OpenOptions},
    io,
    path::{Path, PathBuf},
};

pub(super) mod recovery;
#[cfg(unix)]
mod unix;

fn directory(path: &Path) -> io::Result<File> {
    cap_primitives::fs::open_ambient_dir(path, cap_primitives::ambient_authority())
}

#[cfg(windows)]
fn open_candidate_identity(path: &Path) -> io::Result<File> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES,
    };
    let file = OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() || crate::trust_boundary::is_link_like(&metadata) {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(file)
}

#[cfg(windows)]
fn file_access(file: &File, information: u32) -> io::Result<Vec<u32>> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::{
        Foundation::ERROR_INSUFFICIENT_BUFFER, Security::GetKernelObjectSecurity,
    };
    let mut bytes = 0;
    unsafe {
        GetKernelObjectSecurity(
            file.as_raw_handle(),
            information,
            std::ptr::null_mut(),
            0,
            &mut bytes,
        );
    }
    let error = io::Error::last_os_error();
    if error.raw_os_error() != Some(ERROR_INSUFFICIENT_BUFFER as i32) || bytes == 0 {
        return Err(error);
    }
    let mut descriptor = vec![0_u32; (bytes as usize).div_ceil(4)];
    let result = unsafe {
        GetKernelObjectSecurity(
            file.as_raw_handle(),
            information,
            descriptor.as_mut_ptr().cast(),
            bytes,
            &mut bytes,
        )
    };
    if result == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(descriptor)
}

#[cfg(windows)]
fn apply_access(file: &File, dacl: &[u32]) -> io::Result<()> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Security::{SetKernelObjectSecurity, DACL_SECURITY_INFORMATION};
    if unsafe {
        SetKernelObjectSecurity(
            file.as_raw_handle(),
            DACL_SECURITY_INFORMATION,
            dacl.as_ptr().cast_mut().cast(),
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    if file_access(file, DACL_SECURITY_INFORMATION)? != dacl {
        return Err(io::ErrorKind::Unsupported.into());
    }
    Ok(())
}

fn still_names(path: &Path, held: &File, open: fn(&Path) -> io::Result<File>) -> bool {
    let current = || -> io::Result<bool> {
        Ok(exact_file_identity(held)? == exact_file_identity(&open(path)?)?)
    };
    current().unwrap_or(false)
}

struct CandidateFile {
    path: PathBuf,
    file: File,
    journaled: bool,
    #[cfg(windows)]
    publication_access: Option<Vec<u32>>,
}

impl CandidateFile {
    fn create(path: PathBuf, _atomic: bool) -> io::Result<Self> {
        let mut options = OpenOptions::new();
        options.read(true).write(true).create_new(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            use windows_sys::Win32::{
                Foundation::{GENERIC_READ, GENERIC_WRITE},
                Storage::FileSystem::{FILE_SHARE_DELETE, FILE_SHARE_READ, WRITE_DAC},
            };
            // The candidate inherits final-file access at creation. Keep its contents
            // private until publication, including handles opened in the selected parent.
            options.share_mode(if _atomic {
                FILE_SHARE_DELETE
            } else {
                FILE_SHARE_DELETE | FILE_SHARE_READ
            });
            if _atomic {
                options.access_mode(GENERIC_READ | GENERIC_WRITE | WRITE_DAC);
            }
        }
        let file = options.open(&path)?;
        Ok(Self {
            path,
            file,
            journaled: false,
            #[cfg(windows)]
            publication_access: None,
        })
    }

    #[cfg(windows)]
    fn protect_until_verified(
        &mut self,
        owned: &Path,
        destination: &[u32],
        original_owner: &[u32],
    ) -> io::Result<()> {
        use windows_sys::Win32::Security::{
            DACL_SECURITY_INFORMATION, GROUP_SECURITY_INFORMATION, OWNER_SECURITY_INFORMATION,
        };
        let reference = tempfile::tempfile_in(owned)?;
        let ownership = OWNER_SECURITY_INFORMATION | GROUP_SECURITY_INFORMATION;
        if file_access(&self.file, ownership)? != original_owner
            || file_access(&reference, ownership)? != original_owner
        {
            return Err(io::ErrorKind::Unsupported.into());
        }
        let private = file_access(&reference, DACL_SECURITY_INFORMATION)?;
        if private != destination || file_access(&self.file, DACL_SECURITY_INFORMATION)? != private
        {
            // Prove the filesystem can reproduce both ACLs while the candidate is empty.
            apply_access(&self.file, &private)?;
            apply_access(&self.file, destination)?;
            apply_access(&self.file, &private)?;
            self.publication_access = Some(destination.to_owned());
        }
        Ok(())
    }

    fn move_to(&mut self, destination: &Path) -> io::Result<()> {
        if !still_names(&self.path, &self.file, open_candidate_identity) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "portable candidate changed",
            ));
        }
        atomic_replace(&self.path, destination)?;
        self.path = destination.to_owned();
        Ok(())
    }
}

impl Drop for CandidateFile {
    fn drop(&mut self) {
        if !self.journaled && still_names(&self.path, &self.file, open_candidate_identity) {
            let _ = fs::remove_file(&self.path);
        }
    }
}

/// An empty private directory on the destination volume for cross-volume exports.
/// Remove only the directory we created, after CandidateFile has released its file.
struct PrivateDirectory {
    path: PathBuf,
    held: Option<File>,
    recovery_job: Option<PathBuf>,
}

impl PrivateDirectory {
    fn create(parent: &Path) -> io::Result<Self> {
        let mut builder = tempfile::Builder::new();
        builder.prefix(".risunest-backup-");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            builder.permissions(fs::Permissions::from_mode(0o700));
        }
        let temp = builder.tempdir_in(parent)?;
        let held = directory(temp.path())?;
        Ok(Self {
            path: temp.keep(),
            held: Some(held),
            recovery_job: None,
        })
    }
}

impl Drop for PrivateDirectory {
    fn drop(&mut self) {
        if let Some(job) = self.recovery_job.take() {
            self.held.take();
            let _ = recovery::release(&job);
            return;
        }
        if self
            .held
            .as_ref()
            .is_some_and(|held| still_names(&self.path, held, directory))
        {
            self.held.take();
            let _ = fs::remove_dir(&self.path);
        }
    }
}

pub(crate) struct PortableCandidate {
    output: CandidateFile,
    scratch: Option<PrivateDirectory>,
    destination: PathBuf,
    selected_parent: PathBuf,
    parent_handle: File,
    copy: bool,
}

impl PortableCandidate {
    pub(crate) fn create(owned: &Path, selected: &Path) -> Result<Self, DestinationWriteError> {
        // A destination-side scratch directory inherits Windows ACLs. Only the private
        // job directory is eligible for atomic publication on this target.
        Self::create_with(owned, selected, !cfg!(windows), CandidateFile::move_to)
    }

    fn create_with(
        owned: &Path,
        selected: &Path,
        external_scratch: bool,
        mut relocate: impl FnMut(&mut CandidateFile, &Path) -> io::Result<()>,
    ) -> Result<Self, DestinationWriteError> {
        let parent = selected
            .parent()
            .ok_or(DestinationWriteError::InvalidDestination)?;
        let destination = validated_destination(parent, selected)?;
        let canonical_parent = destination
            .parent()
            .ok_or(DestinationWriteError::InvalidDestination)?;
        if fs::canonicalize(owned).map_err(|_| DestinationWriteError::InvalidSource)?
            == canonical_parent
        {
            return Err(DestinationWriteError::InvalidDestination);
        }
        let parent_handle = directory(canonical_parent)
            .map_err(|e| io_error("open portable destination directory", e))?;
        let mut scratch = None;
        #[cfg(not(unix))]
        let recorded = RecordedTemporary::new(&destination)
            .map_err(|e| io_error("record portable destination file", e))?;
        #[cfg(not(unix))]
        let atomic = CandidateFile::create(recorded.path.clone(), true).and_then(
            |mut sibling| {
                #[cfg(windows)]
                let (access, owner) = {
                    use windows_sys::Win32::Security::{
                        DACL_SECURITY_INFORMATION, GROUP_SECURITY_INFORMATION,
                        OWNER_SECURITY_INFORMATION,
                    };
                    (
                        file_access(&sibling.file, DACL_SECURITY_INFORMATION)?,
                        file_access(
                            &sibling.file,
                            OWNER_SECURITY_INFORMATION | GROUP_SECURITY_INFORMATION,
                        )?,
                    )
                };
                let mut reserve = |parent: &Path, external: bool| {
                    let mut temp = PrivateDirectory::create(parent)?;
                    relocate(&mut sibling, &temp.path.join("archive.risunest.part"))?;
                    #[cfg(windows)]
                    if !external {
                        if let Err(error) = sibling.protect_until_verified(owned, &access, &owner) {
                            if still_names(&sibling.path, &sibling.file, open_candidate_identity) {
                                let _ = fs::remove_file(&sibling.path);
                            }
                            return Err(error);
                        }
                    }
                    if external {
                        if let Err(e) = recovery::record(owned, &parent_handle, &temp, &sibling) {
                            if still_names(&sibling.path, &sibling.file, open_candidate_identity) {
                                let _ = fs::remove_file(&sibling.path);
                            }
                            return Err(e);
                        }
                        temp.recovery_job = Some(owned.to_owned());
                        sibling.journaled = true;
                    }
                    scratch = Some(temp);
                    Ok::<(), io::Error>(())
                };
                if let Err(error) = reserve(owned, false) {
                    if !external_scratch {
                        return Err(error);
                    }
                    reserve(canonical_parent, true)?;
                }
                Ok(sibling)
            },
        );
        #[cfg(unix)]
        let atomic = {
            let mut reserve = |parent: &Path, external: bool| {
                let mut temp = PrivateDirectory::create(parent)?;
                unix::require_private(temp.held.as_ref().unwrap(), external)?;
                // A reader may retain the public probe across rename. The writable archive
                // is a separate inode created only after the private directory is ready.
                let recorded = RecordedTemporary::new(&destination)?;
                let mut probe = CandidateFile::create(recorded.path.clone(), false)?;
                relocate(&mut probe, &temp.path.join("permissions"))?;
                let mut output =
                    CandidateFile::create(temp.path.join("archive.risunest.part"), true)?;
                unix::match_publication_access(&probe.file, &output.file)?;
                drop(probe);
                if external {
                    recovery::record(owned, &parent_handle, &temp, &output)?;
                    temp.recovery_job = Some(owned.to_owned());
                    output.journaled = true;
                }
                scratch = Some(temp);
                Ok::<_, io::Error>(output)
            };
            reserve(owned, false).or_else(|error| {
                if external_scratch {
                    reserve(canonical_parent, true)
                } else {
                    Err(error)
                }
            })
        };
        let copy = atomic.is_err();
        let output = atomic
            .or_else(|_| CandidateFile::create(owned.join("archive.risunest.part"), false))
            .map_err(|e| io_error("reserve portable job file", e))?;
        Ok(Self {
            output,
            scratch,
            destination,
            selected_parent: parent.to_owned(),
            parent_handle,
            copy,
        })
    }

    pub(crate) fn path(&self) -> &Path {
        &self.output.path
    }
    pub(crate) fn file(&mut self) -> &mut File {
        &mut self.output.file
    }
    pub(crate) fn copy_destination(&self) -> Option<&Path> {
        self.copy.then_some(self.destination.as_path())
    }

    pub(crate) fn copy_verified(
        &self,
        owned: &Path,
        expected: &super::DestinationWriteResult,
        cancelled: impl Fn() -> bool,
        progress: impl FnMut(super::DestinationProgress),
        commit: impl FnOnce() -> Result<(), DestinationWriteError>,
    ) -> Result<(), DestinationWriteError> {
        super::write_desktop_destination_with_commit_kind(
            &super::RealFileSystem,
            super::SourceKind::PortableBackup,
            owned,
            self.path(),
            &self.selected_parent,
            &self.destination,
            cancelled,
            progress,
            |actual| {
                if actual != expected {
                    return Err(DestinationWriteError::InvalidSource);
                }
                commit()
            },
        )
        .map(|_| ())
    }

    pub(crate) fn revalidate(
        &self,
        identity: &ExactFileIdentity,
    ) -> Result<(), DestinationWriteError> {
        let parent = self
            .destination
            .parent()
            .ok_or(DestinationWriteError::InvalidDestination)?;
        if fs::canonicalize(&self.selected_parent).ok().as_deref() != Some(parent)
            || !still_names(parent, &self.parent_handle, directory)
        {
            return Err(DestinationWriteError::InvalidDestination);
        }
        if exact_file_identity(&self.output.file).ok().as_ref() != Some(identity)
            || !still_names(
                &self.output.path,
                &self.output.file,
                open_candidate_identity,
            )
        {
            return Err(DestinationWriteError::InvalidSource);
        }
        Ok(())
    }

    pub(crate) fn replace(
        &self,
        identity: &ExactFileIdentity,
    ) -> Result<(), DestinationWriteError> {
        self.revalidate(identity)?;
        let stage = self
            .scratch
            .as_ref()
            .ok_or(DestinationWriteError::InvalidSource)?;
        let held = stage
            .held
            .as_ref()
            .ok_or(DestinationWriteError::InvalidSource)?;
        if !still_names(&stage.path, held, directory) {
            return Err(DestinationWriteError::InvalidSource);
        }
        #[cfg(windows)]
        if let Some(access) = &self.output.publication_access {
            apply_access(&self.output.file, access)
                .map_err(|e| io_error("restore verified portable destination permissions", e))?;
        }
        #[cfg(unix)]
        let replaced = cap_primitives::fs::rename(
            held,
            Path::new("archive.risunest.part"),
            &self.parent_handle,
            Path::new(
                self.destination
                    .file_name()
                    .ok_or(DestinationWriteError::InvalidDestination)?,
            ),
        );
        #[cfg(not(unix))]
        let replaced = atomic_replace(&self.output.path, &self.destination);
        replaced.map_err(|e| io_error("replace portable destination", e))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};
    use std::io::Write;

    #[cfg(unix)]
    #[test]
    fn unix_reader_retaining_the_public_permission_probe_never_receives_archive_bytes() {
        use std::{io::Read, os::unix::fs::MetadataExt};
        for external in [false, true] {
            let root = tempfile::tempdir().unwrap();
            let job = root.path().join("job");
            let output = root.path().join("output");
            fs::create_dir(&job).unwrap();
            fs::create_dir(&output).unwrap();
            let destination = output.join("backup.risunest");
            let normal = File::create(output.join("ordinary"))
                .unwrap()
                .metadata()
                .unwrap();
            let mut retained = Vec::new();
            let mut candidate =
                PortableCandidate::create_with(&job, &destination, true, |probe, path| {
                    retained.push(File::open(&probe.path)?);
                    if external && path.starts_with(&job) {
                        return Err(io::ErrorKind::CrossesDevices.into());
                    }
                    probe.move_to(path)
                })
                .unwrap();
            assert!(candidate.copy_destination().is_none());
            candidate.file().write_all(b"private archive").unwrap();
            let identity = exact_file_identity(candidate.file()).unwrap();
            candidate.replace(&identity).unwrap();
            drop(candidate);
            assert!(!retained.is_empty());
            for mut reader in retained {
                assert_eq!(reader.read(&mut [0; 16]).unwrap(), 0);
            }
            assert_eq!(fs::read(&destination).unwrap(), b"private archive");
            let actual = fs::metadata(destination).unwrap();
            assert_eq!(
                (normal.uid(), normal.gid(), normal.mode()),
                (actual.uid(), actual.gid(), actual.mode())
            );
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn unix_directory_default_acl_survives_atomic_publication() {
        use std::os::fd::AsRawFd;
        let root = tempfile::tempdir().unwrap();
        let job = root.path().join("job");
        let output = root.path().join("output");
        fs::create_dir(&job).unwrap();
        fs::create_dir(&output).unwrap();
        let mut acl = 2_u32.to_le_bytes().to_vec();
        let named = unsafe { libc::geteuid() }.wrapping_add(1);
        for (tag, perms, id) in [
            (1u16, 7u16, u32::MAX),
            (2, 4, named),
            (4, 0, u32::MAX),
            (16, 4, u32::MAX),
            (32, 0, u32::MAX),
        ] {
            acl.extend_from_slice(&tag.to_le_bytes());
            acl.extend_from_slice(&perms.to_le_bytes());
            acl.extend_from_slice(&id.to_le_bytes());
        }
        let dir = File::open(&output).unwrap();
        let set = unsafe {
            libc::fsetxattr(
                dir.as_raw_fd(),
                c"system.posix_acl_default".as_ptr(),
                acl.as_ptr().cast(),
                acl.len(),
                0,
            )
        };
        if set != 0 && io::Error::last_os_error().raw_os_error() == Some(libc::ENOTSUP) {
            return;
        }
        assert_eq!(set, 0, "{}", io::Error::last_os_error());
        let ordinary = File::create(output.join("ordinary")).unwrap();
        let expected = unix::attribute(&ordinary, c"system.posix_acl_access")
            .unwrap()
            .unwrap();
        let destination = output.join("backup.risunest");
        let mut candidate = PortableCandidate::create(&job, &destination).unwrap();
        assert!(candidate.copy_destination().is_none());
        candidate.file().write_all(b"test").unwrap();
        let identity = exact_file_identity(candidate.file()).unwrap();
        candidate.replace(&identity).unwrap();
        drop(candidate);
        assert_eq!(
            unix::attribute(
                &File::open(destination).unwrap(),
                c"system.posix_acl_access"
            )
            .unwrap(),
            Some(expected)
        );
    }

    #[cfg(windows)]
    #[test]
    fn windows_same_volume_candidate_keeps_private_access_until_verified_publication() {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::{
            Foundation::LocalFree,
            Security::{
                SetFileSecurityW, DACL_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION,
            },
        };
        #[link(name = "advapi32")]
        extern "system" {
            fn ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl: *const u16,
                revision: u32,
                descriptor: *mut *mut std::ffi::c_void,
                bytes: *mut u32,
            ) -> i32;
        }
        fn set_directory_access(path: &Path, sddl: &str) {
            let mut descriptor = std::ptr::null_mut();
            let text: Vec<_> = sddl.encode_utf16().chain(Some(0)).collect();
            let path: Vec<_> = path.as_os_str().encode_wide().chain(Some(0)).collect();
            unsafe {
                assert_ne!(
                    ConvertStringSecurityDescriptorToSecurityDescriptorW(
                        text.as_ptr(),
                        1,
                        &mut descriptor,
                        std::ptr::null_mut()
                    ),
                    0
                );
                let changed = SetFileSecurityW(
                    path.as_ptr(),
                    PROTECTED_DACL_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                    descriptor,
                );
                LocalFree(descriptor);
                assert_ne!(changed, 0);
            }
        }
        let root = tempfile::tempdir().unwrap();
        let owned = root.path().join("job");
        let output = root.path().join("output");
        fs::create_dir(&owned).unwrap();
        fs::create_dir(&output).unwrap();
        set_directory_access(&owned, "D:P(A;OICI;FA;;;OW)(A;OICI;FA;;;SY)");
        set_directory_access(
            &output,
            "D:P(A;OICI;FA;;;OW)(A;OICI;FA;;;SY)(A;OICI;FR;;;BU)",
        );
        let destination = output.join("backup.risunest");
        let ordinary = file_access(
            &File::create(output.join("ordinary")).unwrap(),
            DACL_SECURITY_INFORMATION,
        )
        .unwrap();
        let private = file_access(
            &File::create(owned.join("private")).unwrap(),
            DACL_SECURITY_INFORMATION,
        )
        .unwrap();
        assert_ne!(ordinary, private);
        let mut candidate = PortableCandidate::create(&owned, &destination).unwrap();
        assert!(candidate.copy_destination().is_none());
        candidate.file().write_all(b"synthetic archive").unwrap();
        assert!(File::open(candidate.path()).is_err());
        assert_eq!(
            file_access(candidate.file(), DACL_SECURITY_INFORMATION).unwrap(),
            private
        );
        let identity = exact_file_identity(candidate.file()).unwrap();
        candidate.replace(&identity).unwrap();
        drop(candidate);
        assert_eq!(fs::read(&destination).unwrap(), b"synthetic archive");
        assert_eq!(
            file_access(&File::open(destination).unwrap(), DACL_SECURITY_INFORMATION).unwrap(),
            ordinary
        );
    }

    #[test]
    fn startup_retries_a_detached_backup_volume_without_retaining_other_jobs_or_spools() {
        let root = tempfile::tempdir().unwrap();
        let state_root = root.path().join("native");
        let make_job = || {
            let id = uuid::Uuid::new_v4().to_string();
            let job = state_root.join("jobs").join(&id);
            fs::create_dir_all(&job).unwrap();
            fs::write(
                job.join("ownership.json"),
                serde_json::to_vec(&serde_json::json!({"jobId": id})).unwrap(),
            )
            .unwrap();
            job
        };
        let owned = make_job();
        let other_job = make_job();
        let output = root.path().join("mounted");
        let detached = root.path().join("detached");
        fs::create_dir(&output).unwrap();
        let mut candidate = PortableCandidate::create_with(
            &owned,
            &output.join("backup.risunest"),
            true,
            |file, path| {
                if path.starts_with(&owned) {
                    return Err(io::ErrorKind::CrossesDevices.into());
                }
                file.move_to(path)
            },
        )
        .unwrap();
        assert!(!candidate.copy);
        candidate.file().write_all(b"interrupted archive").unwrap();
        let stage_name = candidate
            .path()
            .parent()
            .unwrap()
            .file_name()
            .unwrap()
            .to_owned();
        candidate.scratch.as_mut().unwrap().recovery_job = None;
        drop(candidate);
        fs::create_dir(owned.join("spool")).unwrap();
        fs::write(owned.join("spool").join("original"), b"local spool").unwrap();
        fs::rename(&output, &detached).unwrap();

        let restart = || {
            drop(crate::native_file_jobs::NativeFileJobState::initialize(
                state_root.clone(),
            ))
        };
        restart();
        assert!(!other_job.exists());
        assert_eq!(fs::read_dir(&owned).unwrap().count(), 2);
        assert!(!owned.join("spool").exists());
        assert_eq!(
            fs::read(detached.join(&stage_name).join("archive.risunest.part")).unwrap(),
            b"interrupted archive"
        );

        // The mount path now belongs to a different directory on the same test volume.
        fs::create_dir(&output).unwrap();
        restart();
        let unrelated = output.join(&stage_name);
        fs::create_dir(&unrelated).unwrap();
        fs::write(unrelated.join("archive.risunest.part"), b"unrelated file").unwrap();
        restart();
        assert_eq!(
            fs::read(unrelated.join("archive.risunest.part")).unwrap(),
            b"unrelated file"
        );
        assert!(owned.exists());
        fs::rename(&output, root.path().join("other-volume")).unwrap();
        fs::rename(&detached, &output).unwrap();
        restart();
        assert!(!output.join(&stage_name).exists());
        assert!(!owned.exists());
    }

    #[test]
    fn interrupted_external_candidate_cleanup_preserves_replacements_and_published_files() {
        for outcome in ["partial", "published", "replaced", "already removed"] {
            let root = tempfile::tempdir().unwrap();
            let owned = root.path().join("job");
            let output = root.path().join("output");
            fs::create_dir(&owned).unwrap();
            fs::create_dir(&output).unwrap();
            let destination = output.join("backup.risunest");
            let mut candidate =
                PortableCandidate::create_with(&owned, &destination, true, |file, path| {
                    if path.starts_with(&owned) {
                        return Err(io::ErrorKind::CrossesDevices.into());
                    }
                    file.move_to(path)
                })
                .unwrap();
            candidate.file().write_all(b"synthetic archive").unwrap();
            assert!(!candidate.copy);
            let part = candidate.path().to_owned();
            let stage = part.parent().unwrap().to_owned();
            let identity = exact_file_identity(candidate.file()).unwrap();
            if outcome == "published" {
                candidate.replace(&identity).unwrap();
            } else if outcome == "replaced" {
                fs::write(&destination, b"previous backup").unwrap();
                candidate.revalidate(&identity).unwrap();
                fs::rename(&part, root.path().join("displaced")).unwrap();
                fs::write(&part, b"unrelated file").unwrap();
                assert!(matches!(
                    candidate.replace(&identity),
                    Err(DestinationWriteError::InvalidSource)
                ));
                assert_eq!(fs::read(&destination).unwrap(), b"previous backup");
            }
            // Close process handles without running the successful job's cleanup.
            candidate.output.path = owned.join("absent");
            candidate.scratch.as_mut().unwrap().recovery_job = None;
            drop(candidate);
            if outcome == "already removed" {
                fs::remove_dir_all(&stage).unwrap();
            }
            recovery::release(&owned).unwrap();
            recovery::release(&owned).unwrap();
            match outcome {
                "published" => assert_eq!(fs::read(&destination).unwrap(), b"synthetic archive"),
                "replaced" => assert_eq!(fs::read(&part).unwrap(), b"unrelated file"),
                _ => assert!(!stage.exists()),
            }
            assert_eq!(fs::read_dir(&owned).unwrap().count(), 0);
        }
    }

    #[test]
    fn verified_portable_publication_preserves_the_previous_file_until_commit_on_all_routes() {
        let root = tempfile::tempdir().unwrap();
        let job = root.path().join("job");
        let output = root.path().join("output");
        fs::create_dir(&job).unwrap();
        fs::create_dir(&output).unwrap();
        let destination = output.join("library.risunest");
        let bytes = b"new synthetic archive";
        let expected = super::super::DestinationWriteResult {
            bytes: bytes.len() as u64,
            sha256: hex::encode(Sha256::digest(bytes)),
        };
        for (private, sibling) in [(true, true), (false, true), (false, false)] {
            fs::write(&destination, b"previous").unwrap();
            let mut candidate =
                PortableCandidate::create_with(&job, &destination, !cfg!(windows), |file, path| {
                    if (path.starts_with(&job) && private)
                        || (path.starts_with(&output.canonicalize()?) && sibling)
                    {
                        file.move_to(path)
                    } else {
                        Err(io::Error::from(io::ErrorKind::Unsupported))
                    }
                })
                .unwrap();
            candidate.file().write_all(bytes).unwrap();
            candidate.file().sync_all().unwrap();
            #[cfg(windows)]
            if candidate.copy_destination().is_none() {
                assert!(File::open(candidate.path()).is_err());
            }
            let identity = exact_file_identity(candidate.file()).unwrap();
            assert_eq!(fs::read(&destination).unwrap(), b"previous");
            if !private && (!sibling || cfg!(windows)) {
                let wrong = super::super::DestinationWriteResult {
                    bytes: expected.bytes,
                    sha256: "0".repeat(64),
                };
                assert!(matches!(
                    candidate.copy_verified(
                        &job,
                        &wrong,
                        || false,
                        |_| (),
                        || panic!("unexpected commit")
                    ),
                    Err(DestinationWriteError::InvalidSource)
                ));
                assert_eq!(fs::read(&destination).unwrap(), b"previous");
                candidate
                    .copy_verified(
                        &job,
                        &expected,
                        || false,
                        |_| (),
                        || candidate.revalidate(&identity),
                    )
                    .unwrap();
            } else {
                assert!(candidate.copy_destination().is_none());
                candidate.revalidate(&identity).unwrap();
                candidate.replace(&identity).unwrap();
            }
            drop(candidate);
            assert_eq!(fs::read(&destination).unwrap(), bytes);
            assert_eq!(fs::read_dir(&job).unwrap().count(), 0);
            assert_eq!(fs::read_dir(&output).unwrap().count(), 1);
        }
    }
}
