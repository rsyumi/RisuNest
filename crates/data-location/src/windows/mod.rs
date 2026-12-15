//! The Windows checks and the junction.

mod fs;
mod security;
mod syntax;
#[cfg(test)]
mod tests;

use self::fs::{Handle, Identity, Place};
use crate::{Anchor, LinkFailure, Outcome, Refusal, Request};
use std::ffi::{OsStr, OsString};
use std::io;
use std::os::windows::fs::MetadataExt;
use std::path::{Path, PathBuf};
use windows_sys::Win32::Foundation::{ERROR_ALREADY_EXISTS, ERROR_NOT_READY, GENERIC_WRITE};
use windows_sys::Win32::Storage::FileSystem::{
    DELETE, FILE_ADD_FILE, FILE_ADD_SUBDIRECTORY, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT,
    FILE_LIST_DIRECTORY, FILE_READ_ATTRIBUTES, FILE_TRAVERSE,
    FILE_WRITE_ATTRIBUTES, READ_CONTROL,
};

/// What the store needs in its folder. Deleting what it creates there is
/// proven by the probe instead, since inherited rights can allow it too.
const STORE_ACCESS: u32 =
    FILE_LIST_DIRECTORY | FILE_ADD_FILE | FILE_ADD_SUBDIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES;
/// What creating the folder needs in its nearest existing parent.
const PARENT_ACCESS: u32 = FILE_ADD_SUBDIRECTORY | FILE_TRAVERSE;
const ATTRIBUTES: u32 = FILE_READ_ATTRIBUTES;
const FILE_SUPPORTS_REPARSE_POINTS: u32 = 0x80;

/// The default entry as a check found it.
#[derive(Clone, Debug, Eq, PartialEq)]
enum Entry {
    Absent,
    /// An empty real directory and its security descriptor, both kept when the
    /// junction is applied to it.
    Empty { identity: Identity, security: Vec<u8> },
}

/// A folder that passed every check.
struct Plan {
    destination: PathBuf,
    /// The deepest directory that exists, resolved, and its identity.
    existing: PathBuf,
    existing_identity: Identity,
    /// Names to create below `existing`, outermost first.
    missing: Vec<OsString>,
    entry: Entry,
}

enum Checked {
    Default,
    AlreadyLinked { target: PathBuf, identity: Identity },
    Custom(Plan),
}

pub(crate) fn check(input: &OsStr, request: &Request<'_>) -> Result<(Outcome, Option<Anchor>), Refusal> {
    Ok(match examine(input, request)? {
        Checked::Default => (Outcome::Default, None),
        Checked::AlreadyLinked { target, .. } => (Outcome::AlreadyLinked { target }, None),
        Checked::Custom(plan) => {
            let anchor = Anchor { existing: plan.existing, identity: plan.existing_identity, destination: plan.destination.clone() };
            (Outcome::Custom { destination: plan.destination }, Some(anchor))
        }
    })
}

pub(crate) fn directory_identity(path: &Path) -> io::Result<Identity> {
    let handle = Handle::open(path, ATTRIBUTES, true)?;
    let (attributes, _) = fs::attributes(handle.raw())?;
    if attributes & FILE_ATTRIBUTE_DIRECTORY == 0 {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "not a directory"));
    }
    fs::identity(handle.raw())
}

/// The folder is still the one the check anchored: the same resolved path,
/// below the same directory it found.
fn anchored(plan: &Plan, anchor: &Anchor) -> bool {
    syntax::same(&plan.destination, &anchor.destination)
        && syntax::contains(&anchor.existing, &plan.destination)
        && Handle::open(&anchor.existing, ATTRIBUTES, true).is_ok_and(|handle| {
            fs::identity(handle.raw()).is_ok_and(|identity| identity == anchor.identity)
        })
}

