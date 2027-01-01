//! `foo web`: the page a browser loads, and the rules for who may load it.
//!
//! One thread runs everything but the check of a password. Nothing wakes while
//! nothing happens: there are only events and one-shot deadlines.

#![deny(unsafe_code)]

mod assets;
mod config;
mod control;
mod http;
mod login;
mod socket;
mod store;

use std::fmt::Display;
use std::io::Write;
use std::path::PathBuf;

use base64ct::{Base64UrlUnpadded, Encoding};
use ring::rand::{SecureRandom, SystemRandom};

pub use assets::PAGE_VERSION;
pub use config::{Access, Config, config_dir};
pub use control::{Request, SOCKET};
pub use http::{Times, serve, serve_with};
pub use login::Codes;
pub use store::{Key, MAX_PASSWORD, Store};

/// Where `foo web` keeps things, and what it runs.
#[derive(Clone, Debug)]
pub struct Dirs {
    pub config: PathBuf,
    pub state: PathBuf,
    /// The `foo` binary, to run as `server start`.
    pub program: PathBuf,
    /// The runtime directory, if it is not to be looked up at each use.
    pub runtime: Option<PathBuf>,
}

/// One line on stderr. Nobody may be reading it: that is not worth a panic.
fn log(message: impl Display) {
    let _ = writeln!(std::io::stderr(), "foo web: {message}");
}

/// Panics if the system has no randomness: nothing would be safe without it.
fn random<const N: usize>() -> [u8; N] {
    let mut bytes = [0; N];
    SystemRandom::new()
        .fill(&mut bytes)
        .expect("the system gives no random bytes");
    bytes
}

/// Base64url without padding, as all binary values are sent and kept.
fn b64(bytes: &[u8]) -> String {
    Base64UrlUnpadded::encode_string(bytes)
}
