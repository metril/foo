//! Creating, attaching, sizes, events and policy.

mod common;

use common::*;
use foo_proto::{Frame, pb};

#[test]
fn a_pane_is_created_listed_attached_and_typed_into() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    assert_eq!(c.hello.version, 2);
    assert_eq!(c.hello.ghostty_commit, COMMIT);
    let pane = c.create_argv("echo", &["/bin/cat"]);
    let listed = c.list();
    assert_eq!(listed.len(), 1);
    let info = &listed[0];
    assert_eq!(
        (info.pane, info.session, info.tab, info.name.as_str()),
        (pane, pane, pane, "echo")
    );
    assert_eq!((info.cols, info.rows, info.cwd.as_str()), (80, 24, "/"));
    let attached = c.attach(pane);
    assert_eq!((attached.cols, attached.rows), (80, 24));
    assert_eq!(attached.mode(), Mode::Snapshot);
    c.input(pane, b"hello\n");
    c.see(pane, "hello\r\nhello");
}

#[test]
fn bad_requests_are_refused_and_the_connection_stays() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    let code = |r| match r {
        Reply::Error(e) => e.code,
        other => panic!("{other:?}"),
    };
    assert_eq!(code(c.request(Request::Attach(attach(9)))), "no_such_pane");
    let kill = c.request(Request::Kill(pb::Kill { pane: 9 }));
    assert_eq!(code(kill), "no_such_pane");
    let pane = c.create("exec cat");
    let huge = pb::Attach {
        cols: 5000,
        ..attach(pane)
    };
    assert_eq!(code(c.request(Request::Attach(huge))), "bad_size");
    let resize = Request::Resize(pb::Resize {
        pane,
        cols: 80,
        rows: 24,
        ..Default::default()
    });
    assert_eq!(code(c.request(resize)), "not_attached");
    let create = Request::Create(pb::Create {
        argv: vec!["/nonexistent".into()],
        ..Default::default()
    });
    assert_eq!(code(c.request(create)), "spawn_failed");
    assert_eq!(c.list().len(), 1);
}

#[test]
fn no_common_version_is_answered_with_zero_then_closed() {
    let fx = Fixture::new();
    let mut c = Client::raw(&fx.socket());
    let id = c.send(Request::Hello(pb::Hello {
        min_version: 3,
        max_version: 4,
        ..Default::default()
    }));
    let Reply::HelloReply(reply) = c.until("HelloReply", |c| c.reply(id)) else {
        panic!("no HelloReply")
    };
    assert_eq!(reply.version, 0);
    assert!(!c.step(), "still open");
    // Anything but Hello first is not the protocol.
    let mut c = Client::raw(&fx.socket());
    c.write_frame(Frame::control(&pb::ClientMessage {
        id: 1,
        body: Some(Request::List(pb::List {})),
    }));
    assert!(!c.step());
}

#[test]
fn another_ghostty_commit_gets_text_with_recent_history() {
    let fx = Fixture::new();
    let mut c = Client::new(&fx.socket(), "0000", true);
    let pane = c.create("seq 1 300; echo end; exec cat");
    c.attach(pane);
    c.see(pane, "end");
    let mut late = Client::new(&fx.socket(), "0000", false);
    let attached = late.attach(pane);
    assert_eq!(attached.mode(), Mode::ScreenText);
    let text = screen_text(&late.panes[&pane]).unwrap();
    assert!(text.contains("\n7\r") && text.contains("end"), "history");
}

#[test]
fn the_last_client_used_sets_the_size_and_the_others_are_told_in_order() {
    let fx = Fixture::new();
    let mut a = fx.connect();
    let pane = a.create("stty -echo; while read l; do stty size; done");
    a.attach(pane);
    let mut b = fx.connect();
    let small = pb::Attach {
        cols: 40,
        rows: 10,
        ..attach(pane)
    };
    assert_eq!(b.attach_with(small).cols, 40);
    a.until("the other size", |c| {
        c.panes[&pane]
            .sizes
            .last()
            .filter(|s| (s.1, s.2) == (40, 10))
            .map(|_| ())
    });
    // Typing takes the size back.
    a.input(pane, b"\n");
    a.see(pane, "24 80");
    b.see(pane, "24 80");
    let size = *b.panes[&pane].sizes.last().unwrap();
    assert_eq!((size.1, size.2), (80, 24));
    let at = find(&b.panes[&pane].output, b"24 80").unwrap();
    assert!(size.0 <= at, "the size came after the output drawn for it");
    assert_eq!(a.list()[0].cols, 80);
}

fn find(data: &[u8], needle: &[u8]) -> Option<usize> {
    data.windows(needle.len()).position(|w| w == needle)
}

#[test]
fn a_redraw_after_a_resize_arrives_whole() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    let pane =
        c.create("trap 'printf BEGIN; printf END' WINCH; printf ready; while :; do read x; done");
    c.attach(pane);
    c.see(pane, "ready");
    c.send(Request::Resize(pb::Resize {
        pane,
        cols: 100,
        rows: 30,
        width_px: 900,
        height_px: 600,
    }));
    c.see(pane, "END");
    let p = &c.panes[&pane];
    assert_eq!(
        *p.frames.last().unwrap(),
        "BEGINEND".len(),
        "{:?}",
        p.frames
    );
}

