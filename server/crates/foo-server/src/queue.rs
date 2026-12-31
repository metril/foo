//! What one client is owed for one pane, and the flow control on it.

use std::collections::VecDeque;

use bytes::Bytes;
use tokio::time::Instant;

/// Most output a client may have unacknowledged.
pub const WINDOW: u64 = 1 << 20;
/// How much a client consumes before it acknowledges. One that owes less than
/// this may have nothing more to say for a while.
pub const ACK_EVERY: u64 = 256 << 10;
/// Items queued for one pane before the backlog is dropped.
const MAX_ITEMS: usize = 4096;

#[derive(Debug, PartialEq, Eq)]
pub enum Item {
    /// An encoded `Attached`.
    Attached(Bytes),
    Snapshot(Bytes),
    /// The empty frame; `seq` is the position after the snapshot.
    SnapshotEnd(u64),
    /// Output ending before `end`.
    Output {
        data: Bytes,
        end: u64,
    },
    /// An encoded `resized` event, applying from `pos`.
    Resized {
        pos: u64,
        message: Bytes,
    },
    /// An encoded `exited` event: the last item of a pane.
    Exited(Bytes),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum State {
    Live,
    /// Waiting for a snapshot; output from `from` is collected meanwhile.
    /// `truncated` once more arrived than can be kept.
    Pending {
        from: u64,
        truncated: bool,
    },
    /// The backlog was dropped. Nothing is queued until the client catches up.
    Lagging,
}

pub struct Queue {
    pub state: State,
    /// Position of the next byte to queue.
    pub next: u64,
    /// Position after what has been written to the socket.
    pub sent: u64,
    /// Position the client says it has processed.
    pub acked: u64,
    pub items: VecDeque<Item>,
    pub output_bytes: usize,
    /// Resizes not yet reached: position and encoded event.
    pub resizes: VecDeque<(u64, Bytes)>,
    pub last_flush: Option<Instant>,
    /// Restart only once the client has processed the last snapshot.
    await_ack: bool,
    /// Sent before the last restart and not acknowledged. It still counts
    /// against the client until it next acknowledges.
    pub debt: u64,
}

impl Queue {
    /// A queue that sends output from `seq`.
    pub fn new(seq: u64, state: State) -> Self {
        Self {
            state,
            next: seq,
            sent: seq,
            acked: seq,
            items: VecDeque::new(),
            output_bytes: 0,
            resizes: VecDeque::new(),
            last_flush: None,
            await_ack: false,
            debt: 0,
        }
    }

    /// Take the part of `data`, output at `seq`, that has not been queued. The
    /// buffer is shared, never copied.
    pub fn push(&mut self, seq: u64, data: &Bytes) {
        let end = seq + data.len() as u64;
        if self.state == State::Lagging || end <= self.next {
            return;
        }
        if seq > self.next {
            // Output was lost before it could be queued.
            match &mut self.state {
                State::Pending { truncated, .. } => {
                    *truncated = true;
                    self.drop_output();
                    self.next = seq;
                }
                _ => return self.lag(),
            }
        }
        let mut data = data.slice((self.next - seq) as usize..);
        while let Some(&(pos, _)) = self.resizes.front() {
            if pos >= self.next + data.len() as u64 {
                break;
            }
            let before = data.split_to(pos.saturating_sub(self.next) as usize);
            self.output(before);
            self.flush_resizes();
        }
        self.output(data);
        self.flush_resizes();
        if self.next - self.acked > WINDOW || self.items.len() > MAX_ITEMS {
            match &mut self.state {
                State::Pending { truncated, .. } => {
                    *truncated = true;
                    self.drop_output();
                }
                _ => self.lag(),
            }
        }
    }

    fn output(&mut self, data: Bytes) {
        if !data.is_empty() {
            self.next += data.len() as u64;
            self.output_bytes += data.len();
            let end = self.next;
            self.items.push_back(Item::Output { data, end });
        }
    }

