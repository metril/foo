//! The last good snapshot of a pane, on disk so a new server finds it.
//!
//! `"FOO2" | u64 seq | u64 handled | state | size | snapshot`, little endian.
//! `handled` and the state are rewritten in place, together, as output is
//! passed on. Files from before the state, `"FOOC"` without it, still load.

use std::fs::{File, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::{FileExt, OpenOptionsExt};
use std::path::PathBuf;

use bytes::Bytes;

use foo_vt::Marks;

use crate::{Size, wire};

const MAGIC: &[u8; 4] = b"FOO2";
const OLD_MAGIC: &[u8; 4] = b"FOOC";
const HANDLED_AT: u64 = 12;
/// `handled` and the state.
const PASSED: usize = 8 + 4 + 1 + 4;
const HEADER: usize = 20 + PASSED + 4;

/// What a pane is like as of the output handled: unlike an event, never lost.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct State {
    /// Changes with each new command seen in the shell's marks; 0 before one.
    pub number: u32,
    /// The latest is still open.
    pub open: bool,
    /// How it ended, if it said.
    pub exit: Option<i32>,
    /// The alternate screen is shown.
    pub alternate: bool,
}

impl State {
    pub(crate) fn mark(&mut self, marks: Marks) {
        if marks.started {
            self.number = self.number.wrapping_add(1).max(1);
        } else if !self.open || marks.open {
            return;
        }
        self.open = marks.open;
        self.exit = marks.exit.filter(|_| !marks.open);
    }
}

fn passed(handled: u64, state: State) -> [u8; PASSED] {
    let mut out = [0; PASSED];
    out[..8].copy_from_slice(&handled.to_le_bytes());
    out[8..12].copy_from_slice(&state.number.to_le_bytes());
    out[12] =
        u8::from(state.open) | u8::from(state.alternate) << 1 | u8::from(state.exit.is_some()) << 2;
    out[13..].copy_from_slice(&state.exit.unwrap_or(0).to_le_bytes());
    out
}

#[derive(Clone)]
pub struct Checkpoint {
    /// Output position the snapshot was taken at.
    pub seq: u64,
    pub size: Size,
    /// Empty until the first one is taken.
    pub data: Bytes,
}

pub struct Store {
    path: PathBuf,
    file: Option<File>,
}

impl Store {
    pub fn new(path: PathBuf) -> Self {
        Self { path, file: None }
    }

    /// The stored checkpoint, `handled` and state, if the file is whole. An
    /// old file is rewritten, so that they can be updated in place.
    pub fn load(&mut self) -> Option<(Checkpoint, u64, State)> {
        let data = Bytes::from(std::fs::read(&self.path).ok()?);
        let old = data.starts_with(OLD_MAGIC);
        if !old && !data.starts_with(MAGIC) {
            return None;
        }
        let mut f = wire::Fields(&data[4..]);
        let (seq, handled) = (f.u64()?, f.u64()?);
        let mut state = State::default();
        if !old {
            state.number = f.u32()?;
            let flags = f.u8()?;
            let exit = f.u32()? as i32;
            state.open = flags & 1 != 0;
            state.alternate = flags & 2 != 0;
            state.exit = (flags & 4 != 0).then_some(exit);
        }
        let size = wire::size(&mut f)?;
        let data = data.slice(data.len() - f.0.len()..);
        let checkpoint = Checkpoint { seq, size, data };
        if old {
            // On failure the file stays as it was, and is not written into.
            let _ = self.save(&checkpoint, handled, state);
        } else {
            self.file = OpenOptions::new().write(true).open(&self.path).ok();
        }
        Some((checkpoint, handled, state))
    }

    /// Replace the file atomically.
    pub fn save(&mut self, checkpoint: &Checkpoint, handled: u64, state: State) -> io::Result<()> {
        let mut head = Vec::with_capacity(HEADER);
        head.extend_from_slice(MAGIC);
        head.extend(checkpoint.seq.to_le_bytes());
        head.extend(passed(handled, state));
        wire::put_size(&mut head, checkpoint.size);
        let new = self.path.with_extension("new");
        let mut file = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&new)?;
        file.write_all(&head)?;
        file.write_all(&checkpoint.data)?;
        std::fs::rename(&new, &self.path)?;
        self.file = Some(file);
        Ok(())
    }

    pub fn set_handled(&self, handled: u64, state: State) {
        if let Some(file) = &self.file {
            // Losing this only risks a repeated reply after a server restart.
            let _ = file.write_all_at(&passed(handled, state), HANDLED_AT);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_old_file_loads_and_is_then_updated_in_place() {
        let path = std::env::temp_dir().join(format!("foo-old-checkpoint-{}", std::process::id()));
        let size = Size {
            cols: 80,
            rows: 24,
            cell_width: 8,
            cell_height: 16,
        };
        let mut old = b"FOOC".to_vec();
        old.extend(5u64.to_le_bytes());
        old.extend(9u64.to_le_bytes());
        wire::put_size(&mut old, size);
        old.extend(b"snapshot");
        std::fs::write(&path, old).unwrap();

        let mut store = Store::new(path.clone());
        let (ck, handled, state) = store.load().expect("an old file");
        assert_eq!((ck.seq, handled, ck.size), (5, 9, size));
        assert_eq!((&ck.data[..], state), (&b"snapshot"[..], State::default()));
        let state = State {
            number: 2,
            open: false,
            exit: Some(-1),
            alternate: true,
        };
        store.set_handled(11, state);
        let (ck, handled, loaded) = Store::new(path.clone()).load().expect("whole");
        std::fs::remove_file(path).unwrap();
        assert_eq!(
            (handled, loaded, &ck.data[..]),
            (11, state, &b"snapshot"[..])
        );
    }
}
