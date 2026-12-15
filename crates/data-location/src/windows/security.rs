//! Who can use the data folder.

use super::fs::wide;
use std::io;
use std::path::Path;
use std::ptr::null_mut;
use windows_sys::Win32::Foundation::{CloseHandle, LocalFree, ERROR_SUCCESS, HANDLE};
use windows_sys::Win32::Security::Authorization::{
    ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, GetSecurityInfo, SDDL_REVISION_1,
    SE_FILE_OBJECT,
};
use windows_sys::Win32::Security::{
    AccessCheck, AclSizeInformation, CreateWellKnownSid, DuplicateToken, EqualSid, GetAce, GetAclInformation,
    GetLengthSid, GetSecurityDescriptorControl, GetSecurityDescriptorLength, GetTokenInformation, MapGenericMask,
    SecurityImpersonation, TokenUser, WinBuiltinAdministratorsSid, WinCreatorOwnerRightsSid, WinCreatorOwnerSid,
    WinLocalSystemSid, ACCESS_ALLOWED_ACE, ACE_HEADER, ACL, ACL_SIZE_INFORMATION, DACL_SECURITY_INFORMATION,
    GENERIC_MAPPING, GROUP_SECURITY_INFORMATION, INHERIT_ONLY_ACE, OWNER_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR,
    PSID, SECURITY_ATTRIBUTES, SECURITY_MAX_SID_SIZE, SE_DACL_PROTECTED, TOKEN_DUPLICATE, TOKEN_QUERY, TOKEN_USER,
    WELL_KNOWN_SID_TYPE,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateDirectoryW, FILE_ALL_ACCESS, FILE_GENERIC_EXECUTE, FILE_GENERIC_READ, FILE_GENERIC_WRITE, FILE_READ_ATTRIBUTES,
    FILE_TRAVERSE, READ_CONTROL, SYNCHRONIZE,
};
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

const FILE_MAPPING: GENERIC_MAPPING = GENERIC_MAPPING {
    GenericRead: FILE_GENERIC_READ,
    GenericWrite: FILE_GENERIC_WRITE,
    GenericExecute: FILE_GENERIC_EXECUTE,
    GenericAll: FILE_ALL_ACCESS,
};
/// Rights that neither read nor change what a folder holds.
const HARMLESS: u32 = FILE_TRAVERSE | FILE_READ_ATTRIBUTES | READ_CONTROL | SYNCHRONIZE;
const ACCESS_ALLOWED: u8 = 0;
const ACCESS_DENIED: u8 = 1;
const ACCESS_DENIED_OBJECT: u8 = 6;
const ACCESS_ALLOWED_CALLBACK: u8 = 9;
const ACCESS_DENIED_CALLBACK: u8 = 10;
const ACCESS_DENIED_CALLBACK_OBJECT: u8 = 12;

fn last_error<T>() -> io::Result<T> {
    Err(io::Error::last_os_error())
}

/// Memory the system allocated with `LocalAlloc`.
struct Local(*mut core::ffi::c_void);

impl Drop for Local {
    fn drop(&mut self) {
        // SAFETY: the pointer came from a system call that hands its result to LocalFree.
        unsafe { LocalFree(self.0) };
    }
}

struct Token(HANDLE);

impl Drop for Token {
    fn drop(&mut self) {
        // SAFETY: the token handle is open and owned here.
        unsafe { CloseHandle(self.0) };
    }
}

fn process_token(access: u32) -> io::Result<Token> {
    let mut token = null_mut();
    // SAFETY: the pseudo handle of the current process needs no closing.
    if unsafe { OpenProcessToken(GetCurrentProcess(), access, &mut token) } == 0 {
        return last_error();
    }
    Ok(Token(token))
}

/// The owner, group and DACL of an open file.
struct Descriptor {
    memory: Local,
    owner: PSID,
    dacl: *mut ACL,
}

impl Descriptor {
    fn of(handle: HANDLE) -> io::Result<Self> {
        let (mut owner, mut dacl, mut descriptor) = (null_mut(), null_mut(), null_mut());
        let wanted = OWNER_SECURITY_INFORMATION | GROUP_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION;
        // SAFETY: the outputs point into the returned descriptor, which `memory` frees last.
        let status = unsafe {
            GetSecurityInfo(handle, SE_FILE_OBJECT, wanted, &mut owner, null_mut(), &mut dacl, null_mut(), &mut descriptor)
        };
        if status != ERROR_SUCCESS {
            return Err(io::Error::from_raw_os_error(status as i32));
        }
        Ok(Self { memory: Local(descriptor), owner, dacl })
    }

    fn pointer(&self) -> PSECURITY_DESCRIPTOR {
        self.memory.0
    }
}

