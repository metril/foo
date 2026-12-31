# Milestone 0: Feasibility Gate Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development. Steps use checkbox syntax.

**Goal:** Prove that a patched libghostty can display, accept input for, and restore a terminal whose bytes come from elsewhere, on an Intel Mac.

**Architecture:** Three small patches on a pinned Ghostty add a host-managed IO backend, silence query replies, and import snapshots. They are tested on Linux in a container. A minimal macOS app links the resulting GhosttyKit and drives it from a PTY it owns, so Ghostty itself never spawns a process.

**Tech Stack:** Zig 0.17.0, Ghostty v1.4.0, Swift/AppKit, XcodeGen, GitHub Actions `macos-26-intel`.

**Spec:** `docs/design.md`

## Global Constraints
- Ghostty pin: tag `v1.4.0`, commit `83fb95624b0439ee660c2679b43b38c8b63769cd`. Verify the commit after fetching.
- macOS 26.0 deployment target, x86_64.
- Patches stay minimal and touch nothing unrelated. Ghostty source is fetched, never committed.
- The host-managed IO patch derives from Lakr233/libghostty-spm (MIT); keep its notice in `vendor/ghostty/NOTICE.md`. Copy nothing from GPL projects (cmux, VVTerm, iTerm2).
- No personal names, local usernames, hostnames or home paths in any file or commit. No AI attribution.
- No network calls from the app.
- Efficient by default: no needless copies or allocations on the output path, bounded queues, no idle timers or polling, and no rendering while a window is hidden.

## C API added by the patches
```c
typedef enum { GHOSTTY_SURFACE_IO_BACKEND_EXEC = 0, GHOSTTY_SURFACE_IO_BACKEND_HOST_MANAGED = 1 } ghostty_surface_io_backend_e;
typedef void (*ghostty_surface_receive_buffer_cb)(void* userdata, const uint8_t* data, size_t len);
typedef void (*ghostty_surface_receive_resize_cb)(void* userdata, uint16_t cols, uint16_t rows, uint32_t width_px, uint32_t height_px);
// Appended to ghostty_surface_config_s, in this order:
//   ghostty_surface_io_backend_e backend; void* receive_userdata;
//   ghostty_surface_receive_buffer_cb receive_buffer; ghostty_surface_receive_resize_cb receive_resize;
void ghostty_surface_write_buffer(ghostty_surface_t, const uint8_t*, uintptr_t);            // remote -> screen
void ghostty_surface_process_exit(ghostty_surface_t, uint32_t exit_code, uint64_t runtime_ms);
bool ghostty_surface_restore_snapshot(ghostty_surface_t, const uint8_t*, uintptr_t);        // false: bad data, screen unchanged
```
Threading: `write_buffer` and `restore_snapshot` are called from one serial background queue, never the main thread, because a full surface mailbox is drained by the main thread. Callbacks arrive on Ghostty's IO thread and must not block. The queue is drained before `ghostty_surface_free`.

## Review Focus
- A UTF-8 character or escape sequence split across two `write_buffer` calls displays correctly.
- A program asks for device attributes, cursor position or size: the app sends nothing, because the server answers.
- A corrupt or truncated snapshot leaves the current screen intact and does not crash.
- A snapshot whose size differs from the window restores and then reflows to the window.
- The window closes during heavy output without a crash or hang.

---

### Task 1: Pin, patch tooling and host-managed IO
**Files:** Create `vendor/ghostty/{PIN,NOTICE.md,patches/0001-host-managed-io.patch}`, `scripts/ghostty-src.sh`, `scripts/zig-test.sh`, `docker/zig.Dockerfile`.

**Produces:** `scripts/ghostty-src.sh` fetches the pin into `vendor/ghostty/src`, verifies the commit, resets it, and applies `patches/*.patch` in order. `scripts/zig-test.sh FILTER` runs Ghostty's Zig tests in the container with all cores and `-Dapp-runtime=none`.

- [ ] Write Zig tests named `HostManaged: ...` in `src/termio/HostManaged.zig`: `queueWrite` delivers exact bytes with the userdata pointer; `resize` reports columns, rows and pixels; empty writes do not call back. Run; expect failure.
- [ ] Port the MIT patch to v1.4.0. `receive_buffer` is required for the host-managed backend; creating a surface without it fails cleanly. The exec path keeps its current behaviour.
- [ ] `linefeed == true` writes convert `\r` to `\r\n` exactly as `Exec.queueWrite` does; add a test.
- [ ] `scripts/zig-test.sh HostManaged` passes. From a clean fetch, all patches apply without fuzz.

### Task 2: Silence query replies
**Files:** Create `patches/0002-suppress-host-managed-replies.patch`.

**Rule:** with the host-managed backend, messages created while parsing output (`StreamHandler.messageWriter`) of kinds `write_small`, `write_stable`, `write_alloc`, `size_report`, `color_scheme_report`, `visibility_report` are dropped, freeing `write_alloc`. The automatic mode 2048 report in `Termio.resize` is dropped too. Keyboard, mouse, paste and focus input from the user still goes out. All other message kinds are unchanged.

