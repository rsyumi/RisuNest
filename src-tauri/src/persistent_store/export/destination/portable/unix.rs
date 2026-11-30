use std::{
    fs::File,
    io,
    os::{fd::AsRawFd, unix::fs::MetadataExt},
};

pub(super) fn require_private(directory: &File, external: bool) -> io::Result<()> {
    let metadata = directory.metadata()?;
    if metadata.mode() & 0o077 != 0 || metadata.uid() != unsafe { libc::geteuid() } {
        return Err(io::ErrorKind::Unsupported.into());
    }
    if !external {
        return Ok(());
    }
    // Some capability directory handles use O_PATH, which cannot query an ACL.
    let directory = cap_primitives::fs::open(
        directory,
        std::path::Path::new("."),
        cap_primitives::fs::OpenOptions::new().read(true),
    )?;
    let mut mount = std::mem::MaybeUninit::uninit();
    if unsafe { libc::fstatfs(directory.as_raw_fd(), mount.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let mount = unsafe { mount.assume_init() };
    #[cfg(any(target_os = "linux", target_os = "android"))]
    {
        // SMB, NFS and FUSE may synthesize Unix mode bits while enforcing permissions
        // remotely or in userspace. Keep their only data-bearing scratch under the app.
        const CIFS_MAGIC: u32 = 0xff53_4d42;
        const SMB2_MAGIC: u32 = 0xfe53_4d42;
        if [
            libc::SMB_SUPER_MAGIC as u32,
            CIFS_MAGIC,
            SMB2_MAGIC,
            libc::NFS_SUPER_MAGIC as u32,
            libc::FUSE_SUPER_MAGIC as u32,
        ]
        .contains(&(mount.f_type as u32))
        {
            return Err(io::ErrorKind::Unsupported.into());
        }
        let acl = unsafe {
            libc::fgetxattr(
                directory.as_raw_fd(),
                c"system.posix_acl_access".as_ptr(),
                std::ptr::null_mut(),
                0,
            )
        };
        if acl < 0 {
            let error = io::Error::last_os_error();
            if error.raw_os_error() != Some(libc::ENODATA) {
                return Err(error);
            }
        }
    }
    // Darwin extended ACLs can grant access independently of Unix mode bits.
    // The app's job root already has private custody. Strip inherited entries
    // before creating anything in a directory under a user-selected parent.
    #[cfg(target_vendor = "apple")]
    {
        if mount.f_flags & libc::MNT_LOCAL as u32 == 0 {
            return Err(io::ErrorKind::Unsupported.into());
        }
        extern "C" {
            fn acl_init(count: libc::c_int) -> *mut libc::c_void;
            fn acl_set_fd(fd: libc::c_int, acl: *mut libc::c_void) -> libc::c_int;
            fn acl_free(acl: *mut libc::c_void) -> libc::c_int;
        }
        unsafe {
            let acl = acl_init(0);
            if acl.is_null() {
                return Err(io::Error::last_os_error());
            }
            let result = acl_set_fd(directory.as_raw_fd(), acl);
            let error = io::Error::last_os_error();
            acl_free(acl);
            if result != 0 {
                return Err(error);
            }
        }
    }
    Ok(())
}

#[cfg(any(target_os = "linux", target_os = "android"))]
pub(super) fn attribute(file: &File, name: &std::ffi::CStr) -> io::Result<Option<Vec<u8>>> {
    // ACLs and SELinux contexts only. Their size is limited by the filesystem's xattr limit.
    let fd = file.as_raw_fd();
    let size = unsafe { libc::fgetxattr(fd, name.as_ptr(), std::ptr::null_mut(), 0) };
    if size < 0 {
        let error = io::Error::last_os_error();
        if matches!(error.raw_os_error(), Some(libc::ENODATA | libc::ENOTSUP)) {
            return Ok(None);
        }
        return Err(error);
    }
    let mut value = vec![0; size as usize];
    let read =
        unsafe { libc::fgetxattr(fd, name.as_ptr(), value.as_mut_ptr().cast(), value.len()) };
    if read < 0 {
        return Err(io::Error::last_os_error());
    }
    if read != size {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(Some(value))
}

#[cfg(target_vendor = "apple")]
fn apple_acl(file: &File) -> io::Result<Vec<u8>> {
    extern "C" {
        fn acl_get_fd(fd: libc::c_int) -> *mut libc::c_void;
        fn acl_size(acl: *mut libc::c_void) -> libc::ssize_t;
        fn acl_copy_ext(
            bytes: *mut libc::c_void,
            acl: *mut libc::c_void,
            size: libc::ssize_t,
        ) -> libc::ssize_t;
        fn acl_free(acl: *mut libc::c_void) -> libc::c_int;
    }
    unsafe {
        let acl = acl_get_fd(file.as_raw_fd());
        if acl.is_null() {
            let error = io::Error::last_os_error();
            return if error.raw_os_error() == Some(libc::ENOENT) {
                Ok(Vec::new())
            } else {
                Err(error)
            };
        }
        let result = (|| {
            let size = acl_size(acl);
            if size < 0 {
                return Err(io::Error::last_os_error());
            }
            let mut bytes = vec![0_u8; size as usize];
            if acl_copy_ext(bytes.as_mut_ptr().cast(), acl, size) < 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(bytes)
        })();
        acl_free(acl);
        result
    }
}

pub(super) fn match_publication_access(probe: &File, output: &File) -> io::Result<()> {
    let ordinary = probe.metadata()?;
    #[cfg(target_vendor = "apple")]
    {
        // Copy the empty probe's metadata and check its extended ACL separately.
        // fcopyfile can retain inherited entries from the destination directory.
        let copied = unsafe {
            libc::fcopyfile(
                probe.as_raw_fd(),
                output.as_raw_fd(),
                std::ptr::null_mut(),
                libc::COPYFILE_METADATA,
            )
        };
        if copied != 0 {
            return Err(io::Error::last_os_error());
        }
        if apple_acl(probe)? != apple_acl(output)? {
            return Err(io::ErrorKind::Unsupported.into());
        }
    }
    #[cfg(any(target_os = "linux", target_os = "android"))]
    {
        output.set_permissions(ordinary.permissions())?;
        for key in [c"system.posix_acl_access", c"security.selinux"] {
            if attribute(probe, key)? != attribute(output, key)? {
                return Err(io::ErrorKind::Unsupported.into());
            }
        }
    }
    let actual = output.metadata()?;
    if (ordinary.uid(), ordinary.gid(), ordinary.mode())
        != (actual.uid(), actual.gid(), actual.mode())
    {
        return Err(io::ErrorKind::Unsupported.into());
    }
    Ok(())
}