/// The owner, group and DACL of an open file as bytes, to tell whether they
/// changed.
pub(super) fn snapshot(handle: HANDLE) -> io::Result<Vec<u8>> {
    let descriptor = Descriptor::of(handle)?;
    // SAFETY: the descriptor is valid and self-relative, so its length covers all of it.
    let length = unsafe { GetSecurityDescriptorLength(descriptor.pointer()) } as usize;
    // SAFETY: as above.
    Ok(unsafe { std::slice::from_raw_parts(descriptor.pointer() as *const u8, length) }.to_vec())
}

fn sid_bytes(sid: PSID) -> Vec<u8> {
    // SAFETY: `sid` is a valid SID, whose length GetLengthSid reports.
    unsafe { std::slice::from_raw_parts(sid as *const u8, GetLengthSid(sid) as usize) }.to_vec()
}

fn current_user() -> io::Result<Vec<u8>> {
    let token = process_token(TOKEN_QUERY)?;
    let mut length = 0;
    // SAFETY: a size query; it fails and reports the length.
    unsafe { GetTokenInformation(token.0, TokenUser, null_mut(), 0, &mut length) };
    // u64 storage keeps the TOKEN_USER pointer-aligned.
    let mut buffer = vec![0u64; (length as usize).div_ceil(8).max(1)];
    // SAFETY: `buffer` holds at least `length` bytes.
    if unsafe { GetTokenInformation(token.0, TokenUser, buffer.as_mut_ptr().cast(), length, &mut length) } == 0 {
        return last_error();
    }
    // SAFETY: the call filled a TOKEN_USER whose SID points into `buffer`.
    Ok(sid_bytes(unsafe { &*(buffer.as_ptr() as *const TOKEN_USER) }.User.Sid))
}

fn well_known(kind: WELL_KNOWN_SID_TYPE) -> io::Result<Vec<u8>> {
    let mut buffer = vec![0u8; SECURITY_MAX_SID_SIZE as usize];
    let mut length = SECURITY_MAX_SID_SIZE;
    // SAFETY: `buffer` holds `length` bytes.
    if unsafe { CreateWellKnownSid(kind, null_mut(), buffer.as_mut_ptr().cast(), &mut length) } == 0 {
        return last_error();
    }
    buffer.truncate(length as usize);
    Ok(buffer)
}

fn sid_string(sid: &[u8]) -> io::Result<String> {
    let mut text = null_mut();
    // SAFETY: `sid` holds a valid SID; the string is freed by `_memory`.
    if unsafe { ConvertSidToStringSidW(sid.as_ptr() as PSID, &mut text) } == 0 {
        return last_error();
    }
    let _memory = Local(text.cast());
    // SAFETY: the system returned a NUL-terminated string.
    let length = (0..).take_while(|&index| unsafe { *text.add(index) } != 0).count();
    // SAFETY: as above.
    Ok(String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(text, length) }))
}

/// The principals a private folder may admit.
struct Trusted {
    /// The installing user, SYSTEM and Administrators.
    full: [Vec<u8>; 3],
    /// CREATOR OWNER and OWNER RIGHTS, which only shape the permissions of
    /// what the installing user creates.
    inherit_only: [Vec<u8>; 2],
}

impl Trusted {
    fn new() -> io::Result<Self> {
        Ok(Self {
            full: [current_user()?, well_known(WinLocalSystemSid)?, well_known(WinBuiltinAdministratorsSid)?],
            inherit_only: [well_known(WinCreatorOwnerSid)?, well_known(WinCreatorOwnerRightsSid)?],
        })
    }

    fn holds(set: &[Vec<u8>], sid: PSID) -> bool {
        // SAFETY: both SIDs are valid for the call.
        set.iter().any(|trusted| unsafe { EqualSid(trusted.as_ptr() as PSID, sid) } != 0)
    }
}

