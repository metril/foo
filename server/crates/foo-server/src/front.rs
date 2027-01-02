//! What a pane's program is, and whether it is the one in front.

use crate::text;

#[derive(Clone)]
pub struct Front {
    /// The pane's program itself is in front, and is a shell started to be typed at.
    pub shell: bool,
    /// The name of the program in front, cleaned; empty if it has gone.
    pub program: String,
}

/// Reads /proc. `None` if the pane's program has gone.
pub fn front(program_pid: u32) -> Option<Front> {
    let read = |pid: i64| {
        let stat = std::fs::read(format!("/proc/{pid}/stat")).ok()?;
        parse(&String::from_utf8_lossy(&stat))
    };
    let (group, name) = read(program_pid.into())?;
    let own = group == i64::from(program_pid);
    let program = match own {
        true => name,
        // The group's leader names it.
        false => read(group).map(|(_, name)| name).unwrap_or_default(),
    };
    let shell = own && is_shell(&program) && interactive(program_pid);
    Some(Front { shell, program })
}

/// Whether any process of the session that `program_pid` leads is stopped, as
/// by Ctrl-Z. Reads all of /proc.
pub fn has_stopped(program_pid: u32) -> bool {
    let Ok(processes) = std::fs::read_dir("/proc") else {
        return false;
    };
    processes.flatten().any(|entry| {
        let pid = entry.file_name();
        pid.as_encoded_bytes().iter().all(u8::is_ascii_digit)
            && std::fs::read(entry.path().join("stat"))
                .is_ok_and(|stat| stopped_in(&String::from_utf8_lossy(&stat), program_pid))
    })
}

/// Whether `stat` is of a stopped process in `session`.
fn stopped_in(stat: &str, session: u32) -> bool {
    let Some((_, rest)) = stat.rsplit_once(')') else {
        return false;
    };
    let mut fields = rest.split_ascii_whitespace();
    fields.next() == Some("T") && fields.nth(2).is_some_and(|s| s.parse() == Ok(session))
}

/// The foreground group and the name in `pid (name) state ppid pgrp session
/// tty tpgid ...`, where the name may hold spaces and parentheses.
fn parse(stat: &str) -> Option<(i64, String)> {
    let (head, rest) = stat.rsplit_once(')')?;
    let (_, name) = head.split_once('(')?;
    let group: i64 = rest.split_ascii_whitespace().nth(5)?.parse().ok()?;
    Some((group, text::clean(name, text::MAX_NAME)))
}

/// Whether the program was started to be typed at, not to run a script or a
/// command. One that cannot be read counts as running one.
pub fn interactive(program_pid: u32) -> bool {
    std::fs::read(format!("/proc/{program_pid}/cmdline")).is_ok_and(|c| only_options(&c))
}

/// The long options that give a shell nothing to run. Others may, as fish's
/// `--command=` does.
const HARMLESS: [&[u8]; 7] = [
    b"--login",
    b"--posix",
    b"--interactive",
    b"--norc",
    b"--noprofile",
    b"--no-rcs",
    b"--no-config",
];

/// Nothing follows the name in `cmdline` but options, none of them `-c`.
fn only_options(cmdline: &[u8]) -> bool {
    let Some(args) = cmdline.strip_suffix(b"\0") else {
        return false;
    };
    args.split(|&b| b == 0).skip(1).all(|arg| match arg {
        [b'-', b'-', ..] => HARMLESS.contains(&arg),
        [b'-' | b'+', short @ ..] => !short.contains(&b'c'),
        _ => false,
    })
}

pub fn is_shell(comm: &str) -> bool {
    matches!(
        comm,
        "sh" | "bash"
            | "zsh"
            | "fish"
            | "dash"
            | "ksh"
            | "mksh"
            | "ash"
            | "csh"
            | "tcsh"
            | "nu"
            | "xonsh"
            | "pwsh"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_shell_given_nothing_to_run_is_interactive() {
        for line in ["sh\0", "-bash\0--posix\0", "bash\0--norc\0-i\0+m\0"] {
            assert!(only_options(line.as_bytes()), "{line:?}");
        }
        for line in [
            "",
            "sh\0deploy.sh\0",
            "sh\0-c\0x\0",
            "bash\0-ec\0x\0",
            "bash\0-x\0script\0",
            "sh\0\0",
            "fish\0--command=x\0",
            "nu\0--commands=x\0",
            "bash\0--unknown\0",
        ] {
            assert!(!only_options(line.as_bytes()), "{line:?}");
        }
    }

    #[test]
    fn a_name_with_spaces_and_parentheses_is_read_whole() {
        let parsed = parse("7 (a) 1 (b)) S 1 7 7 34816 7 0 0").unwrap();
        assert_eq!(parsed, (7, "a) 1 (b)".into()));
        assert_eq!(parse("7 (sh) S 1 7 7 34816 9 0").unwrap().0, 9);
        assert!(parse("7 (sh) S 1").is_none());
    }
}
