use super::*;
use crate::app_paths::tests::link_directory;
use risunest_data_location::utf16_len;

/// Synthetic roots of the default profile below a temporary directory.
struct Fixture {
    _directory: tempfile::TempDir,
    /// The installer's private folder, apart from the product roots.
    _plugins: tempfile::TempDir,
    anchor: PathBuf,
    base: PathBuf,
    profiles: DesktopProfiles,
    entry: PathBuf,
    install: PathBuf,
}

impl Fixture {
    fn new(agent: bool) -> Self {
        let directory = tempfile::tempdir().unwrap();
        // The resolved spelling, since a short name in the temporary path would
        // not survive the check.
        let canonical = std::fs::canonicalize(directory.path()).unwrap();
        let base = PathBuf::from(canonical.to_str().unwrap().strip_prefix(r"\\?\").unwrap());
        std::fs::create_dir(base.join("local")).unwrap();
        let profiles = DesktopProfiles::synthetic(&base, agent);
        let entry = profiles.manifest(None).unwrap().data_entry;
        let plugins = tempfile::tempdir().unwrap();
        let anchor = plugins.path().join("data-location.anchor");
        Self { install: base.join("local").join("RisuNest"), _directory: directory, _plugins: plugins, anchor, base, profiles, entry }
    }

    fn run(&self, command: &str, input: impl Into<OsString>) -> (i32, String) {
        capture(&[command.into()], &self.profiles, Some(input.into()), Some(self.install.clone().into()), Some(&self.anchor))
    }
}

fn capture(
    arguments: &[OsString],
    profiles: &DesktopProfiles,
    input: Option<OsString>,
    install: Option<OsString>,
    anchor: Option<&Path>,
) -> (i32, String) {
    let mut out = Vec::new();
    let code = execute(arguments, profiles, input, install, anchor, &mut out, &mut std::io::sink());
    (code, String::from_utf8(out).unwrap())
}

fn printed(code: i32, word: &str) -> (i32, String) {
    (code, format!("{word}\n"))
}

/// Every path below `directory`, without following links.
fn listing(directory: &Path) -> Vec<PathBuf> {
    let mut found = Vec::new();
    for entry in std::fs::read_dir(directory).unwrap() {
        let path = entry.unwrap().path();
        if std::fs::symlink_metadata(&path).unwrap().is_dir() {
            found.extend(listing(&path));
        }
        found.push(path);
    }
    found.sort();
    found
}

#[test]
fn only_the_bare_command_with_both_variables_runs() {
    let f = Fixture::new(false);
    let input = || Some(OsString::from(f.base.join("Data")));
    let install = || Some(OsString::from(&f.install));
    let usage = printed(location::exit::USAGE, "data-location-usage");
    for arguments in [[CHECK, "--profile=work"], ["--profile=work", LINK], [CHECK, LINK], [LINK, "extra"]] {
        let arguments = arguments.map(OsString::from);
        assert!(names_command(&arguments));
        assert_eq!(capture(&arguments, &f.profiles, input(), install(), None), usage, "{arguments:?}");
    }
    assert_eq!(capture(&[CHECK.into()], &f.profiles, None, install(), None), usage);
    assert_eq!(capture(&[LINK.into()], &f.profiles, input(), None, None), usage);
    assert_eq!(capture(&[CHECK.into()], &f.profiles, input(), Some("relative".into()), None), usage);
    // A variable that is set but empty is an invalid folder, not a usage error.
    assert_eq!(f.run(CHECK, ""), printed(20, "data-location-invalid-path"));
    assert!(!names_command(&["--profile=work".into(), "synthetic.risum".into()]));
    assert_eq!(listing(&f.base), vec![f.base.join("local")]);
}

#[test]
fn a_check_names_the_outcome_and_creates_nothing() {
    for agent in [false, true] {
        let f = Fixture::new(agent);
        assert_eq!(f.entry.file_name().unwrap(), if agent { "RisuNestData-agent" } else { "RisuNestData" });
        assert_eq!(f.run(CHECK, f.base.join("Library").join("Data")), printed(0, "data-location-custom"));
        assert_eq!(f.run(CHECK, &f.entry), printed(10, "data-location-default"));
        let paths = f.profiles.manifest(None).unwrap();
        assert_eq!(paths.tauri_derived.is_empty(), agent);
        let owned = [paths.webview.unwrap(), paths.cache, paths.cleanup_control, f.profiles.bases().unwrap().profiles];
        for root in owned.into_iter().chain(paths.tauri_derived) {
            assert_eq!(f.run(CHECK, root.join("Data")), printed(25, "data-location-unusable"), "{root:?}");
        }
        assert_eq!(f.run(CHECK, f.install.join("Data")), printed(26, "data-location-install-folder"));
        assert_eq!(listing(&f.base), vec![f.base.join("local")]);
    }
}

#[test]
fn the_link_is_the_one_startup_follows() {
    let f = Fixture::new(false);
    let destination = f.base.join("Library").join("Data");
    assert_eq!(f.run(CHECK, &destination), printed(0, "data-location-custom"));
    assert_eq!(f.run(LINK, &destination), printed(0, "data-location-linked"));
    assert_eq!(app_paths::inspect_data_root(&f.entry).unwrap(), DataRoot::Linked(destination.clone()));
    let settled = f.profiles.manifest(None).unwrap().resolved().unwrap();
    assert_eq!((settled.data, settled.data_entry), (destination.clone(), f.entry.clone()));
    assert_eq!(f.run(CHECK, &destination), printed(11, "data-location-already-linked"));
    assert_eq!(f.run(LINK, &destination), printed(11, "data-location-already-linked"));
    assert_eq!(f.run(LINK, f.base.join("Other")), printed(29, "data-location-ineligible"));
}

/// A name of exactly `units` UTF-16 units: `fill` repeated, then ASCII.
fn name(units: usize, fill: &str) -> String {
    let mut name = String::new();
    for character in fill.chars().cycle() {
        if name.encode_utf16().count() + character.len_utf16() >= units {
            break;
        }
        name.push(character);
    }
    while name.encode_utf16().count() < units {
        name.push('d');
    }
    name
}

/// A folder of exactly `length` UTF-16 units below `parent`, whatever the
/// length of the temporary path.
fn folder(parent: &Path, length: usize, fill: &str) -> PathBuf {
    let used = utf16_len(parent) + 1;
    assert!(used < length, "the temporary directory {parent:?} is too long for a {length}-unit fixture");
    let path = parent.join(name(length - used, fill));
    assert_eq!(utf16_len(&path), length);
    path
}

#[test]
fn a_new_location_may_have_at_most_96_resolved_units() {
    for length in [95, 96, 97] {
        let expected = if length <= 96 { printed(0, "data-location-custom") } else { printed(24, "data-location-too-long") };
        let f = Fixture::new(false);
        let mixed = folder(&f.base, length, "데이터 😀 ");
        assert!(mixed.to_str().unwrap().contains("데이터 😀"));
        let mut trailing = folder(&f.base, length, "d").into_os_string();
        trailing.push("\\\\");
        // An alias shorter than the folder it leads to.
        let long_target = folder(&f.base, length - "\\Data".len(), "t");
        std::fs::create_dir(&long_target).unwrap();
        link_directory(&long_target, &f.base.join("s"));
        let through_short = f.base.join("s").join("Data");
        assert_eq!(utf16_len(&long_target.join("Data")), length);
        // An alias longer than the folder it leads to.
        let short_target = f.base.join("t");
        std::fs::create_dir(&short_target).unwrap();
        let long_alias = f.base.join("an-alias-much-longer-than-the-folder-it-leads-to");
        link_directory(&short_target, &long_alias);
        let resolved = folder(&short_target, length, "l");
        let through_long = long_alias.join(resolved.file_name().unwrap());
        assert!(utf16_len(&through_long) > 97);
        for input in [mixed.into_os_string(), trailing, through_short.into_os_string(), through_long.into_os_string()] {
            assert_eq!(f.run(CHECK, &input), expected, "{input:?}");
        }
    }
    let f = Fixture::new(false);
    let destination = folder(&f.base, 96, "데이터 😀 ");
    assert_eq!(f.run(CHECK, &destination), printed(0, "data-location-custom"));
    assert_eq!(f.run(LINK, &destination), printed(0, "data-location-linked"));
    assert_eq!(app_paths::inspect_data_root(&f.entry).unwrap(), DataRoot::Linked(destination.clone()));
    assert_eq!(f.profiles.manifest(None).unwrap().resolved().unwrap().data, destination);
}

#[test]
fn a_link_takes_only_the_folder_its_check_anchored() {
    let f = Fixture::new(false);
    let destination = f.base.join("Library").join("Data");
    let link = |anchor| capture(&[LINK.into()], &f.profiles, Some(destination.clone().into()), Some(f.install.clone().into()), anchor);
    assert_eq!(f.run(CHECK, &destination), printed(0, "data-location-custom"));
    assert!(f.anchor.is_file());
    assert_eq!(link(None), printed(25, "data-location-unusable"), "no anchor");
    // A refused check leaves no anchor behind for a later link.
    assert_eq!(f.run(CHECK, f.install.join("Data")), printed(26, "data-location-install-folder"));
    assert!(!f.anchor.exists());
    assert_eq!(f.run(LINK, &destination), printed(25, "data-location-unusable"));
    // The library folder that appears since the check is the same choice.
    assert_eq!(f.run(CHECK, &destination), printed(0, "data-location-custom"));
    std::fs::create_dir(f.base.join("Library")).unwrap();
    assert_eq!(f.run(LINK, &destination), printed(0, "data-location-linked"));
    assert_eq!(app_paths::inspect_data_root(&f.entry).unwrap(), DataRoot::Linked(destination));
}
