//! Cut a snapshot's history down while it is being encoded.
//!
//! The library always writes all history. Pages come newest first, so the
//! older ones are dropped here and the page count in each HISTORY record is
//! rewritten. Format: `src/terminal/snapshot/` in Ghostty.

const ENVELOPE: usize = 10;
/// u16 tag, u32 payload length, u32 CRC32C.
const HEADER: usize = 10;
const PAGE: u16 = 3;
const HISTORY: u16 = 4;
const PAGE_PLACEMENTS: u16 = 10;

struct History {
    /// Where its record starts in `out`.
    at: usize,
    left: u32,
    kept: u32,
    rows: usize,
}

pub struct Trim {
    want: usize,
    pending: Vec<u8>,
    out: Vec<u8>,
    history: Option<History>,
    kept_last: bool,
}

impl Trim {
    pub fn new(want: usize) -> Self {
        Self {
            want,
            pending: Vec::new(),
            out: Vec::new(),
            history: None,
            kept_last: true,
        }
    }

    pub fn push(&mut self, data: &[u8]) {
        self.pending.extend_from_slice(data);
        let mut pending = std::mem::take(&mut self.pending);
        let mut done = 0;
        if self.out.is_empty() && pending.len() >= ENVELOPE {
            self.out.extend_from_slice(&pending[..ENVELOPE]);
            done = ENVELOPE;
        }
        while !self.out.is_empty() {
            let rest = &pending[done..];
            if rest.len() < HEADER {
                break;
            }
            let len = HEADER + u32::from_le_bytes([rest[2], rest[3], rest[4], rest[5]]) as usize;
            if rest.len() < len {
                break;
            }
            self.record(&rest[..len]);
            done += len;
        }
        pending.drain(..done);
        self.pending = pending;
    }

    /// The trimmed snapshot, unless the stream ended inside a record.
    pub fn finish(self) -> Option<Vec<u8>> {
        (self.pending.is_empty() && self.history.is_none()).then_some(self.out)
    }

    fn record(&mut self, record: &[u8]) {
        let tag = u16::from_le_bytes([record[0], record[1]]);
        let payload = &record[HEADER..];
        let keep = match tag {
            PAGE => match &mut self.history {
                Some(h) if payload.len() >= 4 => {
                    h.left -= 1;
                    let keep = h.rows < self.want;
                    if keep {
                        h.kept += 1;
                        h.rows += usize::from(u16::from_le_bytes([payload[2], payload[3]]));
                    }
                    self.kept_last = keep;
                    keep
                }
                _ => true,
            },
            PAGE_PLACEMENTS => self.kept_last,
            HISTORY if payload.len() == 6 => {
                let left = u32::from_le_bytes([payload[2], payload[3], payload[4], payload[5]]);
                self.history = Some(History {
                    at: self.out.len(),
                    left,
                    kept: 0,
                    rows: 0,
                });
                true
            }
            _ => true,
        };
        if keep {
            self.out.extend_from_slice(record);
        }
        if self.history.as_ref().is_some_and(|h| h.left == 0) {
            self.close();
        }
    }

    /// Write the number of pages kept into the finished HISTORY record.
    fn close(&mut self) {
        let Some(h) = self.history.take() else { return };
        let record = &mut self.out[h.at..h.at + HEADER + 6];
        record[HEADER + 2..].copy_from_slice(&h.kept.to_le_bytes());
        let crc = crc32c(&[&record[..6], &record[HEADER..]]);
        record[6..HEADER].copy_from_slice(&crc.to_le_bytes());
    }
}

/// CRC32C (Castagnoli), bit by bit: only used on 12-byte inputs.
fn crc32c(parts: &[&[u8]]) -> u32 {
    !parts.iter().copied().flatten().fold(!0u32, |crc, &byte| {
        (0..8).fold(crc ^ u32::from(byte), |c, _| {
            (c >> 1) ^ (0x82f6_3b78 & (c & 1).wrapping_neg())
        })
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn crc32c_check_value() {
        assert_eq!(super::crc32c(&[b"1234", b"56789"]), 0xe306_9283);
    }
}
