//! The pane's directory, lock and socket.

use std::fs::{self, File};
use std::io;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::net::UnixListener;
use std::path::{Path, PathBuf};

use rustix::fs::{FlockOperation, flock};

pub(crate) struct Endpoint {
    pub listener: UnixListener,
    socket: PathBuf,
    lock: PathBuf,
    /// Held for as long as the holder lives.
    _lock: File,
    _kept: File,
}

fn context(path: &Path, e: impl std::fmt::Display) -> io::Error {
    io::Error::other(format!("{}: {e}", path.display()))
}

/// Creates `path` as a directory only its owner can use, or checks that it is.
fn private_dir(path: &Path) -> io::Result<()> {
    match fs::DirBuilder::new().mode(0o700).create(path) {
        Err(e) if e.kind() != io::ErrorKind::AlreadyExists => return Err(context(path, e)),
        _ => {}
    }
    let meta = fs::symlink_metadata(path).map_err(|e| context(path, e))?;
    if !meta.is_dir() || meta.uid() != rustix::process::getuid().as_raw() {
        return Err(context(path, "not a directory owned by this user"));
    }
    if meta.mode() & 0o7777 != 0o700 {
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

impl Endpoint {
    pub fn bind(runtime_dir: &Path, pane: &str) -> io::Result<Self> {
        let socket = crate::socket_path(runtime_dir, pane);
        let dir = socket.parent().expect("parent").to_owned();
        let lock = dir.join("lock");
        private_dir(runtime_dir)?;
        let kept = crate::keep_from_cleanup(runtime_dir).map_err(|e| context(runtime_dir, e))?;
        private_dir(dir.parent().expect("parent"))?;
        loop {
            private_dir(&dir)?;
            let file = match File::options()
                .write(true)
                .create(true)
                .truncate(false)
                .mode(0o600)
                .custom_flags(libc::O_NOFOLLOW)
                .open(&lock)
            {
                Ok(f) => f,
                // A leaving holder removed the directory under us.
                Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                Err(e) => return Err(context(&lock, e)),
            };
            if flock(&file, FlockOperation::NonBlockingLockExclusive).is_err() {
                return Err(io::Error::other(format!("pane {pane} is already held")));
            }
            // The lock counts only if the file is still the one at that path.
            let ino = file.metadata()?.ino();
            if !fs::metadata(&lock).is_ok_and(|m| m.ino() == ino) {
                continue;
            }
            // With the lock held, any socket here is left over from a dead holder.
            match fs::remove_file(&socket) {
                Err(e) if e.kind() != io::ErrorKind::NotFound => {
                    return Err(context(&socket, e));
                }
                _ => {}
            }
            let listener = UnixListener::bind(&socket).map_err(|e| context(&socket, e))?;
            fs::set_permissions(&socket, fs::Permissions::from_mode(0o600))?;
            listener.set_nonblocking(true)?;
            return Ok(Endpoint {
                listener,
                socket,
                lock,
                _lock: file,
                _kept: kept,
            });
        }
    }
}

impl Drop for Endpoint {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.socket);
        let _ = fs::remove_file(&self.lock);
        // Stays if the server keeps other files there.
        let _ = fs::remove_dir(self.socket.parent().expect("parent"));
    }
}