/// Whether nobody but the installing user, SYSTEM and Administrators can read
/// or change the folder or what it will hold, as owner or through an allow
/// entry, inherited ones included. An entry this cannot read counts as access.
pub(super) fn private(handle: HANDLE) -> io::Result<bool> {
    let descriptor = Descriptor::of(handle)?;
    let trusted = Trusted::new()?;
    if descriptor.owner.is_null() || !Trusted::holds(&trusted.full, descriptor.owner) || descriptor.dacl.is_null() {
        return Ok(false);
    }
    let mut size = ACL_SIZE_INFORMATION::default();
    // SAFETY: `size` is an ACL_SIZE_INFORMATION of the size passed.
    if unsafe {
        GetAclInformation(descriptor.dacl, (&raw mut size).cast(), size_of::<ACL_SIZE_INFORMATION>() as u32, AclSizeInformation)
    } == 0 {
        return last_error();
    }
    for index in 0..size.AceCount {
        let mut entry = null_mut();
        // SAFETY: `index` is below the ACE count.
        if unsafe { GetAce(descriptor.dacl, index, &mut entry) } == 0 {
            return last_error();
        }
        // SAFETY: every ACE starts with an ACE_HEADER.
        let header = unsafe { *(entry as *const ACE_HEADER) };
        match header.AceType {
            ACCESS_ALLOWED | ACCESS_ALLOWED_CALLBACK => {
                // SAFETY: both types share the ACCESS_ALLOWED_ACE layout up to the SID.
                let allowed = unsafe { &*(entry as *const ACCESS_ALLOWED_ACE) };
                let sid = (&raw const allowed.SidStart) as PSID;
                let mut mask = allowed.Mask;
                // SAFETY: `mask` is writable and the mapping is a constant.
                unsafe { MapGenericMask(&mut mask, &FILE_MAPPING) };
                let inherit_only = u32::from(header.AceFlags) & INHERIT_ONLY_ACE != 0;
                if mask & !HARMLESS != 0
                    && !Trusted::holds(&trusted.full, sid)
                    && !(inherit_only && Trusted::holds(&trusted.inherit_only, sid))
                {
                    return Ok(false);
                }
            }
            ACCESS_DENIED | ACCESS_DENIED_OBJECT | ACCESS_DENIED_CALLBACK | ACCESS_DENIED_CALLBACK_OBJECT => {}
            _ => return Ok(false),
        }
    }
    Ok(true)
}

/// Whether the installing user holds every right in `desired`.
pub(super) fn allows(handle: HANDLE, desired: u32) -> io::Result<bool> {
    let descriptor = Descriptor::of(handle)?;
    let process = process_token(TOKEN_QUERY | TOKEN_DUPLICATE)?;
    let mut token = null_mut();
    // SAFETY: `process` is open with TOKEN_DUPLICATE.
    if unsafe { DuplicateToken(process.0, SecurityImpersonation, &mut token) } == 0 {
        return last_error();
    }
    let token = Token(token);
    let mut privileges = [0u64; 32];
    let mut length = size_of_val(&privileges) as u32;
    let (mut granted, mut status) = (0, 0);
    // SAFETY: the descriptor carries an owner and a group, as AccessCheck requires,
    // and every output is writable for the length passed.
    if unsafe {
        AccessCheck(descriptor.pointer(), token.0, desired, &FILE_MAPPING, privileges.as_mut_ptr().cast(), &mut length, &mut granted, &mut status)
    } == 0 {
        return last_error();
    }
    Ok(status != 0 && granted & desired == desired)
}

/// Whether the DACL ignores what the parent would pass down.
pub(super) fn protected(handle: HANDLE) -> io::Result<bool> {
    let descriptor = Descriptor::of(handle)?;
    let (mut control, mut revision) = (0, 0);
    // SAFETY: the descriptor is valid and both outputs are writable.
    if unsafe { GetSecurityDescriptorControl(descriptor.pointer(), &mut control, &mut revision) } == 0 {
        return last_error();
    }
    Ok(control & SE_DACL_PROTECTED != 0)
}

/// Creates a directory whose protected DACL gives full control to the
/// installing user, SYSTEM and Administrators alone, and passes the same to
/// everything created in it.
pub(super) fn create_private_directory(path: &Path) -> io::Result<()> {
    let user = sid_string(&current_user()?)?;
    create_directory_as(path, &format!("D:P(A;OICI;FA;;;{user})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)"))
}

pub(super) fn create_directory_as(path: &Path, sddl: &str) -> io::Result<()> {
    let text: Vec<u16> = sddl.encode_utf16().chain(Some(0)).collect();
    let mut descriptor = null_mut();
    // SAFETY: `text` is NUL-terminated; the descriptor is freed by `_memory`.
    if unsafe { ConvertStringSecurityDescriptorToSecurityDescriptorW(text.as_ptr(), SDDL_REVISION_1, &mut descriptor, null_mut()) } == 0 {
        return last_error();
    }
    let _memory = Local(descriptor);
    let attributes = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor,
        bInheritHandle: 0,
    };
    let name = wide(path);
    // SAFETY: `name` is NUL-terminated and `attributes` holds a valid descriptor.
    if unsafe { CreateDirectoryW(name.as_ptr(), &attributes) } == 0 { last_error() } else { Ok(()) }
}

#[cfg(test)]
pub(super) fn user_sid_string() -> String {
    sid_string(&current_user().unwrap()).unwrap()
}
