//! A screen process that misbehaves when the output says so.
//!
//! `foo-screen-test screen` is the process; `foo-screen-test server FILE`
//! starts one, prints its pid and waits to be killed.

use std::process::ExitCode;
use std::time::Duration;

fn hook(bytes: &[u8]) -> Option<Vec<u8>> {
    let has = |mark: &str| bytes.windows(mark.len()).any(|w| w == mark.as_bytes());
    if has("@CRASH") {
        std::process::abort();
    }
    if has("@HANG") {
        std::thread::sleep(Duration::from_secs(3600));
    }
    if has("@SPIN") {
        loop {
            std::hint::black_box(0);
        }
    }
    if has("@ALLOC") {
        let mut all = Vec::new();
        loop {
            all.push(vec![1u8; 16 << 20]);
            std::hint::black_box(&all);
        }
    }
    has("@PROBE").then(probe)
}

/// What the process can still do, as text.
fn probe() -> Vec<u8> {
    let file = std::fs::File::open("/etc/hostname").is_ok();
    let net = std::net::UdpSocket::bind("127.0.0.1:0").is_ok();
    let exec = std::process::Command::new("/bin/true").status().is_ok();
    // Descriptors beyond the standard three.
    let fds = (3..1024)
        // SAFETY: only asks whether the descriptor is open.
        .filter(|&fd| unsafe { libc::fcntl(fd, libc::F_GETFD) } >= 0)
        .count();
    format!("file={file} net={net} exec={exec} fds={fds}").into_bytes()
}

fn main() -> ExitCode {
    let mut args = std::env::args().skip(1);
    match args.next().as_deref() {
        Some("screen") => foo_screen::run_with(hook),
        Some("server") => server(args.next().expect("checkpoint path")),
        _ => ExitCode::from(2),
    }
}

fn server(checkpoint: String) -> ExitCode {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("runtime");
    runtime.block_on(async {
        let size = foo_screen::Size {
            cols: 80,
            rows: 24,
            cell_width: 8,
            cell_height: 16,
        };
        let exe = std::env::current_exe().expect("own path");
        let spec = foo_screen::Spec::new(exe, checkpoint.into(), size);
        let (screen, mut out) = foo_screen::spawn(spec);
        // The hang keeps the process too busy to see end of file.
        let mode = std::env::var("FOO_SCREEN_TEST_INPUT").unwrap_or_default();
        screen.write(0, b"ready \x1b[5n".to_vec().into());
        while !matches!(out.recv().await, Some(foo_screen::Output::Reply { .. })) {}
        screen.write(screen.applied_seq(), mode.into_bytes().into());
        println!("{}", screen.pid());
        std::future::pending::<ExitCode>().await
    })
}
