//! Where the server's socket, panes and state are.

use std::fs;
use std::io;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};

/// `on` or `off`: whether screen processes are confined.
pub const SANDBOX: &str = "sandbox";

pub fn socket(runtime_dir: &Path) -> PathBuf {
    runtime_dir.join("server.sock")
}

/// Creates `path` for its owner alone, or checks that it already is that.
pub fn private_dir(path: &Path) -> io::Result<()> {
    let context = |e: &dyn std::fmt::Display| io::Error::other(format!("{}: {e}", path.display()));
    match fs::DirBuilder::new().mode(0o700).create(path) {
        Err(e) if e.kind() != io::ErrorKind::AlreadyExists => return Err(context(&e)),
        _ => {}
    }
    let meta = fs::symlink_metadata(path).map_err(|e| context(&e))?;
    if !meta.is_dir() || meta.uid() != rustix::process::getuid().as_raw() {
        return Err(context(&"not a directory owned by this user"));
    }
    if meta.mode() & 0o7777 != 0o700 {
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

fn var(name: &str) -> Option<PathBuf> {
    std::env::var_os(name)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

fn absolute(path: PathBuf) -> io::Result<PathBuf> {
    std::path::absolute(path)
}

fn in_use(dir: &Path) -> bool {
    socket(dir).exists() || foo_hold::list(dir).is_ok_and(|p| !p.is_empty())
}

/// The runtime directory. Enabling linger changes the preferred one, so one
/// that already has a server or panes wins over an empty preferred one.
pub fn runtime_dir() -> io::Result<PathBuf> {
    if let Some(dir) = var("FOO_RUNTIME_DIR") {
        return absolute(dir);
    }
    let preferred = foo_hold::default_runtime_dir()?;
    if in_use(&preferred) {
        return Ok(preferred);
    }
    let uid = rustix::process::getuid().as_raw();
    let other = var("XDG_RUNTIME_DIR")
        .map(|d| d.join("foo"))
        .into_iter()
        .chain([PathBuf::from(format!("/tmp/foo-{uid}"))])
        // Never trust a name in /tmp that is not privately ours.
        .filter(|d| {
            fs::symlink_metadata(d)
                .is_ok_and(|m| m.is_dir() && m.uid() == uid && m.mode() & 0o077 == 0)
        })
        .find(|d| *d != preferred && in_use(d));
    Ok(other.unwrap_or(preferred))
}

/// `FOO_STATE_DIR`, else `$XDG_STATE_HOME/foo`, else `~/.local/state/foo`.
pub fn state_dir() -> io::Result<PathBuf> {
    if let Some(dir) = var("FOO_STATE_DIR") {
        return absolute(dir);
    }
    if let Some(dir) = var("XDG_STATE_HOME") {
        return absolute(dir.join("foo"));
    }
    let home = var("HOME").ok_or_else(|| io::Error::other("HOME is not set"))?;
    Ok(home.join(".local/state/foo"))
}

/// Whether the terminfo entry `name` is installed where programs look.
pub fn has_terminfo(name: &str) -> bool {
    let entry = Path::new(&name[..1]).join(name);
    var("TERMINFO")
        .into_iter()
        .chain(var("HOME").map(|h| h.join(".terminfo")))
        .chain(
            ["/etc/terminfo", "/lib/terminfo", "/usr/share/terminfo"]
                .into_iter()
                .map(PathBuf::from),
        )
        .any(|dir| dir.join(&entry).is_file())
}
