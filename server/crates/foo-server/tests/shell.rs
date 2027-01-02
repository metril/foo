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
            host.file(".zshenv", "");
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
        let mut text = text.replace("$OUT", out.to_str().unwrap());
        // Ubuntu's zshrc runs compinit, which asks about folders it does not
        // trust, as on a CI runner, and takes the next key typed as the answer.
        if path.ends_with(".zshenv") {
            text.insert_str(0, "skip_global_compinit=1\n");
        }
        fs::write(path, text).unwrap();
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
        // Longer than a Return keeps a shell from counting as idle.
        std::thread::sleep(std::time::Duration::from_millis(1100));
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
        // P, unlike A, starts no new line on the server's screen.
        let prompt = if kind == Fish { "A" } else { "P" };
        assert_eq!(
            (&*marks[at - 1], &*marks[at + 1]),
            ("C", prompt),
            "{marks:?}"
        );
        // Nothing in Foo reads B, so the prompt is left as it is.
        if !marks_itself(kind, path) {
            assert!(marks.iter().all(|m| m != "B"), "{marks:?}");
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
             set -S XDG_DATA_DIRS; \
             printf '%s\\n' $fish_function_path $fish_complete_path $__fish_vendor_confdirs \
             $__fish_vendor_functionsdirs $__fish_vendor_completionsdirs; fish -c env; end"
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
                host.file("zd/.zshenv", "");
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
            Bash => &["PROMPT_COMMAND=()"],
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
        // Only the command that did it is left open.
        assert_eq!(t.commands(), 2, "{kind:?} {marks:?}");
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
        let (ours, installer) = (hooks.find("_foo_prompt"), hooks.find("__bp_install "));
        assert!(ours.is_some() && ours < installer, "{hooks}");
        assert_eq!(hooks.matches("_foo_prompt").count(), 1, "{hooks}");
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

/// Lines typed one after another, each given a prompt, on and off. Each may
/// write to `$OUT`; what they wrote must be the same.
fn same(host: &Host, lines: &[&str]) -> BTreeSet<String> {
    let seen = |on: bool| {
        host.integration(on);
        let out = host.out(if on { "same-on" } else { "same-off" });
        let _ = fs::remove_file(&out);
        let mut t = host.open();
        for line in lines {
            t.send(&format!(
                "{}\r",
                line.replace("$OUT", out.to_str().unwrap())
            ));
        }
        t.sync();
        let text = fs::read_to_string(out).unwrap_or_default();
        text.lines().map(str::to_owned).collect::<BTreeSet<_>>()
    };
    let (on, off) = (seen(true), seen(false));
    let differ: Vec<_> = on
        .symmetric_difference(&off)
        .filter(|l| !allowed(host.kind, l))
        .collect();
    assert!(differ.is_empty(), "{:?}: {differ:#?}", host.kind);
    off
}

/// Ours, what holds our hooks, and what differs between any two shells.
fn allowed(kind: Kind, line: &str) -> bool {
    let names: &[&str] = match kind {
        Bash => &[
            "FOO_PANE",
            "_foo",
            "PS0",
            "RANDOM",
            "SECONDS",
            "EPOCH",
            "BASHPID",
            "PPID",
            "BASH_MONOSECONDS",
            "systemd_osc_context",
        ],
        _ => &[
            "FOO_PANE",
            "_foo",
            "precmd_functions",
            "preexec_functions",
            "RANDOM",
            "SECONDS",
            "EPOCH",
            "PPID",
            "TTY=",
            "'$'=",
        ],
    };
    // Its entries are compared one by one: as a whole it differs by ours.
    let whole = line.starts_with("declare -") && line.contains(" PROMPT_COMMAND=");
    // Our entry, and the empty one that keeps yours first.
    if line.starts_with("PC ") {
        return line.contains("_foo_prompt") || line == "PC 0 ''";
    }
    whole || names.iter().any(|n| line.contains(n))
}

/// Each entry of bash's PROMPT_COMMAND, with its index.
const ENTRIES: &str =
    "for k in ${!PROMPT_COMMAND[@]}; do printf 'PC %s %q\\n' $k \"${PROMPT_COMMAND[k]}\"; done";

#[test]
fn the_variables_and_functions_are_as_without_foo_after_some_prompts() {
    each(|kind, path| {
        let bash =
            format!("{{ declare -p; declare -F; shopt; set -o; trap -p; {ENTRIES}; }} > $OUT");
        let dump = match kind {
            Bash => &bash,
            Zsh => "{ typeset -p; print -l ${(ok)functions}; setopt; trap; } > $OUT",
            Fish => return,
        };
        same(
            &Host::new(kind, path),
            &["true", "false", "cd /usr/share", "", "echo a b", dump],
        );
    });
}

#[test]
fn a_prompt_changes_nothing_a_command_can_see() {
    each(|kind, path| {
        let lines: &[&str] = match kind {
            Bash => &[
                "[[ abc =~ (b) ]]",
                "cd /usr/share",
                "echo \"m ${BASH_REMATCH[*]}\" >> $OUT",
                "false|true|(exit 3)",
                "echo \"s $? ${PIPESTATUS[*]}\" >> $OUT",
                "true one two",
                "echo \"u $_\" >> $OUT",
                "getopts ab o -a -b",
                "cd /",
                "echo \"g $OPTIND $o\" >> $OUT",
                "IFS=:",
                "cd /usr",
                "echo \"i ${IFS@Q} $-\" >> $OUT",
            ],
            Zsh => &[
                "[[ abc =~ (b) ]]",
                "exec 3>&1",
                "cd /usr/share",
                "echo \"m $MATCH $match $mbegin $mend\" >> $OUT",
                "false|true|(exit 3)",
                "echo \"s $? $pipestatus\" >> $OUT",
                "true one two",
                "echo \"u $_\" >> $OUT",
                "getopts ab o -a -b",
                "cd /",
                "echo \"g $OPTIND $o\" >> $OUT",
                "IFS=:",
                "cd /usr",
                "echo \"i ${(q)IFS} $-\" >> $OUT",
            ],
            Fish => return,
        };
        let host = Host::new(kind, path);
        if kind == Bash {
            // As a prompt that shows the branch does.
            host.file(".profile", "PROMPT_COMMAND='PS1=\"> \"'\n");
        }
        let off = same(&host, lines);
        assert_eq!(off.len(), 5, "{kind:?} {off:?}");
    });
}

#[test]
fn a_prompt_command_that_is_added_to_keeps_the_status() {
    let Some(path) = Bash.find() else { return };
    let host = Host::new(Bash, &path);
    host.file(".profile", "PROMPT_COMMAND=\"true; $PROMPT_COMMAND\"\n");
    let mut t = host.open();
    t.sync();
    let sevens = |t: &Term| t.marks().iter().filter(|m| *m == "D;7").count();
    for (n, line) in [
        "true",
        "PROMPT_COMMAND=\"history -a; $PROMPT_COMMAND\"",
        // As sourcing .bashrc again does.
        ". ~/.profile",
    ]
    .into_iter()
    .enumerate()
    {
        t.run(line);
        t.run("sh -c 'exit 7'");
        assert!(sevens(&t) == n + 1 && t.closed(), "{line}: {:?}", t.marks());
    }
}

#[test]
fn tracing_shows_nothing_of_ours() {
    each(|kind, path| {
        let file = match kind {
            Bash => ".profile",
            Zsh => ".zshrc",
            Fish => return,
        };
        for startup in ["", "set -x\n"] {
            let host = Host::new(kind, path);
            host.file(file, startup);
            let mut t = host.open();
            t.sync();
            for line in ["set -x", "cd /usr/share", "false", "set +x"] {
                t.run(line);
            }
            let all = String::from_utf8_lossy(t.output());
            // A trace line starts with `+`.
            let ours: Vec<_> = all
                .split(['\r', '\n'])
                // A mark may precede it on the same line.
                .filter_map(|l| l.find('+').map(|at| &l[at..]))
                .filter(|l| ["_foo", "]133", "]7;"].iter().any(|n| l.contains(n)))
                .collect();
            assert!(ours.is_empty(), "{kind:?} {startup:?} {ours:#?}");
            assert!(t.closed() && t.commands() > 4, "{:?}", t.marks());
        }
    });
}

#[test]
fn read_only_and_exported_variables_say_nothing_and_pass_nothing_on() {
    each(|kind, path| {
        type Case = (&'static str, &'static [&'static str]);
        let cases: &[Case] = match kind {
            Bash => &[
                ("", &["export PS1=\"(v) $PS1\""]),
                ("", &["set -a", "true", "false"]),
                ("", &["readonly PS1 PS0 PROMPT_COMMAND"]),
                ("set -a\n", &[]),
                ("readonly PROMPT_COMMAND=:\n", &[]),
                ("readonly PS0=x\n", &[]),
                ("export PROMPT_COMMAND=:\n", &[]),
                ("export LC_ALL=C.UTF-8; readonly LC_ALL\n", &["cd /usr"]),
                ("readonly i=1 c=2 n=3 url=4 code=5\n", &["cd /usr"]),
            ],
            Zsh => &[
                ("", &["export PS1=\"(v) $PS1\""]),
                ("", &["set -a", "true", "false"]),
                ("", &["readonly PS1"]),
                ("setopt allexport\n", &["true"]),
                ("readonly PS1\n", &[]),
                ("readonly i=1 c=2 out=3 url=4 code=5\n", &["cd /usr"]),
                ("typeset -r preexec_functions\n", &[]),
            ],
            Fish => return,
        };
        for &(startup, lines) in cases {
            let host = Host::new(kind, path);
            host.file(if kind == Bash { ".profile" } else { ".zshrc" }, startup);
            let shell = kind.name();
            let dump = format!("{{ env; {shell} -c env; }} > $OUT; {shell} -ic true 2>> $OUT");
            let mut all = lines.to_vec();
            all.extend(["false", &dump]);
            let mut t = host.open();
            let out = host.out("env");
            for line in &all {
                t.send(&format!(
                    "{}\r",
                    line.replace("$OUT", out.to_str().unwrap())
                ));
            }
            t.sync();
            let env = host.read("env");
            assert!(
                !env.contains("_foo"),
                "{kind:?} {startup:?} {lines:?}: {env}"
            );
            let seen = String::from_utf8_lossy(t.output());
            for word in ["read-only", "readonly variable", "_foo", "not found"] {
                let said = seen.lines().any(|l| l.contains(word));
                assert!(!said, "{kind:?} {startup:?} {lines:?}: {seen}");
            }
        }
    });
}

#[test]
fn a_function_posix_mode_would_lose_leaves_bash_alone() {
    let Some(path) = Bash.find() else { return };
    let host = Host::stopped(Bash, &path).started(&[("BASH_FUNC_a-b%%", "() { echo ab; }")]);
    let off = same(&host, &["declare -F a-b >> $OUT"]);
    assert_eq!(off.len(), 1, "{off:?}");
    let mut t = host.open();
    t.sync();
    assert_eq!(t.marks(), Vec::<String>::new());
}

#[test]
fn a_startup_file_that_returns_early_gives_the_same_status() {
    each(|kind, path| {
        let file = match kind {
            Bash => ".profile",
            Zsh => ".zshenv",
            Fish => return,
        };
        for text in [
            "true\nreturn 3\n",
            "(exit 5)\nreturn 3\n",
            "false\nreturn\n",
            "(exit 4)\n",
            "inner() { return 2; }\ninner\n",
        ] {
            let host = Host::new(kind, path);
            host.file(file, text);
            let off = same(&host, &["echo \"s $?\" >> $OUT"]);
            assert_eq!(off.len(), 1, "{kind:?} {text:?}");
        }
    });
}

#[test]
fn ctrl_c_in_a_startup_file_leaves_nothing_of_ours() {
    each(|kind, path| {
        let (file, dump) = match kind {
            Bash => (
                ".profile",
                &*format!("{{ echo \"s $?\"; declare -F; trap -p; compgen -v _foo; {ENTRIES}; }}"),
            ),
            Zsh => (".zshenv", "{ echo \"s $?\"; typeset +m '_foo*'; trap; }"),
            Fish => return,
        };
        let run = |on: bool, before: &str| {
            let host = Host::new(kind, path);
            // Said by the program that sleeps: a Ctrl-C that comes before it
            // runs could be lost.
            let sleep = "sh -c 'echo RUN\"\"NING; exec sleep 20'";
            host.file(file, &format!("{before}{sleep}\n"));
            host.integration(on);
            let mut t = host.open();
            t.c.see(t.pane, "RUNNING");
            t.send("\x03");
            t.c.listen(Duration::from_millis(500));
            let out = host.out("left");
            t.run(&format!("{dump} > {}", out.display()));
            host.read("left")
        };
        let rebuilt = "h() { :; }\nPROMPT_COMMAND=(h \"${PROMPT_COMMAND[@]}\")\n";
        for before in ["", rebuilt] {
            if kind == Zsh && !before.is_empty() {
                continue;
            }
            let (on, off) = (run(true, before), run(false, before));
            match kind {
                // zsh goes on to the next file, and its marks with it.
                Zsh => assert_eq!(on.lines().next(), off.lines().next(), "{on}"),
                _ => assert_eq!(on, off),
            }
        }
    });
}

#[test]
fn prompt_command_is_left_as_the_startup_files_made_it() {
    let Some(path) = Bash.find() else { return };
    // As direnv's hook does.
    let front = "h() { :; }\nPROMPT_COMMAND=(h \"${PROMPT_COMMAND[@]}\")\n";
    let files = [
        front.to_owned(),
        // A DEBUG trap leaves the shell unmarked.
        format!("trap : DEBUG\n{front}"),
        "trap : DEBUG\nPROMPT_COMMAND+=(h)\n".to_owned(),
        "trap : DEBUG\nPROMPT_COMMAND=x\nPROMPT_COMMAND+=(y)\n".to_owned(),
        "trap : DEBUG\nPROMPT_COMMAND=(a b)\nPROMPT_COMMAND[5]=c\n".to_owned(),
    ];
    for file in files {
        let host = Host::new(Bash, &path);
        host.file(".profile", &file);
        same(&host, &[&format!("{{ {ENTRIES}; }} > $OUT")]);
    }
}

#[test]
fn a_debug_trap_gets_no_title_of_ours() {
    let Some(path) = Bash.find() else { return };
    let host = Host::new(Bash, &path);
    host.file(
        ".profile",
        "trap 'printf \"\\033]0;%s\\007\" \"$BASH_COMMAND\"' DEBUG\ntrue\n",
    );
    let titles = |on: bool| {
        host.integration(on);
        let mut t = host.open();
        t.sync();
        let all = String::from_utf8_lossy(t.output()).into_owned();
        all.split("\x1b]0;")
            .skip(1)
            .map(|rest| rest.split('\x07').next().unwrap().to_owned())
            .collect::<Vec<_>>()
    };
    assert_eq!(titles(true), titles(false));
}

#[test]
fn text_before_a_prompt_stays_on_its_line_on_the_server() {
    let Some(path) = Zsh.find() else { return };
    let host = Host::new(Zsh, &path);
    host.file(".zshrc", "PS1='> '\nprecmd() { print -n abcdefgh }\n");
    let screen = |on: bool| {
        host.integration(on);
        let mut t = host.open();
        // Typed before the prompt, a line would show twice.
        t.c.see(t.pane, "> ");
        t.sync();
        let mut again = host.fx.connect();
        again.attach(t.pane);
        screen_text(&again.panes[&t.pane]).unwrap()
    };
    assert_eq!(screen(true), screen(false));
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

#[test]
fn end_session_asks_for_what_close_would_keep() {
    each(|kind, path| {
        let host = Host::new(kind, path);
        let end = |t: &mut Term| {
            let session = t.pane;
            let request = Request::EndSession(pb::EndSession {
                session,
                force: false,
            });
            match t.c.request(request) {
                Reply::EndSessionReply(r) => r.busy,
                other => panic!("{other:?}"),
            }
        };
        // Longer than a Return keeps a shell from counting as idle.
        let settle = || std::thread::sleep(std::time::Duration::from_millis(1100));
        let mut t = host.open();
        t.sync();
        settle();
        // A command just started, with nothing yet to show for it.
        t.send("\r");
        assert_eq!(end(&mut t), [t.pane], "{kind:?} just entered");
        // A program stopped behind the prompt.
        t.send("sleep 100\r");
        let pane = t.pane;
        t.c.until("the program", |c| {
            let sleeping =
                |e: &pb::Event| matches!(&e.kind, Some(Event::Status(s)) if s.program == "sleep");
            c.events()
                .any(|e| e.pane == pane && sleeping(e))
                .then_some(())
        });
        t.send("\x1a");
        t.sync();
        settle();
        assert_eq!(end(&mut t), [t.pane], "{kind:?} stopped");
        t.send("kill -KILL %1\r");
        t.sync();
        settle();
        assert_eq!(end(&mut t), Vec::<u32>::new(), "{kind:?} idle");
        t.c.exit(pane);
    });
}
