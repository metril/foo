# Milestone 0 results: passed

Build `m0-2`, checked on an Intel Mac (Core i7-1068NG7, Iris Plus, macOS 26.7.5, 60 Hz, scale 2).

| Key press to pixels, vsync on | p50 | p95 | p99 |
|---|---|---|---|
| Foo path | 22.09 ms | 29.28 ms | 30.12 ms |
| Ghostty path | 21.37 ms | 29.04 ms | 29.93 ms |

Foo's own round trip, key to parsed echo: 0.45 ms p50, 1.28 ms p99.

- Patched libghostty shows, drives and restores a terminal fed from outside, and Linux snapshots restore on the Mac.
- Typing first felt slower than Ghostty. After disabling macOS's AutoFill heuristics and press-and-hold, as Ghostty does, it felt similar. Which setting was responsible was not isolated. The real app must set both.
- Resizing with `htop` over SSH flickers on both paths and in Ghostty itself, so Foo's IO path is not the cause. Milestone 1 tries to improve on it (see Resizing in the design).
