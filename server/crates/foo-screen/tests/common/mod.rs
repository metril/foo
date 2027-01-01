//! A stand-in server: keeps the whole output as its ring and serves replays.

// Each test binary uses its own part.
#![allow(dead_code)]

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::Duration;

use bytes::Bytes;
use foo_screen::{Notice, Output, Screen, Size, Snapshot, Spec, State};
use foo_vt::{Event, Limits, Terminal};
use tokio::sync::mpsc::Receiver;
use tokio::time::timeout;

pub const SIZE: Size = Size {
    cols: 80,
    rows: 24,
    cell_width: 8,
    cell_height: 16,
};

/// A fresh checkpoint path in this test run's own directory.
pub fn checkpoint_path() -> PathBuf {
    static NEXT: AtomicU32 = AtomicU32::new(0);
    let n = NEXT.fetch_add(1, Ordering::Relaxed);
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
        .join(format!("screen-{}-{n}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("test directory");
    dir.join("screen.snap")
}

pub fn spec() -> Spec {
    Spec::new(
        env!("CARGO_BIN_EXE_foo-screen-test").into(),
        checkpoint_path(),
        SIZE,
    )
}

pub struct Pane {
    checkpoint: PathBuf,
    pub screen: Arc<Screen>,
    out: Receiver<Output>,
    pub log: Vec<u8>,
    /// Oldest position the ring still holds.
    pub first: usize,
    /// Position and size of every resize.
    pub resizes: Vec<(u64, Size)>,
    pub replies: Vec<u8>,
    pub events: Vec<Event>,
    pub notices: Vec<Notice>,
    pub requested: Vec<u64>,
    pub states: Vec<State>,
}

impl Pane {
    pub fn new(spec: Spec) -> Self {
        Self::resume(spec, Vec::new())
    }

    /// A new server taking over a pane whose ring holds `log`.
    pub fn resume(spec: Spec, log: Vec<u8>) -> Self {
        let checkpoint = spec.checkpoint.clone();
        let (screen, out) = foo_screen::spawn(spec);
        Self {
            checkpoint,
            screen: Arc::new(screen),
            out,
            log,
            first: 0,
            resizes: Vec::new(),
            replies: Vec::new(),
            events: Vec::new(),
            notices: Vec::new(),
            requested: Vec::new(),
            states: Vec::new(),
        }
    }

    pub fn screen_spec_path(&self) -> PathBuf {
        self.checkpoint.clone()
    }

    pub fn feed(&mut self, bytes: &[u8]) {
        let seq = self.log.len() as u64;
        self.log.extend_from_slice(bytes);
        self.screen.write(seq, Bytes::copy_from_slice(bytes));
    }

    pub fn resize(&mut self, size: Size) {
        assert!(self.screen.resize(size));
        self.resizes.push((self.log.len() as u64, size));
    }

    fn take(&mut self, output: Output) {
        match output {
            Output::Reply { bytes, .. } => self.replies.extend(bytes),
            Output::Event { event, .. } => self.events.push(event),
            Output::Notice(notice) => self.notices.push(notice),
            Output::State(state) => self.states.push(state),
            Output::NeedOutput { from } => {
                self.requested.push(from);
                let mut from = from as usize;
                if from < self.first {
                    self.screen.gone(self.first as u64);
                    from = self.first;
                }
                for (i, chunk) in self.log[from..].chunks(64 << 10).enumerate() {
                    let seq = (from + i * (64 << 10)) as u64;
                    self.screen.write(seq, Bytes::copy_from_slice(chunk));
                }
            }
        }
    }

    /// Serve the screen while waiting for `future`.
    async fn during<T>(&mut self, future: impl Future<Output = T>) -> T {
        let mut future = std::pin::pin!(future);
        timeout(Duration::from_secs(60), async {
            loop {
                tokio::select! {
                    biased;
                    Some(output) = self.out.recv() => self.take(output),
                    value = &mut future => break value,
                }
            }
        })
        .await
        .expect("the screen answered in time")
    }

    /// Wait until everything written has been parsed and reported.
    pub async fn settle(&mut self) {
        loop {
            self.snapshot_now(0).await;
            if self.screen.applied_seq() == self.log.len() as u64 {
                break;
            }
        }
        while let Ok(Some(output)) = timeout(Duration::from_millis(50), self.out.recv()).await {
            self.take(output);
        }
    }

    pub async fn snapshot(&mut self, history: usize) -> Snapshot {
        self.settle().await;
        self.snapshot_now(history).await
    }

    pub async fn snapshot_now(&mut self, history: usize) -> Snapshot {
        let screen = Arc::clone(&self.screen);
        let state = self.during(screen.snapshot(history)).await;
        state.expect("open")
    }

    pub async fn checkpoint(&mut self) -> Option<u64> {
        let screen = Arc::clone(&self.screen);
        let seq = self.during(screen.checkpoint()).await;
        seq.expect("open")
    }

    /// Wait for a notice that satisfies `wanted`, serving replays meanwhile.
    pub async fn until_notice(&mut self, wanted: impl Fn(&Notice) -> bool) {
        timeout(Duration::from_secs(60), async {
            while !self.notices.iter().any(&wanted) {
                let output = self.out.recv().await.expect("open");
                self.take(output);
            }
        })
        .await
        .expect("notice in time");
    }

    /// What a client attaching now would see: all history and the screen.
    pub async fn attached_text(&mut self) -> String {
        let state = self.snapshot(usize::MAX).await;
        let text = self.restore(&state).text().expect("text");
        String::from_utf8_lossy(&text).into_owned()
    }

    pub fn restore(&self, state: &Snapshot) -> Terminal {
        let Snapshot::State {
            seq, data, resizes, ..
        } = state
        else {
            panic!("expected an exact snapshot, got {state:?}");
        };
        let mut term = Terminal::from_snapshot(data, Limits::default()).expect("imports");
        let mut at = *seq as usize;
        for &(resize_at, size) in resizes {
            let resize_at = resize_at as usize;
            term.write(&self.log[at..resize_at]);
            term.resize(size.cols, size.rows, (size.cell_width, size.cell_height))
                .expect("resize");
            at = resize_at;
        }
        term.write(&self.log[at..]);
        term
    }

    /// The whole log parsed in one piece, resizes included.
    pub fn direct(&self) -> Terminal {
        let mut term = Terminal::new(SIZE.cols, SIZE.rows, Limits::default()).expect("terminal");
        let cell = (SIZE.cell_width, SIZE.cell_height);
        term.resize(SIZE.cols, SIZE.rows, cell).expect("resize");
        let mut at = 0;
        for &(resize_at, size) in &self.resizes {
            term.write(&self.log[at..resize_at as usize]);
            term.resize(size.cols, size.rows, (size.cell_width, size.cell_height))
                .expect("resize");
            at = resize_at as usize;
        }
        term.write(&self.log[at..]);
        term
    }

    pub fn direct_text(&self) -> String {
        String::from_utf8_lossy(&self.direct().text().expect("text")).into_owned()
    }
}
