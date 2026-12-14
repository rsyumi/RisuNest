//! Every test works in its own temporary directory, never on a product path.

use super::fs::{self, Handle, Place};
use super::{link_with, security, syntax, Stage, ATTRIBUTES};
use crate::{check, check_anchored, link, utf16_len, Anchor, LinkFailure, Outcome, Refusal, Request};
use std::ffi::{OsStr, OsString};
use std::os::windows::ffi::OsStringExt;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use windows_sys::Win32::Storage::FileSystem::{GetLogicalDrives, SetFileAttributesW, FILE_ATTRIBUTE_HIDDEN, FILE_ATTRIBUTE_SYSTEM};

/// Synthetic product roots below a private directory.
struct Fixture {
    _directory: tempfile::TempDir,
    root: PathBuf,
    entry: PathBuf,
    install: PathBuf,
    owned: Vec<PathBuf>,
}

impl Fixture {
    fn new() -> Self {
        let directory = tempfile::tempdir().unwrap();
        // A short name in the temporary path would not survive resolution.
        let Place::Local(base) = fs::place(&std::fs::canonicalize(directory.path()).unwrap()) else { panic!("temporary directory is not local") };
        let root = base.join("p");
        security::create_private_directory(&root).unwrap();
        let local = root.join("local");
        std::fs::create_dir(&local).unwrap();
        let owned = ["RisuNestWebViewData", "RisuNestCache", "RisuNest-cleanup", "RisuNestProfiles"]
            .iter()
            .map(|name| local.join(name))
            .chain([root.join("roaming").join("io.github.rsyumi.risunest")])
            .collect();
        Self { _directory: directory, entry: local.join("RisuNestData"), install: local.join("RisuNest"), owned, root }
    }

    fn request(&self, limit: usize) -> Request<'_> {
        Request { default_entry: &self.entry, install_dir: &self.install, owned_roots: &self.owned, limit }
    }

    fn check(&self, input: impl AsRef<OsStr>) -> Result<Outcome, Refusal> {
        check(input.as_ref(), &self.request(200))
    }

    fn link(&self, input: impl AsRef<OsStr>) -> Result<Outcome, LinkFailure> {
        link(input.as_ref(), &self.request(200), self.anchor(input.as_ref(), 200).as_ref(), &resolver)
    }

    /// What a check of the input anchors, as the installer hands it to the link.
    fn anchor(&self, input: impl AsRef<OsStr>, limit: usize) -> Option<Anchor> {
        check_anchored(input.as_ref(), &self.request(limit)).ok().and_then(|(_, anchor)| anchor)
    }
}

/// Follows the default entry the way the app's data root check does.
fn resolver(entry: &Path) -> Result<PathBuf, String> {
    match fs::place(&std::fs::canonicalize(entry).map_err(|error| error.to_string())?) {
        Place::Local(target) => Ok(target),
        _ => Err("not a local folder".into()),
    }
}

fn junction(link: &Path, target: &Path) {
    let output = std::process::Command::new("cmd")
        .creation_flags(0x0800_0000)
        .args(["/C", "mklink", "/J"])
        .arg(link)
        .arg(target)
        .output()
        .unwrap();
    assert!(output.status.success(), "create junction: {output:?}");
}

fn hide(path: &Path) {
    // SAFETY: the name is NUL-terminated.
    assert_ne!(unsafe { SetFileAttributesW(fs::wide(path).as_ptr(), FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM) }, 0);
}

fn identity(path: &Path) -> fs::Identity {
    fs::identity(Handle::open(path, ATTRIBUTES, false).unwrap().raw()).unwrap()
}

fn descriptor(path: &Path) -> Vec<u8> {
    security::snapshot(Handle::open(path, ATTRIBUTES | super::READ_CONTROL, false).unwrap().raw()).unwrap()
}

fn private_sddl() -> String {
    let user = security::user_sid_string();
    format!("D:P(A;OICI;FA;;;{user})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)")
}

/// Everything about an entry that a change would show, without following a
/// link anywhere.
fn observe(path: &Path) -> String {
    let Ok(metadata) = std::fs::symlink_metadata(path) else { return "absent".into() };
    let handle = Handle::open(path, ATTRIBUTES, false).unwrap();
    let (attributes, tag) = fs::attributes(handle.raw()).unwrap();
    let mut seen = format!("{:?} {attributes:x} {tag:x} {:?}", path.file_name(), fs::identity(handle.raw()).unwrap());
    if super::is_link_like(&metadata) {
        seen += &format!(" {:?}", fs::reparse_data(handle.raw()).unwrap());
    } else if metadata.is_dir() {
        let mut children: Vec<_> = std::fs::read_dir(path).unwrap().map(|child| child.unwrap().path()).collect();
        children.sort();
        for child in children {
            seen += &format!(" [{}]", observe(&child));
        }
    } else {
        seen += &format!(" {:?}", std::fs::read(path).unwrap());
    }
    seen
}

