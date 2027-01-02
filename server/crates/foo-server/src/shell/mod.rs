//! Makes bash, zsh and fish mark their prompts and commands (OSC 133) and
//! report their folder (OSC 7), without changing any startup file. When in
//! doubt a shell is left as it is, and sends no marks.

use std::ffi::{OsStr, OsString};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use crate::server::write_private;

const ZSH: (&str, &str) = ("zsh/.zshenv", include_str!("zshenv"));
const BASH: (&str, &str) = ("bash/foo.bash", include_str!("bash.sh"));
const FISH: (&str, &str) = ("fish/fish/vendor_conf.d/foo.fish", include_str!("foo.fish"));

fn root(runtime: &Path) -> PathBuf {
    runtime.join("shell")
}

/// Write the scripts. Renamed into place, so that a shell never reads half of
/// one.
pub fn install(runtime: &Path) -> io::Result<()> {
    for (name, script) in [ZSH, BASH, FISH] {
        let path = root(runtime).join(name);
        let dir = path.parent().expect("in a folder");
        fs::create_dir_all(dir)?;
        let new = path.with_extension("new");
        write_private(&new, script.as_bytes())?;
        fs::rename(new, path)?;
    }
    Ok(())
}

/// Where `script` is, if it is there whole.
fn installed(runtime: &Path, (name, script): (&str, &str)) -> Option<PathBuf> {
    let path = root(runtime).join(name);
    (fs::read(&path).ok()? == script.as_bytes()).then_some(path)
}

/// `name` as the shell will inherit it.
fn var(name: &str) -> Option<OsString> {
    std::env::var_os(name)
}

/// Arguments and additions to `env` that have the login shell `shell` read our
/// script. None of either for another shell, or when in doubt.
pub fn prepare(shell: &Path, runtime: &Path, env: &mut Vec<(OsString, OsString)>) -> Vec<OsString> {
    let mut set = |name: &str, value: OsString| env.push((name.into(), value));
    match shell.file_name().and_then(OsStr::to_str) {
        Some("zsh") => {
            let dotdir = var("ZDOTDIR");
            let home = var("HOME");
            let folder = dotdir.as_ref().or(home.as_ref()).map(Path::new);
            // With no startup file zsh offers to write one, and would take
            // ours for yours.
            let first_run = folder.is_none_or(|f| {
                [".zshenv", ".zprofile", ".zshrc", ".zlogin"]
                    .iter()
                    .all(|n| !f.join(n).exists())
            });
            if !first_run
                && !["/etc/zsh/zshenv", "/etc/zshenv"]
                    .iter()
                    .any(|f| minds_our_file(Path::new(f)))
                && let Some(script) = installed(runtime, ZSH)
            {
                if let Some(theirs) = dotdir {
                    set("_foo_zdotdir", theirs);
                }
                set("ZDOTDIR", script.parent().expect("in a folder").into());
            }
            Vec::new()
        }
        Some("bash") => {
            let Some(script) = installed(runtime, BASH) else {
                return Vec::new();
            };
            // One already in posix mode stays in it. bash expands ENV, so a
            // path with these in it would not be found.
            let path = script.as_os_str().as_encoded_bytes();
            if var("POSIXLY_CORRECT").is_some()
                || path.iter().any(|b| b"$`\\".contains(b))
                || std::env::vars_os().any(|(name, _)| lost_in_posix_mode(&name))
            {
                return Vec::new();
            }
            if let Some(theirs) = var("ENV") {
                set("_foo_env", theirs);
            }
            for (name, flag) in [
                ("HISTFILE", "_foo_histfile"),
                ("MAILCHECK", "_foo_mailcheck"),
            ] {
                if var(name).is_some() {
                    set(flag, "1".into());
                }
            }
            set("ENV", script.into());
            vec!["--posix".into()]
        }
        Some("fish") => {
            let theirs = var("XDG_DATA_DIRS");
            let dir = root(runtime).join("fish");
            // A file of yours by this name would be read in place of ours,
            // which then could not take the folder out again.
            let config = var("XDG_CONFIG_HOME")
                .map(PathBuf::from)
                .or_else(|| Some(Path::new(&var("HOME")?).join(".config")));
            let shadowed = config
                .into_iter()
                .chain(["/etc".into()])
                .any(|c| c.join("fish/conf.d/foo.fish").exists());
            if shadowed
                || installed(runtime, FISH).is_none()
                || theirs.as_ref().is_some_and(|t| t.is_empty())
                || dir.as_os_str().as_encoded_bytes().contains(&b':')
            {
                return Vec::new();
            }
            let mut dirs = dir.clone().into_os_string();
            dirs.push(":");
            match theirs {
                Some(theirs) => dirs.push(theirs),
                None => {
                    set("_foo_data_unset", "1".into());
                    dirs.push("/usr/local/share:/usr/share");
                }
            }
            set("_foo_data_dir", dir.into());
            set("XDG_DATA_DIRS", dirs);
            Vec::new()
        }
        _ => Vec::new(),
    }
}

