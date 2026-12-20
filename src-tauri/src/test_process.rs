use std::{
    fs::{self, File},
    process::{Child, Command, ExitStatus, Stdio},
    time::{Duration, Instant},
};

const CHILD_TEST: &str = "RISUNEST_ISOLATED_TEST";

// Returns false only inside the child selected for this exact test.
pub(crate) fn run_isolated(qualified_name: &str) -> bool {
    // module_path! includes the crate name, while libtest's filters do not.
    let name = qualified_name.split_once("::").expect("qualified test name").1;
    if std::env::var(CHILD_TEST).as_deref() == Ok(name) {
        return false;
    }
    run_child(name, Duration::from_secs(60), None).unwrap_or_else(|error| panic!("{error}"));
    true
}

const KILL_ROOT: &str = "RISUNEST_TEST_KILL_ROOT";
const KILL_AT: &str = "RISUNEST_TEST_KILL_AT";
const KILLED: i32 = 77;

thread_local! {
    static REMAINING: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

// The WAL hook runs after SQLite releases the write lock and before the caller
// gets its result. Exit without running Rust drops or closing either database.
pub(crate) fn watch_commits(db: &rusqlite::Connection) {
    if REMAINING.get() != 0 {
        db.wal_hook(Some(|_, _| {
            kill_point();
            Ok(())
        }));
    }
}

pub(crate) fn kill_point() {
    match REMAINING.get() {
        0 => {}
        1 => std::process::exit(KILLED),
        left => REMAINING.set(left - 1),
    }
}

/// Restart a fresh fixture after each possible committed prefix. The first
/// child that returns normally also checks the uninterrupted operation.
pub(crate) fn kill_after_each_commit(
    qualified_name: &str,
    prepare: impl Fn(&std::path::Path),
    operation: impl Fn(&std::path::Path),
    mut restart: impl FnMut(&std::path::Path, bool),
) {
    let name = qualified_name.split_once("::").unwrap().1;
    if std::env::var(CHILD_TEST).as_deref() == Ok(name) {
        let root = std::path::PathBuf::from(std::env::var_os(KILL_ROOT).unwrap());
        REMAINING.set(std::env::var(KILL_AT).unwrap().parse().unwrap());
        operation(&root);
        return;
    }
    for boundary in 1.. {
        let root = tempfile::tempdir().unwrap();
        prepare(root.path());
        let killed = run_child(name, Duration::from_secs(60), Some((root.path(), boundary)))
            .unwrap_or_else(|error| panic!("{name} at commit {boundary}: {error}"));
        eprintln!("{name} restarting after commit {boundary}, killed={killed}");
        restart(root.path(), killed);
        if !killed {
            assert!(boundary > 1, "no durable commits observed for {name}");
            break;
        }
    }
}

struct OwnedChild(Child);

impl Drop for OwnedChild {
    fn drop(&mut self) {
        if !matches!(self.0.try_wait(), Ok(Some(_))) {
            let _ = self.0.kill();
        }
        let _ = self.0.wait();
    }
}

fn wait(child: &mut Child, timeout: Duration) -> Result<ExitStatus, String> {
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Ok(status),
            Err(error) => return Err(format!("cannot wait for isolated test: {error}")),
            Ok(None) => {}
        }
        if Instant::now() >= deadline {
            return Err(format!("isolated test timed out after {timeout:?}"));
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn run_child(name: &str, timeout: Duration, kill: Option<(&std::path::Path, usize)>) -> Result<bool, String> {
    let logs = tempfile::tempdir().map_err(|error| error.to_string())?;
    let stdout = logs.path().join("stdout");
    let stderr = logs.path().join("stderr");
    let executable = std::env::current_exe().map_err(|error| error.to_string())?;
    let mut command = Command::new(executable);
    if let Some((root, boundary)) = kill {
        command.env(KILL_ROOT, root).env(KILL_AT, boundary.to_string());
    }
    let mut child = OwnedChild(command
        .args(["--exact", name, "--test-threads=1", "--format=pretty", "--color=never"])
        .env(CHILD_TEST, name)
        .stdin(Stdio::null())
        // Files avoid a full pipe blocking a child before the parent can reap it.
        .stdout(Stdio::from(File::create(&stdout).map_err(|error| error.to_string())?))
        .stderr(Stdio::from(File::create(&stderr).map_err(|error| error.to_string())?))
        .spawn().map_err(|error| format!("cannot start isolated test {name}: {error}"))?);
    let outcome = wait(&mut child.0, timeout);
    drop(child);
    if kill.is_some() && matches!(&outcome, Ok(status) if status.code() == Some(KILLED)) {
        return Ok(true);
    }
    let output = fs::read_to_string(stdout).map_err(|error| error.to_string())?;
    let errors = fs::read_to_string(stderr).map_err(|error| error.to_string())?;
    let diagnostic = || format!("test: {name}\nstdout:\n{output}\nstderr:\n{errors}");
    let status = outcome.map_err(|error| format!("{error}\n{}", diagnostic()))?;
    if !status.success() {
        return Err(format!("isolated test exited with {status}\n{}", diagnostic()));
    }
    if !output.lines().any(|line| line == format!("test {name} ... ok"))
        || !output.lines().any(|line| line.starts_with("test result: ok. 1 passed; 0 failed; 0 ignored;"))
    {
        return Err(format!("isolated test did not pass exactly one selected test\n{}", diagnostic()));
    }
    Ok(false)
}
