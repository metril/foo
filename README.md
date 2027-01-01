# Foo

A terminal for working on remote hosts: the programs run under a server on the
host and keep running when you disconnect. See [docs/design.md](docs/design.md).

**This is an early build, not ready for daily use.** It shows one pane at a
time. There are no tabs or splits yet.

- **In the browser** (being built now): `foo web` on the host serves the page.
  See [docs/web.md](docs/web.md). Whoever logs in has a full shell as you.
- **macOS app** (parked, code kept): needs an Intel Mac on macOS 26. It offers to
  install the server over your own `ssh` connection, into `~/.local/bin/foo`,
  without root, and uses your `~/.ssh/config`, including its host key settings.
  Installing and trying it: [docs/m1-checklist.md](docs/m1-checklist.md).
- The server needs Linux x86_64.
- Web page tests (Linux, Docker): `scripts/web.sh test`; in browsers,
  `scripts/build-server.sh` and `scripts/web.sh e2e`.
- Zig tests (Linux, Docker): `scripts/ghostty-src.sh`, then `scripts/zig-test.sh FILTER`.
- Core library tests (Linux, Docker): `mac/FooCore/scripts/swift.sh swift test`.

MIT licensed. Ghostty notices are in [vendor/ghostty/NOTICE.md](vendor/ghostty/NOTICE.md);
the app bundles the licences of everything it links and of the server's crates.
