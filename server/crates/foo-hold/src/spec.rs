//! What to hold, and its encoding on the holder's standard input.

use std::ffi::OsString;
use std::io::{self, Read};
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::path::PathBuf;
use std::time::Duration;

use crate::proto::WinSize;

/// Whether to start the holder in its own systemd user scope.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Scope {
    /// Use `systemd-run --user --scope` when a user manager answers.
    Auto,
    Never,
}

#[derive(Debug, Clone)]
pub struct HoldSpec {
    /// 1 to 64 of `A-Z a-z 0-9 _ -`; exported as `FOO_PANE`.
    pub pane: String,
    /// The program and its arguments. Empty means the user's login shell.
    pub argv: Vec<OsString>,
    /// Arguments for the login shell, used only when `argv` is empty.
    pub login_args: Vec<OsString>,
    /// Defaults to `HOME`.
    pub cwd: Option<PathBuf>,
    /// Added to the environment inherited from the caller.
    pub env: Vec<(OsString, OsString)>,
    pub term: OsString,
    pub size: WinSize,
    pub runtime_dir: PathBuf,
    /// The command that calls [`crate::run`], normally `foo hold`.
    pub holder: Vec<OsString>,
    pub scope: Scope,
    /// How long an exit status waits to be acknowledged.
    pub exit_linger: Duration,
}

impl HoldSpec {
    pub fn new(pane: impl Into<String>, runtime_dir: impl Into<PathBuf>) -> Self {
        let exe = std::env::current_exe().unwrap_or_else(|_| "foo".into());
        HoldSpec {
            pane: pane.into(),
            argv: Vec::new(),
            login_args: Vec::new(),
            cwd: None,
            env: Vec::new(),
            term: "xterm-256color".into(),
            size: WinSize {
                cols: 80,
                rows: 24,
                width_px: 0,
                height_px: 0,
            },
            runtime_dir: runtime_dir.into(),
            holder: vec![exe.into(), "hold".into()],
            scope: Scope::Auto,
            exit_linger: Duration::from_secs(24 * 60 * 60),
        }
    }
}

const MAX_SPEC: usize = 1024 * 1024;

pub(crate) fn valid_pane(id: &str) -> bool {
    (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn put(out: &mut Vec<u8>, bytes: &[u8]) {
    out.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(bytes);
}

/// Everything the holder needs; `holder` and `scope` are the caller's business.
pub(crate) fn encode(spec: &HoldSpec) -> io::Result<Vec<u8>> {
    let mut body = Vec::new();
    put(&mut body, spec.pane.as_bytes());
    put(&mut body, spec.term.as_bytes());
    put(&mut body, spec.runtime_dir.as_os_str().as_bytes());
    put(
        &mut body,
        spec.cwd
            .as_ref()
            .map_or(b"".as_slice(), |c| c.as_os_str().as_bytes()),
    );
    let s = spec.size;
    for v in [s.cols, s.rows, s.width_px, s.height_px] {
        body.extend_from_slice(&v.to_le_bytes());
    }
    body.extend_from_slice(&(spec.exit_linger.as_millis() as u64).to_le_bytes());
    body.extend_from_slice(&(spec.argv.len() as u32).to_le_bytes());
    for arg in &spec.argv {
        put(&mut body, arg.as_bytes());
    }
    for (k, v) in &spec.env {
        put(&mut body, k.as_bytes());
        put(&mut body, v.as_bytes());
    }
    // A server still running an older binary sends to a newer holder, so the
    // layout does not change: these go as variables with no name, which no
    // environment has.
    for arg in &spec.login_args {
        put(&mut body, b"");
        put(&mut body, arg.as_bytes());
    }
    if body.len() > MAX_SPEC {
        return Err(io::Error::other("command and environment are too large"));
    }
    let mut out = Vec::new();
    put(&mut out, &body);
    Ok(out)
}

struct Cursor<'a>(&'a [u8]);

impl<'a> Cursor<'a> {
    fn take(&mut self, n: usize) -> io::Result<&'a [u8]> {
        let (head, rest) = self
            .0
            .split_at_checked(n)
            .ok_or_else(|| io::Error::other("truncated spec"))?;
        self.0 = rest;
        Ok(head)
    }
    fn number<const N: usize>(&mut self) -> io::Result<[u8; N]> {
        Ok(self.take(N)?.try_into().expect("length"))
    }
    fn bytes(&mut self) -> io::Result<OsString> {
        let n = u32::from_le_bytes(self.number()?) as usize;
        Ok(OsString::from_vec(self.take(n)?.to_vec()))
    }
}

pub(crate) fn decode(input: &mut impl Read) -> io::Result<HoldSpec> {
    let mut len = [0; 4];
    input.read_exact(&mut len)?;
    let len = u32::from_le_bytes(len) as usize;
    if len > MAX_SPEC {
        return Err(io::Error::other("spec is too large"));
    }
    let mut body = vec![0; len];
    input.read_exact(&mut body)?;
    let mut c = Cursor(&body);
    let text = |s: OsString| {
        s.into_string()
            .map_err(|_| io::Error::other("pane is not UTF-8"))
    };
    let pane = text(c.bytes()?)?;
    let term = c.bytes()?;
    let mut spec = HoldSpec::new(pane, PathBuf::from(c.bytes()?));
    spec.term = term;
    let cwd = c.bytes()?;
    spec.cwd = (!cwd.is_empty()).then(|| cwd.into());
    let mut size = [0; 4];
    for v in &mut size {
        *v = u16::from_le_bytes(c.number()?);
    }
    let [cols, rows, width_px, height_px] = size;
    spec.size = WinSize {
        cols,
        rows,
        width_px,
        height_px,
    };
    spec.exit_linger = Duration::from_millis(u64::from_le_bytes(c.number()?));
    for _ in 0..u32::from_le_bytes(c.number()?) {
        spec.argv.push(c.bytes()?);
    }
    while !c.0.is_empty() {
        let (name, value) = (c.bytes()?, c.bytes()?);
        if name.is_empty() {
            spec.login_args.push(value);
        } else {
            spec.env.push((name, value));
        }
    }
    Ok(spec)
}
