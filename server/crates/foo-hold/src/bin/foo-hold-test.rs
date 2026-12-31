//! Test helper for foo-hold. Not shipped.

use std::fs;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::ExitCode;

use foo_hold::{Client, HoldSpec, Scope};

/// The byte a pane produces at sequence number `seq` in `emit`.
fn pattern(seq: u64) -> u8 {
    (seq.wrapping_mul(0x9E37_79B9_7F4A_7C15) >> 56) as u8
}

fn raw_mode() {
    let stdin = std::io::stdin();
    let mut t = rustix::termios::tcgetattr(&stdin).expect("tcgetattr");
    t.make_raw();
    rustix::termios::tcsetattr(&stdin, rustix::termios::OptionalActions::Now, &t)
        .expect("tcsetattr");
}

/// `emit LEN MARKER`: write LEN patterned bytes, create MARKER, then wait for
/// one input byte and exit with it as the status.
fn emit(len: u64, marker: PathBuf) -> ExitCode {
    raw_mode();
    let mut out = std::io::stdout().lock();
    let mut buf = vec![0u8; 64 * 1024];
    let mut seq = 0;
    while seq < len {
        let n = (len - seq).min(buf.len() as u64) as usize;
        for (i, b) in buf[..n].iter_mut().enumerate() {
            *b = pattern(seq + i as u64);
        }
        out.write_all(&buf[..n]).expect("write");
        out.flush().expect("flush");
        seq += n as u64;
    }
    fs::write(marker, b"").expect("marker");
    let mut key = [0u8];
    match std::io::stdin().read(&mut key) {
        Ok(1) => ExitCode::from(key[0]),
        _ => ExitCode::FAILURE,
    }
}

/// `probe FILE`: record what a freshly started pane program inherits.
fn probe(out: PathBuf) -> ExitCode {
    let mut report = String::new();
    let stat = fs::read_to_string("/proc/self/stat").expect("stat");
    let rest: Vec<&str> = stat[stat.rfind(')').expect("comm") + 2..]
        .split(' ')
        .collect();
    let pid = std::process::id();
    report += &format!("pid={pid}\nsid={}\ntty={}\n", rest[3], rest[4]);
    report += &format!("foreground={}\n", rest[5]);
    let status = fs::read_to_string("/proc/self/status").expect("status");
    for line in status.lines() {
        if let Some((k @ ("SigBlk" | "SigIgn" | "SigCgt"), v)) = line.split_once(':') {
            report += &format!("{k}={}\n", v.trim());
        }
    }
    let mut fds = Vec::new();
    for entry in fs::read_dir("/proc/self/fd").expect("fd") {
        let path = entry.expect("entry").path();
        // The directory handle used for this listing is not inherited.
        if let Ok(target) = fs::read_link(&path)
            && !target.ends_with("fd")
        {
            fds.push(path.file_name().unwrap().to_string_lossy().into_owned());
        }
    }
    fds.sort();
    report += &format!("fds={}\n", fds.join(","));
    for key in ["TERM", "FOO_PANE", "EXTRA"] {
        report += &format!("{key}={}\n", std::env::var(key).unwrap_or_default());
    }
    report += &format!("cwd={}\n", std::env::current_dir().expect("cwd").display());
    let tmp = out.with_extension("tmp");
    fs::write(&tmp, report).expect("write");
    fs::rename(tmp, out).expect("rename");
    ExitCode::SUCCESS
}

/// `server RUNTIME PANE auto|never REPORT`: hold a pane like the server does,
/// then stay alive until killed. A restart finds the existing holder.
fn server(args: &[String]) -> ExitCode {
    let (runtime, pane, scope, report) = (&args[0], &args[1], &args[2], PathBuf::from(&args[3]));
    let mut spec = HoldSpec::new(pane, runtime);
    spec.argv = vec!["sleep".into(), "60".into()];
    spec.env = vec![("FOO_TEST_DIR".into(), runtime.into())];
    spec.holder.push(runtime.into());
    spec.scope = if scope == "auto" {
        Scope::Auto
    } else {
        Scope::Never
    };
    let socket = foo_hold::socket_path(runtime.as_ref(), pane);
    let line = match Client::connect(&socket) {
        Ok(client) => format!("adopted {}\n", client.hello().pid),
        Err(_) => match foo_hold::spawn(&spec) {
            Ok(h) => format!(
                "spawned {} {} {}\n",
                h.child_pid,
                h.holder_pid,
                h.scope_unit.unwrap_or_default()
            ),
            Err(e) => format!("error {e}\n"),
        },
    };
    let tmp = report.with_extension("tmp");
    fs::write(&tmp, line).expect("write");
    fs::rename(tmp, report).expect("rename");
    // Outlive any test by a little, never forever.
    std::thread::sleep(std::time::Duration::from_secs(60));
    ExitCode::SUCCESS
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("hold") => foo_hold::run(),
        Some("emit") => emit(args[1].parse().expect("len"), args[2].clone().into()),
        Some("probe") => probe(args[1].clone().into()),
        Some("server") => server(&args[1..]),
        _ => ExitCode::from(2),
    }
}
