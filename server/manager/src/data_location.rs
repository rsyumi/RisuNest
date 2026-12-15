//! The data folder commands the Windows installer runs: `installer check-data`
//! before it copies files and `installer link-data` after. Both read their
//! input from the environment, print one code word and exit with its code. A
//! check creates nothing but the anchor file the installer names, which the
//! link reads.

use crate::platform::paths::{self, SyncPaths};
use risunest_data_location::{
    self as location,
    installer::{self, Report},
    Request,
};
use std::ffi::OsString;
use std::io::Write;
use std::path::{Path, PathBuf};

/// The longest resolved data folder, in UTF-16 units, the installer accepts
/// for a new location.
pub const DATA_LOCATION_LIMIT: usize = 200;
const CHECK: &str = "check-data";
const LINK: &str = "link-data";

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
    let report = match (arguments, input, install.map(PathBuf::from)) {
        ([installer, command], Some(input), Some(install))
            if installer == "installer"
                && (command == CHECK || command == LINK)
                && install.is_absolute() =>
        {
            match paths.map(|paths| Roots::of(&paths)) {
                Ok(Some(roots)) => installer::run(
                    command == LINK,
                    &input,
                    &roots.request(&install),
                    anchor,
                    &crate::data_dir::verify_link,
                ),
                Ok(None) => Report::failed("removal-registry-unavailable".to_owned()),
                Err(error) => Report::failed(error),
            }
        }
        _ => Report::USAGE,
    };
    report.write(out, diagnostics)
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
