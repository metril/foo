//! What `foo web` keeps under `<state>/web/`: the host's ID, the keys of the
//! browsers that may log in and the password's hash.
//!
//! The command line changes these files while `foo web` runs, so each question
//! reads them again. Writers take the file lock, and replace a file at once.

use std::fs::{self, DirBuilder, File, OpenOptions, Permissions};
use std::io::{self, ErrorKind, Write};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use argon2::Argon2;
use argon2::password_hash::phc::PasswordHash;
use argon2::password_hash::{PasswordHasher, PasswordVerifier};
use rustix::fs::{FlockOperation, flock};
use serde::{Deserialize, Serialize};

use crate::{b64, log, random};

const DAY: u64 = 86_400;
/// From a key's last use.
const KEY_LIFE: u64 = 30 * DAY;
const MAX_KEYS: usize = 100;
const MAX_LABEL: usize = 64;
/// In bytes.
pub const MAX_PASSWORD: usize = 1024;

const KEYS: &str = "keys.json";
const PASSWORD: &str = "password";
const HOST_ID: &str = "host_id";

/// A browser that may log in.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Key {
    /// The first 16 bytes of the SHA-256 of the public key, in hex.
    pub id: String,
    /// The uncompressed point, in base64url.
    pub public: String,
    /// The only origin it may log in from.
    pub origin: String,
    /// The browser, for a person to read.
    pub label: String,
    /// When it last logged in, in seconds since 1970; saved at most daily.
    pub used: u64,
}

pub struct Store {
    dir: PathBuf,
    host_id: String,
    clock: Box<dyn Fn() -> SystemTime + Send + Sync>,
}

impl Store {
    /// The store in `state`, which is made if missing.
    pub fn open(state: &Path) -> io::Result<Store> {
        Self::open_with_clock(state, SystemTime::now)
    }

    #[doc(hidden)]
    pub fn open_with_clock(
        state: &Path,
        clock: impl Fn() -> SystemTime + Send + Sync + 'static,
    ) -> io::Result<Store> {
        let mut private = DirBuilder::new();
        private.mode(0o700);
        private.recursive(true).create(state)?;
        ours(state, &fs::metadata(state)?)?;
        let dir = state.join("web");
        private.recursive(true).create(&dir)?;
        let meta = fs::symlink_metadata(&dir)?;
        ours(&dir, &meta)?;
        if meta.mode() & 0o777 != 0o700 {
            fs::set_permissions(&dir, Permissions::from_mode(0o700))?;
        }
        let mut store = Store {
            dir,
            host_id: String::new(),
            clock: Box::new(clock),
        };
        store.host_id = store.make_host_id()?;
        Ok(store)
    }

    fn make_host_id(&self) -> io::Result<String> {
        let _lock = self.lock()?;
        match fs::read(self.dir.join(HOST_ID)) {
            Ok(id) if id.len() == 32 && id.iter().all(u8::is_ascii_hexdigit) => {
                return Ok(String::from_utf8_lossy(&id).into_owned());
            }
            Err(e) if e.kind() != ErrorKind::NotFound => return Err(e),
            _ => {}
        }
        let id = format!("{:032x}", u128::from_ne_bytes(random()));
        self.replace(HOST_ID, id.as_bytes())?;
        Ok(id)
    }

    /// 32 hex digits, made once.
    pub fn host_id(&self) -> &str {
        &self.host_id
    }

    /// The keys that still work.
    pub fn keys(&self) -> Vec<Key> {
        match self.read_keys() {
            Ok(keys) => {
                let keys = keys.unwrap_or_default();
                let now = self.now();
                // Saved as now, or the key would last for as long as the clock
                // was wrong by, and 30 days more.
                if keys.iter().any(|k| k.used > now) {
                    match self.change(|keys| keys.clone()) {
                        Ok(saved) => return saved,
                        Err(e) => log(format_args!("cannot save the keys: {e}")),
                    }
                }
                self.live(keys)
            }
            Err(e) => {
                log(format_args!("cannot read the keys: {e}"));
                Vec::new()
            }
        }
    }

    /// Adds a key, or replaces it if it is known. Beyond 100, the one unused
    /// longest goes.
    pub fn add_key(&self, public: &[u8; 65], origin: &str, label: &str) -> io::Result<Key> {
        let key = Key {
            id: key_id(public),
            public: b64(public),
            origin: origin.into(),
            label: label
                .chars()
                .filter(|c| !c.is_control())
                .take(MAX_LABEL)
                .collect(),
            used: self.now(),
        };
        self.change(|keys| {
            keys.retain(|k| k.id != key.id);
            while keys.len() >= MAX_KEYS {
                let oldest = (0..keys.len()).min_by_key(|&i| keys[i].used);
                keys.remove(oldest.unwrap_or(0));
            }
            keys.push(key.clone());
        })?;
        Ok(key)
    }

    /// The key `id`, if it may log in from `origin`; that counts as a use.
    pub fn use_key(&self, id: &str, origin: &str) -> Option<Key> {
        let mine = |k: &Key| k.id == id && k.origin == origin;
        let mut key = self.keys().into_iter().find(mine)?;
        let now = self.now();
        if now.saturating_sub(key.used) < DAY {
            return Some(key);
        }
        let saved = self.change(|keys| {
            let found = keys.iter_mut().find(|k| mine(k))?;
            found.used = now;
            Some(found.clone())
        });
        match saved {
            // Gone if it was ended just now.
            Ok(found) => found,
            // No reason to lock anybody out.
            Err(e) => {
                log(format_args!("cannot save the keys: {e}"));
                key.used = now;
                Some(key)
            }
        }
    }

