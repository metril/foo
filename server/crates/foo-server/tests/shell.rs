//! Shell integration, in real shells started as login shells, each beside one
//! with it turned off. A shell that is not installed is skipped, except in CI.
//! `FOO_TEST_BASH`, `FOO_TEST_ZSH` and `FOO_TEST_FISH` name others than those
//! on `PATH`; `FOO_TEST_ONLY` leaves out the rest.

mod common;

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use common::*;
use foo_proto::pb;

#[derive(Clone, Copy, PartialEq, Debug)]
enum Kind {
    Bash,
    Zsh,
    Fish,
}
use Kind::{Bash, Fish, Zsh};

impl Kind {
    fn name(self) -> &'static str {
        match self {
            Bash => "bash",
            Zsh => "zsh",
            Fish => "fish",
        }
    }

    fn find(self) -> Option<PathBuf> {
        let name = self.name();
        let only = std::env::var("FOO_TEST_ONLY").unwrap_or_default();
        if !only.is_empty() && only != name {
            return None;
        }
        let named = std::env::var_os(format!("FOO_TEST_{}", name.to_uppercase()));
        let found = named.map(PathBuf::from).or_else(|| {
            std::env::split_paths(&std::env::var_os("PATH")?)
                .map(|d| d.join(name))
                .find(|p| p.is_file())
        });
        assert!(
            found.is_some() || std::env::var_os("CI").is_none(),
            "{name} is not installed"
        );
        if found.is_none() {
            eprintln!("skipped: {name} is not installed");
        }
        found
    }
}

/// A server whose login shell is `path`, with its own home and settings.
struct Host {
    fx: Fixture,
    kind: Kind,
    path: PathBuf,
}

impl Host {
    fn new(kind: Kind, path: &Path) -> Self {
        Self::stopped(kind, path).started(&[])
    }

    fn stopped(kind: Kind, path: &Path) -> Self {
        let fx = Fixture::stopped();
        for dir in ["h", "c", "o"] {
            fs::create_dir(fx.dir.join(dir)).unwrap();
        }
        let host = Host {
            fx,
            kind,
            path: path.into(),
        };
        // A home with no startup file is a new account's, and left alone.
        match kind {
            Bash => host.file(".profile", ""),
            Zsh => host.file(".zshrc", ""),
            Fish => {}
        }
        if kind == Zsh {
            // Ubuntu's zshrc would ask about folders it does not trust.
            host.file(".zshenv", "skip_global_compinit=1\n");
        }
        host
    }

    fn started(mut self, env: &[(&str, &str)]) -> Self {
        let (home, config) = (self.home(), self.fx.dir.join("c"));
        let path = self.path.clone();
        self.fx.start_with(|command| {
            command
                .env("SHELL", path)
                .env("HOME", home)
                .env("FOO_CONFIG_DIR", config)
                .env("LANG", "C.UTF-8")
                .envs(env.iter().copied());
        });
        self
    }

    fn home(&self) -> PathBuf {
        self.fx.dir.join("h")
    }

    /// A file outside the home, for a shell to write to.
    fn out(&self, name: &str) -> PathBuf {
        self.fx.dir.join("o").join(name)
    }

    fn read(&self, name: &str) -> String {
        fs::read_to_string(self.out(name)).unwrap_or_else(|e| panic!("{name}: {e}"))
    }

    fn file(&self, name: &str, text: &str) {
        let path = self.home().join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let out = self.fx.dir.join("o");
        fs::write(path, text.replace("$OUT", out.to_str().unwrap())).unwrap();
    }

    fn integration(&self, on: bool) {
        let text = format!("shell_integration = {on}\n");
        fs::write(self.fx.dir.join("c/config.toml"), text).unwrap();
    }

    fn open(&self) -> Term {
        let mut c = self.fx.connect();
        let cwd = self.home();
        let reply = c.request(Request::Create(create(cwd.to_str().unwrap(), &[], None)));
        let pane = match reply {
            Reply::CreateReply(r) => r.pane,
            other => panic!("{other:?}"),
        };
        c.attach(pane);
        Term { c, pane, synced: 0 }
    }
}

struct Term {
    c: Client,
    pane: u32,
    synced: u32,
}

