use super::*;
use crate::data_dir::tests::{padded_directory, units};
use crate::platform::paths::{layout, Hives, Platform};

/// Synthetic Sync roots below a temporary directory.
struct Fixture {
    _directory: tempfile::TempDir,
    /// The installer's private folder, apart from the product roots.
    _plugins: tempfile::TempDir,
    anchor: PathBuf,
    base: PathBuf,
    paths: SyncPaths,
    install: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let directory = tempfile::tempdir().unwrap();
        // The resolved spelling, since a short name in the temporary path
        // would not survive the check.
        let canonical = std::fs::canonicalize(directory.path()).unwrap();
        let base = PathBuf::from(canonical.to_str().unwrap().strip_prefix(r"\\?\").unwrap());
        let local = base.join("local");
        std::fs::create_dir(&local).unwrap();
        let hives = Hives {
            roaming: Some(base.join("roaming")),
            local: Some(local.clone()),
            ..Hives::default()
        };
        let plugins = tempfile::tempdir().unwrap();
        Self {
            paths: layout(Platform::Windows, &hives).unwrap(),
            install: base.join("Programs").join("RisuNest Sync"),
            _directory: directory,
            anchor: plugins.path().join("data-location.anchor"),
            _plugins: plugins,
            base,
        }
    }

    fn run(&self, command: &str, input: impl Into<OsString>) -> (i32, String) {
        capture(
            &["installer".into(), command.into()],
            Ok(self.paths.clone()),
            Some(input.into()),
            Some(self.install.clone().into()),
            Some(&self.anchor),
        )
    }
}

fn capture(
    arguments: &[OsString],
    paths: std::result::Result<SyncPaths, String>,
    input: Option<OsString>,
    install: Option<OsString>,
    anchor: Option<&Path>,
) -> (i32, String) {
    let mut out = Vec::new();
    let code = execute(
        arguments,
        paths,
        input,
        install,
        anchor,
        &mut out,
        &mut std::io::sink(),
    );
    (code, String::from_utf8(out).unwrap())
}

fn printed(code: i32, word: &str) -> (i32, String) {
    (code, format!("{word}\n"))
}

#[test]
fn only_the_bare_command_with_both_variables_runs() {
    let f = Fixture::new();
    let arguments = |words: &[&str]| words.iter().map(OsString::from).collect::<Vec<_>>();
    assert!(names_command(&arguments(&["installer", "check-data"])));
    assert!(names_command(&arguments(&[
        "--data-dir",
        "D:\\x",
        "installer",
        "link-data"
    ])));
    assert!(!names_command(&arguments(&["installer", "register"])));
    assert!(!names_command(&arguments(&["link-data", "installer"])));

    let input = || Some(OsString::from(f.base.join("Data")));
    let install = || Some(OsString::from(&f.install));
    let usage = printed(2, "data-location-usage");
    let data_dir = arguments(&["--data-dir", "D:\\x", "installer", "link-data"]);
    let link = arguments(&["installer", "link-data"]);
    let run = |arguments: &[OsString], input, install| {
        capture(arguments, Ok(f.paths.clone()), input, install, None)
    };
    assert_eq!(run(&data_dir, input(), install()), usage);
    assert_eq!(
        run(
            &arguments(&["installer", "link-data", "D:\\x"]),
            input(),
            install()
        ),
        usage
    );
    assert_eq!(run(&link, None, install()), usage);
    assert_eq!(run(&link, input(), None), usage);
    assert_eq!(run(&link, input(), Some("Programs".into())), usage);
    assert_eq!(
        capture(
            &link,
            Err("user-data-directory-unavailable".into()),
            input(),
            install(),
            None
        ),
        printed(1, "data-location-failed")
    );
    assert_eq!(
        f.run("link-data", ""),
        printed(20, "data-location-invalid-path")
    );
    assert!(std::fs::symlink_metadata(&f.paths.data).is_err());
    assert!(!f.base.join("Data").exists());
}

#[test]
fn the_check_takes_a_folder_of_up_to_200_units_and_creates_nothing() {
    let f = Fixture::new();
    let longest = padded_directory(&f.base, DATA_LOCATION_LIMIT - 5).join("Data");
    assert_eq!(units(&longest), 200);
    assert_eq!(
        f.run("check-data", &longest),
        printed(0, "data-location-custom")
    );
    assert!(!longest.exists());
    let over = padded_directory(&f.base, DATA_LOCATION_LIMIT - 4).join("Data");
    assert_eq!(
        f.run("check-data", &over),
        printed(24, "data-location-too-long")
    );
    assert_eq!(
        f.run("check-data", &f.paths.data),
        printed(10, "data-location-default")
    );
    assert!(std::fs::symlink_metadata(&f.paths.data).is_err());
}

#[test]
fn the_folder_stays_out_of_every_root_sync_owns() {
    let f = Fixture::new();
    let registry = crate::removal::registry_location(&f.paths.data).unwrap();
    let mut owned = vec![registry];
    owned.extend(f.paths.webview.clone());
    owned.extend(f.paths.default_install.clone());
    owned.extend(f.paths.tauri_derived.iter().cloned());
    assert_eq!(owned.len(), 5, "{owned:?}");
    for root in owned {
        assert_eq!(
            f.run("check-data", root.join("Data")),
            printed(25, "data-location-unusable"),
            "{root:?}"
        );
    }
    assert_eq!(
        f.run("check-data", f.install.join("Data")),
        printed(26, "data-location-install-folder")
    );
}

#[test]
fn a_link_at_200_units_is_where_the_manager_stores_its_data() {
    let f = Fixture::new();
    let folder = padded_directory(&f.base, DATA_LOCATION_LIMIT - 5).join("Data");
    assert_eq!(
        f.run("check-data", &folder),
        printed(0, "data-location-custom")
    );
    assert_eq!(
        f.run("link-data", &folder),
        printed(0, "data-location-linked")
    );
    let data = crate::data_dir::resolve(&f.paths.data).unwrap();
    assert!(data.is_linked());
    let local = f.paths.data.parent().unwrap().canonicalize().unwrap();
    assert_eq!(data.entry(), local.join(f.paths.data.file_name().unwrap()));
    assert_eq!(data.storage(), folder.canonicalize().unwrap());
    // Repeating the request finds the same link and creates nothing new.
    assert_eq!(
        f.run("check-data", &folder),
        printed(11, "data-location-already-linked")
    );
    assert_eq!(
        f.run("link-data", &folder),
        printed(11, "data-location-already-linked")
    );
    assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 0);
}

