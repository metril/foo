//! Where sockets go, and whether this user's processes outlive a logout.

use std::ffi::{CStr, OsStr, OsString};
use std::fs;
use std::io::{self, Write};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};

/// The login name of `uid`, from the password database.
pub fn user_name(uid: u32) -> Option<OsString> {
    let mut buf = vec![0; 16 * 1024];
    // SAFETY: all pointers are valid for the lengths given, and `pw_name`
    // points into `buf`, which outlives its use.
    unsafe {
        let mut entry: libc::passwd = std::mem::zeroed();
        let mut found = std::ptr::null_mut();
        let failed = libc::getpwuid_r(uid, &mut entry, buf.as_mut_ptr(), buf.len(), &mut found);
        (failed == 0 && !found.is_null())
            .then(|| OsStr::from_bytes(CStr::from_ptr(entry.pw_name).to_bytes()).to_owned())
    }
}

/// Holds a shared lock on the runtime directory for as long as the file is
/// open. systemd-tmpfiles then ages out nothing below it (tmpfiles.d(5)),
/// which in `/tmp` it would after 10 days. Where it cannot be locked this says
/// so in the log and gives `None`: nothing else depends on it.
pub fn keep_from_cleanup(runtime_dir: &Path) -> Option<fs::File> {
    keep(runtime_dir, |dir| {
        // Waits, should a cleanup be at work on it.
        Ok(rustix::fs::flock(
            dir,
            rustix::fs::FlockOperation::LockShared,
        )?)
    })
}

fn keep(runtime_dir: &Path, lock: impl FnOnce(&fs::File) -> io::Result<()>) -> Option<fs::File> {
    let locked = fs::File::open(runtime_dir).and_then(|dir| lock(&dir).map(|()| dir));
    locked
        .inspect_err(|e| {
            // Not `eprintln!`, which panics when nobody reads the log.
            let _ = writeln!(
                io::stderr(),
                "cannot keep {} from being cleared away: {e}",
                runtime_dir.display()
            );
        })
        .ok()
}

/// Whether the user's service manager, and what it runs, survives logout.
pub(crate) fn has_linger() -> bool {
    user_name(rustix::process::getuid().as_raw())
        .is_some_and(|name| Path::new("/var/lib/systemd/linger").join(name).exists())
}

/// The runtime directory a server should use: `FOO_RUNTIME_DIR`, else
/// `$XDG_RUNTIME_DIR/foo` when the user has linger (without it that directory
/// is deleted at logout, under running panes), else `/tmp/foo-UID`.
pub fn default_runtime_dir() -> io::Result<PathBuf> {
    choose_runtime_dir(
        std::env::var_os("FOO_RUNTIME_DIR"),
        std::env::var_os("XDG_RUNTIME_DIR"),
        has_linger(),
        Path::new("/tmp"),
        rustix::process::getuid().as_raw(),
    )
}

pub(crate) fn choose_runtime_dir(
    explicit: Option<OsString>,
    xdg: Option<OsString>,
    linger: bool,
    tmp: &Path,
    uid: u32,
) -> io::Result<PathBuf> {
    let set = |v: Option<OsString>| v.filter(|v| !v.is_empty()).map(PathBuf::from);
    if let Some(dir) = set(explicit) {
        return Ok(dir);
    }
    if let Some(dir) = set(xdg).filter(|_| linger) {
        return Ok(dir.join("foo"));
    }
    // Anyone can create names in /tmp, so what is there is not trusted.
    let dir = tmp.join(format!("foo-{uid}"));
    match fs::DirBuilder::new().mode(0o700).create(&dir) {
        Ok(()) => fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))?,
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(e),
    }
    let meta = fs::symlink_metadata(&dir)?;
    if !meta.is_dir() || meta.uid() != uid || meta.mode() & 0o077 != 0 {
        return Err(io::Error::other(format!(
            "{}: not a private directory owned by this user",
            dir.display()
        )));
    }
    Ok(dir)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};

    #[test]
    fn a_folder_that_cannot_be_locked_is_not_kept_and_stops_nothing() {
        let dir = std::env::temp_dir();
        assert!(keep(&dir, |_| Ok(())).is_some());
        assert!(keep(&dir, |_| Err(io::ErrorKind::Unsupported.into())).is_none());
    }

    #[test]
    fn runtime_directory_survives_logout() {
        let tmp = PathBuf::from(format!("/tmp/fhu-{}", std::process::id()));
        fs::DirBuilder::new().mode(0o700).create(&tmp).unwrap();
        let uid = rustix::process::getuid().as_raw();
        let pick = |foo: Option<&str>, xdg: Option<&str>, linger| {
            choose_runtime_dir(foo.map(Into::into), xdg.map(Into::into), linger, &tmp, uid)
        };
        let own = tmp.join(format!("foo-{uid}"));
        let results = std::panic::catch_unwind(|| {
            assert_eq!(
                pick(Some("/a"), Some("/x"), false).unwrap(),
                Path::new("/a")
            );
            assert_eq!(pick(None, Some("/x"), true).unwrap(), Path::new("/x/foo"));
            // Without linger the XDG directory is deleted at logout.
            assert_eq!(pick(None, Some("/x"), false).unwrap(), own);
            assert_eq!(
                fs::metadata(&own).unwrap().permissions().mode() & 0o7777,
                0o700
            );
            assert_eq!(pick(None, None, true).unwrap(), own);

            fs::set_permissions(&own, fs::Permissions::from_mode(0o750)).unwrap();
            assert!(pick(None, None, false).is_err(), "looser mode");
            fs::remove_dir(&own).unwrap();
            std::os::unix::fs::symlink(&tmp, &own).unwrap();
            assert!(pick(None, None, false).is_err(), "symlink");
            fs::remove_file(&own).unwrap();
            // Somebody else's directory.
            let other = choose_runtime_dir(None, None, false, &tmp, uid + 1);
            fs::create_dir_all(tmp.join(format!("foo-{}", uid + 1))).ok();
            drop(other);
            fs::set_permissions(
                tmp.join(format!("foo-{}", uid + 1)),
                fs::Permissions::from_mode(0o700),
            )
            .unwrap();
            assert!(
                choose_runtime_dir(None, None, false, &tmp, uid + 1).is_err(),
                "owner"
            );
        });
        fs::remove_dir_all(&tmp).unwrap();
        results.unwrap();
    }
}