impl Term {
    fn send(&mut self, text: &str) {
        self.c.input(self.pane, text.as_bytes());
    }

    /// Run `line` and wait until the shell has run the one after it.
    fn run(&mut self, line: &str) {
        self.send(&format!("{line}\r"));
        self.sync();
    }

    /// Run a line that takes the shell's place, and what was typed with it.
    fn replace(&mut self, line: &str) {
        self.send(&format!("{line}\r"));
        self.c.listen(Duration::from_millis(500));
        self.sync();
    }

    fn sync(&mut self) {
        self.synced += 1;
        let n = self.synced;
        // The typed line does not match what it prints.
        self.send(&format!("echo S\"\"{n}Y\r"));
        self.c.see(self.pane, &format!("S{n}Y"));
        // And the marks that follow it, for as long as one is owed.
        let end = Instant::now() + Duration::from_secs(2);
        self.c.listen(Duration::from_millis(50));
        while !self.closed() && Instant::now() < end {
            self.c.listen(Duration::from_millis(50));
        }
    }

    fn output(&self) -> &[u8] {
        &self.c.panes[&self.pane].output
    }

    /// The OSC 133 marks so far, with the status of a `D`.
    fn marks(&self) -> Vec<String> {
        String::from_utf8_lossy(self.output())
            .split("\x1b]133;")
            .skip(1)
            .map(|rest| {
                let mark = rest.split(['\x07', '\x1b']).next().unwrap();
                let mut fields = mark.split(';');
                let letter = fields.next().unwrap();
                match (letter, fields.next()) {
                    ("D", Some(status)) => format!("D;{status}"),
                    _ => letter.to_owned(),
                }
            })
            .collect()
    }

    /// Every command that was opened has been closed, before the next.
    fn closed(&self) -> bool {
        let mut open = false;
        for mark in self.marks() {
            match &mark[..1] {
                "C" if open => return false,
                "C" => open = true,
                "D" => open = false,
                _ => {}
            }
        }
        !open
    }

    fn commands(&self) -> usize {
        self.marks().iter().filter(|m| *m == "C").count()
    }

    fn close(&mut self) -> pb::close_reply::Result {
        let pane = self.pane;
        match self.c.request(Request::Close(pb::Close { pane })) {
            Reply::CloseReply(r) => r.result(),
            other => panic!("{other:?}"),
        }
    }
}

fn each(test: impl Fn(Kind, &Path)) {
    for kind in [Bash, Zsh, Fish] {
        if let Some(path) = kind.find() {
            eprintln!("{kind:?}: {}", path.display());
            test(kind, &path);
        }
    }
}

/// Whether the shell marks its commands without our help, as fish 4 does.
fn marks_itself(kind: Kind, path: &Path) -> bool {
    kind == Fish && {
        let out = std::process::Command::new(path).arg("--version").output();
        !String::from_utf8_lossy(&out.unwrap().stdout).contains("version 3.")
    }
}

fn find(all: &[u8], part: &str) -> usize {
    all.windows(part.len())
        .position(|w| w == part.as_bytes())
        .unwrap_or_else(|| panic!("no {part:?} in {:?}", String::from_utf8_lossy(all)))
}

#[test]
fn marks_surround_a_command_and_carry_its_status() {
    each(|kind, path| {
        let host = Host::new(kind, path);
        let mut t = host.open();
        t.sync();
        t.run("false");
        t.run("echo OUT\"\"PUT");
        t.run("sh -c 'exit 7'");
        let marks = t.marks();
        for d in ["D;1", "D;7"] {
            assert!(marks.iter().any(|m| m == d), "{kind:?} {marks:?}");
        }
        assert!(t.closed(), "{kind:?} {marks:?}");
        // Prompt, command line, output, end.
        let at = marks.iter().position(|m| m == "D;1").unwrap();
        // bash marks its later prompts with P.
        let prompt = if kind == Bash { "P" } else { "A" };
        assert_eq!(
            (&*marks[at - 1], &*marks[at + 1]),
            ("C", prompt),
            "{marks:?}"
        );
        // fish 3 is given no B.
        if kind != Fish || marks_itself(kind, path) {
            assert_eq!(marks[at + 2], "B", "{marks:?}");
        }
        let all = t.output();
        let output = find(all, "OUTPUT");
        let before = &all[..output];
        let c = String::from_utf8_lossy(before).rfind("]133;C");
        let d = String::from_utf8_lossy(before).rfind("]133;D");
        assert!(c > d, "{kind:?}");
        find(&all[output..], "]133;D;0");
        // The server heard the same.
        let info = t.c.list().into_iter().find(|p| p.pane == t.pane).unwrap();
        let command = info.status.unwrap().command.unwrap();
        assert_eq!(command.exit, Some(0), "{kind:?}");
    });
}

