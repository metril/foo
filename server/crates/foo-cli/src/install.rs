//! `foo server install` and `uninstall`: everything under the home directory,
//! nothing needing root.

use std::fs;
use std::io;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;

use foo_server::paths;
use serde_json::{Value, json};

use crate::daemon;

/// Compiled by `build.rs` from `terminfo/xterm-ghostty.terminfo`.
const TERMINFO: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/x/xterm-ghostty"));
const TERMINFO_NAMES: [&str; 2] = ["x/xterm-ghostty", "g/ghostty"];
const UNIT: &str = "foo.service";

pub struct Report {
    pub text: String,
    pub json: Value,
}

struct Places {
    binary: PathBuf,
    terminfo: PathBuf,
    unit: PathBuf,
    /// Present if install turned linger on.
    linger_marker: PathBuf,
}

fn places() -> io::Result<Places> {
    let var = |name| {
        std::env::var_os(name)
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    };
    let home = var("HOME").ok_or_else(|| io::Error::other("HOME is not set"))?;
    let config = var("XDG_CONFIG_HOME").unwrap_or_else(|| home.join(".config"));
    Ok(Places {
        binary: home.join(".local/bin/foo"),
        terminfo: home.join(".terminfo"),
        unit: config.join("systemd/user").join(UNIT),
        linger_marker: paths::state_dir()?.join("linger-enabled"),
    })
}

/// Replace `path` atomically, so a running copy is never written into.
fn put(path: &Path, data: &[u8], mode: u32) -> io::Result<()> {
    let dir = path.parent().ok_or_else(|| io::Error::other("no parent"))?;
    fs::create_dir_all(dir)?;
    let new = path.with_extension(format!("new-{}", std::process::id()));
    let written = fs::write(&new, data)
        .and_then(|()| fs::set_permissions(&new, fs::Permissions::from_mode(mode)))
        .and_then(|()| fs::rename(&new, path));
    if written.is_err() {
        let _ = fs::remove_file(&new);
    }
    written.map_err(|e| io::Error::other(format!("{}: {e}", path.display())))
}

/// Run a command, saying what went wrong.
fn run(command: &[&str]) -> Result<(), String> {
    let text = command.join(" ");
    match Command::new(command[0]).args(&command[1..]).output() {
        Ok(out) if out.status.success() => Ok(()),
        Ok(out) => Err(format!(
            "`{text}` failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        )),
        Err(e) => Err(format!("`{text}` failed: {e}")),
    }
}

fn unit(binary: &Path) -> String {
    let path = binary
        .to_string_lossy()
        .replace('%', "%%")
        .replace('"', "\\\"");
    // KillMode=process: a restart must end the server alone, never the
    // programs in its panes.
    format!(
        "[Unit]\nDescription=Foo terminal server\n\n\
         [Service]\nExecStart=\"{path}\" server run\nRestart=on-failure\nKillMode=process\n\n\
         [Install]\nWantedBy=default.target\n"
    )
}

pub fn install(service: bool) -> io::Result<Report> {
    let p = places()?;
    let mut done = Vec::new();
    let mut warnings = Vec::new();
    put(&p.binary, &fs::read("/proc/self/exe")?, 0o755)?;
    done.push(p.binary.clone());
    for name in TERMINFO_NAMES {
        let path = p.terminfo.join(name);
        // Somebody else's entry is as good, and is not ours to replace.
        if !path.exists() {
            put(&path, TERMINFO, 0o644)?;
            done.push(path);
        }
    }
    if service {
        let running = crate::conn::socket(&paths::socket(&paths::runtime_dir()?)).is_ok();
        put(&p.unit, unit(&p.binary).as_bytes(), 0o644)?;
        done.push(p.unit.clone());
        let mut try_run = |command: &[&str]| match run(command) {
            Ok(()) => true,
            Err(e) => {
                warnings.push(e);
                false
            }
        };
        try_run(&["systemctl", "--user", "daemon-reload"]);
        try_run(&["systemctl", "--user", "enable", UNIT]);
        if !daemon::has_linger() && try_run(&["loginctl", "enable-linger"]) {
            fs::create_dir_all(p.linger_marker.parent().expect("parent"))?;
            fs::write(&p.linger_marker, "")?;
        }
        if running {
            warnings.push(
                "a server is already running; the service takes over after `foo server stop`"
                    .into(),
            );
        } else {
            try_run(&["systemctl", "--user", "start", UNIT]);
        }
    }
    let paths: Vec<String> = done.iter().map(|d| d.display().to_string()).collect();
    let mut text = format!("installed:\n  {}", paths.join("\n  "));
    for w in &warnings {
        text += &format!("\nwarning: {w}");
    }
    Ok(Report {
        text,
        json: json!({"installed": paths, "service": service, "warnings": warnings}),
    })
}

pub fn uninstall() -> io::Result<Report> {
    let p = places()?;
    let mut removed = Vec::new();
    let mut warnings = Vec::new();
    let mut remove = |path: &Path| -> io::Result<()> {
        match fs::remove_file(path) {
            Ok(()) => removed.push(path.display().to_string()),
            Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
            Err(_) => {}
        }
        Ok(())
    };
    if p.unit.exists() {
        warnings.extend(run(&["systemctl", "--user", "disable", "--now", UNIT]).err());
        remove(&p.unit)?;
        warnings.extend(run(&["systemctl", "--user", "daemon-reload"]).err());
    }
    if p.linger_marker.exists() {
        let runtime = paths::runtime_dir()?;
        if foo_hold::list(&runtime).is_ok_and(|panes| !panes.is_empty()) {
            // Turning it off could end them at the next logout.
            warnings.push("linger is left on while panes are running".into());
        } else {
            warnings.extend(run(&["loginctl", "disable-linger"]).err());
            remove(&p.linger_marker)?;
        }
    }
    for name in TERMINFO_NAMES {
        let path = p.terminfo.join(name);
        if fs::read(&path).is_ok_and(|data| data == TERMINFO) {
            remove(&path)?;
        }
    }
    remove(&p.binary)?;
    let mut text = if removed.is_empty() {
        "nothing to remove".to_owned()
    } else {
        format!("removed:\n  {}", removed.join("\n  "))
    };
    if crate::conn::socket(&paths::socket(&paths::runtime_dir()?)).is_ok() {
        warnings.push("a server is still running; programs keep running".into());
    }
    for w in &warnings {
        text += &format!("\nwarning: {w}");
    }
    Ok(Report {
        text,
        json: json!({"removed": removed, "warnings": warnings}),
    })
}