/// Whether `name` is an exported function that bash in posix mode does not take
/// in, as it allows fewer characters in a name.
fn lost_in_posix_mode(name: &OsStr) -> bool {
    let function = name
        .as_encoded_bytes()
        .strip_prefix(b"BASH_FUNC_")
        .and_then(|rest| rest.strip_suffix(b"%%"));
    function.is_some_and(|f| !f.iter().all(|&b| b.is_ascii_alphanumeric() || b == b'_'))
}

/// Whether the system's zshenv, read before ours, may choose a ZDOTDIR of its
/// own when none is set, or skip ours.
fn minds_our_file(zshenv: &Path) -> bool {
    let Ok(text) = fs::read(zshenv) else {
        return false;
    };
    String::from_utf8_lossy(&text).lines().any(|line| {
        let code = line.split('#').next().unwrap_or_default();
        let code = code.to_ascii_lowercase().replace('_', "");
        code.contains("zdotdir") || code.contains("rcs")
    })
}

/// Whether `config_toml` leaves shell integration on: true unless it says
/// `shell_integration = false`. A broken file counts as true.
pub fn enabled(config_toml: &Path) -> bool {
    let table = fs::read_to_string(config_toml)
        .ok()
        .and_then(|t| t.parse::<toml::Table>().ok());
    table
        .and_then(|t| t.get("shell_integration")?.as_bool())
        .unwrap_or(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file(text: &str) -> (PathBuf, impl Drop) {
        struct Remove(PathBuf);
        impl Drop for Remove {
            fn drop(&mut self) {
                let _ = fs::remove_file(&self.0);
            }
        }
        static N: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let n = N.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!("foo-shell-{}-{n}", std::process::id()));
        fs::write(&path, text).unwrap();
        (path.clone(), Remove(path))
    }

    #[test]
    fn only_false_turns_it_off() {
        for (text, on) in [
            ("shell_integration = false\n[web]\n", false),
            ("shell_integration = true\n", true),
            ("[web]\nshell_integration = false\n", true),
            ("shell_integration = \"no\"\n", true),
            ("shell_integration = false\nbroken [\n", true),
        ] {
            let (path, _remove) = file(text);
            assert_eq!(enabled(&path), on, "{text:?}");
        }
        assert!(enabled(Path::new("/nonexistent/config.toml")));
    }

    #[test]
    fn a_system_zshenv_that_chooses_a_folder_is_noticed() {
        for (text, minds) in [
            ("# ZDOTDIR goes here\nPATH=/bin\n", false),
            ("[[ -z $ZDOTDIR ]] && export ZDOTDIR=~/.zsh\n", true),
            ("setopt no_global_rcs\n", true),
        ] {
            let (path, _remove) = file(text);
            assert_eq!(minds_our_file(&path), minds, "{text:?}");
        }
    }
}
