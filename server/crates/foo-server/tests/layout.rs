//! Sessions, tabs and splits, as clients see and change them.

mod common;

use common::*;
use foo_proto::pb;
use pb::close_reply::Result as Closed;

fn close(c: &mut Client, pane: u32) -> (Closed, u32) {
    match c.request(Request::Close(pb::Close { pane })) {
        Reply::CloseReply(r) => (r.result(), r.session),
        other => panic!("{other:?}"),
    }
}

/// The panes of every session, in order.
fn shape(c: &mut Client) -> Vec<Vec<Vec<u32>>> {
    c.sessions().iter().map(panes_of).collect()
}

/// The layout a client that only listens would have.
fn heard(c: &mut Client) -> Vec<pb::Session> {
    // Whatever was queued for it comes before the reply.
    c.list();
    let mut sessions: Vec<pb::Session> = Vec::new();
    for e in c.events() {
        match &e.kind {
            Some(Event::Session(s)) => {
                assert_eq!(e.pane, 0);
                match sessions.iter_mut().find(|o| o.session == s.session) {
                    Some(old) => *old = s.clone(),
                    None => sessions.push(s.clone()),
                }
            }
            Some(Event::SessionClosed(id)) => sessions.retain(|s| s.session != *id),
            Some(Event::Order(o)) => {
                sessions.sort_by_key(|s| o.sessions.iter().position(|&id| id == s.session));
            }
            _ => {}
        }
    }
    sessions
}

/// Longer than a Return keeps a shell from counting as idle.
fn settle() {
    std::thread::sleep(std::time::Duration::from_millis(1100));
}

fn cwd(c: &mut Client, pane: u32) -> String {
    c.list().into_iter().find(|p| p.pane == pane).unwrap().cwd
}

#[test]
fn a_tab_and_a_split_appear_to_every_client() {
    let fx = Fixture::new();
    let mut a = fx.connect();
    let mut b = fx.connect();
    let first = a.create("exec cat");
    let tab = a.create_at(&["cat"], To::Session(first));
    let split = a.create_at(&["cat"], beside(tab, true));
    let sessions = b.sessions();
    assert_eq!(sessions.len(), 1);
    assert_eq!(panes_of(&sessions[0]), [vec![first], vec![tab, split]]);
    assert_eq!(heard(&mut b), sessions);
    assert_eq!(heard(&mut a), sessions);
    // A pane is announced before the session that holds it.
    for pane in [first, tab, split] {
        let created = b
            .events()
            .position(|e| e.pane == pane && matches!(e.kind, Some(Event::Created(_))));
        let held = b.events().position(|e| match &e.kind {
            Some(Event::Session(s)) => panes_of(s).concat().contains(&pane),
            _ => false,
        });
        assert!(created.unwrap() < held.unwrap());
    }
    let list = b.list();
    assert!(list.iter().all(|p| p.session == first));
    assert_eq!(
        list.iter().map(|p| p.tab).collect::<Vec<_>>(),
        [first, tab, tab]
    );
    let Reply::ListReply(reply) = b.request(Request::List(pb::List {})) else {
        panic!()
    };
    assert!(reply.now_ms > 1_700_000_000_000);

    // A pane that ends leaves its session, and the last one takes it along.
    for (n, pane) in [split, tab, first].into_iter().enumerate() {
        a.request(Request::Kill(pb::Kill { pane }));
        b.exit(pane);
        wait_for("the pane to go", || {
            (heard(&mut b).iter().map(|s| panes_of(s).concat().len()))
                .sum::<usize>()
                .eq(&(2 - n))
                .then_some(())
        });
    }
    assert!(b.sessions().is_empty());
}

