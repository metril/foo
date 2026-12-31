//! Survival across a restart of the unit that started the holder. Uses only
//! units it creates, with unique names, and is reported as skipped when there
//! is no user service manager.

mod common;

use std::fs;
use std::process::Command;

use common::*;
use foo_hold::Scope;
use libtest_mimic::{Arguments, Trial};

fn systemctl(args: &[&str]) -> std::process::Output {
    Command::new("systemctl")
        .arg("--user")
        .args(args)
        .output()
        .expect("systemctl")
}

/// A scope is only used when the user also has linger.
fn has_user_manager() -> bool {
    let uid = rustix::process::getuid().as_raw().to_string();
    std::env::var_os("FOO_TEST_NO_SYSTEMD").is_none()
        && Command::new("loginctl")
            .args(["show-user", &uid, "--property=Linger"])
            .output()
            .is_ok_and(|o| o.stdout.starts_with(b"Linger=yes"))
        && Command::new("systemctl")
            .args(["--user", "show", "--property=Version"])
            .output()
            .is_ok_and(|o| o.status.success())
}

struct Unit(String);

impl Drop for Unit {
    fn drop(&mut self) {
        systemctl(&["stop", &self.0]);
        systemctl(&["reset-failed", &self.0]);
    }
}

fn restarting_the_parent_unit_keeps_the_program() {
    let fx = Fixture::new();
    let id = fx.dir.file_name().unwrap().to_str().unwrap();
    let unit = Unit(format!("foo-test-{id}.service"));
    let report = fx.path("report");
    let started = Command::new("systemd-run")
        .args([
            "--user",
            "--quiet",
            "--collect",
            &format!("--unit={}", unit.0),
            "--",
        ])
        .args([BIN, "server", fx.dir.to_str().unwrap(), "p1", "auto"])
        .arg(&report)
        .status()
        .expect("systemd-run");
    assert!(started.success());

    let line = wait_file(&report);
    let f: Vec<&str> = line.split_whitespace().collect();
    assert_eq!(f[0], "spawned", "{line}");
    let (child, holder): (u32, u32) = (f[1].parse().unwrap(), f[2].parse().unwrap());
    let scope = f.get(3).unwrap_or_else(|| panic!("no scope: {line}"));
    let cgroup = fs::read_to_string(format!("/proc/{holder}/cgroup")).unwrap();
    assert!(cgroup.contains(scope), "{cgroup} lacks {scope}");

    fs::remove_file(&report).unwrap();
    assert!(systemctl(&["restart", &unit.0]).status.success());
    let line = wait_file(&report);
    assert_eq!(line, format!("adopted {child}\n"));
    assert!(alive(child) && alive(holder));

    // Stopping the parent for good changes nothing either.
    assert!(systemctl(&["stop", &unit.0]).status.success());
    assert!(alive(child) && alive(holder));

    // The scope goes away with the holder.
    drop(fx);
    wait_for("scope to be collected", || {
        let out = systemctl(&["show", "--property=ActiveState", scope]);
        (out.stdout.starts_with(b"ActiveState=inactive")).then_some(())
    });
}

/// An out-of-memory kill inside a pane must take only the program that grew.
/// The limit is set on this test's own transient scope, and the program that
/// grows also stops by itself.
fn an_oom_kill_leaves_the_pane() {
    let fx = Fixture::new();
    let go = fx.path("go");
    let mut spec = fx.spec(
        "p1",
        &[
            "/bin/sh",
            "-c",
            &format!(
                "while [ ! -e {} ]; do sleep 0.02; done; {BIN} hog; \
                 echo survived $?; exec sleep 30",
                go.display()
            ),
        ],
    );
    spec.scope = Scope::Auto;
    let h = foo_hold::spawn(&spec).expect("spawn");
    let unit = h.scope_unit.clone().expect("no scope");
    let policy = systemctl(&["show", "--property=OOMPolicy", &unit]);
    assert_eq!(
        String::from_utf8_lossy(&policy.stdout),
        "OOMPolicy=continue\n"
    );

    let capped = systemctl(&[
        "set-property",
        "--runtime",
        &unit,
        "MemoryMax=64M",
        "MemorySwapMax=0",
    ]);
    assert!(capped.status.success(), "cannot cap {unit}");
    let cgroup = fs::read_to_string(format!("/proc/{}/cgroup", h.holder_pid)).unwrap();
    let root = format!("/sys/fs/cgroup{}", cgroup.trim().trim_start_matches("0::"));
    // Never start the memory hog unless the cap is really in place.
    for (file, value) in [("memory.max", "67108864"), ("memory.swap.max", "0")] {
        wait_for(file, || {
            (fs::read_to_string(format!("{root}/{file}")).ok()?.trim() == value).then_some(())
        });
    }
    let mut client = connect(&h);
    fs::write(go, "").unwrap();
    // 137: killed by SIGKILL.
    read_until(&mut client, 0, |s| text(s).contains("survived 137"));
    // The service manager learns of the kill on its own time, so watch the
    // pane for a while: an observation window, not synchronisation.
    let end = std::time::Instant::now() + std::time::Duration::from_secs(1);
    while std::time::Instant::now() < end {
        assert!(alive(h.holder_pid) && alive(h.child_pid), "pane was killed");
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
}

fn main() {
    let args = Arguments::from_args();
    let skip = !has_user_manager();
    let trial = |name, test: fn()| {
        Trial::test(name, move || {
            test();
            Ok(())
        })
        .with_ignored_flag(skip)
    };
    let tests = vec![
        trial(
            "restarting_the_parent_unit_keeps_the_program",
            restarting_the_parent_unit_keeps_the_program,
        ),
        trial("an_oom_kill_leaves_the_pane", an_oom_kill_leaves_the_pane),
    ];
    libtest_mimic::run(&args, tests).exit();
}
