//! Compile the terminfo entry that `foo server install` writes.

use std::process::Command;

fn main() {
    const SOURCE: &str = "terminfo/xterm-ghostty.terminfo";
    println!("cargo::rerun-if-changed={SOURCE}");
    let out = std::env::var("OUT_DIR").expect("OUT_DIR");
    let status = Command::new("tic")
        .args(["-x", "-o", &out, SOURCE])
        .status()
        .expect("tic, from ncurses, is needed to build foo");
    assert!(status.success(), "tic failed on {SOURCE}");
}
