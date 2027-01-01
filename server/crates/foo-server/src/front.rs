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
    fn a_name_with_spaces_and_parentheses_is_read_whole() {
        let front = parse(7, "7 (a) 1 (b)) S 1 7 7 34816 7 0 0").unwrap();
        assert_eq!((front.own, front.program.as_str()), (true, "a) 1 (b)"));
        assert!(!parse(7, "7 (sh) S 1 7 7 34816 9 0").unwrap().own);
        assert!(parse(7, "7 (sh) S 1").is_none());
    }
}