fn is_link_like(metadata: &std::fs::Metadata) -> bool {
    metadata.file_type().is_symlink() || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

fn supported_file_system(name: &str) -> bool {
    name.eq_ignore_ascii_case("NTFS") || name.eq_ignore_ascii_case("ReFS")
}

/// Every check, in the order whose first failure the installer reports.
fn examine(input: &OsStr, request: &Request<'_>) -> Result<Checked, Refusal> {
    let typed = syntax::parse(input)?;
    let full = fs::full_path(input).map_err(|_| Refusal::InvalidPath)?;
    if !syntax::same_spelling(&typed, &full) {
        return Err(Refusal::InvalidPath);
    }
    if syntax::same(&typed, request.default_entry) {
        return Ok(Checked::Default);
    }
    let entry = match inspect_entry(request.default_entry) {
        EntryState::Usable(entry) => entry,
        EntryState::Link => return already_linked(request.default_entry, &typed).ok_or(Refusal::Ineligible),
        EntryState::Other => return Err(Refusal::Ineligible),
    };
    let mut drive = typed.components().next().map(|prefix| prefix.as_os_str().to_owned()).unwrap_or_default();
    drive.push("\\");
    refuse_drive(fs::drive_type(Path::new(&drive)))?;
    let found = resolve(&typed)?;
    refuse_drive(fs::volume_root(found.handle.raw(), &found.existing).map_or(fs::DRIVE_NO_ROOT_DIR, |root| fs::drive_type(&root)))?;
    let (name, _) = fs::file_system(found.handle.raw()).map_err(|_| Refusal::DriveMissing)?;
    if !supported_file_system(&name) || !holds_links(request.default_entry) {
        return Err(Refusal::FileSystem);
    }
    let destination = found.missing.iter().fold(found.existing.clone(), |path, name| path.join(name));
    if crate::utf16_len(&destination) > request.limit {
        return Err(Refusal::TooLong);
    }
    let existing_identity = fs::identity(found.handle.raw()).map_err(|_| Refusal::Unusable)?;
    if !unredirected(&found, existing_identity) {
        return Err(Refusal::Unusable);
    }
    let chain = identities(&found.existing);
    let leaf = found.missing.is_empty().then_some(existing_identity);
    let spellings = [typed.as_path(), destination.as_path()];
    if overlaps(request.install_dir, &spellings, &chain, leaf) {
        return Err(Refusal::InstallFolder);
    }
    let owned = std::iter::once(request.default_entry).chain(request.owned_roots.iter().map(PathBuf::as_path));
    if owned.into_iter().any(|root| overlaps(root, &spellings, &chain, leaf)) {
        return Err(Refusal::Unusable);
    }
    if leaf.is_some() {
        if !found.directory {
            return Err(Refusal::Unusable);
        }
        match fs::is_empty(&found.existing) {
            Ok(true) => {}
            Ok(false) => return Err(Refusal::NotEmpty),
            Err(error) if error.kind() == io::ErrorKind::PermissionDenied => return Err(Refusal::Access),
            Err(_) => return Err(Refusal::Unusable),
        }
    }
    let guarded = Handle::open(&found.existing, ATTRIBUTES | READ_CONTROL, true).map_err(|_| Refusal::Access)?;
    let same = fs::identity(guarded.raw()).is_ok_and(|identity| identity == existing_identity);
    let permitted = match leaf {
        Some(_) => security::allows(guarded.raw(), STORE_ACCESS).unwrap_or(false) && security::private(guarded.raw()).unwrap_or(false),
        None => security::allows(guarded.raw(), PARENT_ACCESS).unwrap_or(false),
    };
    if !same || !permitted {
        return Err(Refusal::Access);
    }
    Ok(Checked::Custom(Plan { destination, existing: found.existing, existing_identity, missing: found.missing, entry }))
}

fn refuse_drive(kind: u32) -> Result<(), Refusal> {
    match kind {
        fs::DRIVE_REMOTE => Err(Refusal::Network),
        fs::DRIVE_UNKNOWN | fs::DRIVE_NO_ROOT_DIR => Err(Refusal::DriveMissing),
        _ => Ok(()),
    }
}

enum EntryState {
    Usable(Entry),
    Link,
    Other,
}

/// The default entry, never followed. Only an absent entry or an empty real
/// directory can take a new link; anything unreadable is neither.
fn inspect_entry(entry: &Path) -> EntryState {
    match std::fs::symlink_metadata(entry) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => EntryState::Usable(Entry::Absent),
        Err(_) => EntryState::Other,
        Ok(metadata) if is_link_like(&metadata) => EntryState::Link,
        Ok(_) => empty_directory(entry).map_or(EntryState::Other, EntryState::Usable),
    }
}