type Arrange = fn(&Fixture);

#[test]
fn a_default_entry_that_holds_data_a_file_or_a_link_is_never_touched() {
    let cases: [(&str, Arrange); 5] = [
        ("data", |f| {
            std::fs::create_dir_all(f.entry.join("persistent")).unwrap();
            std::fs::write(f.entry.join("persistent").join("store.sqlite"), b"synthetic store").unwrap();
        }),
        ("hidden", |f| {
            std::fs::create_dir(&f.entry).unwrap();
            std::fs::write(f.entry.join("desktop.ini"), b"synthetic").unwrap();
            hide(&f.entry.join("desktop.ini"));
        }),
        ("file", |f| std::fs::write(&f.entry, b"synthetic file").unwrap()),
        ("link", |f| {
            let elsewhere = f.root.join("elsewhere");
            std::fs::create_dir(&elsewhere).unwrap();
            std::fs::write(elsewhere.join("store.sqlite"), b"synthetic store").unwrap();
            junction(&f.entry, &elsewhere);
        }),
        ("dangling link", |f| {
            let gone = f.root.join("gone");
            std::fs::create_dir(&gone).unwrap();
            junction(&f.entry, &gone);
            std::fs::remove_dir(&gone).unwrap();
        }),
    ];
    for (name, arrange) in cases {
        let f = Fixture::new();
        arrange(&f);
        let before = observe(&f.entry);
        let destination = f.root.join("chosen").join("Data");
        assert_eq!(f.check(&destination), Err(Refusal::Ineligible), "{name}");
        assert_eq!(f.link(&destination), Err(LinkFailure::Refused(Refusal::Ineligible)), "{name}");
        assert_eq!(observe(&f.entry), before, "{name}");
        assert!(!f.root.join("chosen").exists(), "{name}");
    }
}

#[test]
fn raw_input_must_be_a_fully_qualified_drive_path() {
    let lone_surrogate = OsString::from_wide(&[u16::from(b'C'), u16::from(b':'), u16::from(b'\\'), 0xD800]);
    let long_name = format!("C:\\{}", "n".repeat(256));
    let refused: Vec<OsString> = [
        "", "Library", "D:Library", "D:", "\\Library", "/Library", "\\\\server\\share\\Library", "//server/share/Library",
        "\\\\?\\C:\\Library", "\\\\.\\C:\\Library", "C:\\", "C:/", "C:\\\\", "C:\\a\\..\\b", "C:\\a\\.\\b", "C:\\a\\\\b",
        "C:\\CON", "C:\\a\\nul.txt", "C:\\a\\Com1", "C:\\a\\LPT\u{b9}", "C:\\a\\conin$", "C:\\a\\name.", "C:\\a\\name ",
        "C:\\a\\b\"c", "C:\\a\\b|c", "C:\\a\\b:c", "C:\\a\\b?c", "C:\\a\\b*c", "C:\\a\\b<c", "C:\\a\\b\u{1}c", "1:\\a",
        "\u{ff23}:\\a", "C:\\a\\b\0c",
    ]
    .iter()
    .map(OsString::from)
    .chain([lone_surrogate, OsString::from(long_name)])
    .collect();
    for input in &refused {
        assert_eq!(syntax::parse(input), Err(Refusal::InvalidPath), "{input:?}");
    }
    let f = Fixture::new();
    for input in ["", "relative\\Data", "C:\\a\\..\\b", "\\\\server\\share\\Data"] {
        assert_eq!(f.check(input), Err(Refusal::InvalidPath), "{input:?}");
    }
    for (input, parsed) in [
        ("c:\\Library\\", "c:\\Library"),
        ("D:/My Library//", "D:\\My Library"),
        ("E:\\데이터\\😀 data\\con data", "E:\\데이터\\😀 data\\con data"),
        ("E:\\a\\.hidden\\COM10", "E:\\a\\.hidden\\COM10"),
    ] {
        let path = syntax::parse(OsStr::new(input)).unwrap();
        assert_eq!(path, PathBuf::from(parsed), "{input:?}");
        assert!(syntax::same_spelling(&path, &fs::full_path(OsStr::new(input)).unwrap()), "{input:?}");
    }
}