#[test]
fn a_link_takes_only_the_folder_its_check_anchored() {
    let f = Fixture::new();
    let (first, second) = (f.base.join("first"), f.base.join("second"));
    std::fs::create_dir(&first).unwrap();
    std::fs::create_dir(&second).unwrap();
    let alias = f.base.join("alias");
    crate::data_dir::tests::link(&first, &alias);
    let typed = alias.join("Store");
    assert_eq!(
        f.run("check-data", &typed),
        printed(0, "data-location-custom")
    );
    // The alias leads elsewhere by the time the files are copied.
    std::fs::remove_dir(&alias).unwrap();
    crate::data_dir::tests::link(&second, &alias);
    assert_eq!(
        f.run("link-data", &typed),
        printed(25, "data-location-unusable")
    );
    assert!(std::fs::symlink_metadata(&f.paths.data).is_err());
    assert!(!first.join("Store").exists() && !second.join("Store").exists());
    // A refused check leaves no anchor behind for a later link.
    assert_eq!(
        f.run("check-data", f.install.join("Data")),
        printed(26, "data-location-install-folder")
    );
    assert!(!f.anchor.exists());
    assert_eq!(
        f.run("check-data", &typed),
        printed(0, "data-location-custom")
    );
    assert_eq!(
        f.run("link-data", &typed),
        printed(0, "data-location-linked")
    );
    assert_eq!(
        crate::data_dir::resolve(&f.paths.data).unwrap().storage(),
        second.join("Store").canonicalize().unwrap()
    );
}
