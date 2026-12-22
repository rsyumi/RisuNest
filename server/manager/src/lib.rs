pub mod backup;
pub mod cli;
pub mod client;
pub mod data_dir;
#[cfg(windows)]
pub mod data_location;
pub mod lifecycle;
pub mod platform;
pub mod terminal;
pub mod tui;
pub mod update;

pub type Result<T> = std::result::Result<T, String>;
pub mod removal;