fn empty_directory(path: &Path) -> Option<Entry> {
    let handle = Handle::open(path, ATTRIBUTES | READ_CONTROL, false).ok()?;
    describe_empty(path, &handle)
}

fn describe_empty(path: &Path, handle: &Handle) -> Option<Entry> {
    let (attributes, _) = fs::attributes(handle.raw()).ok()?;
    let real = attributes & FILE_ATTRIBUTE_REPARSE_POINT == 0 && attributes & FILE_ATTRIBUTE_DIRECTORY != 0;
    if !real || !fs::is_empty(path).ok()? {
        return None;
    }
    Some(Entry::Empty { identity: fs::identity(handle.raw()).ok()?, security: security::snapshot(handle.raw()).ok()? })
}

/// A link at the default entry that safely leads to the requested directory.
fn already_linked(entry: &Path, requested: &Path) -> Option<Checked> {
    let link = Handle::open(entry, ATTRIBUTES, false).ok()?;
    let (attributes, tag) = fs::attributes(link.raw()).ok()?;
    if attributes & FILE_ATTRIBUTE_DIRECTORY == 0 || !matches!(tag, fs::MOUNT_POINT | fs::SYMLINK) {
        return None;
    }
    let target = Handle::open(entry, ATTRIBUTES, true).ok()?;
    let (attributes, _) = fs::attributes(target.raw()).ok()?;
    let verbatim = fs::final_path(target.raw()).ok()?;
    let Place::Local(plain) = fs::place(&verbatim) else { return None };
    let identity = fs::identity(target.raw()).ok()?;
    let again = Handle::open(&plain, ATTRIBUTES, true).ok()?;
    let wanted = Handle::open(requested, ATTRIBUTES, true).ok()?;
    let same = attributes & FILE_ATTRIBUTE_DIRECTORY != 0
        && fs::final_path(again.raw()).ok()? == verbatim
        && fs::identity(again.raw()).ok()? == identity
        && fs::identity(wanted.raw()).ok()? == identity;
    same.then_some(Checked::AlreadyLinked { target: plain, identity })
}

/// The deepest part of the typed path that exists, opened with every alias
/// followed, and the names below it.
struct Found {
    handle: Handle,
    verbatim: PathBuf,
    existing: PathBuf,
    missing: Vec<OsString>,
    directory: bool,
}

fn resolve(typed: &Path) -> Result<Found, Refusal> {
    let mut existing = typed.to_path_buf();
    let mut missing = Vec::new();
    let metadata = loop {
        match std::fs::symlink_metadata(&existing) {
            Ok(metadata) => break metadata,
            Err(error) if matches!(error.kind(), io::ErrorKind::NotFound | io::ErrorKind::NotADirectory) => {
                let Some(name) = existing.file_name().map(OsStr::to_owned) else { return Err(Refusal::DriveMissing) };
                missing.push(name);
                existing.pop();
            }
            Err(error) if error.raw_os_error() == Some(ERROR_NOT_READY as i32) => return Err(Refusal::DriveMissing),
            Err(_) => return Err(Refusal::Unusable),
        }
    };
    missing.reverse();
    // A link at the folder itself would put the store somewhere else.
    if missing.is_empty() && is_link_like(&metadata) {
        return Err(Refusal::Unusable);
    }
    let handle = Handle::open(&existing, ATTRIBUTES, true).map_err(|_| Refusal::Unusable)?;
    let (attributes, _) = fs::attributes(handle.raw()).map_err(|_| Refusal::Unusable)?;
    let directory = attributes & FILE_ATTRIBUTE_DIRECTORY != 0;
    if !missing.is_empty() && !directory {
        return Err(Refusal::Unusable);
    }
    let verbatim = fs::final_path(handle.raw()).map_err(|_| Refusal::Unusable)?;
    let existing = match fs::place(&verbatim) {
        Place::Local(existing) => existing,
        Place::Network => return Err(Refusal::Network),
        Place::Other => return Err(Refusal::Unusable),
    };
    Ok(Found { handle, verbatim, existing, missing, directory })
}

