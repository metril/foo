//! A home, runtime and state directory of each test's own.

use std::fs;
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::path::PathBuf;
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{Duration, Instant};

use serde_json::Value;

pub const BIN: &str = env!("CARGO_BIN_EXE_foo");

/// A home, runtime and state directory of its own, with stubs for the service
/// manager. Dropping it kills every process that carries the path.
pub struct Fixture {
    pub dir: PathBuf,
}

pub fn wait_for<T>(what: &str, mut f: impl FnMut() -> Option<T>) -> T {
    let end = Instant::now() + Duration::from_secs(30);
    loop {
        if let Some(v) = f() {
            return v;
        }
        assert!(Instant::now() < end, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(2));
    }
}

impl Fixture {
    pub fn new() -> Self {
        static N: AtomicU32 = AtomicU32::new(0);
        let n = N.fetch_add(1, Ordering::Relaxed);
        let nanos = std::time::UNIX_EPOCH.elapsed().unwrap().subsec_nanos();
        let dir = PathBuf::from(format!("/tmp/fc-{}-{n}-{nanos:x}", std::process::id()));
        fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
        fs::create_dir_all(dir.join("home")).unwrap();
        fs::create_dir_all(dir.join("stubs")).unwrap();
        for name in ["systemctl", "loginctl", "journalctl"] {
            let stub = dir.join("stubs").join(name);
            fs::write(
                &stub,
                format!("#!/bin/sh\necho {name} \"$@\" >> {}/calls\n", dir.display()),
            )
            .unwrap();
            fs::set_permissions(&stub, fs::Permissions::from_mode(0o755)).unwrap();
        }
        Fixture { dir }
    }

    pub fn env(&self, command: &mut Command) {
        command
            .env_clear()
            .env(
                "PATH",
                format!("{}:/usr/bin:/bin", self.dir.join("stubs").display()),
            )
            .env("SHELL", "/bin/sh")
            .env("HOME", self.dir.join("home"))
            .env("FOO_RUNTIME_DIR", self.dir.join("r"))
            .env("FOO_STATE_DIR", self.dir.join("s"))
            .env("FOO_CONFIG_DIR", self.dir.join("c"))
            .current_dir(&self.dir);
    }

    pub fn command(&self, args: &[&str]) -> Command {
        let mut command = Command::new(BIN);
        self.env(&mut command);
        command.args(args).stdin(Stdio::null());
        command
    }

    pub fn foo(&self, args: &[&str]) -> Output {
        self.command(args).output().unwrap()
    }

    /// Run with `--json`, expecting success.
    pub fn json(&self, args: &[&str]) -> Value {
        let mut all = vec!["--json"];
        all.extend_from_slice(args);
        // `--json` goes first: after `--` it belongs to the program.
        let out = self.foo(&all);
        assert!(out.status.success(), "{args:?}: {out:?}");
        serde_json::from_slice(&out.stdout).unwrap()
    }

    pub fn calls(&self) -> String {
        fs::read_to_string(self.dir.join("calls")).unwrap_or_default()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let needle = self.dir.as_os_str().as_encoded_bytes().to_vec();
        let has =
            |p: String| fs::read(p).is_ok_and(|d| d.windows(needle.len()).any(|w| w == needle));
        let end = Instant::now() + Duration::from_secs(20);
        loop {
            let pids: Vec<i32> = fs::read_dir("/proc")
                .unwrap()
                .filter_map(|e| e.ok()?.file_name().to_str()?.parse::<i32>().ok())
                .filter(|&pid| pid != std::process::id() as i32)
                .filter(|pid| {
                    has(format!("/proc/{pid}/environ")) || has(format!("/proc/{pid}/cmdline"))
                })
                .collect();
            if pids.is_empty() || Instant::now() > end {
                break;
            }
            for pid in pids {
                unsafe { libc::kill(pid, libc::SIGKILL) };
            }
            std::thread::yield_now();
        }
        let _ = fs::remove_dir_all(&self.dir);
    }
}

pub fn text(data: &[u8]) -> String {
    String::from_utf8_lossy(data).into_owned()
}