#[test]
fn the_folder_is_reported() {
    each(|kind, path| {
        let host = Host::new(kind, path);
        let folder = host.home().join("a b%ü");
        fs::create_dir(&folder).unwrap();
        let mut t = host.open();
        t.run("cd 'a b%ü'");
        let pane = t.pane;
        let info = t.c.list().into_iter().find(|p| p.pane == pane).unwrap();
        assert_eq!(info.cwd, folder.to_str().unwrap(), "{kind:?}");
        t.run("cd ..");
        let info = t.c.list().into_iter().find(|p| p.pane == pane).unwrap();
        assert_eq!(info.cwd, host.home().to_str().unwrap(), "{kind:?}");
    });
}

/// What a shell can tell about itself, sorted.
fn environment(host: &Host, on: bool) -> BTreeSet<String> {
    host.integration(on);
    let name = if on { "on" } else { "off" };
    let file = host.out(name);
    let file = file.to_str().unwrap();
    let dump = match host.kind {
        Bash => {
            "{ echo \"status=$?\"; env; set -o; shopt; echo \"H=${HISTFILE-} $HISTSIZE $HISTFILESIZE M=$MAILCHECK\"; \
             echo \"E=${ENV-unset} $-\"; alias; trap -p; echo \"0=$0 $#\"; \
             bash -c 'env; set -o'; }"
        }
        Zsh => {
            "{ echo \"status=$?\"; env; setopt; echo \"H=${HISTFILE-}\"; \
             echo \"Z=${ZDOTDIR-unset} $options[login] $0 $#\"; alias; zsh -c 'env; setopt'; }"
        }
        Fish => {
            "begin; echo status=$status; env; status is-login; echo login=$status; \
             set -S XDG_DATA_DIRS; fish -c env; end"
        }
    };
    let mut t = host.open();
    // The first command, so that `$?` is the startup files'.
    t.run(&format!("{dump} > {file} 2>&1"));
    host.read(name)
        .lines()
        // fish also tells what a variable was when it started.
        .filter(|l| !l.starts_with("_=") && !l.starts_with("FOO_PANE="))
        .filter(|l| !l.contains("originally inherited"))
        .map(str::to_owned)
        .collect()
}

#[test]
fn the_environment_is_as_without_foo() {
    each(|kind, path| {
        for given in [false, true] {
            let host = Host::stopped(kind, path);
            let zd = host.home().join("zd");
            let mut env = vec![];
            if given {
                host.file("zd/.zshenv", "skip_global_compinit=1\n");
                host.file("zd/.zshrc", "");
                env = vec![
                    ("ZDOTDIR", zd.to_str().unwrap()),
                    ("ENV", "/nonexistent/env"),
                    ("HISTFILE", "/nonexistent/history"),
                    ("XDG_DATA_DIRS", "/usr/share:/nonexistent"),
                ];
            }
            // The status of the last startup file.
            match kind {
                Bash => host.file(".profile", "(exit 3)\n"),
                Zsh => host.file(".zlogin", "(exit 3)\n"),
                Fish => {}
            }
            if given && kind == Zsh {
                host.file("zd/.zlogin", "(exit 3)\n");
            }
            let host = host.started(&env);
            let (on, off) = (environment(&host, true), environment(&host, false));
            let differ: Vec<_> = on.symmetric_difference(&off).collect();
            assert!(differ.is_empty(), "{kind:?} given {given}: {differ:?}");
        }
    });
}

