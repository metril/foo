//! Survival across a restart of the unit that started the holder. Uses only
//! units it creates, with unique names, and is reported as skipped when there
//! is no user service manager.

mod common;

use std::fs;
use std::process::Command;

use common::*;
use libtest_mimic::{Arguments, Trial};

fn systemctl(args: &[&str]) -> std::process::Output {
    Command::new("systemctl")
        .arg("--user")
        .args(args)
        .output()
        .expect("systemctl")
}

fn has_user_manager() -> bool {
    std::env::var_os("FOO_TEST_NO_SYSTEMD").is_none()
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

fn main() {
    let args = Arguments::from_args();
    let test = Trial::test("restarting_the_parent_unit_keeps_the_program", || {
        restarting_the_parent_unit_keeps_the_program();
        Ok(())
    })
    .with_ignored_flag(!has_user_manager());
    libtest_mimic::run(&args, vec![test]).exit();
}
