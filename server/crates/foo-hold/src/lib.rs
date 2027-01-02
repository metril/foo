//! `foo hold`: one tiny process per pane that owns the PTY and keeps the last
//! 4 MiB of its output, so programs survive a crash or upgrade of the server.
//!
//! The server picks a directory with [`default_runtime_dir`], calls [`spawn`] and talks to the holder through a [`Client`],
//! using the protocol in [`proto`]. The holder process itself is [`run`].
//!
//! Each pane has `<runtime>/panes/<pane>/hold.sock`. A holder stays until its
//! program has ended and the exit status is acknowledged, or for
//! [`HoldSpec::exit_linger`] (24 hours by default) after the end.

mod client;
mod conn;
mod endpoint;
mod holder;
mod paths;
pub mod proto;
mod ring;
mod session;
mod spawn;
mod spec;

use std::io;
use std::path::{Path, PathBuf};

pub use client::{Client, Event};
pub use holder::run;
pub use paths::{default_runtime_dir, keep_from_cleanup, user_name};
pub use proto::{Hello, Status, WinSize};
pub use ring::CAPACITY as RING_CAPACITY;
pub use spawn::{HoldHandle, SpawnError, spawn};
pub use spec::{HoldSpec, Scope};

/// Where the holder of `pane` listens.
pub fn socket_path(runtime_dir: &Path, pane: &str) -> PathBuf {
    let mut path = runtime_dir.join("panes");
    path.push(pane);
    path.push("hold.sock");
    path
}

/// Panes that have a holder socket, for a server to adopt. A socket whose
/// holder was killed refuses connections; [`spawn`] replaces it.
pub fn list(runtime_dir: &Path) -> io::Result<Vec<String>> {
    let entries = match std::fs::read_dir(runtime_dir.join("panes")) {
        Ok(entries) => entries,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e),
    };
    let mut panes = Vec::new();
    for entry in entries {
        let name = entry?.file_name().into_string().unwrap_or_default();
        if spec::valid_pane(&name) && socket_path(runtime_dir, &name).exists() {
            panes.push(name);
        }
    }
    panes.sort();
    Ok(panes)
}
