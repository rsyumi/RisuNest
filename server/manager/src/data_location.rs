//! The data folder commands the Windows installer runs: `installer check-data`
//! before it copies files and `installer link-data` after. Both read their
//! input from the environment, print one code word and exit with its code. A
//! check creates nothing but the anchor file the installer names, which the
//! link reads.

use crate::platform::paths::{self, SyncPaths};
use risunest_data_location::{self as location, exit, Anchor, Outcome, Request};
use std::ffi::{OsStr, OsString};
use std::io::Write;
use std::path::{Path, PathBuf};

/// The longest resolved data folder, in UTF-16 units, the installer accepts
/// for a new location.
pub const DATA_LOCATION_LIMIT: usize = 200;
const CHECK: &str = "check-data";
const LINK: &str = "link-data";
/// A failure no stable code describes.
const FAILED: (i32, &str) = (1, "data-location-failed");
const USAGE: (i32, &str) = (exit::USAGE, exit::USAGE_CODE);

/// Runs a data folder command when the arguments name one, before the data
/// directory is resolved or any client starts, and returns its exit code.
pub fn run_cli(arguments: impl IntoIterator<Item = OsString>) -> Option<i32> {
    let arguments: Vec<OsString> = arguments.into_iter().collect();
    if !names_command(&arguments) {
        return None;
    }
    let input = std::env::var_os(location::INPUT_VARIABLE);
    let install = std::env::var_os(location::INSTALL_DIR_VARIABLE);
    let anchor = std::env::var_os(location::ANCHOR_VARIABLE).map(PathBuf::from);
    let paths = paths::current().map_err(|error| error.to_string());
    Some(execute(
        &arguments,
        paths,
        input,
        install,
        anchor.as_deref(),
        &mut std::io::stdout(),
        &mut std::io::stderr(),
    ))
}

fn names_command(arguments: &[OsString]) -> bool {
    arguments
        .windows(2)
        .any(|pair| pair[0] == "installer" && (pair[1] == CHECK || pair[1] == LINK))
}

/// Writes the code word of one command and returns its exit code. Any other
/// argument, `--data-dir` included, makes it a usage error.
fn execute(
    arguments: &[OsString],
    paths: std::result::Result<SyncPaths, String>,
    input: Option<OsString>,
    install: Option<OsString>,
    anchor: Option<&Path>,
    out: &mut dyn Write,
    diagnostics: &mut dyn Write,
) -> i32 {
    let ((code, word), detail) = match (arguments, input, install.map(PathBuf::from)) {
        ([installer, command], Some(input), Some(install))
            if installer == "installer"
                && (command == CHECK || command == LINK)
                && install.is_absolute() =>
        {
            match paths.map(|paths| Roots::of(&paths)) {
                Ok(Some(roots)) => run(command == LINK, &input, &roots.request(&install), anchor),
                Ok(None) => (FAILED, Some("removal-registry-unavailable".to_owned())),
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

fn run(
    link: bool,
    input: &OsStr,
    request: &Request<'_>,
    anchor: Option<&Path>,
) -> ((i32, &'static str), Option<String>) {
    if !link {
        let checked = location::check_anchored(input, request);
        let found = checked.as_ref().ok().and_then(|(_, found)| found.as_ref());
        let kept = anchor.map_or(Ok(()), |path| Anchor::replace_file(path, found));
        return match (checked, kept) {
            (Err(refusal), _) => ((refusal.exit_code(), refusal.code()), None),
            (Ok((outcome, _)), Ok(())) => ((outcome.exit_code(), outcome.code()), None),
            (Ok(_), Err(error)) => (
                FAILED,
                Some(format!("data-location-anchor-unwritable: {error}")),
            ),
        };
    }
    let anchor = anchor.and_then(Anchor::read_file);
    match location::link(
        input,
        request,
        anchor.as_ref(),
        &crate::data_dir::verify_link,
    ) {
        Ok(Outcome::Custom { .. }) => ((exit::CUSTOM, exit::LINKED_CODE), None),
        Ok(outcome) => ((outcome.exit_code(), outcome.code()), None),
        Err(
            failure @ (location::LinkFailure::RolledBack(cause)
            | location::LinkFailure::Unrecoverable(cause)),
        ) => (
            (failure.exit_code(), failure.code()),
            Some(cause.to_owned()),
        ),
        Err(failure) => ((failure.exit_code(), failure.code()), None),
    }
}

/// The default data entry, before any link at it is followed, and every
/// other root Sync owns.
struct Roots {
    entry: PathBuf,
    owned: Vec<PathBuf>,
}

impl Roots {
    fn of(paths: &SyncPaths) -> Option<Self> {
        let mut owned = vec![crate::removal::registry_location(&paths.data)?];
        owned.extend(paths.webview.clone());
        owned.extend(paths.default_install.clone());
        owned.extend(paths.tauri_derived.iter().cloned());
        Some(Self {
            entry: paths.data.clone(),
            owned,
        })
    }

    fn request<'a>(&'a self, install: &'a Path) -> Request<'a> {
        Request {
            default_entry: &self.entry,
            install_dir: install,
            owned_roots: &self.owned,
            limit: DATA_LOCATION_LIMIT,
        }
    }
}

#[cfg(test)]
mod tests;