/// No component of the resolved folder is still a reparse point, such as a
/// mounted volume or a cloud placeholder, and its plain spelling leads back to
/// the same directory.
fn unredirected(found: &Found, identity: Identity) -> bool {
    let plain = found.existing.ancestors().all(|ancestor| {
        fs::attributes_of(ancestor).is_ok_and(|attributes| attributes & FILE_ATTRIBUTE_REPARSE_POINT == 0)
    });
    plain
        && Handle::open(&found.existing, ATTRIBUTES, true).is_ok_and(|again| {
            fs::final_path(again.raw()).is_ok_and(|path| path == found.verbatim)
                && fs::identity(again.raw()).is_ok_and(|again| again == identity)
        })
}

/// The identities of a resolved directory and of each of its ancestors.
fn identities(path: &Path) -> Vec<Identity> {
    path.ancestors()
        .filter_map(|ancestor| Handle::open(ancestor, ATTRIBUTES, true).ok())
        .filter_map(|handle| fs::identity(handle.raw()).ok())
        .collect()
}

/// A path with its deepest existing part resolved, or `None` when that part
/// has no plain local spelling.
fn resolved(path: &Path) -> Option<PathBuf> {
    let mut existing = path.to_path_buf();
    let mut missing = Vec::new();
    while std::fs::symlink_metadata(&existing).is_err() {
        missing.push(existing.file_name()?.to_owned());
        existing.pop();
    }
    let handle = Handle::open(&existing, ATTRIBUTES, true).ok()?;
    let Place::Local(local) = fs::place(&fs::final_path(handle.raw()).ok()?) else { return None };
    Some(missing.iter().rev().fold(local, |path, name| path.join(name)))
}

/// Whether the folder, by its typed or resolved spelling or by directory
/// identity, equals `root`, holds it or sits inside it.
fn overlaps(root: &Path, spellings: &[&Path], chain: &[Identity], leaf: Option<Identity>) -> bool {
    let resolved_root = resolved(root);
    let mut forms = vec![root.to_path_buf()];
    forms.extend(fs::full_path(root.as_os_str()).ok());
    forms.extend(resolved_root.clone());
    if forms.iter().any(|form| spellings.iter().any(|spelling| syntax::overlap(form, spelling))) {
        return true;
    }
    let Some(identity) = Handle::open(root, ATTRIBUTES, true).ok().and_then(|handle| fs::identity(handle.raw()).ok()) else {
        return false;
    };
    chain.contains(&identity) || leaf.zip(resolved_root).is_some_and(|(leaf, root)| identities(&root).contains(&leaf))
}

/// Whether the volume that holds the default entry can store a junction there.
fn holds_links(entry: &Path) -> bool {
    let Some(parent) = entry.parent() else { return false };
    let Some(existing) = parent.ancestors().find(|ancestor| std::fs::symlink_metadata(ancestor).is_ok()) else {
        return false;
    };
    Handle::open(existing, ATTRIBUTES, true)
        .and_then(|handle| fs::file_system(handle.raw()))
        .is_ok_and(|(_, flags)| flags & FILE_SUPPORTS_REPARSE_POINTS != 0)
}

pub(crate) fn link(
    input: &OsStr,
    request: &Request<'_>,
    anchor: Option<&Anchor>,
    verify: &dyn Fn(&Path) -> Result<PathBuf, String>,
) -> Result<Outcome, LinkFailure> {
    link_with(input, request, anchor, verify, &|_| false)
}

