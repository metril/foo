//! What a pane's program is, and whether it is the one in front.

use crate::text;

pub struct Front {
    /// The pane's program itself is in front.
    pub own: bool,
    /// The program's name, cleaned.
    pub program: String,
}

/// Reads /proc once. `None` if the program has gone.
pub fn front(program_pid: u32) -> Option<Front> {
    let stat = std::fs::read(format!("/proc/{program_pid}/stat")).ok()?;
    parse(program_pid, &String::from_utf8_lossy(&stat))
}

/// `pid (name) state ppid pgrp session tty tpgid ...`, where the name may
/// hold spaces and parentheses.
fn parse(pid: u32, stat: &str) -> Option<Front> {
    let (head, rest) = stat.rsplit_once(')')?;
    let (_, name) = head.split_once('(')?;
    let group: i64 = rest.split_ascii_whitespace().nth(5)?.parse().ok()?;
    Some(Front {
        own: group == i64::from(pid),
        program: text::clean(name, text::MAX_NAME),
    })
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
        let front = parse(7, "7 (a) 1 (b)) S 1 7 7 34816 7 0 0").unwrap();
        assert_eq!((front.own, front.program.as_str()), (true, "a) 1 (b)"));
        assert!(!parse(7, "7 (sh) S 1 7 7 34816 9 0").unwrap().own);
        assert!(parse(7, "7 (sh) S 1").is_none());
    }
}
