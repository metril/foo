//! `foo server`: sessions and panes, served to clients on a Unix socket.
//!
//! One thread runs everything. Each pane's output is read from its holder,
//! handed to the clients showing it and, in parallel, to its screen process.
//! Nothing wakes while nothing happens: there are only events and one-shot
//! deadlines.

#![deny(unsafe_code)]

mod arrange;
mod client;
mod front;
mod layout;
mod pane;
pub mod paths;
mod queue;
mod server;
mod shell;
mod status;
pub mod text;
mod watch;

use std::ffi::OsString;
use std::path::PathBuf;

pub use server::serve;

/// The commit of Ghostty this server was built with.
pub const GHOSTTY_COMMIT: &str = env!("FOO_GHOSTTY_COMMIT");
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// How to run a server.
pub struct Config {
    pub runtime_dir: PathBuf,
    pub state_dir: PathBuf,
    /// The settings file; only `shell_integration` is read here.
    pub config_file: PathBuf,
    /// Lines of history per pane; 0 turns it off.
    pub scrollback_lines: usize,
    /// The command that calls `foo_hold::run`, normally `foo hold`.
    pub holder: Vec<OsString>,
    /// The program whose `screen` argument calls `foo_screen::run`.
    pub screen: PathBuf,
}

impl Config {
    /// From the environment, with this binary as both helpers.
    pub fn from_env() -> std::io::Result<Self> {
        // The path survives being renamed over by an upgrade: the link is
        // resolved by whoever runs it, and still names this binary.
        let exe = std::env::current_exe()
            .ok()
            .filter(|p| p.exists())
            .unwrap_or_else(|| format!("/proc/{}/exe", std::process::id()).into());
        let scrollback_lines = std::env::var("FOO_SCROLLBACK_LINES")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(100_000);
        Ok(Self {
            runtime_dir: paths::runtime_dir()?,
            state_dir: paths::state_dir()?,
            config_file: paths::config_file().unwrap_or_default(),
            scrollback_lines,
            holder: vec![exe.into(), "hold".into()],
            screen: "/proc/self/exe".into(),
        })
    }
}
