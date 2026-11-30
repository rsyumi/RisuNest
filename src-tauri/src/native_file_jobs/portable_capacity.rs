use super::NativeJobError;
use std::path::Path;

#[cfg(unix)]
type Volume = u64;
#[cfg(windows)]
type Volume = std::ffi::OsString;

#[cfg(unix)]
fn volume(directory: &Path) -> Option<Volume> {
    use std::os::unix::fs::MetadataExt;
    Some(directory.metadata().ok()?.dev())
}

#[cfg(windows)]
fn volume(directory: &Path) -> Option<Volume> {
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use windows_sys::Win32::Storage::FileSystem::{
        GetVolumeNameForVolumeMountPointW, GetVolumePathNameW,
    };
    let path: Vec<u16> = directory.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut mount = vec![0u16; 32768];
    if unsafe { GetVolumePathNameW(path.as_ptr(), mount.as_mut_ptr(), mount.len() as u32) } == 0 {
        return None;
    }
    let mut guid = [0u16; 64];
    let name = if unsafe {
        GetVolumeNameForVolumeMountPointW(mount.as_ptr(), guid.as_mut_ptr(), guid.len() as u32)
    } == 0
    {
        mount.as_slice()
    } else {
        &guid[..]
    };
    Some(std::ffi::OsString::from_wide(
        &name[..name.iter().position(|c| *c == 0)?],
    ))
}

struct Space {
    volume: Option<Volume>,
    available: u64,
}

fn space(path: &Path) -> Option<Space> {
    // The mobile spool or a repository shard tree may be created after preflight.
    let mut directory = path;
    loop {
        match directory.metadata() {
            Ok(metadata) if metadata.is_dir() => break,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => directory = directory.parent()?,
            _ => return None,
        }
    }
    let available = fs2::available_space(directory).ok()?;
    #[cfg(test)]
    let available = AVAILABLE.with(|slot| slot.get().unwrap_or(available));
    Some(Space {
        volume: volume(directory),
        available,
    })
}

fn exceeds(
    first: Option<&Space>,
    first_bytes: u64,
    second: Option<&Space>,
    second_bytes: u64,
) -> bool {
    if first.is_some_and(|s| first_bytes > s.available)
        || second.is_some_and(|s| second_bytes > s.available)
    {
        return true;
    }
    match (first, second) {
        (Some(a), Some(b)) if a.volume.is_some() && a.volume == b.volume => {
            u128::from(first_bytes) + u128::from(second_bytes)
                > u128::from(a.available.max(b.available))
        }
        _ => false,
    }
}

fn insufficient() -> NativeJobError {
    NativeJobError::new(
        "insufficient-storage",
        "Not enough storage for the backup files",
    )
}

/// Both output files coexist on a copy route. The catalog, fetched originals and previous
/// destination are already on disk and are already reflected in available space.
pub(super) fn check_export(
    candidate: &Path,
    copy_to: Option<&Path>,
    bytes: u64,
) -> Result<(), NativeJobError> {
    if exceeds(
        space(candidate).as_ref(),
        bytes,
        copy_to.and_then(space).as_ref(),
        bytes,
    ) {
        return Err(insufficient());
    }
    Ok(())
}

pub(super) fn check_input_copy(directory: &Path, bytes: u64) -> Result<(), NativeJobError> {
    if space(directory).is_some_and(|s| bytes > s.available) {
        return Err(insufficient());
    }
    Ok(())
}

/// Called after staging DB/device records. Their actual disk usage, including the WAL and
/// scratch created so far, is reflected in these samples. Future SQLite growth is uncertain.
pub(super) fn check_restore(
    repository_objects: &Path,
    preservation_directory: &Path,
    archive_bytes: u64,
    refine: impl FnOnce() -> Result<(u64, u64), NativeJobError>,
) -> Result<(), NativeJobError> {
    let objects = space(repository_objects);
    let preservation = space(preservation_directory);
    // Each pack is stored without compression. Unique payload bytes allocated in either
    // location cannot exceed the archive size, even when some files need preservation.
    if [objects.as_ref(), preservation.as_ref()]
        .into_iter()
        .flatten()
        .all(|s| archive_bytes <= s.available)
    {
        return Ok(());
    }
    let (live, preserved) = refine()?;
    // Creating the inventory may itself consume disk space on the job volume.
    if exceeds(
        space(repository_objects).as_ref(),
        live,
        space(preservation_directory).as_ref(),
        preserved,
    ) {
        return Err(insufficient());
    }
    Ok(())
}

#[cfg(test)]
thread_local! { static AVAILABLE: std::cell::Cell<Option<u64>> = const { std::cell::Cell::new(None) }; }

#[cfg(test)]
pub(super) fn with_available<T>(bytes: u64, run: impl FnOnce() -> T) -> T {
    struct Reset(Option<u64>);
    impl Drop for Reset {
        fn drop(&mut self) {
            AVAILABLE.with(|slot| slot.set(self.0));
        }
    }
    let _reset = Reset(AVAILABLE.with(|slot| slot.replace(Some(bytes))));
    run()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn disk(id: u64, available: u64) -> Space {
        #[cfg(windows)]
        let volume = id.to_string().into();
        #[cfg(unix)]
        let volume = id;
        Space {
            volume: Some(volume),
            available,
        }
    }

    #[test]
    fn capacity_combines_coexisting_files_only_on_a_known_shared_volume() {
        let a = disk(1, 100);
        let b = disk(2, 100);
        assert!(exceeds(Some(&a), 60, Some(&a), 60));
        assert!(!exceeds(Some(&a), 60, Some(&b), 60));
        assert!(!exceeds(Some(&a), 60, None, 60));
        assert!(exceeds(Some(&a), 101, None, 0));
        let large = disk(1, u64::MAX);
        assert!(exceeds(Some(&large), u64::MAX, Some(&large), 1));
    }
}
