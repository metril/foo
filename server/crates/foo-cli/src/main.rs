//! The `foo` command.

mod agent;
mod commands;
mod conn;
mod daemon;
mod install;
mod web;

use std::process::ExitCode;

fn main() -> ExitCode {
    // The helpers come first: they must start before anything opens a file or
    // starts a thread.
    let first = std::env::args_os().nth(1);
    match first.as_deref().and_then(|a| a.to_str()) {
        Some("hold") => foo_hold::run(),
        Some("screen") => foo_screen::run(),
        _ => commands::run(std::env::args_os().skip(1).collect()),
    }
}