#[test]
fn startup_files_run_once_in_order() {
    each(|kind, path| {
        let host = Host::new(kind, path);
        let say = |name: &str| format!("echo {name} >> $OUT/order\n");
        let (files, expected): (&[&str], &str) = match kind {
            Bash => (
                &[".bash_profile", ".bash_login", ".profile", ".bashrc"],
                ".bash_profile .bashrc",
            ),
            Zsh => (
                &[".zshenv", ".zprofile", ".zshrc", ".zlogin"],
                ".zshenv .zprofile .zshrc .zlogin",
            ),
            Fish => (
                &[".config/fish/conf.d/a.fish", ".config/fish/config.fish"],
                ".config/fish/conf.d/a.fish .config/fish/config.fish",
            ),
        };
        for name in files {
            let mut text = say(name);
            if *name == ".bash_profile" {
                text.push_str(". ~/.bashrc\n");
            }
            host.file(name, &text);
        }
        for on in [true, false] {
            let _ = fs::remove_file(host.out("order"));
            host.integration(on);
            let mut t = host.open();
            t.sync();
            let order: Vec<_> = host.read("order").lines().map(str::to_owned).collect();
            assert_eq!(order.join(" "), expected, "{kind:?} {on}");
        }
    });
}

#[derive(Clone, Copy, PartialEq)]
enum Marks {
    /// Commands are marked.
    Yes,
    /// The shell is left as it is.
    No,
}

/// Startup files that could trip a script, as `(file, text, marks)`.
fn odd(kind: Kind) -> Vec<(&'static str, &'static str, Marks)> {
    use Marks::{No, Yes};
    match kind {
        Bash => vec![
            (".profile", "set -u\n", Yes),
            (".profile", "set -e\n[ -f /nonexistent ] && true\n", Yes),
            (".profile", "exec /bin/sh\n", No),
            (".profile", "command -v zsh >/dev/null && exec zsh -f\n", No),
            (".profile", "PROMPT_COMMAND='seen=\"$seen $?\"'\n", Yes),
            (".profile", "PROMPT_COMMAND=('seen=\"$seen $?\"' :)\n", Yes),
            (".profile", "PROMPT_COMMAND='true;'\nPS0='ps0 '\n", Yes),
            (".profile", "bash_preexec_imported=1\ntrap ':' DEBUG\n", Yes),
            (".profile", "trap ':' DEBUG\n", No),
            (
                ".profile",
                "shopt -s expand_aliases\nalias builtin=false printf=false local=false return=false\n",
                Yes,
            ),
            (".profile", "printf() { :; }\n", Yes),
            (".profile", "export PROMPT_COMMAND=:\n", No),
            (".profile", "shopt -u promptvars\n", No),
            (".profile", "set -a\n", No),
            (".profile", "IFS=/\n", Yes),
            (".profile", "set -o noclobber\n", Yes),
        ],
        Zsh => vec![
            (".zshrc", "setopt ksharrays shwordsplit nounset\n", Yes),
            (".zshenv", "setopt ksharrays shwordsplit nounset\n", Yes),
            (".zshrc", "exec /bin/sh\n", No),
            (".zshenv", "exec /bin/sh\n", No),
            // A theme that takes the hooks over.
            (".zshrc", "mine() { : }\nprecmd_functions=(mine)\n", No),
            (".zshenv", "ZDOTDIR=$HOME/elsewhere\n", Yes),
            // An instant prompt, holding the output back until the first one.
            (
                ".zshrc",
                "exec 3>&1 >$OUT/held\nheld() { exec >&3 3>&-; precmd_functions=(${precmd_functions:#held}) }\nprecmd_functions+=(held)\n",
                Yes,
            ),
            (".zshrc", "unsetopt prompt_percent\n", Yes),
            (".zshrc", "precmd() { PS1='%# ' }\n", Yes),
            (".zshrc", "alias -g builtin=false print=false\n", Yes),
            (
                ".zshenv",
                "alias builtin=false unset=false export=false\n",
                Yes,
            ),
            (".zshrc", "export PS1\n", Yes),
            (".zshrc", "setopt noclobber warncreateglobal\n", Yes),
        ],
        Fish => vec![
            (".config/fish/config.fish", "exec /bin/sh\n", No),
            (
                ".config/fish/config.fish",
                "function fish_prompt; echo -n '> '; end\n",
                Yes,
            ),
            // Yours by our name is read instead, so the shell is left alone.
            (".config/fish/conf.d/foo.fish", "true\n", No),
        ],
    }
}

