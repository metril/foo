//! Link the static libghostty-vt, building it first unless `FOO_VT_LIB_DIR`
//! names a directory `scripts/libghostty-vt.sh` already produced.

use std::path::PathBuf;
use std::process::{Command, Stdio};

fn main() {
    let root = PathBuf::from(env("CARGO_MANIFEST_DIR")).join("../../..");
    for path in [
        "scripts/libghostty-vt.sh",
        "scripts/zig-env.sh",
        "docker/zig.Dockerfile",
        "vendor/ghostty/PIN",
        "vendor/ghostty/patches",
    ] {
        println!("cargo::rerun-if-changed={}", root.join(path).display());
    }
    for var in ["FOO_VT_LIB_DIR", "GHOSTTY_SRC", "ZIG_CACHE_DIR"] {
        println!("cargo::rerun-if-env-changed={var}");
    }

    let dir = std::env::var("FOO_VT_LIB_DIR").unwrap_or_else(|_| {
        let out = Command::new(root.join("scripts/libghostty-vt.sh"))
            .arg(env("TARGET"))
            .stderr(Stdio::inherit())
            .output()
            .expect("run scripts/libghostty-vt.sh");
        assert!(out.status.success(), "building libghostty-vt failed");
        String::from_utf8(out.stdout)
            .expect("path is UTF-8")
            .trim()
            .to_owned()
    });
    println!("cargo::rustc-link-search=native={dir}/lib");
    println!("cargo::rustc-link-lib=static=ghostty-vt");
}

fn env(name: &str) -> String {
    std::env::var(name).expect("set by cargo")
}