#[test]
fn requests_change_the_layout_and_bad_ones_are_named() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    let mut other = fx.connect();
    let first = c.create("exec cat");
    let second = c.create("exec cat");
    let place = |what, to| {
        Request::Place(pb::Place {
            what: Some(what),
            target: Some(pb::Target { to: Some(to) }),
        })
    };
    use pb::place::What;
    let done = Reply::Done(pb::Done {});
    assert_eq!(
        c.request(place(What::Pane(second), beside(first, false))),
        done
    );
    assert_eq!(shape(&mut c), [[[first, second]]]);
    assert_eq!(heard(&mut other), c.sessions());
    assert_eq!(c.list()[1].session, first);
    assert_eq!(
        c.request(place(What::Pane(second), To::NewSession(true))),
        done
    );
    let third = c.create("exec cat");
    let moved = c.sessions()[1].session;
    assert_eq!(
        c.request(Request::MoveSession(pb::MoveSession {
            session: moved,
            index: 0,
        })),
        done
    );
    assert_eq!(shape(&mut c), [[[second]], [[first]], [[third]]]);
    assert_eq!(heard(&mut other), c.sessions());

    let weights = |split| {
        Request::SetWeights(pb::SetWeights {
            split,
            weights: vec![1, 1],
        })
    };
    let rename = |what| {
        Request::Rename(pb::Rename {
            what: Some(what),
            name: "x".into(),
        })
    };
    let create = |to| Request::Create(create("/", &["cat"], Some(to)));
    for (request, code) in [
        (weights(999), "no_such_split"),
        (rename(pb::rename::What::Session(999)), "no_such_session"),
        (rename(pb::rename::What::Tab(999)), "no_such_tab"),
        (
            Request::MoveSession(pb::MoveSession {
                session: 999,
                index: 0,
            }),
            "no_such_session",
        ),
        (place(What::Pane(999), To::NewSession(true)), "no_such_pane"),
        (place(What::Tab(999), To::NewSession(true)), "no_such_tab"),
        (
            place(What::Pane(first), To::Session(999)),
            "no_such_session",
        ),
        (place(What::Pane(first), beside(999, false)), "no_such_pane"),
        (place(What::Pane(first), beside(first, false)), "bad_layout"),
        (create(To::Session(999)), "no_such_session"),
        (create(beside(999, false)), "no_such_pane"),
        (
            create(To::TabAt(pb::TabAt {
                session: first,
                index: 0,
            })),
            "bad_layout",
        ),
        (Request::Close(pb::Close { pane: 999 }), "no_such_pane"),
    ] {
        assert_eq!(c.refused(request.clone()), code, "{request:?}");
    }
    assert_eq!(c.list().len(), 3);
}

#[test]
fn a_version_2_client_hears_nothing_new_and_lists_the_right_numbers() {
    let fx = Fixture::new();
    let mut new = fx.connect();
    let mut old = Client::speaking(&fx.socket(), COMMIT, true, (1, 2));
    assert_eq!(old.hello.instance, "");
    assert_ne!(new.hello.instance, "");
    assert_eq!(old.hello.home, "");
    assert_eq!(new.hello.home, fx.dir.to_str().unwrap());
    let first = new.create("exec cat");
    let split = new.create_at(&["cat"], beside(first, false));
    assert_eq!(close(&mut new, split).0, Closed::Kept);
    let Reply::ListReply(list) = old.request(Request::List(pb::List {})) else {
        panic!()
    };
    assert!(list.sessions.is_empty() && list.now_ms == 0);
    let numbers: Vec<_> = list.panes.iter().map(|p| (p.session, p.tab)).collect();
    let sessions = new.sessions();
    assert_eq!(
        numbers,
        sessions
            .iter()
            .map(|s| (s.session, s.tabs[0].tab))
            .collect::<Vec<_>>()
    );
    assert!(old.events().all(|e| e.pane != 0));
    assert_eq!(old.events().count(), 2, "the two panes made");
}

