# Foo

A macOS terminal for working on remote hosts. See [docs/design.md](docs/design.md).

**This is an early build (milestone 1), not ready for daily use.** It has one
window showing one pane at a time on a remote host. The programs in a pane run
under a server on that host and keep running when the app disconnects or quits.
There are no local panes, tabs or splits yet.

- The app needs an Intel Mac on macOS 26.
- The server needs Linux x86_64. The app offers to install it over your own
  `ssh` connection, into `~/.local/bin/foo`, without root.
- Connections use the system `ssh` and your `~/.ssh/config`, including its host
  key settings. A changed host key warning from `ssh` is shown in the window.
- Installing and trying it: [docs/m1-checklist.md](docs/m1-checklist.md).
- Zig tests (Linux, Docker): `scripts/ghostty-src.sh`, then `scripts/zig-test.sh FILTER`.
- Core library tests (Linux, Docker): `mac/FooCore/scripts/swift.sh swift test`.

MIT licensed. Ghostty notices are in [vendor/ghostty/NOTICE.md](vendor/ghostty/NOTICE.md);
the app bundles the licences of everything it links and of the server's crates.
