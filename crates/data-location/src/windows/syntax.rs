//! The rules for the raw input, applied before Windows interprets it, and
//! path comparison the way Windows names files.

use crate::Refusal;
use std::ffi::{OsStr, OsString};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::{Component, Path, PathBuf, Prefix};
use windows_sys::Win32::Globalization::{CompareStringOrdinal, CSTR_EQUAL};

const BACKSLASH: u16 = b'\\' as u16;
const SLASH: u16 = b'/' as u16;
/// The longest path any Windows file API accepts.
const MAX_UNITS: usize = 32_767;
/// The longest name NTFS and ReFS store.
const MAX_NAME: usize = 255;

/// The input as a fully qualified drive path with `\` separators and no
/// trailing separator. Every other form, and every name Windows would change
/// or read as a device, is an invalid path.
pub(super) fn parse(input: &OsStr) -> Result<PathBuf, Refusal> {
    let units: Vec<u16> = input.encode_wide().collect();
    let separator = |unit: &u16| *unit == BACKSLASH || *unit == SLASH;
    let qualified = units.len() >= 3
        && units[0] < 0x80
        && (units[0] as u8).is_ascii_alphabetic()
        && units[1] == u16::from(b':')
        && separator(&units[2]);
    if !qualified || units.len() > MAX_UNITS || char::decode_utf16(units.iter().copied()).any(|unit| unit.is_err()) {
        return Err(Refusal::InvalidPath);
    }
    let mut rest = &units[3..];
    while let [head @ .., last] = rest {
        if !separator(last) {
            break;
        }
        rest = head;
    }
    if rest.is_empty() {
        return Err(Refusal::InvalidPath);
    }
    let mut path = vec![units[0], u16::from(b':')];
    for name in rest.split(separator) {
        if !valid_name(name) {
            return Err(Refusal::InvalidPath);
        }
        path.push(BACKSLASH);
        path.extend_from_slice(name);
    }
    Ok(PathBuf::from(OsString::from_wide(&path)))
}

/// Whether Windows normalized the input to the same path, apart from the case
/// of the drive letter and the trailing separators `parse` drops.
pub(super) fn same_spelling(parsed: &Path, full: &Path) -> bool {
    let parsed: Vec<u16> = parsed.as_os_str().encode_wide().collect();
    let mut full: Vec<u16> = full.as_os_str().encode_wide().collect();
    while full.len() > 3 && full.last() == Some(&BACKSLASH) {
        full.pop();
    }
    let upper = |unit: u16| if unit < 0x80 { u16::from((unit as u8).to_ascii_uppercase()) } else { unit };
    parsed.len() == full.len() && upper(parsed[0]) == upper(full[0]) && parsed[1..] == full[1..]
}

/// A name Windows stores as typed. A trailing dot or space would be dropped,
/// and `.` and `..` would move the path.
fn valid_name(name: &[u16]) -> bool {
    const INVALID: &[u8] = b"<>:\"|?*";
    !name.is_empty()
        && name.len() <= MAX_NAME
        && !matches!(name.last(), Some(&unit) if unit == u16::from(b'.') || unit == u16::from(b' '))
        && name.iter().all(|&unit| unit >= 0x20 && !(unit < 0x80 && INVALID.contains(&(unit as u8))))
        && !reserved(name)
}

/// A device name, which Windows resolves in any directory and with any
/// extension.
fn reserved(name: &[u16]) -> bool {
    let stem = name.split(|&unit| unit == u16::from(b'.')).next().unwrap_or(name);
    let stem = String::from_utf16_lossy(stem).trim_end_matches(' ').to_ascii_uppercase();
    matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$")
        || ["COM", "LPT"].iter().any(|device| {
            stem.strip_prefix(device).is_some_and(|digit| {
                matches!(digit, "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "\u{b9}" | "\u{b2}" | "\u{b3}")
            })
        })
}

/// The drive and the names of a drive path, plain or verbatim; `None` for any
/// other form.
fn parts(path: &Path) -> Option<Vec<Vec<u16>>> {
    let mut components = path.components();
    let drive = match components.next()? {
        Component::Prefix(prefix) => match prefix.kind() {
            Prefix::Disk(drive) | Prefix::VerbatimDisk(drive) => drive.to_ascii_uppercase(),
            _ => return None,
        },
        _ => return None,
    };
    if !matches!(components.next(), Some(Component::RootDir)) {
        return None;
    }
    let mut parts = vec![vec![u16::from(drive), u16::from(b':')]];
    for component in components {
        match component {
            Component::Normal(name) => parts.push(name.encode_wide().collect()),
            _ => return None,
        }
    }
    Some(parts)
}

/// Windows compares file names by ordinal, ignoring case.
fn same_name(left: &[u16], right: &[u16]) -> bool {
    // SAFETY: both slices are valid for the lengths passed.
    unsafe { CompareStringOrdinal(left.as_ptr(), left.len() as i32, right.as_ptr(), right.len() as i32, 1) == CSTR_EQUAL }
}

fn within(outer: &[Vec<u16>], inner: &[Vec<u16>]) -> bool {
    outer.len() <= inner.len() && outer.iter().zip(inner).all(|(outer, inner)| same_name(outer, inner))
}

pub(super) fn same(left: &Path, right: &Path) -> bool {
    matches!((parts(left), parts(right)), (Some(left), Some(right)) if left.len() == right.len() && within(&left, &right))
}

/// UTF-16 units of a drive path as it is written plainly. The verbatim
/// `\\?\` prefix only lifts the length limit, so it is not counted.
pub(super) fn plain_units(path: &Path) -> usize {
    let units = crate::utf16_len(path);
    match path.components().next() {
        Some(Component::Prefix(prefix)) if matches!(prefix.kind(), Prefix::VerbatimDisk(_)) => units - 4,
        _ => units,
    }
}

/// Whether `inner` is `outer` or lies below it.
pub(super) fn contains(outer: &Path, inner: &Path) -> bool {
    matches!((parts(outer), parts(inner)), (Some(outer), Some(inner)) if within(&outer, &inner))
}

/// Equality, or containment in either direction.
pub(super) fn overlap(left: &Path, right: &Path) -> bool {
    matches!((parts(left), parts(right)), (Some(left), Some(right)) if within(&left, &right) || within(&right, &left))
}
