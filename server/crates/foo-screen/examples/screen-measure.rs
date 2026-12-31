//! Memory per idle pane, startup time and latency from output to reply.
//! `cargo run --release -p foo-screen --example screen-measure`

use std::time::{Duration, Instant};

use foo_screen::{Output, Size, Spec};

fn main() -> std::process::ExitCode {
    if std::env::args().nth(1).as_deref() == Some("screen") {
        return foo_screen::run();
    }
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("runtime");
    runtime.block_on(measure());
    std::process::ExitCode::SUCCESS
}

fn status(pid: u32, field: &str) -> u64 {
    std::fs::read_to_string(format!("/proc/{pid}/status"))
        .unwrap_or_default()
        .lines()
        .find_map(|l| l.strip_prefix(field))
        .and_then(|v| v.split_whitespace().next()?.parse().ok())
        .unwrap_or(0)
}

async fn measure() {
    let size = Size {
        cols: 80,
        rows: 24,
        cell_width: 8,
        cell_height: 16,
    };
    let dir = std::env::temp_dir();
    let exe = std::env::current_exe().expect("own path");
    let mut starts = Vec::new();
    let mut panes = Vec::new();
    for i in 0..20 {
        let path = dir.join(format!("measure-{}-{i}.snap", std::process::id()));
        let start = Instant::now();
        let (screen, mut out) = foo_screen::spawn(Spec::new(exe.clone(), path.clone(), size));
        out.recv().await.expect("first request");
        screen.write(0, b"\x1b[5n".to_vec().into());
        while !matches!(out.recv().await, Some(Output::Reply { .. })) {}
        starts.push(start.elapsed());
        panes.push((screen, out, path));
    }
    tokio::time::sleep(Duration::from_millis(200)).await;
    let pid = panes[0].0.pid();
    println!(
        "idle pane: RSS {} KiB ({} KiB private), address space {} MiB",
        status(pid, "VmRSS:"),
        status(pid, "RssAnon:"),
        status(pid, "VmSize:") / 1024,
    );

    let (screen, out, _) = &mut panes[0];
    let mut seq = 4;
    let mut latency = Vec::new();
    for _ in 0..1000 {
        let start = Instant::now();
        screen.write(seq, b"\x1b[5n".to_vec().into());
        while !matches!(out.recv().await, Some(Output::Reply { .. })) {}
        latency.push(start.elapsed());
        seq += 4;
    }
    for (name, mut times) in [("startup", starts), ("output to reply", latency)] {
        times.sort();
        let at = |p: usize| times[(times.len() - 1) * p / 100];
        println!(
            "{name}: p50 {:?}, p95 {:?}, p99 {:?}",
            at(50),
            at(95),
            at(99)
        );
    }
    for (_, _, path) in &panes {
        let _ = std::fs::remove_file(path);
    }
}