    /// The pane's size changes at `pos`.
    pub fn resize(&mut self, pos: u64, message: Bytes) {
        if self.state != State::Lagging {
            self.resizes.push_back((pos, message));
            while self.resizes.len() > 64 {
                self.resizes.pop_front();
            }
            self.flush_resizes();
        }
    }

    fn flush_resizes(&mut self) {
        while let Some(&(pos, _)) = self.resizes.front() {
            if pos > self.next {
                break;
            }
            let (pos, message) = self.resizes.pop_front().expect("front");
            // Only the latest of consecutive sizes matters.
            if matches!(self.items.back(), Some(Item::Resized { .. })) {
                self.items.pop_back();
            }
            self.items.push_back(Item::Resized { pos, message });
        }
    }

    fn drop_output(&mut self) {
        self.items
            .retain(|i| !matches!(i, Item::Output { .. } | Item::Resized { .. }));
        self.output_bytes = 0;
    }

    /// Drop the backlog; the pane restarts from a snapshot later.
    pub fn lag(&mut self) {
        self.drop_output();
        self.resizes.clear();
        self.state = State::Lagging;
    }

    /// What was written and not acknowledged.
    pub fn unacknowledged(&self) -> u64 {
        self.sent.saturating_sub(self.acked)
    }

    /// Lagging, and the client owes too little to be sure to say more.
    pub fn caught_up(&self) -> bool {
        self.state == State::Lagging
            && !self.await_ack
            && self.items.is_empty()
            && self.unacknowledged() < ACK_EVERY
    }

    pub fn ack(&mut self, seq: u64) {
        self.debt = 0;
        self.acked = self.acked.max(seq.min(self.sent));
        self.await_ack &= seq < self.sent;
    }

    /// The pane has ended and this client is behind: all that is left to
    /// show it is the screen as it ended.
    pub fn finish(&mut self, attached: Bytes, data: Bytes, seq: u64) {
        self.drop_output();
        self.resizes.clear();
        (self.next, self.sent, self.acked) = (seq, seq, seq);
        self.await_ack = false;
        self.state = State::Live;
        self.items.push_back(Item::Attached(attached));
        self.items.extend(snapshot_items(data, seq));
    }

