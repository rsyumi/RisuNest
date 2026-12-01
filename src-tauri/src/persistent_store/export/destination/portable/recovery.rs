use super::{
    directory, exact_file_identity, open_candidate_identity, CandidateFile, PrivateDirectory,
};
use crate::trust_boundary::{is_link_like, open_regular_source, sync_directory};
use std::{
    fs::{self, File},
    io::{self, Read},
    path::{Path, PathBuf},
};

const RECORD: &str = "portable-output.json";
const OUTPUT: &str = "archive.risunest.part";
type ObjectId = (u64, u64);

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Scratch {
    path: PathBuf,
    #[serde(default)]
    parent: Option<ObjectId>,
    directory: ObjectId,
    file: ObjectId,
    witness: String,
}

fn id(file: &File) -> io::Result<ObjectId> {
    exact_file_identity(file)?
        .filesystem_id()
        .ok_or_else(|| io::Error::from(io::ErrorKind::Unsupported))
}

/// A second link holds the inode even if another program replaces the candidate. Its
/// random name and both identities are stored in the trusted job directory before writing.
pub(super) fn record(
    job: &Path,
    parent: &File,
    stage: &PrivateDirectory,
    output: &CandidateFile,
) -> io::Result<()> {
    let proof = Scratch {
        path: stage.path.clone(),
        parent: Some(id(parent)?),
        directory: id(stage.held.as_ref().unwrap())?,
        file: id(&output.file)?,
        witness: uuid::Uuid::new_v4().to_string(),
    };
    let witness = proof.path.join(&proof.witness);
    fs::hard_link(&output.path, &witness)?;
    let result = (|| {
        let mut pending = tempfile::NamedTempFile::new_in(job)?;
        serde_json::to_writer(&mut pending, &proof)?;
        pending.as_file().sync_all()?;
        sync_directory(&stage.path)?;
        sync_directory(stage.path.parent().ok_or(io::ErrorKind::InvalidInput)?)?;
        pending.persist_noclobber(job.join(RECORD))?;
        sync_directory(job)?;
        Ok(())
    })();
    if result.is_err() && super::still_names(&witness, &output.file, open_candidate_identity) {
        let _ = fs::remove_file(witness);
    }
    result
}

fn checked_child(dir: &File, name: &str, expected: ObjectId) -> io::Result<Option<File>> {
    let path = Path::new(name);
    match cap_primitives::fs::stat(dir, path, cap_primitives::fs::FollowSymlinks::No) {
        Ok(metadata) if !metadata.is_file() => return Ok(None),
        Ok(_) => (),
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    }
    let mut options = cap_primitives::fs::OpenOptions::new();
    options
        .read(true)
        ._cap_fs_ext_follow(cap_primitives::fs::FollowSymlinks::No);
    #[cfg(windows)]
    {
        use cap_primitives::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{DELETE, FILE_READ_ATTRIBUTES};
        options.access_mode(DELETE | FILE_READ_ATTRIBUTES);
    }
    match cap_primitives::fs::open(dir, path, &options) {
        Ok(file) => {
            let metadata = file.metadata()?;
            Ok(
                (metadata.is_file() && !is_link_like(&metadata) && id(&file)? == expected)
                    .then_some(file),
            )
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

#[cfg(windows)]
fn remove_checked(_dir: &File, _name: &str, file: File) -> io::Result<()> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        FileDispositionInfo, SetFileInformationByHandle, FILE_DISPOSITION_INFO,
    };
    let disposition = FILE_DISPOSITION_INFO { DeleteFile: true };
    let result = unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle(),
            FileDispositionInfo,
            (&raw const disposition).cast(),
            std::mem::size_of_val(&disposition) as u32,
        )
    };
    if result == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(not(windows))]
fn remove_checked(dir: &File, name: &str, file: File) -> io::Result<()> {
    // The external scratch directory is private to the job and anchored by dir.
    if checked_child(dir, name, id(&file)?)?.is_some() {
        cap_primitives::fs::remove_file(dir, Path::new(name))?;
    }
    Ok(())
}