/// Points of an attempt where a test can make it fail.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Stage {
    /// The directories exist.
    Created,
    /// The probe file is written and still there.
    Probed,
    /// The junction is in place.
    Linked,
    /// Undoing the change at the default entry.
    Restoring,
}

enum Stop {
    /// The default entry is no longer what the check saw; it was not touched.
    EntryChanged,
    Failed(&'static str),
}

/// What this attempt did to the default entry.
#[derive(Default)]
enum Touched {
    #[default]
    Nothing,
    /// Created the entry as a directory, made a junction or not.
    Created(Identity),
    /// Made the existing empty entry a junction.
    Linked(Identity),
}

/// What an attempt created, so that only that is undone.
#[derive(Default)]
struct Attempt {
    /// Directories, outermost first.
    created: Vec<(PathBuf, Identity)>,
    probe: Option<(PathBuf, Identity)>,
    entry: Touched,
}

fn link_with(
    input: &OsStr,
    request: &Request<'_>,
    anchor: Option<&Anchor>,
    verify: &dyn Fn(&Path) -> Result<PathBuf, String>,
    fault: &dyn Fn(Stage) -> bool,
) -> Result<Outcome, LinkFailure> {
    let plan = match examine(input, request).map_err(LinkFailure::Refused)? {
        Checked::Default => return Ok(Outcome::Default),
        Checked::AlreadyLinked { target, identity } => {
            // The product must follow the link to the same directory too.
            let agreed = verify(request.default_entry)
                .ok()
                .and_then(|resolved| Handle::open(&resolved, ATTRIBUTES, true).ok())
                .and_then(|handle| fs::identity(handle.raw()).ok());
            return match agreed == Some(identity) {
                true => Ok(Outcome::AlreadyLinked { target }),
                false => Err(LinkFailure::Refused(Refusal::Ineligible)),
            };
        }
        // A new folder must be the one the check found: an alias, drive or
        // directory that changed since then would put the data elsewhere.
        Checked::Custom(plan) if anchor.is_some_and(|anchor| anchored(&plan, anchor)) => plan,
        Checked::Custom(_) => return Err(LinkFailure::Refused(Refusal::Unusable)),
    };
    let mut attempt = Attempt::default();
    let Err(stop) = apply(&plan, request, verify, fault, &mut attempt) else {
        return Ok(Outcome::Custom { destination: plan.destination });
    };
    let undone = attempt.undo(request.default_entry, fault);
    match stop {
        Stop::EntryChanged => Err(LinkFailure::Refused(Refusal::Ineligible)),
        Stop::Failed(code) if undone && entry_as_before(request.default_entry, &plan.entry) => Err(LinkFailure::RolledBack(code)),
        Stop::Failed(code) => Err(LinkFailure::Unrecoverable(code)),
    }
}

fn apply(
    plan: &Plan,
    request: &Request<'_>,
    verify: &dyn Fn(&Path) -> Result<PathBuf, String>,
    fault: &dyn Fn(Stage) -> bool,
    attempt: &mut Attempt,
) -> Result<(), Stop> {
    const CREATE: &str = "data-location-create-failed";
    const PROBE: &str = "data-location-probe-failed";
    const JUNCTION: &str = "data-location-junction-failed";
    let (folder, identity) = prepare(plan, attempt).map_err(|_| Stop::Failed(CREATE))?;
    if fault(Stage::Created) || !permitted(&folder, !plan.missing.is_empty()) {
        return Err(Stop::Failed(CREATE));
    }
    match probe(plan, identity, attempt, fault) {
        Ok(true) => {}
        _ => return Err(Stop::Failed(PROBE)),
    }
    link_entry(plan, request.default_entry, attempt)?;
    if fault(Stage::Linked) {
        return Err(Stop::Failed(JUNCTION));
    }
    if !confirm(plan, request, verify, identity) {
        return Err(Stop::Failed("data-location-verify-failed"));
    }
    Ok(())
}

/// Creates the missing directories, the folder itself private to the
/// installing user, and pins the folder so it cannot be renamed or replaced
/// while the attempt runs.
fn prepare(plan: &Plan, attempt: &mut Attempt) -> io::Result<(Handle, Identity)> {
    let changed = || io::Error::other("the folder changed after the check");
    let parent = Handle::open(&plan.existing, ATTRIBUTES, true)?;
    if fs::identity(parent.raw())? != plan.existing_identity {
        return Err(changed());
    }
    let mut path = plan.existing.clone();
    let mut expected = plan.existing_identity;
    for (index, name) in plan.missing.iter().enumerate() {
        path.push(name);
        if index + 1 == plan.missing.len() {
            security::create_private_directory(&path)?;
        } else {
            fs::create_directory(&path)?;
        }
        let created = Handle::open(&path, ATTRIBUTES, false)?;
        expected = fs::identity(created.raw())?;
        attempt.created.push((path.clone(), expected));
    }
    let folder = Handle::open_shared(&plan.destination, ATTRIBUTES | READ_CONTROL, fs::SHARE_PINNED, false)?;
    let (attributes, _) = fs::attributes(folder.raw())?;
    if attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 || attributes & FILE_ATTRIBUTE_DIRECTORY == 0 || fs::identity(folder.raw())? != expected {
        return Err(changed());
    }
    Ok((folder, expected))
}

/// The folder lets the installing user run the store and nobody else read or
/// change it. A folder this attempt created must also ignore its parent's
/// permissions.
fn permitted(folder: &Handle, created: bool) -> bool {
    security::private(folder.raw()).unwrap_or(false)
        && security::allows(folder.raw(), STORE_ACCESS).unwrap_or(false)
        && (!created || security::protected(folder.raw()).unwrap_or(false))
}

/// Writes, renames and deletes a file as the installing user, then confirms
/// that the folder is empty and still the same directory.
fn probe(plan: &Plan, folder: Identity, attempt: &mut Attempt, fault: &dyn Fn(Stage) -> bool) -> io::Result<bool> {
    use std::io::Write;
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |elapsed| elapsed.as_nanos());
    let name = format!(".risunest-data-location-{}-{stamp:x}", std::process::id());
    let path = plan.destination.join(&name);
    let mut file = std::fs::OpenOptions::new().read(true).write(true).create_new(true).share_mode(0).open(&path)?;
    let identity = fs::identity(file.as_raw_handle())?;
    attempt.probe = Some((path.clone(), identity));
    file.write_all(b"RisuNest data location probe")?;
    file.sync_all()?;
    // A new file carries what the store's files will inherit.
    let inherited = security::private(file.as_raw_handle())?;
    drop(file);
    if !inherited || fault(Stage::Probed) {
        return Ok(false);
    }
    let renamed = plan.destination.join(format!("{name}.renamed"));
    fs::rename(&path, &renamed)?;
    attempt.probe = Some((renamed.clone(), identity));
    remove(&renamed, identity)?;
    attempt.probe = None;
    let reached = Handle::open(&plan.destination, ATTRIBUTES, false)?;
    Ok(fs::is_empty(&plan.destination)? && fs::identity(reached.raw())? == folder)
}