#[test]
fn the_default_path_itself_takes_the_default_flow() {
    let f = Fixture::new();
    let typed = format!("{}\\", f.entry.to_string_lossy().to_uppercase());
    assert_eq!(f.check(&typed), Ok(Outcome::Default));
    // The default flow keeps what is there and links nothing.
    std::fs::create_dir(&f.entry).unwrap();
    std::fs::write(f.entry.join("store.sqlite"), b"synthetic store").unwrap();
    let before = observe(&f.entry);
    assert_eq!(f.link(&typed), Ok(Outcome::Default));
    assert_eq!(observe(&f.entry), before);
}

#[test]
fn checking_a_new_folder_creates_nothing() {
    let f = Fixture::new();
    std::fs::create_dir(&f.entry).unwrap();
    let typed = f.root.join("New Library").join("데이터 😀");
    assert_eq!(f.check(&typed), Ok(Outcome::Custom { destination: typed.clone() }));
    assert!(!f.root.join("New Library").exists());
    assert!(std::fs::read_dir(&f.entry).unwrap().next().is_none());
    assert!(std::fs::symlink_metadata(&f.entry).unwrap().is_dir());
}

#[test]
fn only_an_empty_ordinary_folder_can_be_reused() {
    let f = Fixture::new();
    let chosen = f.root.join("chosen");
    std::fs::create_dir(&chosen).unwrap();
    assert_eq!(f.check(&chosen), Ok(Outcome::Custom { destination: chosen.clone() }));
    std::fs::write(chosen.join("thumbs.db"), b"synthetic").unwrap();
    hide(&chosen.join("thumbs.db"));
    assert_eq!(f.check(&chosen), Err(Refusal::NotEmpty));
    let file = f.root.join("file");
    std::fs::write(&file, b"synthetic").unwrap();
    assert_eq!(f.check(&file), Err(Refusal::Unusable));
    assert_eq!(f.check(file.join("below")), Err(Refusal::Unusable));
    let target = f.root.join("target");
    std::fs::create_dir(&target).unwrap();
    let leaf = f.root.join("leaf");
    junction(&leaf, &target);
    assert_eq!(f.check(&leaf), Err(Refusal::Unusable));
    let gone = f.root.join("gone");
    std::fs::create_dir(&gone).unwrap();
    junction(&f.root.join("dangling"), &gone);
    std::fs::remove_dir(&gone).unwrap();
    assert_eq!(f.check(f.root.join("dangling").join("Data")), Err(Refusal::Unusable));
}

#[test]
fn length_volume_and_overlap_use_the_resolved_folder() {
    let f = Fixture::new();
    let long_target = f.root.join("a-target-folder-much-longer-than-its-alias");
    std::fs::create_dir(&long_target).unwrap();
    let short_alias = f.root.join("s");
    junction(&short_alias, &long_target);
    let resolved = long_target.join("Data 😀");
    let length = utf16_len(&resolved);
    assert_eq!(length, resolved.as_os_str().to_string_lossy().chars().count() + 1, "an astral character is two units");
    let typed = short_alias.join("Data 😀");
    assert!(utf16_len(&typed) < length);
    let check = |input: &Path, limit| check(input.as_os_str(), &f.request(limit));
    assert_eq!(check(&typed, length), Ok(Outcome::Custom { destination: resolved.clone() }));
    assert_eq!(check(&typed, length - 1), Err(Refusal::TooLong));
    let mut trailing = typed.clone().into_os_string();
    trailing.push("\\\\");
    assert_eq!(check(Path::new(&trailing), length), Ok(Outcome::Custom { destination: resolved.clone() }));

    let short_target = f.root.join("t");
    std::fs::create_dir(&short_target).unwrap();
    let long_alias = f.root.join("an-alias-folder-much-longer-than-its-target");
    junction(&long_alias, &short_target);
    let resolved = short_target.join("Data");
    assert_eq!(check(&long_alias.join("Data"), utf16_len(&resolved)), Ok(Outcome::Custom { destination: resolved }));
}

