//! Falling behind and recovering, and the order and pace of what is sent.

mod common;

use std::io::Read;
use std::os::unix::net::UnixStream;
use std::time::{Duration, Instant};

use common::*;
use foo_proto::pb;

fn resize(pane: u32, cols: u32, rows: u32) -> Request {
    Request::Resize(pb::Resize {
        pane,
        cols,
        rows,
        ..Default::default()
    })
}

#[test]
fn a_client_far_behind_a_flood_is_not_left_frozen() {
    for _ in 0..3 {
        let fx = Fixture::new();
        let mut c = fx.connect();
        let pane = c.create("stty -echo; read x; seq 1 8000000; echo END; exec cat");
        c.attach(pane);
        c.input(pane, b"\n");
        c.see(pane, "END");
        c.input(pane, b"typed\n");
        c.see(pane, "typed");
    }
}

#[test]
fn a_resize_while_a_pane_recovers_leaves_the_server_running() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    c.ack = false;
    let mut other = fx.connect();
    for _ in 0..3 {
        let pane =
            c.create("stty -echo; read x; seq 1 400000; while :; do echo tick; sleep 0.001; done");
        c.attach(pane);
        c.input(pane, b"\n");
        other.attach_with(pb::Attach {
            read_only: true,
            ..attach(pane)
        });
        // Far enough for the client that never acknowledged to be dropped.
        other.see(pane, "tick");
        c.list();
        let attaches = c.panes[&pane].attaches;
        c.send(resize(pane, 90, 30));
        // Inside the 50 ms hold that the resize starts, with output held.
        std::thread::sleep(Duration::from_millis(15));
        c.ack(pane, u64::MAX);
        c.until("the restart", |c| {
            (c.panes[&pane].attaches > attaches && !c.panes[&pane].in_snapshot).then_some(())
        });
        other.see(pane, "tick");
        other.request(Request::Kill(pb::Kill { pane }));
        other.exit(pane);
        c.exit(pane);
    }
}

#[test]
fn the_last_output_reaches_a_lagging_client_before_the_exit() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    c.ack = false;
    let pane = c.create("stty -echo; read x; seq 1 400000; echo FINAL; exit 7");
    c.attach(pane);
    c.input(pane, b"\n");
    assert_eq!(c.exit(pane), 7);
    let got = &c.panes[&pane];
    assert!(
        got.output.windows(5).any(|w| w == b"FINAL")
            || screen_text(got).is_some_and(|t| t.contains("FINAL"))
    );
}

#[test]
fn attached_carries_the_size_of_its_snapshot() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    let pane = c.create("seq 1 100000; echo READY; exec cat");
    let mut watch = fx.connect();
    watch.attach(pane);
    watch.see(pane, "READY");
    drop(watch);
    for i in 0..10 {
        c.send(resize(pane, 80, 24));
        let id = c.send(Request::Attach(attach(pane)));
        std::thread::sleep(Duration::from_micros(500));
        c.send(resize(pane, 100 + i, 30));
        c.until("Attached", |c| c.reply(id));
        c.until("the snapshot", |c| {
            (!c.panes[&pane].in_snapshot).then_some(())
        });
        c.list();
        let got = &c.panes[&pane];
        let attached = got.attached.unwrap();
        let term = foo_vt::Terminal::from_snapshot(&got.snapshot, Default::default()).unwrap();
        let size = term.size();
        assert_eq!(
            (attached.cols, attached.rows),
            (size.0.into(), size.1.into())
        );
        let now = got
            .sizes
            .last()
            .map_or((attached.cols, attached.rows), |s| (s.1, s.2));
        assert_eq!(now, (100 + i, 30), "the client ends at the pane's size");
        c.request(Request::Detach(pb::Detach { pane }));
    }
}

#[test]
fn the_focused_pane_comes_first_on_a_slow_link() {
    let fx = Fixture::new();
    // Uncompressed, or repeated lines would cost the link next to nothing.
    let mut c = Client::new(&fx.socket(), COMMIT, false);
    let script = "stty -echo; read x; exec yes 0123456789012345678901234567890123456789";
    let (other, focused) = (c.create(script), c.create(script));
    c.attach(other);
    c.attach(focused);
    c.send(Request::Focus(pb::Focus { pane: focused }));
    c.input(other, b"\n");
    c.input(focused, b"\n");
    c.send(Request::Focus(pb::Focus { pane: focused }));
    let before = [other, focused].map(|p| c.panes.entry(p).or_default().bytes);
    let (start, received) = (Instant::now(), c.received);
    while start.elapsed() < Duration::from_secs(4) {
        assert!(c.step());
        // A link of 2 MB/s, slower than either program.
        let due = Duration::from_micros((c.received - received) as u64 / 2);
        std::thread::sleep(due.saturating_sub(start.elapsed()));
    }
    let bytes = [0, 1].map(|i| c.panes[&[other, focused][i]].bytes - before[i]);
    let [background, front] = bytes;
    println!("background {background} B, focused {front} B");
    assert!(front >= 2 * background, "{background} {front}");
    assert!(background > 256 << 10, "starved: {background}");
}

