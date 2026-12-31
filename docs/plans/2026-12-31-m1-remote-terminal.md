# Milestone 1: Remote Terminal Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development. Steps use checkbox syntax.

**Goal:** From the Mac app, connect to a Linux host over SSH, work in a pane owned by the Foo server, lose the connection, and pick up exactly where it left off.

**Architecture:** `foo hold` owns each PTY and a replay ring. `foo server` tracks screens with libghostty-vt and serves clients on a Unix socket. `foo connect` bridges that socket over SSH stdio to the Mac, where `FooCore` speaks the protocol and the app draws with patched libghostty.

**Tech Stack:** Rust (tokio, prost, zstd, rustix), libghostty-vt from the pinned Ghostty, Swift 6 toolchain in Swift 5 mode, swift-protobuf, XcodeGen.

**Spec:** `docs/design.md` (Architecture, Scrollback, Resizing, Efficiency, Permissions, Reconnecting)

## Global Constraints
- Server: one static x86-64 Linux binary named `foo`, no root needed, runs on glibc and musl distributions. Built in Docker.
- Mac: x86_64, macOS 26.0. Disable `NSAutoFillHeuristicControllerEnabled` and `ApplePressAndHoldEnabled` at launch; keep vsync on.
- Nothing starts a server except an explicit `foo` command or a confirmed install in the app.
- Every buffer is bounded. No polling. No copy or allocation per output chunk beyond the socket read.
- Terminal output is never a control message. Exactly one side answers terminal queries: the server.
- Sockets and state: directories 0700, files 0600, same-user peer check with `SO_PEERCRED`.
- Tests are parallel-safe: each gets its own `FOO_RUNTIME_DIR` and `FOO_STATE_DIR`; no fixed ports or sleeps.
- No personal details or AI attribution in files or commits.

## Wire protocol (contract, version 1)
- `foo connect` writes `FOO1\n` once the bridge is ready. The client discards up to 64 KiB before it (login banners), then both sides exchange frames.
- Frame: `varint length` (of the rest), `u8 type`, `varint channel`, payload. Length is at most 1 MiB; larger closes the connection.

| Type | Direction | Channel | Payload |
|---|---|---|---|
| 0x01 CONTROL | both | 0 | protobuf `ClientMessage` / `ServerMessage` |
| 0x02 OUTPUT | to client | pane | raw bytes; the position is implicit, counted from `Attached.start_seq` |
| 0x03 INPUT | to server | pane | raw bytes |
| 0x04 SNAPSHOT | to client | pane | Ghostty snapshot bytes, ended by an empty frame |

- Bit 0x80 on the type means the payload is one zstd frame. Used for payloads over 512 bytes when it saves at least 10%, and never when `Hello.compression` is false. Decompressed size is at most 4 MiB.
- Messages: `Hello{min_version,max_version,client_id,compression,ghostty_commit}` / `HelloReply{version,server_version,ghostty_commit}`; `List`, `Create{name,cwd,argv,cols,rows}`, `Attach{pane,cols,rows,width_px,height_px,have_seq,read_only,history_lines}` / `Attached{pane,start_seq,mode: REPLAY|SNAPSHOT|SCREEN_TEXT,cols,rows}`, `Detach`, `Resize`, `Focus`, `Kill`, `Ack{pane,seq}`, `Event{created|exited|title|cwd|renamed|resized}`, `PolicyRequest{pane,category,detail}`, `Error{code,message}`. Requests carry an `id` that the reply repeats; one without its own reply gets `Done`, and `id` 0 asks for none. `proto/foo.proto` is authoritative.
- Flow control: at most 1 MiB of unacknowledged output per pane. The client acknowledges every 256 KiB consumed, or when idle. When a client falls behind by more than 1 MiB, the server drops its backlog and, once it catches up, sends `Attached` with id 0 followed by a snapshot.
- No overlapping version: the server replies with version 0 and closes; the app names both versions and offers to update the server, which leaves programs running.
- A different Ghostty commit: everything works, with `SCREEN_TEXT` in place of `SNAPSHOT`.
- No OUTPUT is sent for a pane between its `Attached` and the empty frame that ends the snapshot. `start_seq` is the position after the snapshot.

