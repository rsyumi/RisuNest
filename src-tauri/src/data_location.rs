//! The data folder commands the Windows installer runs: a check before it
//! copies files and the link after. Both read their input from the
//! environment, print one code word and exit with its code. A check creates
//! nothing but the anchor file the installer names, which the link reads.

use crate::app_paths::{self, DataRoot, DesktopProfiles};
use risunest_data_location::{self as location, installer::{self, Report}, Request};
use std::ffi::OsString;
use std::io::Write;
use std::path::{Path, PathBuf};

/// The longest resolved data folder, in UTF-16 units, the installer accepts
/// for a new location.
pub(crate) const DATA_LOCATION_LIMIT: usize = 96;
const CHECK: &str = "--check-data-folder";
const LINK: &str = "--link-data-folder";

/// Runs a data folder command when the arguments name one, before anything
/// resolves or creates a root, and returns its exit code.
pub(crate) fn run_cli(arguments: impl IntoIterator<Item = OsString>, config: &tauri::utils::config::Config) -> Option<i32> {
    let arguments: Vec<OsString> = arguments.into_iter().collect();
    if !names_command(&arguments) {
        return None;
    }
    let input = std::env::var_os(location::INPUT_VARIABLE);
    let install = std::env::var_os(location::INSTALL_DIR_VARIABLE);
    let anchor = std::env::var_os(location::ANCHOR_VARIABLE).map(PathBuf::from);
    let profiles = DesktopProfiles::new(config);
    Some(execute(&arguments, &profiles, input, install, anchor.as_deref(), &mut std::io::stdout(), &mut std::io::stderr()))
}

fn names_command(arguments: &[OsString]) -> bool {
    arguments.iter().any(|argument| argument == CHECK || argument == LINK)
}

/// Writes the code word of one command and returns its exit code. A launch
/// profile or any other argument makes it a usage error.
fn execute(
    arguments: &[OsString],
    profiles: &DesktopProfiles,
    input: Option<OsString>,
    install: Option<OsString>,
    anchor: Option<&Path>,
    out: &mut dyn Write,
    diagnostics: &mut dyn Write,
) -> i32 {
    let report = match (arguments, input, install.map(PathBuf::from)) {
        ([command], Some(input), Some(install)) if (command == CHECK || command == LINK) && install.is_absolute() => {
            match DefaultRoots::of(profiles) {
                Ok(roots) => installer::run(command == LINK, &input, &roots.request(&install), anchor, &verify),
                Err(error) => Report::failed(error),
            }
        }
        _ => Report::USAGE,
    };
    report.write(out, diagnostics)
}

/// The default profile's data entry, before any link at it is followed, and
/// every other root that profile owns.
struct DefaultRoots {
    entry: PathBuf,
    owned: Vec<PathBuf>,
}

impl DefaultRoots {
    fn of(profiles: &DesktopProfiles) -> Result<Self, String> {
        let paths = profiles.manifest(None)?;
        let bases = profiles.bases()?;
        let mut owned = vec![paths.cache, paths.cleanup_control, bases.profiles];
        owned.extend(paths.webview);
        owned.extend(bases.caches);
        owned.extend(paths.tauri_derived);
        Ok(Self { entry: paths.data_entry, owned })
    }

    fn request<'a>(&'a self, install: &'a Path) -> Request<'a> {
        Request { default_entry: &self.entry, install_dir: install, owned_roots: &self.owned, limit: DATA_LOCATION_LIMIT }
    }
}

/// The folder startup reaches through the data root link.
fn verify(entry: &Path) -> Result<PathBuf, String> {
    match app_paths::inspect_data_root(entry) {
        Ok(DataRoot::Linked(target)) => Ok(target),
        Ok(DataRoot::Refused(refusal)) => Err(refusal.to_string()),
        Ok(DataRoot::Absent | DataRoot::Directory) => Err("the data root is not a link".to_owned()),
        Err(error) => Err(error.to_string()),
    }
}

#[cfg(test)]
mod tests;