#[test]
fn a_split_starts_in_the_same_folder() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    let dir = fx.dir.join("work");
    std::fs::create_dir(&dir).unwrap();
    let dir = dir.to_str().unwrap();
    let Reply::CreateReply(first) = c.request(Request::Create(create(dir, &["cat"], None))) else {
        panic!()
    };
    let first = first.pane;
    let in_folder = |c: &mut Client, to| {
        let request = create("", &["/bin/sh", "-c", "pwd; exec cat"], Some(to));
        let Reply::CreateReply(r) = c.request(Request::Create(request)) else {
            panic!()
        };
        r.pane
    };
    let split = in_folder(&mut c, beside(first, false));
    assert_eq!(cwd(&mut c, split), dir);
    c.attach(split);
    c.see(split, dir);
    let tab = in_folder(&mut c, To::Session(first));
    assert_eq!(cwd(&mut c, tab), dir);
    // A folder that has gone is not used.
    std::fs::remove_dir(dir).unwrap();
    let last = in_folder(&mut c, beside(first, false));
    assert_eq!(cwd(&mut c, last), fx.dir.to_str().unwrap());
}

#[test]
fn closing_an_idle_shell_ends_it() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    let first = c.create("exec cat");
    // The login shell.
    let shell = c.create_at(&[], beside(first, false));
    assert_eq!(close(&mut c, shell), (Closed::Ended, 0));
    c.exit(shell);
    wait_for("it to leave", || {
        (shape(&mut c) == [[[first]]]).then_some(())
    });

    // What runs in the background does not count.
    let shell = c.create_at(&["/bin/sh"], To::NewSession(true));
    c.attach(shell);
    c.input(shell, b"sleep 1000 & echo B\"\"G\n");
    c.see(shell, "BG");
    settle();
    assert_eq!(close(&mut c, shell).0, Closed::Ended);
    c.exit(shell);
}

#[test]
fn closing_a_running_program_makes_it_a_session() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    let first = c.create("exec cat");
    let last = c.create("exec cat");
    let busy = c.create_at(&["/bin/sh"], beside(first, false));
    c.attach(busy);
    // The echo runs in front of the shell before the sleep does.
    c.input(busy, b"sh -c 'echo R\"\"UN; sleep 1000'\n");
    c.see(busy, "RUN");
    let (result, session) = close(&mut c, busy);
    assert_eq!(result, Closed::Kept);
    assert_eq!(shape(&mut c), [[[first]], [[busy]], [[last]]]);
    assert_eq!(c.sessions()[1].session, session);
    assert_eq!(heard(&mut c), c.sessions());
    assert_eq!(c.list()[2].session, session);
}

#[test]
fn closing_the_last_pane_while_running_changes_nothing() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    let pane = c.create_argv("p", &["sleep", "1000"]);
    let before = c.sessions();
    // Closing also looks up the program, which the pane's status then names.
    let events = |c: &Client| {
        let status = |e: &&pb::Event| matches!(e.kind, Some(Event::Status(_)));
        c.events().filter(|e| !status(e)).count()
    };
    let heard = events(&c);
    assert_eq!(close(&mut c, pane), (Closed::Kept, pane));
    assert_eq!(c.sessions(), before);
    assert_eq!(events(&c), heard);
}

#[test]
fn closing_a_command_that_is_not_a_shell_keeps_it() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    let first = c.create("exec cat");
    let cat = c.create_at(&["cat"], beside(first, false));
    let (result, session) = close(&mut c, cat);
    assert_eq!(result, Closed::Kept);
    assert_ne!(session, first);
    assert_eq!(shape(&mut c), [[[first]], [[cat]]]);
}

#[test]
fn two_clients_splitting_the_same_pane_both_succeed() {
    let fx = Fixture::new();
    let mut a = fx.connect();
    let mut b = fx.connect();
    let first = a.create("exec cat");
    let split = || Request::Create(create("/", &["cat"], Some(beside(first, false))));
    let ids = [a.send(split()), b.send(split())];
    for (c, id) in [&mut a, &mut b].into_iter().zip(ids) {
        let reply = c.until("a pane", |c| c.reply(id));
        assert!(matches!(reply, Reply::CreateReply(_)), "{reply:?}");
    }
    assert_eq!(shape(&mut a)[0][0].len(), 3);
}

