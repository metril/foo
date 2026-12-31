//! The last good snapshot of a pane, on disk so a new server finds it.
//!
//! `"FOOC" | u64 seq | u64 handled | size | snapshot`, little endian.
//! `handled` is rewritten in place as replies are passed on.

use std::fs::{File, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::{FileExt, OpenOptionsExt};
use std::path::PathBuf;

use bytes::Bytes;

use crate::{Size, wire};

const MAGIC: &[u8; 4] = b"FOOC";
const HANDLED_AT: u64 = 12;
const HEADER: usize = 32;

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

    /// The stored checkpoint and `handled`, if the file is whole.
    pub fn load(&mut self) -> Option<(Checkpoint, u64)> {
        let data = Bytes::from(std::fs::read(&self.path).ok()?);
        let head = data.get(..HEADER)?;
        let mut f = wire::Fields(head.strip_prefix(MAGIC)?);
        let (seq, handled, size) = (f.u64()?, f.u64()?, wire::size(&mut f)?);
        self.file = OpenOptions::new().write(true).open(&self.path).ok();
        let data = data.slice(HEADER..);
        Some((Checkpoint { seq, size, data }, handled))
    }

    /// Replace the file atomically.
    pub fn save(&mut self, checkpoint: &Checkpoint, handled: u64) -> io::Result<()> {
        let mut head = Vec::with_capacity(HEADER);
        head.extend_from_slice(MAGIC);
        head.extend(checkpoint.seq.to_le_bytes());
        head.extend(handled.to_le_bytes());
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

    pub fn set_handled(&self, handled: u64) {
        if let Some(file) = &self.file {
            // Losing this only risks a repeated reply after a server restart.
            let _ = file.write_all_at(&handled.to_le_bytes(), HANDLED_AT);
        }
    }
}