## Review Focus
- The link dies without a FIN (sleep, network change): the app notices within 15 s and resumes without lost or repeated output.
- The server is killed or upgraded while a program is printing: the program keeps running and nothing is lost within the ring.
- Two Macs attach to one pane with different window sizes: the last one used sets the size, the other stays readable.
- A login shell prints a banner, or `.bashrc` prints text on non-interactive logins: the connection still works.
- A host key changes, or a password is wrong: the user sees SSH's own message, not a timeout.

---

### Task 1: Protocol crate and shared test vectors
**Files:** `proto/foo.proto`, `server/Cargo.toml`, `server/crates/foo-proto/`, `proto/vectors/*.json`.
**Produces:** `Frame{kind,channel,payload}`, `Encoder::encode(&Frame, &mut BytesMut)`, `Decoder::push(&[u8])` with `next() -> Result<Option<Frame>, ProtocolError>`, generated messages.
- [ ] Tests: round trips; frames split at every byte; 1 MiB limit; zstd bombs over 4 MiB rejected; unknown type skipped, unknown protobuf fields ignored; property tests with random input never panic.
- [ ] `proto/vectors/` holds hex frames with their decoded form, generated by a test and checked for drift. Swift uses the same files.

### Task 2: libghostty-vt bindings
**Files:** `server/crates/foo-vt/`, `scripts/libghostty-vt.sh`.
**Produces:** `Terminal::new(cols, rows, Limits)`, `write(&mut self, &[u8])`, `resize(cols, rows, cell_px)`, `snapshot(&mut self, history_lines: usize) -> Vec<u8>`, `title()`, `pwd()`, `on_pty_reply`, `on_event` (title, pwd, bell, clipboard write, notification, prompt marks).
- [ ] The script builds a static, musl-compatible library from the pinned and patched source in Docker, cached by pin and patches.
- [ ] Tests: replies for the queries in milestone 0's list, each exactly once; snapshot decodes to the same screen; OSC 52 becomes an event and is never applied; hostile input fuzzed for 60 s without a crash.

### Task 3: Holder
**Files:** `server/crates/foo-hold/`.
**Produces:** `spawn(HoldSpec) -> HoldHandle` and socket messages `Hello{pid,first_seq,next_seq}`, `Read{from_seq}`, `Write`, `Resize`, `Signal`, `Exited{status}`.
- [ ] Starts through `systemd-run --user --scope` when a user manager is running, otherwise double-forks. Own session, clean descriptors, `TERM` and `FOO_PANE` set.
- [ ] 4 MiB ring by sequence number. Without a server it keeps reading the PTY, overwriting the oldest bytes, so the program never blocks. With a server it waits for it at most 1 s before overwriting.
- [ ] Tests: `systemctl --user restart` of a parent unit and `kill -9` of the server leave the program running; reconnect from any sequence number gives exact bytes or `first_seq`; exit status survives a reconnect; idle CPU is zero.

### Task 3b: Screen process and library hardening
**Files:** `server/crates/foo-screen/`, `vendor/ghostty/patches/`, `server/crates/foo-vt/`.
- [ ] `run()` for `foo screen`, and an async `Screen` handle: `write(seq, Bytes)`, `resize`, `snapshot(history) -> Snapshot|ScreenText`, `checkpoint`, a stream of replies and events, `applied_seq`. Private socketpair, bounded messages, dies with the server.
- [ ] Limits per process: address space, 2 s of CPU per 64 KiB of output, core dumps off, and no file, network or exec access after start (seccomp or Landlock where the kernel has them).
- [ ] Recovery as in the design, with no reply sent twice after a replay.
- [ ] Library patches: a full page drops the link or style instead of aborting; long links, image placements and unfinished image transfers are bounded. The Mac app needs these too, since it runs the same code in-process.
- [ ] The server library is built with safety checks on once the patches allow it.
- [ ] Pane sizes are limited to what the Mac's snapshot import accepts.