    /// Ends the key `id`, or every key. Returns how many there were.
    pub fn remove(&self, id: Option<&str>) -> io::Result<usize> {
        self.change(|keys| {
            let before = keys.len();
            keys.retain(|k| id.is_some_and(|id| k.id != id));
            before - keys.len()
        })
    }

    /// Sets the password, or with `None` ends password logins.
    pub fn set_password(&self, password: Option<&str>) -> io::Result<()> {
        if password == Some("") {
            return Err(io::Error::new(
                ErrorKind::InvalidInput,
                "the password is empty",
            ));
        }
        if password.is_some_and(|p| p.len() > MAX_PASSWORD) {
            return Err(io::Error::new(
                ErrorKind::InvalidInput,
                format!("the password is over {MAX_PASSWORD} bytes"),
            ));
        }
        // Hashed first: it takes a while, and needs no lock.
        let hash = password
            .map(|p| Argon2::default().hash_password(p.as_bytes()))
            .transpose()
            .map_err(|e| io::Error::other(e.to_string()))?;
        let _lock = self.lock()?;
        match hash {
            Some(hash) => self.replace(PASSWORD, hash.to_string().as_bytes()),
            None => match fs::remove_file(self.dir.join(PASSWORD)) {
                Err(e) if e.kind() != ErrorKind::NotFound => Err(e),
                _ => self.sync(),
            },
        }
    }

    /// Whether a password is set, and its file can be used.
    pub(crate) fn has_password(&self) -> bool {
        self.password().is_some()
    }

    pub fn check_password(&self, password: &str) -> bool {
        self.password().is_some_and(|hash| {
            Argon2::default()
                .verify_password(password.as_bytes(), &hash)
                .is_ok()
        })
    }

    /// `None` if there is none, or it cannot be read or understood.
    fn password(&self) -> Option<PasswordHash> {
        let text = fs::read_to_string(self.dir.join(PASSWORD)).ok()?;
        let hash = PasswordHash::new(text.trim_end()).ok()?;
        (hash.salt.is_some() && hash.hash.is_some()).then_some(hash)
    }

    fn now(&self) -> u64 {
        let since = (self.clock)().duration_since(UNIX_EPOCH);
        since.map_or(0, |d| d.as_secs())
    }

    fn live(&self, mut keys: Vec<Key>) -> Vec<Key> {
        let now = self.now();
        keys.retain_mut(|k| {
            k.used = k.used.min(now);
            now - k.used < KEY_LIFE
        });
        keys
    }

    /// `None` if the file makes no sense.
    fn read_keys(&self) -> io::Result<Option<Vec<Key>>> {
        match fs::read(self.dir.join(KEYS)) {
            Ok(data) => Ok(serde_json::from_slice(&data).ok()),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(Some(Vec::new())),
            Err(e) => Err(e),
        }
    }

    /// Rewrites the keys as `edit` leaves them, under the lock.
    fn change<T>(&self, edit: impl FnOnce(&mut Vec<Key>) -> T) -> io::Result<T> {
        let _lock = self.lock()?;
        let mut keys = match self.read_keys()? {
            Some(keys) => self.live(keys),
            None => {
                let bad = self.dir.join("keys.json.bad");
                fs::rename(self.dir.join(KEYS), &bad)?;
                log(format_args!(
                    "unusable keys file moved to {}",
                    bad.display()
                ));
                Vec::new()
            }
        };
        let result = edit(&mut keys);
        self.replace(KEYS, &serde_json::to_vec(&keys)?)?;
        Ok(result)
    }

    /// Held until the file is dropped.
    fn lock(&self) -> io::Result<File> {
        let file = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .open(self.dir.join("lock"))?;
        flock(&file, FlockOperation::LockExclusive)?;
        Ok(file)
    }

    /// Only under the lock: the temporary name is shared.
    fn replace(&self, name: &str, data: &[u8]) -> io::Result<()> {
        let new = self.dir.join(format!("{name}.new"));
        // Left over from a writer that died.
        let _ = fs::remove_file(&new);
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&new)?;
        file.write_all(data)?;
        file.sync_all()?;
        fs::rename(&new, self.dir.join(name))?;
        self.sync()
    }

    fn sync(&self) -> io::Result<()> {
        File::open(&self.dir)?.sync_all()
    }
}

/// The first 16 bytes of the SHA-256 of `public`, in hex: it is typed on a
/// command line, so it must not start with "-".
pub(crate) fn key_id(public: &[u8; 65]) -> String {
    let digest = ring::digest::digest(&ring::digest::SHA256, public);
    let mut id = [0; 16];
    id.copy_from_slice(&digest.as_ref()[..16]);
    format!("{:032x}", u128::from_be_bytes(id))
}

/// Refuses what is not a directory of this user's, or what others can write.
fn ours(path: &Path, meta: &fs::Metadata) -> io::Result<()> {
    let refuse = |why| Err(io::Error::other(format!("{} {why}", path.display())));
    if !meta.is_dir() || meta.uid() != rustix::process::getuid().as_raw() {
        return refuse("is not a directory of yours");
    }
    if meta.mode() & 0o022 != 0 {
        return refuse("lets others write to it: run chmod go-w on it");
    }
    Ok(())
}