#[test]
fn odd_startup_files_still_give_a_shell_bash() {
    odd_startup_files(Bash);
}

#[test]
fn odd_startup_files_still_give_a_shell_zsh() {
    odd_startup_files(Zsh);
}

#[test]
fn odd_startup_files_still_give_a_shell_fish() {
    odd_startup_files(Fish);
}

fn odd_startup_files(only: Kind) {
    each(|kind, path| {
        if kind != only {
            return;
        }
        for (file, text, marks) in odd(kind) {
            let host = Host::new(kind, path);
            host.file(file, text);
            if text.contains("elsewhere") {
                host.file("elsewhere/.zshrc", "echo there > $OUT/there\n");
            }
            eprintln!("{file}: {text:?}");
            let mut t = host.open();
            if text.contains("exec") {
                t.c.listen(Duration::from_millis(500));
            }
            t.sync();
            // Under `set -e` a failing command ends the shell, Foo or not.
            let fails = !text.contains("set -e");
            if fails {
                t.run("false");
            }
            t.run("true");
            let seen = t.marks();
            let context = format!("{kind:?} {text:?} {seen:?}");
            assert!(t.closed(), "{context}");
            // fish 4 marks its commands whatever we do.
            if !marks_itself(kind, path) {
                match marks {
                    Marks::Yes => {
                        assert!(!fails || seen.iter().any(|m| m == "D;1"), "{context}");
                        assert!(seen.iter().any(|m| m == "D;0"), "{context}");
                    }
                    Marks::No => assert_eq!(t.commands(), 0, "{context}"),
                }
            }
            if text.contains("elsewhere") {
                assert_eq!(host.read("there"), "there\n");
            }
            if text.contains("seen=") {
                let file = host.out("seen");
                t.run(&format!("echo \"$seen\" > {}", file.display()));
                // The user's hook sees each command's status.
                assert!(host.read("seen").contains(" 1 "), "{context}");
            }
            // Nothing of ours complains.
            let all = String::from_utf8_lossy(t.output());
            assert!(!all.contains("_foo"), "{context}: {all}");
        }
    });
}

#[test]
fn what_takes_the_hooks_out_leaves_no_command_open() {
    each(|kind, path| {
        let lines: &[&str] = match kind {
            Bash => &[
                "PROMPT_COMMAND=:",
                "unset PROMPT_COMMAND; PROMPT_COMMAND=()",
            ],
            Zsh => &["precmd_functions=()"],
            Fish => return,
        };
        let host = Host::new(kind, path);
        let mut t = host.open();
        t.sync();
        t.run(lines[0]);
        t.run("true");
        t.run("true");
        let marks = t.marks();
        match kind {
            // The first element was replaced; the last still closes.
            Bash => assert!(t.closed(), "{marks:?}"),
            // Only the command that did it is left open.
            _ => assert_eq!(t.commands(), 2, "{marks:?}"),
        }
    });
}

#[test]
fn what_replaces_the_shell_is_not_a_command() {
    each(|kind, path| {
        if kind == Bash {
            return;
        }
        let host = Host::new(kind, path);
        let mut t = host.open();
        t.sync();
        t.run("true");
        let before = t.commands();
        t.replace("exec /bin/sh");
        if !marks_itself(kind, path) {
            assert_eq!(t.commands(), before, "{kind:?} {:?}", t.marks());
        }
    });
}

#[test]
fn an_empty_line_and_ctrl_c_do_not_open_a_command() {
    each(|kind, path| {
        let host = Host::new(kind, path);
        let mut t = host.open();
        t.sync();
        let before = t.commands();
        for keys in ["\r", "\r", "\x03", "abc", "\x03"] {
            t.send(keys);
            t.c.listen(Duration::from_millis(300));
        }
        t.sync();
        assert_eq!(t.commands(), before + 1, "{kind:?} {:?}", t.marks());
        assert!(t.closed(), "{kind:?} {:?}", t.marks());
    });
}

