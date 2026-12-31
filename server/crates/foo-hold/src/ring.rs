//! The last [`CAPACITY`] bytes of output, addressed by sequence number.

pub const CAPACITY: usize = 4 * 1024 * 1024;

pub(crate) struct Ring {
    /// Zero pages until written, so an idle pane costs little memory.
    buf: Box<[u8]>,
    next: u64,
}

impl Ring {
    pub fn new() -> Self {
        Ring {
            buf: vec![0; CAPACITY].into_boxed_slice(),
            next: 0,
        }
    }

    pub fn next(&self) -> u64 {
        self.next
    }

    pub fn first(&self) -> u64 {
        self.next.saturating_sub(CAPACITY as u64)
    }

    /// Where the next output goes: at most `max` contiguous bytes. Filling it
    /// overwrites the oldest output.
    pub fn space(&mut self, max: usize) -> &mut [u8] {
        let at = (self.next % CAPACITY as u64) as usize;
        let len = max.min(CAPACITY - at);
        &mut self.buf[at..at + len]
    }

    /// Records that `n` bytes of [`Ring::space`] were filled.
    pub fn commit(&mut self, n: usize) {
        self.next += n as u64;
    }

    /// The `len` bytes from `seq`, which must all be present, in two parts.
    pub fn slices(&self, seq: u64, len: usize) -> (&[u8], &[u8]) {
        debug_assert!(seq >= self.first() && seq + len as u64 <= self.next);
        let at = (seq % CAPACITY as u64) as usize;
        let head = len.min(CAPACITY - at);
        (&self.buf[at..at + head], &self.buf[..len - head])
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_the_latest_bytes_across_wraps() {
        let mut ring = Ring::new();
        let byte = |seq: u64| (seq % 251) as u8;
        while ring.next() < 3 * CAPACITY as u64 + 5 {
            let seq = ring.next();
            let space = ring.space(100_003);
            for (i, b) in space.iter_mut().enumerate() {
                *b = byte(seq + i as u64);
            }
            let n = space.len();
            ring.commit(n);
        }
        assert_eq!(ring.first(), ring.next() - CAPACITY as u64);
        let (a, b) = ring.slices(ring.first(), CAPACITY);
        assert!(!b.is_empty());
        for (i, &v) in a.iter().chain(b).enumerate() {
            assert_eq!(v, byte(ring.first() + i as u64));
        }
    }
}
