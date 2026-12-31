//! Real inputs that abort or stall the library. They are not committed: put
//! them in the repository's ignored `build/repro/` (or `FOO_REPRO_DIR`), as
//! records of `W u32 bytes` (output) and `R u16x4` (resize). Without them the
//! tests show as ignored.

mod common;

use std::path::PathBuf;
use std::time::{Duration, Instant};

use common::{Pane, SIZE, spec};
use foo_screen::{Notice, Size};
use libtest_mimic::{Arguments, Failed, Trial};

fn dir() -> PathBuf {
    std::env::var_os("FOO_REPRO_DIR").map_or_else(
        || PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../build/repro"),
        PathBuf::from,
    )
}

/// Replay a recording; the pane must survive it and then work.
fn replay(path: PathBuf) -> Result<(), Failed> {
    let data = std::fs::read(path)?;
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    runtime.block_on(async {
        let start = Instant::now();
        let mut pane = Pane::new(spec());
        let mut rest = &data[..];
        while let [kind, tail @ ..] = rest {
            if *kind == b'W' {
                let n = u32::from_le_bytes(tail[..4].try_into()?) as usize;
                pane.feed(&tail[4..4 + n]);
                rest = &tail[4 + n..];
            } else {
                let at = |i| u16::from_le_bytes([tail[i], tail[i + 1]]);
                let (cell_width, cell_height) = (at(4).into(), at(6).into());
                pane.resize(Size {
                    cols: at(0),
                    rows: at(2),
                    cell_width,
                    cell_height,
                });
                rest = &tail[8..];
            }
        }
        pane.settle().await;
        let survived = start.elapsed();
        pane.resize(SIZE);
        pane.feed(b"\x1bc\x1b[5n");
        pane.replies.clear();
        pane.settle().await;
        if !pane.replies.ends_with(b"\x1b[0n") {
            return Err("the pane stopped answering".into());
        }
        if pane.notices.contains(&Notice::Disabled) {
            return Err("the screen was switched off".into());
        }
        // Two attempts at the CPU limit and the replays between them.
        if survived > Duration::from_secs(15) {
            return Err(format!("took {survived:?}").into());
        }
        println!("{survived:?} {:?}", pane.notices);
        Ok(())
    })
}

fn main() {
    let names = [
        "min-fast-1",
        "min-safe-1",
        "slow.min",
        "s-b",
        "s-c",
        "s-d",
        "s-e",
    ];
    let trials = names
        .map(|name| {
            let path = dir().join(name);
            let missing = !path.exists();
            Trial::test(name, move || replay(path)).with_ignored_flag(missing)
        })
        .into();
    libtest_mimic::run(&Arguments::from_args(), trials).exit();
}
