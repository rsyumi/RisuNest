//! The data folder commands the Windows installer runs: a check before it
//! copies files and the link after. Both read their input from the
//! environment, print one code word and exit with its code. A check creates
//! nothing but the anchor file the installer names, which the link reads.

use crate::app_paths::{self, DataRoot, DesktopProfiles};
use risunest_data_location::{self as location, exit, Anchor, Outcome, Request};
use std::ffi::OsString;
use std::io::Write;
use std::path::{Path, PathBuf};

/// The longest resolved data folder, in UTF-16 units, the installer accepts
/// for a new location.
pub(crate) const DATA_LOCATION_LIMIT: usize = 96;
const CHECK: &str = "--check-data-folder";
const LINK: &str = "--link-data-folder";
/// A failure no stable code describes.
const FAILED: (i32, &str) = (1, "data-location-failed");
const USAGE: (i32, &str) = (exit::USAGE, exit::USAGE_CODE);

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
    let ((code, word), detail) = match (arguments, input, install.map(PathBuf::from)) {
        ([command], Some(input), Some(install)) if (command == CHECK || command == LINK) && install.is_absolute() => {
            match DefaultRoots::of(profiles) {
                Ok(roots) => run(command == LINK, &input, &roots.request(&install), anchor),
                Err(error) => (FAILED, Some(error)),
            }
        }
        _ => (USAGE, None),
    };
    if let Some(detail) = detail {
        let _ = writeln!(diagnostics, "{detail}");
    }
    // Printing must not panic: the exit code is what the installer reads.
    let _ = writeln!(out, "{word}").and_then(|()| out.flush());
    code
}

fn run(link: bool, input: &std::ffi::OsStr, request: &Request<'_>, anchor: Option<&Path>) -> ((i32, &'static str), Option<String>) {
    if !link {
        let checked = location::check_anchored(input, request);
        let kept = anchor.map_or(Ok(()), |path| Anchor::replace_file(path, checked.as_ref().ok().and_then(|(_, found)| found.as_ref())));
        return match (checked, kept) {
            (Err(refusal), _) => ((refusal.exit_code(), refusal.code()), None),
            (Ok((outcome, _)), Ok(())) => ((outcome.exit_code(), outcome.code()), None),
            (Ok(_), Err(error)) => (FAILED, Some(format!("data-location-anchor-unwritable: {error}"))),
        };
    }
    let anchor = anchor.and_then(Anchor::read_file);
    match location::link(input, request, anchor.as_ref(), &verify) {
        Ok(Outcome::Custom { .. }) => ((exit::CUSTOM, exit::LINKED_CODE), None),
        Ok(outcome) => ((outcome.exit_code(), outcome.code()), None),
        Err(failure @ (location::LinkFailure::RolledBack(cause) | location::LinkFailure::Unrecoverable(cause))) => {
            ((failure.exit_code(), failure.code()), Some(cause.to_owned()))
        }
        Err(failure) => ((failure.exit_code(), failure.code()), None),
    }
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
