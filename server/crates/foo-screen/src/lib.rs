//! One process per pane runs libghostty-vt, so that no program's output can
//! crash, stall or exhaust the server.
//!
//! The server calls [`run`] in the child (`foo screen`) and [`spawn`] to get a
//! [`Screen`]. It passes every chunk of output to [`Screen::write`], which
//! never waits, and reads replies, events and requests from the returned
//! channel. See [`Output`] for what it must do with them.

#![deny(unsafe_code)]

mod checkpoint;
mod child;
mod supervisor;
#[allow(unsafe_code)]
mod sys;
mod wire;

pub use checkpoint::State;
pub use child::{Hook, run, run_with};
/// The types of [`Output::Event`].
pub use foo_vt as vt;
pub use supervisor::{Closed, Notice, Output, Screen, Size, Snapshot, Spec, spawn};
