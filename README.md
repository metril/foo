# Foo

A macOS terminal for working on remote hosts. See [docs/design.md](docs/design.md).

**This is an early feasibility build.** It only checks that a patched libghostty
can display, accept input for and restore a terminal whose bytes come from
elsewhere. It is not ready for daily use.

- Requires an Intel Mac on macOS 26.
- Installing and trying it: [docs/m0-checklist.md](docs/m0-checklist.md).
- Zig tests (Linux, Docker): `scripts/ghostty-src.sh`, then `scripts/zig-test.sh FILTER`.

MIT licensed. Ghostty notices are in [vendor/ghostty/NOTICE.md](vendor/ghostty/NOTICE.md).
