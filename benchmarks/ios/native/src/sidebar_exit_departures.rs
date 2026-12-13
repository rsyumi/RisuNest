//! Records each time iOS moves the app to the background during the sidebar exit phase. The record is written
//! before the notification returns, so a process that ends right after it still leaves the record.

use std::io::Write;
use std::path::PathBuf;
use std::ptr::NonNull;

use block2::RcBlock;
use objc2_foundation::{NSNotification, NSNotificationCenter};

fn path() -> PathBuf {
    std::env::temp_dir().join("sidebar-exit-departures.txt")
}

/// Records `run` for every background entry of this process.
pub fn record(run: String) {
    let _ = std::fs::remove_file(path());
    objc2::rc::autoreleasepool(|_| {
        let block = RcBlock::new(move |_: NonNull<NSNotification>| {
            let written = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(path())
                .and_then(|mut file| {
                    writeln!(file, "{run}")?;
                    file.sync_all()
                });
            if let Err(error) = written {
                eprintln!("RISUNEST_SIDEBAR_EXIT_DEPARTURE_UNRECORDED {error}");
            }
        });
        let center = NSNotificationCenter::defaultCenter();
        let name = unsafe { objc2_ui_kit::UIApplicationDidEnterBackgroundNotification };
        // Without a queue the block runs on the posting thread before the notification returns.
        let observer = unsafe { center.addObserverForName_object_queue_usingBlock(Some(name), None, None, &block) };
        std::mem::forget(observer);
    });
}

/// How many background entries the process launched for `run` recorded.
pub fn count(run: &str) -> usize {
    std::fs::read_to_string(path())
        .map(|text| text.lines().filter(|line| *line == run).count())
        .unwrap_or(0)
}