#[test]
fn a_read_only_client_neither_types_nor_sizes() {
    let fx = Fixture::new();
    let mut a = fx.connect();
    let pane = a.create("exec cat");
    a.attach(pane);
    let mut b = fx.connect();
    b.attach_with(pb::Attach {
        read_only: true,
        cols: 20,
        rows: 5,
        ..attach(pane)
    });
    b.input(pane, b"nope\n");
    b.list();
    a.input(pane, b"yes\n");
    b.see(pane, "yes\r\nyes");
    assert!(find(&a.panes[&pane].output, b"nope").is_none());
    assert_eq!(a.list()[0].cols, 80);
}

#[test]
fn an_exit_follows_the_last_output_and_leaves_no_files() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    let pane = c.create("read x; echo bye; exit 3");
    c.attach(pane);
    let mut other = fx.connect();
    other.list();
    c.input(pane, b"\n");
    assert_eq!(c.exit(pane), 3);
    assert!(find(&c.panes[&pane].output, b"bye").is_some());
    assert_eq!(other.exit(pane), 3);
    assert!(c.list().is_empty());
    let dir = fx.runtime().join("panes").join(pane.to_string());
    wait_for("the pane's directory to go", || {
        (!dir.exists()).then_some(())
    });
}

#[test]
fn kill_ends_the_program() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    let pane = c.create("exec sleep 1000");
    assert!(matches!(
        c.request(Request::Kill(pb::Kill { pane })),
        Reply::Done(_)
    ));
    assert_eq!(c.exit(pane), 128 + libc::SIGHUP);
}

#[test]
fn names_titles_and_folders_are_cleaned_and_reach_hidden_panes() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    let mut watcher = fx.connect();
    let pane = c.create_argv(
        "a\u{1b}]0;x\u{7}\u{202e}b",
        &[
            "/bin/sh",
            "-c",
            "read x; printf '\\033]2;t\\302\\233i\\342\\200\\256t\\007'; \
             printf '\\033]7;file://h/tmp/a%%1b%%20b\\007'; echo done; exec cat",
        ],
    );
    assert_eq!(watcher.list()[0].name, "a]0;xb");
    c.attach(pane);
    c.input(pane, b"\n");
    let has = |c: &Client, want: &Event| {
        c.messages
            .iter()
            .any(|m| matches!(&m.body, Some(Reply::Event(e)) if e.kind.as_ref() == Some(want)))
            .then_some(())
    };
    let title = Event::Title("tit".into());
    let cwd = Event::Cwd("/tmp/a b".into());
    watcher.until("the title", |c| has(c, &title));
    watcher.until("the folder", |c| has(c, &cwd));
    let info = watcher.list().remove(0);
    assert_eq!(
        (info.title.as_str(), info.cwd.as_str()),
        ("tit", "/tmp/a b")
    );
    assert_eq!(
        watcher.panes[&pane].output, b"",
        "hidden panes do not stream"
    );
}

fn requests(c: &Client) -> Vec<pb::PolicyRequest> {
    c.messages
        .iter()
        .filter_map(|m| match &m.body {
            Some(Reply::PolicyRequest(p)) => Some(p.clone()),
            _ => None,
        })
        .collect()
}

#[test]
fn clipboard_and_notification_requests_go_to_the_active_client_only() {
    let fx = Fixture::new();
    let mut a = fx.connect();
    let pane = a.create(
        "stty -echo; while read x; do \
         printf '\\033]52;c;aGVsbG8=\\007\\033]9;ding\\007ok\\n'; done",
    );
    a.attach(pane);
    let mut b = fx.connect();
    b.attach(pane);
    // `a` types, so `a` is the active one, though `b` attached last.
    a.input(pane, b"\n");
    a.until("both requests", |c| (requests(c).len() == 2).then_some(()));
    let mut got: Vec<(String, String)> = requests(&a)
        .into_iter()
        .map(|r| (r.category, r.detail))
        .collect();
    got.sort();
    assert_eq!(got[0], ("clipboard_write".into(), "hello".into()));
    assert_eq!(got[1].0, "notifications");
    assert!(got[1].1.contains("ding"), "{got:?}");
    b.see(pane, "ok");
    b.list();
    assert!(requests(&b).is_empty());
}

#[test]
fn new_panes_are_xterm_256color() {
    let fx = Fixture::new();
    // The page draws as xterm does, whatever else is installed.
    let terminfo = fx.dir.join(".terminfo/x");
    std::fs::create_dir_all(&terminfo).unwrap();
    std::fs::write(terminfo.join("xterm-ghostty"), "").unwrap();
    let mut c = fx.connect();
    let pane = c.create("printf 'term=%s.' \"$TERM\"; exec cat");
    c.attach(pane);
    c.see(pane, "term=xterm-256color.");
}

#[test]
fn terminal_queries_are_answered_once_whatever_is_attached() {
    let fx = Fixture::new();
    let mut a = fx.connect();
    let pane = a.create(
        "stty raw -echo; read_reply() { dd bs=1 count=$1 2>/dev/null; }; \
         dd bs=1 count=1 2>/dev/null; printf '\\033[5n'; r=$(read_reply 4 | od -An -c); \
         printf 'got:%s:' \"$r\"; printf '\\033[5n'; r=$(read_reply 4 | od -An -c); \
         printf 'again:%s:' \"$r\"; exec cat",
    );
    a.attach(pane);
    let mut b = fx.connect();
    b.attach(pane);
    a.input(pane, b"x");
    a.see(pane, "again:");
    a.input(pane, b"END");
    a.see(pane, "END");
    let out = String::from_utf8_lossy(&a.panes[&pane].output).into_owned();
    assert_eq!(out.matches("033   [   0   n:").count(), 2, "{out:?}");
    // Nothing further was typed into the program.
    assert!(out.ends_with("END"), "{out:?}");
}