- [ ] Tests named `suppress replies: ...`: feed `ESC[c`, `ESC[>c`, `ESC[5n`, `ESC[6n`, `ESC[14t`, `ESC[18t`, `ESC[?2048h`, `ESC[?996n`, `ESC P + q 544e ESC \`, `ENQ`, `ESC]11;?ESC\` to a host-managed handler: zero write messages. The same input on exec still produces replies. `start_synchronized_output` and `linefeed_mode` still pass.
- [ ] Implement, run the filter, regenerate the patch.

### Task 3: Snapshot import
**Files:** Create `patches/0003-surface-restore-snapshot.patch`, `tools/snapshot-fixture/`, `mac/Spike/Fixtures/{vim.snapshot,vim.expected.txt,shell.vt}`.

**Behaviour:** decode the whole snapshot off to the side; on success, swap it into the surface under the renderer lock, then resize to the surface's current grid. On failure return false and change nothing. Clear selection, search and other state that points into the old screen.

- [ ] Tests named `restore snapshot: ...`: round-trip with vim-style alternate screen, mouse mode, bracketed paste and 5,000 lines of primary scrollback, then leaving the alternate screen shows the primary text; truncated and bit-flipped input returns false with the old text intact; a different grid size reflows; output fed after restore continues an unfinished escape sequence.
- [ ] Implement with Ghostty's own snapshot decoder (`include/ghostty/vt/snapshot.h`, `example/c-vt-snapshot`).
- [ ] `tools/snapshot-fixture` uses libghostty-vt in the container to record real vim output into `vim.snapshot`, plus the expected visible text.
- [ ] Report the size of each fixture snapshot, raw and with zstd -3, next to the raw output that produced it.
- [ ] If this cannot be done in a small patch, stop and report what blocks it. Do not silently switch to replay.

### Task 4: Spike app
**Files:** Create `mac/Spike/{project.yml,Sources/*.swift,Tests/*.swift}`.

**Units:** `GhosttyRuntime` (app/config lifetime and runtime callbacks), `TerminalSurfaceView: NSView` (surface, layer, keyboard with IME through `NSTextInputClient`, mouse, scrolling, copy/paste, focus, scale changes), `ByteFeed` (serial background queue owning writes and teardown), `PTYProcess` (forkpty-style child owned by the app), `SpikeApp` (window; command field that defaults to the login shell and accepts e.g. `ssh myhost`; buttons Load Snapshot and Flood), `SelfTest`.

Clipboard reads by programs are denied. `ghostty_surface_config_s.backend` is always host-managed.

- [ ] `Spike --selftest OUT_DIR` opens the window, runs the checks, writes `results.json` (`{"checks":[{"name","pass","detail"}]}`) and `*.png` captures of its own window, and exits 0 only if all pass, with a 60 s watchdog. Checks: `feed_text`, `split_utf8`, `key_callback`, `mouse_callback`, `resize_callback`, `no_query_replies`, `snapshot_vim`, `corrupt_snapshot`, `close_during_flood`, `metal_device`.
- [ ] `results.json` also has `"metrics"`: feed throughput (MB/s), key-to-callback latency (p50/p99), idle CPU over 5 s, and memory after a 100 MB flood. Recorded, not gated, to set milestone 1 budgets.
- [ ] `ByteFeed` queues at most 4 MiB, then stops reading the PTY so the program waits; it combines queued chunks into one `write_buffer` call.
- [ ] Screen text comes from `ghostty_surface_read_text`, not from pixels.
- [ ] Unit tests cover `ByteFeed` ordering and teardown, and `PTYProcess` echo, resize and exit.

### Task 5: CI and an installable build
**Files:** Create `.github/workflows/{ci.yml,ghosttykit.yml,release.yml}`, `README.md`, `LICENSE`, `docs/m0-checklist.md`.

- [ ] `ghosttykit.yml` (reusable): on `macos-26-intel`, Zig 0.17.0 with a pinned checksum, builds `-Demit-xcframework=true -Dxcframework-target=native -Demit-macos-app=false -Dapp-runtime=none -Doptimize=ReleaseFast -Dsentry=false`; caches by hash of `PIN`, `patches/`, Xcode version and Zig version; uploads the framework with `ghostty.h`.
- [ ] `ci.yml`: matrix of Linux Zig test filters (`HostManaged`, `suppress replies`, `restore snapshot`), Mac build + unit tests, Mac self-test uploading screenshots even on failure. Final job named `ci` fails unless every needed job succeeded. Job timeouts, third-party actions pinned by commit, `permissions: contents: read`.
- [ ] `release.yml`: on tag `m0-*`, ad-hoc sign and publish a zipped prerelease.
- [ ] `docs/m0-checklist.md`: install and Open Anyway steps; typing feel against Ghostty locally and over SSH; vim, htop mouse, selection and copy; Load Snapshot; Flood; closing mid-flood.

## Exit criteria
CI green including the self-test, and the checklist confirmed on a real Intel Mac. Otherwise stop and revisit rendering.
