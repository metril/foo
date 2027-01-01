//! `foo web`: the page a browser loads, and the rules for who may load it.
//!
//! One thread runs everything. Nothing wakes while nothing happens: there are
//! only events and one-shot deadlines.

#![deny(unsafe_code)]

mod assets;
mod config;
mod http;

use std::path::PathBuf;

pub use assets::PAGE_VERSION;
pub use config::{Access, Config, config_dir};
pub use http::serve;

/// Where `foo web` keeps things, and what it runs.
#[derive(Clone, Debug)]
pub struct Dirs {
    pub config: PathBuf,
    pub state: PathBuf,
    /// The `foo` binary, to run as `server start`.
    pub program: PathBuf,
}