#[test]
fn a_multi_line_prompt_and_a_pasted_block_work() {
    each(|kind, path| {
        let host = Host::new(kind, path);
        match kind {
            Bash => host.file(".profile", "PS1=$'top\\n\\\\$ '\n"),
            Zsh => host.file(".zshrc", "PS1=$'top\\n%# '\n"),
            Fish => host.file(
                ".config/fish/config.fish",
                "function fish_prompt; printf 'top\\n> '; end\n",
            ),
        }
        let mut t = host.open();
        t.sync();
        t.send("\x1b[200~false\necho P\"\"Q\x1b[201~\r");
        t.c.see(t.pane, "PQ");
        t.sync();
        find(t.output(), "top");
        assert!(t.closed(), "{kind:?} {:?}", t.marks());
        assert!(t.commands() >= 2, "{kind:?} {:?}", t.marks());
    });
}

#[test]
fn a_child_shell_is_not_integrated() {
    each(|kind, path| {
        if marks_itself(kind, path) {
            return;
        }
        let host = Host::new(kind, path);
        let mut t = host.open();
        t.sync();
        let from = t.marks().len();
        t.send(&format!("{} -i\r", kind.name()));
        t.send("false\rexit\r");
        t.sync();
        // The command that ran it, then the one that waited.
        let marks = t.marks();
        let first = marks[from..].iter().position(|m| m == "C").unwrap();
        assert!(marks[from + first + 1].starts_with("D;"), "{marks:?}");
    });
}

/// Every file under `dir`.
fn files(dir: &Path, under: &Path, into: &mut BTreeSet<PathBuf>) {
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        into.insert(path.strip_prefix(under).unwrap().into());
        if path.is_dir() && !path.is_symlink() {
            files(&path, under, into);
        }
    }
}

#[test]
fn nothing_is_written_to_the_home_folder() {
    each(|kind, path| {
        let written = |on: bool| {
            let host = Host::new(kind, path);
            host.integration(on);
            let mut t = host.open();
            t.run("cd /");
            t.send("exit\r");
            t.c.exit(t.pane);
            let mut all = BTreeSet::new();
            files(&host.home(), &host.home(), &mut all);
            // fish names its temporary files at random, and fills its cache
            // while it pleases.
            all.retain(|p| {
                let p = p.to_string_lossy();
                !p.contains("fish_variables.") && !p.contains("generated_completions/")
            });
            all
        };
        assert_eq!(written(true), written(false), "{kind:?}");
    });
}

#[test]
fn turned_off_means_untouched() {
    each(|kind, path| {
        let host = Host::new(kind, path);
        host.integration(false);
        let mut t = host.open();
        t.run(&format!("env > {}", host.out("env").display()));
        let env = host.read("env");
        let runtime = host.fx.runtime().join("shell");
        assert!(!env.contains(runtime.to_str().unwrap()), "{env}");
        assert!(!env.lines().any(|l| l.starts_with("_foo")), "{env}");
        if !marks_itself(kind, path) {
            assert_eq!(t.marks(), Vec::<String>::new());
        }
    });
}

/// bash-preexec's installer counts on being the last thing run at the first
/// prompt: what follows it is taken for the first command.
#[test]
fn an_installer_waiting_for_the_first_prompt_stays_last() {
    let Some(path) = Bash.find() else { return };
    for before in ["", "PROMPT_COMMAND=true\n"] {
        let host = Host::new(Bash, &path);
        host.file(
            ".profile",
            &format!(
                "{before}__bp_install() {{ :; }}\n__bp_install_string='__bp_install \"$_\"'\n\
                 PROMPT_COMMAND+=$'\\n'$__bp_install_string\n"
            ),
        );
        let mut t = host.open();
        t.sync();
        t.run("declare -p PROMPT_COMMAND > $HOME/hooks");
        let hooks = fs::read_to_string(host.home().join("hooks")).unwrap();
        let (ours, installer) = (hooks.find("_foo_after"), hooks.find("__bp_install "));
        assert!(ours.is_some() && ours < installer, "{hooks}");
        assert_eq!(hooks.matches("_foo_after").count(), 1, "{hooks}");
        let all = String::from_utf8_lossy(t.output());
        assert!(!all.contains("not a valid identifier"), "{all}");
    }
}