### Task 4: Server
**Files:** `server/crates/foo-server/`.
- [ ] Sessions, tabs and panes with stable IDs; adopts running holders at start; checkpoints a pane's snapshot to the runtime directory after every 2 MiB of its output, never on a timer: the holder's 4 MiB ring replays the rest. Encoding 100,000 lines takes 22-97 ms, so it must not delay other panes.
- [ ] Attach picks replay when `have_seq` is in the ring and the gap is smaller than the snapshot, otherwise a snapshot with the last 2,000 lines.
- [ ] `scrollback_lines` (default 100,000) and the 512 MiB host total, using Ghostty's own history compression, which the server has to run itself (`Terminal::compress`) once a pane goes quiet. Disk history is milestone 7.
- [ ] Runtime directory: `FOO_RUNTIME_DIR`, else `$XDG_RUNTIME_DIR/foo` when the user has linger, else `/tmp/foo-UID` (0700, owner checked, never a symlink), because logout deletes the former without linger. `foo server status` shows which, and warns when logind is set to kill user processes.
- [ ] Holder use: `spawn` runs in `spawn_blocking`; `foo hold` is dispatched before the async runtime starts; `Kill` uses the holder's own terminate message.
- [ ] Scheduling: input and control first, then focused-pane output, then the rest. Output goes out at once when idle and is combined for at most 4 ms under load.
- [ ] Resize smoothing as in the design. Several clients: last active sets the size.
- [ ] Clipboard, link and notification events become `PolicyRequest` to the active client only; no reply means deny.
- [ ] Tests for each, plus each Review Focus line that involves the server.

### Task 5: Command line and install
**Files:** `server/crates/foo-cli/`, `scripts/build-server.sh`, `docs/protocol.md`.
- [ ] `foo server start|stop|status`, `foo connect`, `foo ls`, `foo new [NAME] [-- CMD]`, `foo kill`, `foo version`; all with `--json`. `foo connect` never starts a server; it exits 3 with a message when none runs.
- [ ] `foo server install` copies the binary to `~/.local/bin`, installs the terminfo entry to `~/.terminfo` and, only with `--service`, a systemd user unit with linger. `uninstall` reverses it. Falls back to `xterm-256color` when terminfo is missing.

### Task 6: FooCore
**Files:** `mac/FooCore/` (builds and tests on Linux).
**Produces:** `FrameCodec`, `Connection` state machine (`connecting`, `ready`, `disconnected(reason)`), `PaneStream` (sequence tracking, acknowledgements), `PolicyEngine`, `Config`, `SSHCommand`.
- [ ] Passes `proto/vectors`. The connection machine has no timers or sockets of its own, so tests drive time.
- [ ] `PolicyEngine` implements the order in the design; without prompts, everything unresolved is denied. `ssh -G` output supplies the forwarding rules.
- [ ] `SSHCommand` builds argument lists only, never shell strings: private `ControlPath`, `ServerAliveInterval=5`, `ServerAliveCountMax=2` (a dead link is noticed within 15 s), `LogLevel=INFO`, one master connection kept open per host in use, forwarding as in the design.
- [ ] Reconnect: off by default; delays 0.5 s doubling to 30 s with jitter; immediate on wake or network change; stops when authentication is needed.

### Task 7: Mac app
**Files:** `mac/Foo/`, moving reusable parts of `mac/Spike` (surface view, feed, runtime, benchmark) into it.
- [ ] A window with a host field, connection state and one pane. Runs `/usr/bin/ssh` as a child; password, passphrase and host-key questions appear in a native sheet through a bundled `SSH_ASKPASS` helper.
- [ ] No server on the host: shows what would be installed and where, and installs only after confirmation, over the same connection, verified by SHA-256.
- [ ] Disconnected state: pane readable and dimmed, Return reconnects, toggle for auto-reconnect.
- [ ] Older scrollback loads on demand from a snapshot with more history.
- [ ] Self-test keeps milestone 0's checks and adds a scripted fake server.

### Task 8: End to end and budgets
**Files:** `tests/e2e/`, `docs/budgets.json`, `.github/workflows/ci.yml`.
- [ ] Containers with sshd on Debian and Alpine. Scenarios: idle, typing, build log, flood, reattach, reconnect after a black-holed link, server kill, version mismatch, noisy login shell.
- [ ] Record bytes on the wire, latency, CPU and memory; fail above budget. First budgets: idle sends nothing but SSH keepalives; one typed key costs at most 16 bytes of Foo framing in total; reattach with 2,000 lines of real logs under 100 KB; server overhead under 1 ms p95.
- [ ] CI runs suites as parallel shards behind the `ci` check, and publishes an `m1-*` prerelease with app and server.

## Order
Tasks 1, 2 and 3 are independent. Then 3b, then 4 with 6, then 5 with 7, then 8. Opus reviews after each group.

## Exit criteria
CI green within budgets. On the Mac: a day of real work over SSH, surviving sleep and a network change, with typing as good as milestone 0 and resize flicker no worse than Ghostty.