/// Called before discarding an owned job, including after process death. A directory or
/// name replaced since the recording is never recursively traversed or removed.
pub(super) enum Cleanup {
    Complete,
    AwaitDestination,
}

pub(super) fn release(job: &Path) -> io::Result<Cleanup> {
    let manifest = job.join(RECORD);
    let file = match open_regular_source(&manifest) {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Cleanup::Complete),
        Err(e) => return Err(e),
    };
    if file.metadata()?.len() > 128 * 1024 {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let proof: Scratch = serde_json::from_reader(file.take(128 * 1024))?;
    if !uuid::Uuid::parse_str(&proof.witness).is_ok_and(|uuid| uuid.to_string() == proof.witness)
        || !proof.path.is_absolute()
        || !proof
            .path
            .file_name()
            .and_then(|v| v.to_str())
            .is_some_and(|v| v.starts_with(".risunest-backup-"))
    {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let parent = match directory(proof.path.parent().ok_or(io::ErrorKind::InvalidData)?) {
        Ok(file) => file,
        Err(_) => return Ok(Cleanup::AwaitDestination),
    };
    let parent_id = id(&parent)?;
    let same_parent = proof.parent == Some(parent_id);
    let name = Path::new(proof.path.file_name().ok_or(io::ErrorKind::InvalidData)?);
    match cap_primitives::fs::stat(&parent, name, cap_primitives::fs::FollowSymlinks::No) {
        Ok(meta) if meta.is_dir() => {
            let stage = cap_primitives::fs::open_dir_nofollow(&parent, name)?;
            let stage_id = id(&stage)?;
            let exact_stage = stage_id == proof.directory;
            // A Unix device number can change on remount. Require the recorded parent,
            // stage and file inodes plus the random hard-link witness in that case.
            let remounted = cfg!(unix)
                && proof.parent.is_some_and(|old| {
                    old.0 == proof.directory.0
                        && old.0 == proof.file.0
                        && old.1 == parent_id.1
                        && parent_id.0 == stage_id.0
                        && parent_id.0 != old.0
                        && proof.directory.1 == stage_id.1
                });
            if exact_stage || remounted {
                let expected = if remounted {
                    (stage_id.0, proof.file.1)
                } else {
                    proof.file
                };
                if let Some(witness) = checked_child(&stage, &proof.witness, expected)? {
                    if let Some(body) = checked_child(&stage, OUTPUT, expected)? {
                        remove_checked(&stage, OUTPUT, body)?;
                    }
                    remove_checked(&stage, &proof.witness, witness)?;
                } else if !same_parent {
                    return Ok(Cleanup::AwaitDestination);
                }
                match cap_primitives::fs::remove_open_dir(stage) {
                    Ok(()) => (),
                    Err(e)
                        if matches!(
                            e.kind(),
                            io::ErrorKind::DirectoryNotEmpty | io::ErrorKind::NotFound
                        ) =>
                    {
                        ()
                    }
                    Err(e) => return Err(e),
                }
            } else if !same_parent {
                return Ok(Cleanup::AwaitDestination);
            }
        }
        Ok(_) if !same_parent => return Ok(Cleanup::AwaitDestination),
        Ok(_) => (),
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            if !same_parent {
                return Ok(Cleanup::AwaitDestination);
            }
        }
        Err(e) => return Err(e),
    }
    fs::remove_file(&manifest)?;
    Ok(Cleanup::Complete)
}

/// The caller has validated job ownership. Keep only the two recovery records when a
/// removable destination is unavailable, so other work can reclaim local spool space.
pub(crate) fn remove_owned_job_files(job: &Path) -> io::Result<()> {
    match release(job)? {
        Cleanup::Complete => fs::remove_dir_all(job),
        Cleanup::AwaitDestination => {
            for entry in fs::read_dir(job)? {
                let entry = entry?;
                let name = entry.file_name();
                if name == RECORD || name == "ownership.json" {
                    continue;
                }
                if entry.file_type()?.is_dir() {
                    fs::remove_dir_all(entry.path())?;
                } else {
                    fs::remove_file(entry.path())?;
                }
            }
            Ok(())
        }
    }
}