#[test]
fn a_target_that_vanished_still_gives_a_session() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    let first = c.create("exec cat");
    let second = c.create("exec cat");
    // In one turn: the session is there when asked for, and gone before the
    // shell has started.
    let (create_id, asked) = c.prepare(Request::Create(create(
        "",
        &["cat"],
        Some(To::Session(second)),
    )));
    let (_, gone) = c.prepare(Request::Place(pb::Place {
        what: Some(pb::place::What::Pane(second)),
        target: Some(pb::Target {
            to: Some(beside(first, false)),
        }),
    }));
    c.write_frames(&[asked, gone]);
    let Reply::CreateReply(new) = c.until("the pane", |c| c.reply(create_id)) else {
        panic!("no pane")
    };
    assert_eq!(
        shape(&mut c),
        [vec![vec![first, second]], vec![vec![new.pane]]]
    );
    assert_eq!(c.list()[2].session, new.pane);
}

#[test]
fn closing_a_script_never_ends_it() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    let first = c.create("exec cat");
    // Its commands run in the shell's own process group.
    let body = "echo R\"\"UN; sleep 1000; :";
    let script = fx.dir.join("deploy.sh");
    std::fs::write(&script, body).unwrap();
    let script = script.to_str().unwrap();
    for argv in [
        &["/bin/sh", script][..],
        &["/bin/sh", "-c", body],
        &["bash", "-x", script],
        &["bash", "--norc", "-ec", body],
    ] {
        let pane = c.create_at(argv, beside(first, false));
        c.attach(pane);
        c.see(pane, "RUN");
        assert_eq!(close(&mut c, pane).0, Closed::Kept, "{argv:?}");
    }
}

#[test]
fn closing_a_shell_started_with_options_ends_it() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    let first = c.create("exec cat");
    let shell = c.create_at(&["bash", "--norc", "-i"], beside(first, false));
    assert_eq!(close(&mut c, shell).0, Closed::Ended);
    c.exit(shell);
}

#[test]
fn a_split_follows_a_shell_that_changed_folder() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    let sub = fx.dir.join("sub");
    std::fs::create_dir(&sub).unwrap();
    let sub = sub.to_str().unwrap();
    let shell = c.create_argv("s", &["/bin/sh"]);
    c.attach(shell);
    c.input(shell, format!("cd {sub} && echo O\"\"K\n").as_bytes());
    c.see(shell, "OK");
    let split = |c: &mut Client| {
        let request = create("", &["cat"], Some(beside(shell, false)));
        let Reply::CreateReply(r) = c.request(Request::Create(request)) else {
            panic!()
        };
        cwd(c, r.pane)
    };
    assert_eq!(split(&mut c), sub);
    // Deleted under it: the folder the pane started in.
    std::fs::remove_dir(sub).unwrap();
    assert_eq!(split(&mut c), "/");
}

#[test]
fn a_client_that_is_not_reading_ends_with_the_final_layout() {
    let fx = Fixture::new();
    let (mut slow, mut watch) = (fx.connect(), fx.connect());
    let first = watch.create("exec cat");
    let second = watch.create("exec cat");
    slow.list();
    let heard_before = slow.events().count();
    let rename = |session, name: &str| {
        Request::Rename(pb::Rename {
            what: Some(pb::rename::What::Session(session)),
            name: name.into(),
        })
    };
    // Replies it does not read, far more than its socket holds, so that what
    // follows stays queued.
    let mut frames: Vec<_> = (0..2000)
        .map(|_| slow.prepare(Request::List(pb::List {})).1)
        .collect();
    frames.push(slow.prepare(rename(first, "taken")).1);
    slow.write_frames(&frames);
    watch.until("the requests to be taken", |c| {
        c.events()
            .any(|e| matches!(&e.kind, Some(Event::Session(s)) if s.name == "taken"))
            .then_some(())
    });
    for name in ["one", "two", "three"] {
        watch.request(rename(first, name));
        watch.request(rename(second, name));
    }
    let new = watch.create("exec cat");
    watch.request(rename(new, "new"));
    for session in [new, second] {
        watch.request(Request::MoveSession(pb::MoveSession { session, index: 0 }));
    }
    let sessions = watch.sessions();
    assert_eq!(
        sessions.iter().map(|s| s.session).collect::<Vec<_>>(),
        [second, new, first]
    );
    assert_eq!(heard(&mut slow), sessions);
    // One for each renamed session, the new pane, its session as made and as
    // renamed, and one order.
    assert_eq!(slow.events().count() - heard_before, 6);
}