#[test]
fn output_under_load_is_combined() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    let pane = c.create(
        "stty -echo; read x; i=0; while [ $i -lt 20000 ]; do i=$((i+1)); echo $i; done; echo END; exec cat",
    );
    c.attach(pane);
    c.input(pane, b"\n");
    let start = Instant::now();
    c.until("END", |c| {
        c.panes[&pane].output.ends_with(b"END\r\n").then_some(())
    });
    let got = &c.panes[&pane];
    // One frame per 4 ms, or per 32 KiB.
    let most = start.elapsed().as_millis() as usize / 4 + got.output.len() / (32 << 10) + 3;
    println!("{} frames, at most {most}", got.frames.len());
    assert!(got.frames.len() <= most);
}

#[test]
fn a_connection_that_says_nothing_is_closed_after_ten_seconds() {
    let fx = Fixture::new();
    let silent: Vec<UnixStream> = (0..64)
        .map(|_| UnixStream::connect(fx.socket()).unwrap())
        .collect();
    let start = Instant::now();
    for mut s in silent {
        s.set_read_timeout(Some(DEADLINE)).unwrap();
        assert_eq!(s.read(&mut [0; 1]).unwrap(), 0);
    }
    let waited = start.elapsed();
    assert!(waited >= Duration::from_secs(9), "{waited:?}");
    fx.connect().list();
}

/// xorshift64, so that a failure happens again.
struct Random(u64);

impl Random {
    fn below(&mut self, n: u32) -> u32 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 % u64::from(n)) as u32
    }
}

#[test]
fn random_resizes_attaches_and_slow_clients_over_floods() {
    const SCRIPT: &str = "stty -echo; while :; do seq 1 60000; echo tick; sleep 0.002; done";
    let mut random = Random(0x5eed_0000_f00d);
    let fx = Fixture::new();
    let mut clients: Vec<Client> = (0..4).map(|_| fx.connect()).collect();
    // One never acknowledges.
    clients[3].ack = false;
    let mut panes: Vec<u32> = (0..3).map(|_| clients[0].create(SCRIPT)).collect();
    for _ in 0..600 {
        let c = &mut clients[random.below(4) as usize];
        let slot = random.below(3) as usize;
        let pane = panes[slot];
        match random.below(12) {
            0..=2 => {
                c.send(resize(pane, 20 + random.below(150), 5 + random.below(50)));
            }
            3 | 4 => {
                let have_seq = c.panes.get(&pane).map(|p| p.seq);
                c.send(Request::Attach(pb::Attach {
                    have_seq: have_seq.filter(|_| random.below(2) == 0),
                    read_only: random.below(4) == 0,
                    history_lines: 1 + random.below(2000),
                    ..attach(pane)
                }));
            }
            5 => {
                c.send(Request::Detach(pb::Detach { pane }));
            }
            6 => {
                c.send(Request::Focus(pb::Focus { pane }));
            }
            7 => c.input(pane, b"x"),
            8 => {
                if c.panes.contains_key(&pane) {
                    c.ack(pane, u64::MAX);
                }
            }
            9 if random.below(4) == 0 => {
                c.send(Request::Kill(pb::Kill { pane }));
                panes[slot] = c.create(SCRIPT);
            }
            // Read a while; the others stay behind.
            _ => {
                for _ in 0..random.below(20) {
                    c.list();
                }
            }
        }
        if random.below(10) == 0 {
            std::thread::sleep(Duration::from_millis(random.below(20).into()));
        }
        c.messages.clear();
    }
    // Every client is still served, and hears how each pane it watches ends.
    for pane in &panes {
        for c in &mut clients {
            c.send(Request::Attach(attach(*pane)));
            c.list();
        }
        clients[0].send(Request::Kill(pb::Kill { pane: *pane }));
        for c in &mut clients {
            c.exit(*pane);
        }
    }
}
