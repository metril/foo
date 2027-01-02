//! `foo server install`, `foo web install` and `uninstall`: everything under
//! the home directory, nothing needing root.

use std::fs;
use std::io;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use foo_server::paths;
use serde_json::{Value, json};

use crate::{daemon, web};

/// Compiled by `build.rs` from `terminfo/xterm-ghostty.terminfo`.
const TERMINFO: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/x/xterm-ghostty"));
const TERMINFO_NAMES: [&str; 2] = ["x/xterm-ghostty", "g/ghostty"];
/// What a service runs.
#[derive(Clone, Copy)]
pub enum What {
    Server,
    Web,
}

impl What {
    fn unit(self) -> &'static str {
        match self {
            What::Server => "foo.service",
            What::Web => "foo-web.service",
        }
    }
}

pub struct Report {
    pub text: String,
    pub json: Value,
}

struct Places {
    binary: PathBuf,
    terminfo: PathBuf,
    /// Where units go.
    units: PathBuf,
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
        units: config.join("systemd/user"),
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

fn unit(what: What, binary: &Path) -> String {
    let path = binary
        .to_string_lossy()
        .replace('%', "%%")
        .replace('"', "\\\"");
    // `foo web` says when it is ready, and is tried for as long as it takes: an
    // address to listen on may come up late at boot. Bad settings are not.
    let (description, command, limit, ready) = match what {
        What::Server => ("Foo terminal server", "server run", "", String::new()),
        What::Web => (
            "Foo in the browser",
            "web run",
            "StartLimitIntervalSec=0\n",
            format!(
                "Type=notify\nRestartSec=5\nRestartPreventExitStatus={}\n",
                web::BAD_SETTINGS
            ),
        ),
    };
    // KillMode=process: a restart must end the one process alone, never the
    // programs in panes, or the server that `foo web` started.
    format!(
        "[Unit]\nDescription={description}\n{limit}\n\
         [Service]\n{ready}ExecStart=\"{path}\" {command}\nRestart=on-failure\nKillMode=process\n\n\
         [Install]\nWantedBy=default.target\n"
    )
}

/// Restarts the unit of `foo web` and sees that it answers; if not, why.
fn start_web(name: &str) -> Result<(), String> {
    // Returns once the service is ready, or has failed to start.
    let restarted = restart(name);
    if web::answers() {
        return Ok(());
    }
    Err(web::config_error().unwrap_or_else(|| match restarted {
        Ok(()) => "no answer from it".into(),
        Err(e) => logged_error(name).unwrap_or(e),
    }))
}

/// `systemctl --user restart`, given up on after a deadline.
fn restart(name: &str) -> Result<(), String> {
    let failed = |e: io::Error| format!("`systemctl --user restart {name}` failed: {e}");
    let mut child = Command::new("systemctl")
        .args(["--user", "restart", name])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(failed)?;
    if !daemon::exited(&daemon::watch(child.id() as i32).map_err(failed)?) {
        let _ = child.kill();
        let _ = child.wait();
        return Err("it was not ready in time".into());
    }
    let out = child.wait_with_output().map_err(failed)?;
    if out.status.success() {
        return Ok(());
    }
    Err(failed(io::Error::other(
        String::from_utf8_lossy(&out.stderr).trim().to_owned(),
    )))
}

/// The last error the unit wrote to the journal.
fn logged_error(name: &str) -> Option<String> {
    let out = Command::new("journalctl")
        .args(["--user", "--unit", name, "--lines=10", "--output=cat"])
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    let error = text.lines().rev().find_map(|l| l.strip_prefix("error: "))?;
    Some(crate::commands::shown(error))
}

/// Whether what the service would run is already running, and not as it.
fn running_outside(what: What) -> io::Result<bool> {
    Ok(match what {
        What::Server => crate::conn::socket(&paths::socket(&paths::runtime_dir()?)).is_ok(),
        What::Web => match web::find()? {
            None => false,
            Some((_, pid)) => {
                let main = Command::new("systemctl")
                    .args(["--user", "show", "--property=MainPID", "--value"])
                    .arg(what.unit())
                    .output();
                !main.is_ok_and(|o| String::from_utf8_lossy(&o.stdout).trim() == pid.to_string())
            }
        },
    })
}

pub fn install(what: What, service: bool) -> io::Result<Report> {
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
        let name = what.unit();
        let running = running_outside(what)?;
        // Private from the start: `foo web` refuses what others can write.
        let state = paths::state_dir()?;
        fs::create_dir_all(state.parent().unwrap_or(Path::new("/")))?;
        paths::private_dir(&state)?;
        let path = p.units.join(name);
        put(&path, unit(what, &p.binary).as_bytes(), 0o644)?;
        done.push(path);
        let mut try_run = |command: &[&str]| match run(command) {
            Ok(()) => true,
            Err(e) => {
                warnings.push(e);
                false
            }
        };
        try_run(&["systemctl", "--user", "daemon-reload"]);
        try_run(&["systemctl", "--user", "enable", name]);
        if !daemon::has_linger() && try_run(&["loginctl", "enable-linger"]) {
            fs::write(&p.linger_marker, "")?;
        }
        match (running, what) {
            // Nothing starts the service by itself once the other has gone.
            (true, What::Server) => warnings.push(format!(
                "a server is already running; for the service to take over, run \
                 `foo server stop` and then `systemctl --user start {name}`"
            )),
            (true, What::Web) => warnings.push(format!(
                "foo web is already running; for the service to take over, run \
                 `foo web stop` and then `systemctl --user start {name}`"
            )),
            (false, What::Server) => {
                try_run(&["systemctl", "--user", "start", name]);
            }
            // Not only started: a new binary has to take effect.
            (false, What::Web) => start_web(name).map_err(|why| {
                io::Error::other(format!(
                    "foo web did not start: {why}\nSee `systemctl --user status foo-web`."
                ))
            })?,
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
    let mut reload = false;
    for name in [What::Web.unit(), What::Server.unit()] {
        let path = p.units.join(name);
        if path.exists() {
            warnings.extend(run(&["systemctl", "--user", "disable", "--now", name]).err());
            remove(&path)?;
            reload = true;
        }
    }
    if reload {
        warnings.extend(run(&["systemctl", "--user", "daemon-reload"]).err());
    }
    // One started without the service: its unit being stopped leaves it.
    if web::find().is_ok_and(|found| found.is_some()) {
        warnings.push("foo web is still running, and still serves its page".into());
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