/// Puts the junction at the default entry, on the entry itself when it is an
/// empty directory so that its permissions stay.
fn link_entry(plan: &Plan, entry: &Path, attempt: &mut Attempt) -> Result<(), Stop> {
    let failed = || Stop::Failed("data-location-junction-failed");
    let access = GENERIC_WRITE | ATTRIBUTES | READ_CONTROL;
    let handle = match &plan.entry {
        Entry::Absent => {
            match fs::create_directory(entry) {
                Ok(()) => {}
                Err(error) if error.raw_os_error() == Some(ERROR_ALREADY_EXISTS as i32) => return Err(Stop::EntryChanged),
                Err(_) => return Err(failed()),
            }
            let handle = Handle::open_shared(entry, access, fs::SHARE_PINNED, false).map_err(|_| failed())?;
            attempt.entry = Touched::Created(fs::identity(handle.raw()).map_err(|_| failed())?);
            handle
        }
        Entry::Empty { identity, .. } => {
            let handle = Handle::open_shared(entry, access, fs::SHARE_PINNED, false).map_err(|_| Stop::EntryChanged)?;
            if describe_empty(entry, &handle).as_ref() != Some(&plan.entry) {
                return Err(Stop::EntryChanged);
            }
            fs::set_mount_point(handle.raw(), &plan.destination).map_err(|_| failed())?;
            attempt.entry = Touched::Linked(*identity);
            return Ok(());
        }
    };
    fs::set_mount_point(handle.raw(), &plan.destination).map_err(|_| failed())
}