/// What the server would show a client that attaches now.
fn screen(host: &Host, pane: u32, cols: u32, rows: u32) -> String {
    let mut c = host.fx.connect();
    c.attach_with(pb::Attach {
        cols,
        rows,
        ..attach(pane)
    });
    screen_text(&c.panes[&pane]).unwrap_or_default()
}

/// The server's screen knows the marks and the page does not, so they must
/// move nothing: output without a newline keeps the prompt on its line.
#[test]
fn a_prompt_mark_moves_nothing_on_the_server_screen() {
    for kind in [Bash, Zsh] {
        let Some(path) = kind.find() else { continue };
        let host = Host::new(kind, &path);
        match kind {
            Bash => host.file(".profile", "PS1='> '\n"),
            _ => host.file(".zshrc", "PS1='> '\nunsetopt prompt_sp prompt_cr\n"),
        }
        let mut t = host.open();
        t.sync();
        t.run("printf abc");
        let seen = screen(&host, t.pane, 80, 24);
        assert!(seen.contains("abc> "), "{kind:?} {seen:?}");
    }
}

/// A prompt theme may send the same marks as well.
#[test]
fn marks_sent_twice_still_give_the_status() {
    let Some(path) = Zsh.find() else { return };
    let host = Host::new(Zsh, &path);
    host.file(
        ".zshrc",
        "precmd() { print -n \"\\e]133;D;$?\\a\\e]133;A\\a\" }\n\
         preexec() { print -n '\\e]133;C\\a' }\n",
    );
    let mut t = host.open();
    t.sync();
    t.send("sh -c 'exit 7'\r");
    let pane = t.pane;
    t.c.until("the status", |c| {
        c.events()
            .filter(|e| e.pane == pane)
            .filter_map(|e| match &e.kind {
                Some(Event::Status(s)) => s.command.as_ref(),
                _ => None,
            })
            .last()
            .filter(|c| c.exit == Some(7) && c.ended_ms.is_some())
            .map(|_| ())
    });
    t.sync();
    let marks = t.marks();
    assert_eq!(marks.iter().filter(|m| *m == "D;7").count(), 2, "{marks:?}");
}

#[test]
fn an_unwritable_runtime_still_opens_a_shell() {
    each(|kind, path| {
        let host = Host::stopped(kind, path);
        // A file where the scripts' folder goes.
        fs::create_dir(host.fx.runtime()).unwrap();
        fs::write(host.fx.runtime().join("shell"), "").unwrap();
        let host = host.started(&[]);
        let mut t = host.open();
        t.sync();
        if !marks_itself(kind, path) {
            assert_eq!(t.marks(), Vec::<String>::new());
        }
    });
}

#[test]
fn close_ends_an_idle_shell_and_keeps_a_running_command() {
    each(|kind, path| {
        let host = Host::new(kind, path);
        let mut idle = host.open();
        idle.sync();
        assert_eq!(idle.close(), pb::close_reply::Result::Ended, "{kind:?}");
        // Builtins, so that the shell itself stays in front. fish 4 marks the
        // prompt of its own `read`, which ends the command for it.
        let lines: &[(&str, &str)] = match kind {
            Fish => &[("while true; end", "\x03")],
            _ => &[
                ("read x", "go\r"),
                ("while :; do read x && break; done", "go\r"),
            ],
        };
        for &(line, end) in lines {
            let mut t = host.open();
            t.sync();
            t.send(&format!("{line}\r"));
            let pane = t.pane;
            t.c.until("a command", |c| {
                let last = c
                    .events()
                    .filter(|e| e.pane == pane)
                    .filter_map(|e| match &e.kind {
                        Some(Event::Status(s)) => s.command.as_ref(),
                        _ => None,
                    });
                // The line after `sync`'s.
                last.last()
                    .filter(|c| c.ended_ms.is_none() && c.number > 1)
                    .map(|_| ())
            });
            assert_eq!(t.close(), pb::close_reply::Result::Kept, "{kind:?} {line}");
            t.send(end);
            t.sync();
            assert_eq!(t.close(), pb::close_reply::Result::Ended, "{kind:?} {line}");
        }
    });
}