#[test]
fn closing_a_shell_with_a_stopped_program_keeps_it() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    let first = c.create("exec cat");
    let shell = c.create_at(&["/bin/sh"], beside(first, false));
    c.attach(shell);
    // As Ctrl-Z in an editor leaves it.
    c.input(shell, b"sleep 1000 & kill -STOP $!; echo B\"\"G\n");
    c.see(shell, "BG");
    settle();
    assert_eq!(close(&mut c, shell).0, Closed::Kept);
}

#[test]
fn a_return_just_sent_keeps_the_shell() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    let first = c.create("exec cat");
    let shell = c.create_at(&["/bin/sh"], beside(first, false));
    c.attach(shell);
    // The shell may not have started what it was given.
    c.input(shell, b"\r");
    assert_eq!(close(&mut c, shell).0, Closed::Kept);
    settle();
    assert_eq!(close(&mut c, shell).0, Closed::Ended);
    c.exit(shell);
}

#[test]
fn two_panes_change_places_and_their_weights_stay() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    let mut other = fx.connect();
    let first = c.create("exec cat");
    let second = c.create_at(&["cat"], beside(first, false));
    let away = c.create("exec cat");
    let split = c.sessions()[0].tabs[0].root.clone().unwrap();
    let Some(pb::node::Kind::Split(split)) = split.kind else {
        panic!()
    };
    let weights = pb::SetWeights {
        split: split.split,
        weights: vec![7000, 3000],
    };
    c.request(Request::SetWeights(weights));
    let swap = |pane, with| Request::Swap(pb::Swap { pane, with });
    let done = Reply::Done(pb::Done {});
    let placed = |c: &mut Client| -> Vec<u32> {
        let Some(pb::node::Kind::Split(s)) = c.sessions()[0].tabs[0].root.clone().unwrap().kind
        else {
            panic!()
        };
        s.children.iter().map(|n| n.weight).collect()
    };
    assert_eq!(c.request(swap(first, second)), done);
    assert_eq!(shape(&mut c), [vec![vec![second, first]], vec![vec![away]]]);
    assert_eq!(placed(&mut c), [7000, 3000]);
    // Across sessions, each pane takes the other's.
    assert_eq!(c.request(swap(away, second)), done);
    assert_eq!(shape(&mut c), [vec![vec![away, first]], vec![vec![second]]]);
    assert_eq!(placed(&mut c), [7000, 3000]);
    assert_eq!(heard(&mut other), c.sessions());
    let list = c.list();
    let of = |pane| list.iter().find(|p| p.pane == pane).unwrap().session;
    assert_eq!((of(away), of(second)), (first, away));
    for (request, code) in [
        (swap(999, first), "no_such_pane"),
        (swap(first, 999), "no_such_pane"),
        (swap(first, first), "bad_layout"),
    ] {
        assert_eq!(c.refused(request.clone()), code, "{request:?}");
    }
}

fn end_session(c: &mut Client, session: u32, force: bool) -> Vec<u32> {
    match c.request(Request::EndSession(pb::EndSession { session, force })) {
        Reply::EndSessionReply(r) => r.busy,
        other => panic!("{other:?}"),
    }
}

#[test]
fn a_session_with_a_busy_pane_is_ended_only_by_force() {
    let fx = Fixture::new();
    let mut c = fx.connect();
    let first = c.create("exec cat");
    let second = c.create_at(&["cat"], To::Session(first));
    let away = c.create("exec cat");
    settle();
    assert_eq!(end_session(&mut c, first, false), [first, second]);
    assert_eq!(c.list().len(), 3);
    assert_eq!(end_session(&mut c, first, true), Vec::<u32>::new());
    c.exit(first);
    c.exit(second);
    assert_eq!(c.list()[0].pane, away);
    assert_eq!(
        c.refused(Request::EndSession(pb::EndSession {
            session: 999,
            force: true
        })),
        "no_such_session"
    );
}