/// The product follows the new link to the prepared folder, and the folder is
/// still empty, private, on a supported volume and within the limit.
fn confirm(plan: &Plan, request: &Request<'_>, verify: &dyn Fn(&Path) -> Result<PathBuf, String>, folder: Identity) -> bool {
    let Ok(target) = verify(request.default_entry) else { return false };
    let Ok(reached) = Handle::open(&target, ATTRIBUTES | READ_CONTROL, true) else { return false };
    let Ok(link) = Handle::open(request.default_entry, ATTRIBUTES, false) else { return false };
    fs::identity(reached.raw()).is_ok_and(|identity| identity == folder)
        && syntax::same(&target, &plan.destination)
        && syntax::plain_units(&target) <= request.limit
        && fs::file_system(reached.raw()).is_ok_and(|(name, _)| supported_file_system(&name))
        && security::private(reached.raw()).unwrap_or(false)
        && security::allows(reached.raw(), STORE_ACCESS).unwrap_or(false)
        && fs::is_empty(&target).unwrap_or(false)
        && fs::mount_point_target(link.raw()).is_ok_and(|named| named.as_deref() == Some(plan.destination.as_path()))
}

/// Deletes a file or empty directory this attempt created, after confirming
/// it is still that one. It is never followed and never emptied.
fn remove(path: &Path, identity: Identity) -> io::Result<()> {
    let handle = Handle::open(path, DELETE | ATTRIBUTES, false)?;
    if fs::identity(handle.raw())? != identity {
        return Err(io::Error::other("a different entry took its place"));
    }
    fs::mark_deleted(handle.raw())
}

/// Turns the junction this attempt set on the existing entry back into that
/// directory.
fn unlink(entry: &Path, identity: Identity) -> io::Result<()> {
    let handle = Handle::open(entry, GENERIC_WRITE | ATTRIBUTES, false)?;
    if fs::identity(handle.raw())? != identity {
        return Err(io::Error::other("a different entry took its place"));
    }
    match fs::attributes(handle.raw())? {
        (attributes, _) if attributes & FILE_ATTRIBUTE_REPARSE_POINT == 0 => Ok(()),
        (_, fs::MOUNT_POINT) => fs::delete_mount_point(handle.raw()),
        _ => Err(io::Error::other("an unexpected reparse point")),
    }
}

impl Attempt {
    /// Undoes the probe, the junction and the directories that are still
    /// empty, in reverse order. Returns whether the default entry is free of
    /// this attempt's changes. While a junction may remain, the folder it
    /// leads to stays too.
    fn undo(&self, entry: &Path, fault: &dyn Fn(Stage) -> bool) -> bool {
        if let Some((path, identity)) = &self.probe {
            let _ = remove(path, *identity);
        }
        let entry_undone = match self.entry {
            Touched::Nothing => true,
            _ if fault(Stage::Restoring) => false,
            Touched::Created(identity) => remove(entry, identity).is_ok(),
            Touched::Linked(identity) => unlink(entry, identity).is_ok(),
        };
        if entry_undone {
            for (path, identity) in self.created.iter().rev() {
                let _ = remove(path, *identity);
            }
        }
        entry_undone
    }
}

fn entry_as_before(entry: &Path, before: &Entry) -> bool {
    match before {
        Entry::Absent => std::fs::symlink_metadata(entry).is_err_and(|error| error.kind() == io::ErrorKind::NotFound),
        Entry::Empty { .. } => empty_directory(entry).as_ref() == Some(before),
    }
}