#[test]
fn the_folder_may_not_overlap_the_installation_or_another_owned_root() {
    let f = Fixture::new();
    let install = f.install.to_string_lossy().to_uppercase();
    assert_eq!(f.check(&install), Err(Refusal::InstallFolder));
    assert_eq!(f.check(f.install.join("Data")), Err(Refusal::InstallFolder));
    let outer = f.root.join("outer");
    let request = Request { install_dir: &outer.join("RisuNest"), ..f.request(200) };
    assert_eq!(check(outer.as_os_str(), &request), Err(Refusal::InstallFolder));
    // An alias reaches the installation folder under another name.
    std::fs::create_dir_all(&f.install).unwrap();
    junction(&f.root.join("program alias"), &f.install);
    assert_eq!(f.check(f.root.join("program alias").join("Data")), Err(Refusal::InstallFolder));

    for owned in &f.owned {
        assert_eq!(f.check(owned), Err(Refusal::Unusable), "{owned:?}");
        assert_eq!(f.check(owned.join("Data")), Err(Refusal::Unusable), "{owned:?}");
    }
    assert_eq!(f.check(f.entry.join("Data")), Err(Refusal::Unusable));
    // The parent of the default entry holds it even while it is absent.
    let parent = f.root.join("other parent");
    std::fs::create_dir(&parent).unwrap();
    let request = Request { default_entry: &parent.join("RisuNestData"), ..f.request(200) };
    assert_eq!(check(parent.as_os_str(), &request), Err(Refusal::Unusable));
    // The default entry reached through an alias is the same folder, not the default flow.
    junction(&f.root.join("local alias"), &f.root.join("local"));
    assert_eq!(f.check(f.root.join("local alias").join("RisuNestData")), Err(Refusal::Unusable));
    let webview_root = f.owned[0].clone();
    std::fs::create_dir(&webview_root).unwrap();
    assert_eq!(f.check(f.root.join("local alias").join("RisuNestWebViewData").join("Data")), Err(Refusal::Unusable));
}

#[test]
fn a_drive_that_is_not_there_is_reported() {
    // SAFETY: no arguments.
    let present = unsafe { GetLogicalDrives() };
    let Some(letter) = (b'D'..=b'Z').rev().find(|letter| present & (1 << (letter - b'A')) == 0) else { return };
    let f = Fixture::new();
    assert_eq!(f.check(format!("{}:\\Library", char::from(letter))), Err(Refusal::DriveMissing));
}

#[test]
fn a_folder_others_can_use_or_the_user_cannot_write_is_refused() {
    let f = Fixture::new();
    let user = security::user_sid_string();
    let private = private_sddl();
    for (name, sddl, expected) in [
        ("private", private.clone(), Ok(())),
        ("creator owner for new files", format!("{private}(A;OICIIO;FA;;;CO)(A;OICIIO;FA;;;OW)"), Ok(())),
        ("everyone reads", format!("{private}(A;OICI;FR;;;WD)"), Err(Refusal::Access)),
        ("users inherit", format!("{private}(A;OICIIO;FRFW;;;BU)"), Err(Refusal::Access)),
        ("creator owner on the folder", format!("{private}(A;;FA;;;CO)"), Err(Refusal::Access)),
        ("read only", format!("D:P(A;OICI;FR;;;{user})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)"), Err(Refusal::Access)),
        ("no DACL", "D:NO_ACCESS_CONTROL".to_owned(), Err(Refusal::Access)),
    ] {
        let folder = f.root.join(name);
        security::create_directory_as(&folder, &sddl).unwrap();
        let expected = expected.map(|()| Outcome::Custom { destination: folder.clone() });
        assert_eq!(f.check(&folder), expected, "{name}");
    }
}