    /// The snapshot a pending queue waited for: its `Attached`, its data and
    /// the position after it, with `end` the newest output there is. Returns
    /// where output must be read again from, if what was collected does not
    /// reach back that far.
    pub fn snapshot(
        &mut self,
        attached: Bytes,
        data: Bytes,
        seq: u64,
        end: u64,
        resized: Option<Bytes>,
    ) -> Option<u64> {
        let State::Pending { from, truncated } = self.state else {
            return None;
        };
        let covered = from <= seq && !truncated;
        // The screen is further behind than could be replayed: show what it
        // has, and take another once the client has that.
        let behind = from > seq && end.saturating_sub(seq) > WINDOW;
        let truncated = truncated || behind;
        self.await_ack = behind;
        if covered {
            self.items.retain_mut(|item| match item {
                Item::Output { data, end } => {
                    let start = *end - data.len() as u64;
                    if *end > seq && start < seq {
                        *data = data.slice((seq - start) as usize..);
                    }
                    *end > seq
                }
                Item::Resized { pos, .. } => *pos > seq,
                _ => true,
            });
            self.next = self.next.max(seq);
        } else {
            self.drop_output();
            self.next = seq;
        }
        while self.resizes.front().is_some_and(|r| r.0 <= seq) {
            self.resizes.pop_front();
        }
        self.output_bytes = self
            .items
            .iter()
            .map(|i| match i {
                Item::Output { data, .. } => data.len(),
                _ => 0,
            })
            .sum();
        (self.sent, self.acked) = (seq, seq.saturating_sub(self.debt));
        let mut head = vec![Item::Attached(attached)];
        head.extend(snapshot_items(data, seq));
        // The size changed where the snapshot ends, and it does not show it.
        if let Some(message) = resized {
            head.push(Item::Resized { pos: seq, message });
        }
        for item in head.into_iter().rev() {
            self.items.push_front(item);
        }
        self.state = if truncated {
            State::Lagging
        } else {
            State::Live
        };
        (!truncated && !covered).then_some(seq)
    }
}

fn snapshot_items(mut data: Bytes, seq: u64) -> impl Iterator<Item = Item> {
    std::iter::from_fn(move || {
        (!data.is_empty()).then(|| Item::Snapshot(data.split_to(data.len().min(256 << 10))))
    })
    .chain([Item::SnapshotEnd(seq)])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bytes(n: usize) -> Bytes {
        vec![b'x'; n].into()
    }

    fn output(q: &Queue) -> Vec<(u64, u64)> {
        q.items
            .iter()
            .filter_map(|i| match i {
                Item::Output { data, end } => Some((*end - data.len() as u64, *end)),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn replayed_bytes_are_queued_once_and_share_the_buffer() {
        let mut q = Queue::new(10, State::Live);
        let data = bytes(20);
        q.push(0, &data);
        q.push(0, &data);
        q.push(15, &bytes(10));
        assert_eq!(output(&q), [(10, 20), (20, 25)]);
        let Item::Output { data: first, .. } = &q.items[0] else {
            panic!()
        };
        assert_eq!(first.as_ptr(), data[10..].as_ptr(), "no copy");
    }

    #[test]
    fn a_resize_is_queued_between_the_bytes_around_it() {
        let mut q = Queue::new(0, State::Live);
        q.resize(5, bytes(1));
        q.push(0, &bytes(10));
        assert!(matches!(q.items[1], Item::Resized { pos: 5, .. }));
        assert_eq!(output(&q), [(0, 5), (5, 10)]);
    }

    #[test]
    fn a_client_a_window_behind_loses_its_backlog_until_it_catches_up() {
        let mut q = Queue::new(0, State::Live);
        q.push(0, &bytes(1000));
        q.sent = ACK_EVERY;
        q.push(1000, &bytes(WINDOW as usize));
        assert_eq!(q.state, State::Lagging);
        assert!(q.items.is_empty());
        assert!(!q.caught_up());
        q.ack(u64::MAX);
        assert_eq!(q.acked, ACK_EVERY, "cannot acknowledge what was not sent");
        assert!(q.caught_up());
    }

    #[test]
    fn a_snapshot_is_followed_by_exactly_the_output_after_it() {
        let pending = State::Pending {
            from: 100,
            truncated: false,
        };
        let mut q = Queue::new(100, pending);
        q.push(100, &bytes(50));
        assert_eq!(q.snapshot(bytes(1), bytes(3), 120, 200, None), None);
        assert_eq!(output(&q), [(120, 150)]);
        assert!(matches!(q.items[0], Item::Attached(_)));
        assert!(matches!(q.items[2], Item::SnapshotEnd(120)));
        // An older snapshot: everything from it has to be read again.
        let mut q = Queue::new(100, pending);
        q.push(100, &bytes(50));
        assert_eq!(q.snapshot(bytes(1), bytes(3), 80, 200, None), Some(80));
        assert_eq!((output(&q), q.next), (vec![], 80));
        // More arrived than fits: show the snapshot, then take another.
        let mut q = Queue::new(100, pending);
        q.push(100, &bytes(2 * WINDOW as usize));
        assert_eq!(q.snapshot(bytes(1), bytes(3), 120, 200, None), None);
        assert_eq!(q.state, State::Lagging);
        assert_eq!(q.items.len(), 3);
        // A screen far behind: show it, and wait for the client.
        let mut q = Queue::new(
            3 * WINDOW,
            State::Pending {
                from: 3 * WINDOW,
                truncated: false,
            },
        );
        assert_eq!(q.snapshot(bytes(1), bytes(3), 0, 3 * WINDOW, None), None);
        q.items.clear();
        assert!(!q.caught_up());
        q.ack(0);
        assert!(q.caught_up());
    }
}