#[test]
fn link_creates_a_private_folder_and_a_junction_the_product_follows() {
    let f = Fixture::new();
    let destination = f.root.join("New Library").join("Data");
    assert_eq!(f.link(&destination), Ok(Outcome::Custom { destination: destination.clone() }));
    assert_eq!(resolver(&f.entry), Ok(destination.clone()));
    let entry = Handle::open(&f.entry, ATTRIBUTES, false).unwrap();
    assert_eq!(fs::mount_point_target(entry.raw()).unwrap(), Some(destination.clone()));
    drop(entry);
    let folder = Handle::open(&destination, ATTRIBUTES | super::READ_CONTROL, false).unwrap();
    assert!(security::private(folder.raw()).unwrap() && security::protected(folder.raw()).unwrap());
    assert!(std::fs::read_dir(&destination).unwrap().next().is_none(), "the probe is gone");
    // A file the store writes inherits the private permissions.
    std::fs::write(destination.join("store.sqlite"), b"synthetic store").unwrap();
    let file = std::fs::File::open(destination.join("store.sqlite")).unwrap();
    assert!(security::private(std::os::windows::io::AsRawHandle::as_raw_handle(&file)).unwrap());
    drop(file);
    // Repeating the request after data arrived finds the same link.
    let target = Outcome::AlreadyLinked { target: destination.clone() };
    assert_eq!(f.check(&destination), Ok(target.clone()));
    assert_eq!(check(destination.as_os_str(), &f.request(1)), Ok(target.clone()), "no length rule for an existing link");
    assert_eq!(f.link(&destination), Ok(target));
    let another = f.root.join("Another");
    assert_eq!(f.link(&another), Err(LinkFailure::Refused(Refusal::Ineligible)));
    std::fs::create_dir(&another).unwrap();
    assert_eq!(f.check(&another), Err(Refusal::Ineligible));
    // The product's own resolver has to agree before a repeat counts as done.
    let elsewhere = |_: &Path| Ok(another.clone());
    assert_eq!(link(destination.as_os_str(), &f.request(200), None, &elsewhere), Err(LinkFailure::Refused(Refusal::Ineligible)));
}

#[test]
fn the_junction_is_the_one_mklink_makes() {
    let f = Fixture::new();
    let destination = f.root.join("Data");
    f.link(&destination).unwrap();
    let reference = f.root.join("reference");
    junction(&reference, &destination);
    let data = |path: &Path| fs::reparse_data(Handle::open(path, ATTRIBUTES, false).unwrap().raw()).unwrap();
    assert_eq!(data(&f.entry), data(&reference));
}

#[test]
fn a_verified_folder_in_verbatim_form_is_measured_as_its_plain_path() {
    let f = Fixture::new();
    let destination = f.root.join("Verbatim Library").join("Data");
    // Sync's resolver names the folder with the `\\?\` prefix.
    let verbatim = |entry: &Path| std::fs::canonicalize(entry).map_err(|error| error.to_string());
    let request = f.request(utf16_len(&destination));
    let anchor = f.anchor(&destination, utf16_len(&destination));
    assert_eq!(link(destination.as_os_str(), &request, anchor.as_ref(), &verbatim), Ok(Outcome::Custom { destination }));
}

#[test]
fn link_keeps_an_empty_default_directory_and_an_empty_folder_as_they_are() {
    let f = Fixture::new();
    security::create_directory_as(&f.entry, &format!("{}(A;OICI;FR;;;BU)", private_sddl())).unwrap();
    let chosen = f.root.join("chosen");
    std::fs::create_dir(&chosen).unwrap();
    let (entry_identity, entry_descriptor) = (identity(&f.entry), descriptor(&f.entry));
    let (chosen_identity, chosen_descriptor) = (identity(&chosen), descriptor(&chosen));
    assert_eq!(f.link(&chosen), Ok(Outcome::Custom { destination: chosen.clone() }));
    assert_eq!(resolver(&f.entry), Ok(chosen.clone()));
    assert_eq!((identity(&f.entry), descriptor(&f.entry)), (entry_identity, entry_descriptor));
    assert_eq!((identity(&chosen), descriptor(&chosen)), (chosen_identity, chosen_descriptor));
}

/// The entry, the folder and what the attempt created, as the test sees them.
fn layout(f: &Fixture) -> String {
    format!("{} | {}", observe(&f.entry), observe(&f.root.join("kept")))
}

#[test]
fn a_failed_attempt_restores_the_default_entry_and_removes_only_what_it_created() {
    for empty_entry in [false, true] {
        for (stage, code) in [
            (Some(Stage::Created), "data-location-create-failed"),
            (Some(Stage::Probed), "data-location-probe-failed"),
            (Some(Stage::Linked), "data-location-junction-failed"),
            (None, "data-location-verify-failed"),
        ] {
            for reuse in [false, true] {
                let f = Fixture::new();
                if empty_entry {
                    security::create_directory_as(&f.entry, &format!("{}(A;OICI;FR;;;BU)", private_sddl())).unwrap();
                }
                let kept = f.root.join("kept");
                std::fs::create_dir(&kept).unwrap();
                let destination = if reuse { kept.join("Data") } else { kept.join("new").join("Data") };
                if reuse {
                    std::fs::create_dir(&destination).unwrap();
                }
                let before = layout(&f);
                let verify = |entry: &Path| if stage.is_none() { Err("synthetic failure".into()) } else { resolver(entry) };
                let anchor = f.anchor(&destination, 200);
                let result = link_with(destination.as_os_str(), &f.request(200), anchor.as_ref(), &verify, &|at| Some(at) == stage);
                assert_eq!(result, Err(LinkFailure::RolledBack(code)), "{stage:?} {empty_entry} {reuse}");
                assert_eq!(layout(&f), before, "{stage:?} {empty_entry} {reuse}");
            }
        }
    }
}

#[test]
fn a_rollback_keeps_foreign_entries() {
    let f = Fixture::new();
    let destination = f.root.join("new").join("Data");
    let verify = |entry: &Path| {
        std::fs::write(resolver(entry)?.join("foreign.txt"), b"synthetic").unwrap();
        Err("synthetic failure".to_owned())
    };
    let result = link_with(destination.as_os_str(), &f.request(200), f.anchor(&destination, 200).as_ref(), &verify, &|_| false);
    assert_eq!(result, Err(LinkFailure::RolledBack("data-location-verify-failed")));
    assert_eq!(observe(&f.entry), "absent");
    assert_eq!(std::fs::read(destination.join("foreign.txt")).unwrap(), b"synthetic");
}

#[test]
fn an_unverified_restoration_is_unrecoverable() {
    let f = Fixture::new();
    let destination = f.root.join("Data");
    let anchor = f.anchor(&destination, 200);
    let result = link_with(destination.as_os_str(), &f.request(200), anchor.as_ref(), &|_| Err("synthetic failure".into()), &|at| at == Stage::Restoring);
    assert_eq!(result, Err(LinkFailure::Unrecoverable("data-location-verify-failed")));
    assert_eq!(resolver(&f.entry), Ok(destination));
    std::fs::remove_dir(&f.entry).unwrap();
}

#[test]
fn a_default_entry_that_changes_after_the_check_is_left_alone() {
    let f = Fixture::new();
    let destination = f.root.join("new").join("Data");
    let arrive = |at: Stage| {
        if at == Stage::Created {
            std::fs::write(&f.entry, b"synthetic arrival").unwrap();
        }
        false
    };
    let result = link_with(destination.as_os_str(), &f.request(200), f.anchor(&destination, 200).as_ref(), &resolver, &arrive);
    assert_eq!(result, Err(LinkFailure::Refused(Refusal::Ineligible)));
    assert_eq!(std::fs::read(&f.entry).unwrap(), b"synthetic arrival");
    assert!(!f.root.join("new").exists());
}

#[test]
fn a_folder_that_changed_after_the_check_is_refused_untouched() {
    let f = Fixture::new();
    let (first, second) = (f.root.join("first"), f.root.join("second"));
    std::fs::create_dir(&first).unwrap();
    std::fs::create_dir(&second).unwrap();
    let alias = f.root.join("alias");
    junction(&alias, &first);
    let typed = alias.join("Store");
    let anchor = f.anchor(&typed, 200);
    assert!(anchor.is_some());
    // The alias now leads to another directory, as a swapped drive would.
    std::fs::remove_dir(&alias).unwrap();
    junction(&alias, &second);
    assert_eq!(link(typed.as_os_str(), &f.request(200), anchor.as_ref(), &resolver), Err(LinkFailure::Refused(Refusal::Unusable)));
    assert_eq!(observe(&f.entry), "absent");
    assert!(!first.join("Store").exists() && !second.join("Store").exists());

    // Another empty folder took the place of the checked one.
    let reused = f.root.join("reused");
    std::fs::create_dir(&reused).unwrap();
    let anchor = f.anchor(&reused, 200);
    std::fs::remove_dir(&reused).unwrap();
    std::fs::create_dir(&reused).unwrap();
    assert_eq!(link(reused.as_os_str(), &f.request(200), anchor.as_ref(), &resolver), Err(LinkFailure::Refused(Refusal::Unusable)));
    assert_eq!(link(reused.as_os_str(), &f.request(200), None, &resolver), Err(LinkFailure::Refused(Refusal::Unusable)), "no anchor");
    assert_eq!(observe(&f.entry), "absent");

    // A missing folder that appeared since the check is still the same choice.
    let later = f.root.join("later").join("Data");
    let anchor = f.anchor(&later, 200);
    std::fs::create_dir(f.root.join("later")).unwrap();
    assert_eq!(link(later.as_os_str(), &f.request(200), anchor.as_ref(), &resolver), Ok(Outcome::Custom { destination: later.clone() }));
}
