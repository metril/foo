# Foo: terminal + persistent Linux server

## The web client comes first
Since December 2026 the client being built is a page in the browser, served by
`foo web` ([web.md](web.md), [its design](superpowers/specs/2026-12-31-web-client-design.md)).
**The macOS app is parked, not removed.** What follows about the app describes it
as designed; where this section differs, this section holds.

- The web client comes first. The Mac app is parked, with its code kept and still
  built only when it changes.
- New: `foo web` listens on the network stack, by default on the host only. Until
  now Foo had only a unix socket.
- tmux support moves here, into the Rust side.
- Password filling no longer needs a provider program.
- The page speaks protocol version 3: the host keeps the sessions, tabs and
  splits, so every client sees the same ones ([protocol.md](protocol.md)).
- Undocking opens a browser window with one pane or tab. Nothing is dragged
  back: "Dock back", or closing the window, returns it.
- The keys are tmux's, after `Ctrl+B`, beside the shortcuts of the interface
  design. Nothing is remapped yet ([web.md](web.md#shortcuts)).
- Copy mode is the page's own, with tmux's keys, over the 10,000 lines it holds.
- VS Code, files and agents keep their place after this.

## Context
You want your own terminal app to replace Rex: native on macOS, GPU-rendered, with long-running sessions on Linux and first-class tmux control mode. Rex has the right idea on extensibility, but I found no per-host permissions, it builds in Tailscale, and it autostarts a local server. Foo fixes those three.

**Success:** you use Foo daily instead of Rex from an Intel Mac on macOS 26, against x86-64 Linux hosts.

**Anti-goals:** built-in Tailscale, an app that starts a local server by itself, AI features, accounts, telemetry, network calls to anything but your hosts.

## Decisions
| Yours | |
|---|---|
| Platforms | Intel Mac, macOS 26; Linux x86-64 server |
| Backends | Foo server owns sessions; tmux is an equal backend |
| Host permissions | Ask by category on first use: once / always for this host / never |
| Extensibility | CLI + config file; every action has an API. No Lua or plugins now |
| Closing a tab | Running programs detach and stay listed; idle shells close |
| Server language | Rust |
| Distribution | Public repo, no Apple Developer account |
| VS Code | Open Foo sessions as VS Code terminals, shared with the Mac app |
| Password managers | 1Password first, behind a composable provider interface: fill passwords and use SSH keys |
| Name | Foo (`foo` command) |

| My calls (correct any) | Why |
|---|---|
| GitHub macOS runners, not xtool | xtool's Mac support is beta, arm64-only and unsigned; Apple's licence appears to bar its SDK on Linux |
| Patched, pinned libghostty | Stock surfaces cannot display a remote stream |
| System `ssh`, one private shared connection per host | Uses your existing config, keys and jump hosts; no open ports; never reuses your own SSH master |
| SwiftUI for sidebar/settings, AppKit for terminal and splits | Native look with precise keyboard and focus control |
| MIT licence; TOML config; protobuf protocol | Compatible with Ghostty; readable; versionable from Rust and Swift |
| Plain local tabs are ordinary child shells | They end with the app. Local persistence needs `foo server start` |

## Architecture
```
Mac: Foo.app ── ssh ──> host: foo connect ─ unix socket ─ foo server ─ foo hold (one per pane, owns PTY)
        └────── ssh ──> host: tmux -CC attach
VS Code terminal (on host) ── foo attach ── unix socket ─ foo server
```
- **`foo hold`**: tiny process owning one PTY and a bounded output buffer. Shells survive a server crash or upgrade. Each runs in its own transient systemd user scope, because a service restart would otherwise kill it; without linger it daemonises outside the user manager.
- **`foo server`**: sessions, layouts, screen state (libghostty-vt), scrollback history, events. Checkpoints each screen with its sequence number, so a restart recovers even if a holder's buffer overflowed. A full buffer drops the oldest output and never blocks the program. Unix socket only, same-user peer check.
- **`foo screen`**: one small process per pane that runs libghostty-vt, so no program's output can crash, stall or exhaust the server. The server passes raw output straight to clients and, in parallel, to this process, which returns replies, events and snapshots. If it dies, exceeds its memory or stops making progress, the server restarts it from the last checkpoint and the holder's ring. If the same output fails again, it is skipped and the pane continues with a fresh screen and a notice. The program and the other panes never notice.
- **`foo connect`**: stdio bridge run over SSH. Version handshake first, then multiplexed panes with per-pane flow control.
- **Reconnect:** replay missed bytes by sequence number; if the buffer was exceeded, send a libghostty-vt snapshot, which covers both screens, modes and unfinished input. A patch exposes snapshot import to the app; replaying generated terminal output is the fallback if that fails in milestone 0. Server and Mac build from the same Ghostty commit.
- **Terminal queries:** exactly one side replies, the Foo server or tmux. Mac surfaces and `foo attach` never do, or programs would receive duplicate answers.
- **Several clients:** the last active client sets the size. Read-only attach is supported by the protocol.
- **`Backend` protocol (Swift):** Foo server, tmux and local shell implement the same session/tab/pane/event interface, so UI code never checks which it is.
- **tmux backend:** own control-mode parser in Swift. Uses `pause-after` flow control, `refresh-client -C` for size, `-B` subscriptions for status, and a force-detach that always works. One control client per open session, keeping within sshd's default limit of 10 channels per connection. Sessions that are not open are never polled: tmux's own notifications (`%sessions-changed`, `%unlinked-window-*`) say when the list changed, and Foo then runs `list-panes -a` once. It also does so when you expand the host or return to the app, since tmux does not announce pane titles in other sessions. Minimum tmux 3.2; milestone 3 confirms which notifications each version sends.
- **Files** travel over the Foo protocol on Foo hosts and over SFTP elsewhere. **Forwarding** uses `ssh -O forward` on the shared connection, so both also work on tmux-only hosts.
- **VS Code extension (TypeScript):** runs on the host under Remote-SSH. It adds a Foo terminal profile and an attach/create picker, both running `foo attach`. Closing the terminal detaches. VS Code draws these panes itself, so they do not use libghostty.

## Windows, tabs and panes
Sessions, tabs and splits belong to the host. Windows belong to the Mac and only decide where a tab is shown.
- **Undock:** drag a tab out, or use Move to New Window. The old window closes the gap at once and never keeps a placeholder. Dragging a pane out turns it into its own tab in a new window, and its neighbours fill the space.
- **The link stays:** an undocked tab keeps its place in the sidebar under its session, with a window marker. Selecting it brings its window forward. A tab is shown in one window at a time.
- **Dock again:** drag it back, or use Return to Main Window, which restores its tab position, or its split if the neighbour still exists. Closing an undocked window docks its tabs; closing a tab follows the normal close rule.
- **A window can hold several tabs,** from different sessions and hosts. Window positions, displays and undocked tabs come back when the app restarts; a missing display moves them to an available one.
- **tmux:** undocking a tab is local to the Mac. Undocking a pane uses `break-pane` and docking uses `join-pane`, which other tmux clients also see, so the first use on a host explains this.

## Agents in the sidebar
- **Tree:** session > tab > pane > agent > subagents, to any depth, each with its name or task, type, state (working, waiting, done, failed) and elapsed time.
- **Roll-up:** a collapsed row shows its children's counts and the most urgent state, waiting first, so nothing that needs you is hidden. Finished subagents collapse into a count and clear when the parent finishes.
- **Navigation:** selecting an agent goes to its pane. Subagents running inside the parent's pane lead there; ones with their own pane lead to that pane and stay nested under their parent, even across tabs, windows and sessions on a host. A shortcut jumps to the next agent waiting.
- **Source:** agent hooks report start, state and stop with an ID and a parent ID, never guesses from screen text. Panes and agents started from inside an agent inherit its ID through the environment, which links them without support from the tool. When a tool does not report a parent, the subagent is listed under the pane's main agent.
- **Open interface:** `foo agent working | waiting [TEXT] | done` and `foo name [TEXT]` let any tool report from its pane ([agents.md](agents.md)). IDs and parents (`--id`, `--parent`) follow as additions. On tmux hosts the same data goes through pane options.

## Hosts without the Foo server
The server is optional. Connecting never asks about it.

- **Default:** a host without Foo opens a plain SSH terminal straight away. Tabs, splits, selection, links, forwarding and file copying all work, since they need only `ssh`.
- **What needs the server:** programs that outlive a lost connection or quitting the app, resuming exactly where the output stopped, and sharing a terminal between clients. tmux gives the first of these without Foo.
- **Installing** is something you choose: an item in the host's menu and settings. The sidebar marks a plain SSH terminal as one that ends with its connection, with no sheet, badge count or reminder.
- **Per host, or for all:** `sessions = "auto" | "ssh" | "foo" | "tmux"`. `auto` uses a Foo server that is already there and plain SSH otherwise. Only `foo` offers to install, when you connect to a host that lacks it.
- **Updates:** an incompatible server is never replaced by itself. New terminals open over plain SSH, the host shows that an update is available, and running programs carry on until you update.

## Shell integration
For login shells it starts, the server makes bash, zsh and fish send OSC 133
and OSC 7, through `ZDOTDIR`, `--posix` with `ENV`, and `XDG_DATA_DIRS`; the
scripts are in the runtime directory. No startup file, prompt or prompt variable
is touched, and the shell behaves as without Foo: when in doubt a mark is left
out.

## Attaching from an SSH tab
Running `foo` on a host you reached with plain `ssh` in a Foo tab opens that session natively, over the connection you already have.
- **Commands:** `foo` or `foo new [NAME]` starts the server if needed, creates a session and attaches. `foo attach [NAME]` attaches to an existing one, with a picker if there are several. Typing one of these is the explicit request to start a server; connecting never is.
- **Which client:** `foo` asks the terminal to identify itself. In Foo it attaches natively. In any other terminal, or inside tmux, it attaches as text in place.
- **Takeover:** after approval, `foo` puts the tty in raw mode and carries the normal Foo protocol over it, encoded so SSH's `~` escapes cannot trigger. The tab becomes a connection tab and the session's tabs open beside it. Detaching returns to the remote prompt. Because it reuses the tab's own channel, it works through jump hosts, 2FA, nested `ssh`, `sudo` and containers.
- **Approval:** one keypress in the tab, or "always for this host". The host comes from the local `ssh` process and `ssh -G`, not from remote text. If it cannot be known, such as after a nested `ssh`, there is no "always".
- **Forgery:** printed text can only cause a prompt. After approval the app sends a random token of plain hex with no newline, and continues only if it receives the correct transformed reply within a second. Static text cannot answer, and a shell receiving the token runs nothing.
- **Hosts already connected in the app:** new sessions appear in the sidebar at once over the existing connection, and `foo attach` in one of their panes opens the session as a tab.
- **Save host** on the connection tab adds it to the sidebar from the `ssh` command you typed. Port forwarding, automatic reconnecting and SFTP copies need a saved host, because they need a connection Foo can open itself.

## Open in another app
A shortcut opens the current pane's remote folder in a Mac app, for example as a VS Code Remote-SSH project.
- **Openers** are entries in the Mac config: a name, a shortcut, and either a command as an argument list or a URL template. Variables: `{host}`, `{user}`, `{port}`, `{path}`, `{file}`, `{line}`. Built-in presets, tested before release: VS Code, Cursor, Zed. Each host can choose its default opener and override the `{host}` name.
- **Folder:** the Foo server reads the foreground process's working directory; tmux hosts use `pane_current_path`; plain SSH tabs use OSC 7 when shell integration is on. `folder = "project"` opens the enclosing Git root instead, falling back to the current folder.
- **Host name:** the alias from `ssh_config` or the saved host, so the other app uses the same SSH settings. It makes its own connection.
- **From the host:** `foo open [PATH[:LINE]] [--with NAME]` asks the Mac to open a file or folder. It is subject to the "open in apps" permission. The shortcut is your own action and never prompts.
- **Safety:** openers are defined only on the Mac; hosts can name one but never supply a command. Paths come from the host, so they must be absolute, contain no control characters, and are passed as single arguments without a shell, or percent-encoded in URLs.
- **Cmd-click paths:** Ghostty's matcher finds paths with a `/`, including `:line:column`; Foo also matches plain file names such as `main.rs:42`. Hovering is local and sends nothing. A click sends one request, and the host checks the current folder, then the Git root, then again without a diff's `a/` or `b/` prefix. Files open at the line, folders open as projects, and anything missing shows "not found".
- **Links:** hovering shows the real target. Web links open in the browser; any other scheme asks first. Remote panes never resolve paths on the Mac's disk, and the app always handles Ghostty's open action itself so Ghostty's own opener never runs.
- App commands are found through the app's bundle, since apps started from the Dock do not see the shell's `PATH`.

## Copying files
- **To the host:** drop files or folders on a pane; a small panel shows the destination, by default the pane's current folder, and Return confirms. A pasted or dropped image instead goes to `~/.cache/foo/uploads` (removed after 7 days) and its path is typed at the cursor. The drop panel offers the same choice for any file.
- **To the Mac:** right-click a path and choose Download, or run `foo download PATH...` on the host. Files land in Downloads unless the host has another folder set.
- **From the host's shell:** `foo upload [DIR]` opens a file picker on the Mac; choosing a file is the approval.
- **Scripts on the Mac:** `foo cp FILE... HOST:DIR` and `foo cp HOST:PATH... DIR`, also for folders.
- **Permissions:** what you start on the Mac never prompts. `foo download` uses "send files to Mac". A host can never name a Mac file to read.
- **Typing stays fast:** transfers have the lowest priority on the shared connection and keep little data in flight.
- **Transfers:** progress and cancel in the toolbar. Data goes to a temporary name and is renamed when complete. Interrupted transfers resume if the source is unchanged. Folders skip files whose size and time match. On Foo hosts, folders go as one compressed stream and files are checksummed; already compressed types are not compressed again.
- **Safety:** existing files are never replaced without asking. Names from the host are sanitised and cannot escape the destination; links are copied as links and never followed out of the folder. Downloads get macOS's quarantine mark and are never opened automatically.

## Reconnecting
- **`auto_reconnect` is off by default.** Set it globally or per host in config, or with a toggle on the host in the sidebar.
- **Off:** panes stay readable, marked Disconnected; Return or a click reconnects. Nothing retries in the background. Sessions keep running on the host.
- **On:** retries with increasing delays up to 30 s, and at once after wake or a network change. It pauses rather than prompting repeatedly when a password, 2FA code or changed host key needs you.
- Either way, reconnecting resumes where the pane left off. Launching the app does not connect to hosts unless `auto_reconnect` is on for them.

## Scrollback, mouse and copying
- **Scrollback is in memory by default,** 100,000 lines per pane (`scrollback_lines`, 0 turns it off). The newest 10,000 lines stay ready to display; older ones are held as compressed blocks.
- **Disk is opt-in** with `history = "disk"`, globally, per host, or per session or pane from the menu or CLI. It allows `scrollback_lines = "unlimited"` and is the only mode whose scrollback survives a reboot. Turning it on saves what is already in memory; turning it off asks whether to delete the files.
- **Always bounded.** Per-host totals apply even to "unlimited": 512 MiB in memory and 5 GiB on disk by default. At a limit, the oldest history of closed panes goes first, then of open ones. Disk writing pauses, with a visible warning, when the filesystem has under 5% free. Saved history of closed panes expires after 30 days.
- **Manageable.** `foo history ls | rm | export | move` and a Settings page list each pane's lines, size, age and location.
- **Loading:** attaching sends the screen and the latest 2,000 lines, which keeps attaching under 100 KB even for dense logs. Scrolling past that loads more. Ghostty snapshots carry history newest-first so a decoder can prepend it; rebuilding the pane's view is the fallback. Search runs on the server over the full history.
- **One format, two locations:** `$XDG_RUNTIME_DIR/foo/panes/<id>/` for memory mode (a RAM-backed filesystem, so history also survives a server crash or upgrade), `~/.local/state/foo/panes/<id>/` for disk mode. Directories 0700, files 0600. If no RAM-backed directory exists, the server keeps blocks in its own memory and never falls back to disk.
  - `history/NNNNNN.zst`: append-only segments of finished lines as UTF-8 text with standard colour and link escape codes. Lines are stored unwrapped, so they fit any window width. Each segment is a series of independent zstd frames of about 256 KiB of text, readable with `zstdcat FILE | less -R`.
  - `history/index`: first line number, time and byte offset of each frame, plus prompt marks. It can be rebuilt from the segments.
  - `screen.snap`: latest Ghostty snapshot of the live screen, replaced atomically. If a newer Ghostty cannot read it, only the live screen is lost, not history.
  - Only lines that have scrolled off the screen are written, in batches and never on the typing path. Full-screen programs and progress-bar redraws add nothing. Trimming deletes whole old segments.
  - To show old lines, the server loads the frames into a temporary terminal at the client's width and sends the result as snapshot pages.
  - Clearing scrollback (`CSI 3 J`, sent by many `clear` commands) deletes saved history too. Files are not encrypted. Inline images are not kept in history.
- **tmux panes:** older history comes from tmux and is bounded by its own `history-limit` (2,000 lines by default, set in `tmux.conf`, new panes only). Foo shows that limit and never changes it. While attached, Foo keeps new output up to its own limit.
- **Mouse:** click to focus panes, tabs and sidebar items; drag dividers; drag, double-click and triple-click to select; Option-drag for a rectangle; Cmd-click links; right-click menu. Selection stays inside one pane and wrapped lines copy as one line.
- **Programs that use the mouse** (vim, htop) receive clicks and scrolling; hold Shift to select text instead. On attach, Foo restores each pane's mouse mode, read from tmux's `mouse_*` flags on tmux hosts.
- **Copying:** Cmd-C, plus optional copy-on-select (off by default). Your own copying never prompts. A remote program setting the clipboard goes through that host's clipboard permission.
- **Full-screen programs** have no scrollback of their own, as in any terminal.

## Efficiency
Send only what the user can see or asks for, and never add delay to typing to save bytes.
- **Hidden panes do not stream.** Only visible panes receive output. Others send title, status and activity changes. Showing a pane sends the missed bytes or a snapshot, whichever is smaller. On tmux hosts, hidden panes are switched off with `refresh-client -A '%pane:off'` and caught up when shown.
- **Skip what nobody will see.** If output outruns the link, the server drops the backlog for that client and sends the current screen. The full text stays in server history.
- **History on demand.** Older pages are sent when scrolled to or matched by a search, then cached on the Mac. Search returns matches, not history.
- **Small frames.** Binary protocol with variable-length headers. Output is sent at once when idle and combined for a few milliseconds only under load. Layout and status are sent as changes, not full state.
- **Compression.** Streaming zstd for snapshots, history and bulk output. Keystrokes and tiny frames skip it. If `ssh -G` reports `Compression yes`, Foo leaves compression to SSH.
- **No polling, anywhere.** Foo reacts to events: socket and PTY readiness, tmux notifications, and macOS wake and network changes. When idle, the only traffic is the SSH keepalive, which is what detects a dead link. Timers are one-shot deadlines, such as timeouts and reconnect delays, never repeated checks. The one exception outside Foo is tmux, which checks subscribed values itself once a second and sends only changes.
- **Lean code.** Bounded buffers, no copies or per-chunk allocations on the output path, no work for hidden panes on the Mac.
- **Enforced in CI.** Scripted scenarios (idle, typing, build log, flood, hidden panes, reattach, reconnect) record bytes on the wire, latency, CPU and memory. Exceeding a stored budget fails the build.

## Resizing
A remote full-screen program redraws after every size change, and showing half-finished redraws looks like flicker.
- While dragging, the Mac redraws at every step, but the host gets a new size at most every 50 ms, plus the final one.
- After a size change the server holds that pane's output until it pauses for 5 ms, for 50 ms at most, and sends it as one update, so a redraw appears whole. Typing in the pane ends the hold.
- A program's own synchronized output (mode 2026) is respected. These numbers are starting points, tuned against recorded `htop` and `vim` resizes.

## Permissions
One policy engine in the Mac app; every host-initiated request passes through it. Things you do yourself (pressing Copy, dragging a file) do not prompt.

| Group | Categories |
|---|---|
| Data | clipboard read, clipboard write, send files to Mac, read files from Mac |
| Network | open links, open in apps, port forwarding, SSH agent forwarding |
| Attention | notifications, focus/raise window |
| Automation | attach sessions from a tab, control app layout, type into other panes, reach other hosts |

- Order: host rule in Foo's config, global rule in Foo's config, `ssh_config` (forwarding only), saved answer, then ask.
- `~/.config/foo/config.toml` is yours and never rewritten; saved answers live in an app-managed file. Settings shows both, per host, with the source of each rule.
- Prompts are rate-limited, name the host and pane, and default to deny.
- **`ssh_config` is respected.** `ForwardAgent`, `LocalForward`, `RemoteForward`, `DynamicForward` and `ForwardX11` count as your approval. Foo reads the effective values with `ssh -G`, shows them in the host's settings as "from ssh_config", and overrides them only where you set an explicit Foo rule. If agent forwarding is on, settings note that a `Host *` entry would apply it to every host.
- Port forwards from `ssh_config` are opened once, by the master connection; later sessions on it set `ClearAllForwardings=yes` so they are not requested again. Forwards approved in Foo are added with `-F none -S <socket>`. Changing agent forwarding reconnects the host.
- Until prompts exist (milestone 2), every category is denied except what `ssh_config` already allows.
- Escape sequences are never control messages. OSC 52, links and notifications become policy requests; titles and OSC 7 paths are sanitised before display or saving.

## Password managers
- **Provider interface:** a provider is a small program on the Mac that speaks a documented JSON protocol over stdin/stdout and declares what it supports: `unlock`, `search`, `get`, `ssh-agent`. The picker, host bindings and settings only use that interface, so adding Bitwarden or KeePassXC means adding a provider, not changing the app. Several can be enabled at once, with a default per host. Hosts can never install or select one.
- **1Password provider:** wraps the `op` CLI, since I found no official Swift or Rust SDK. The app runs it as a child with its own PTY, never from a background daemon. User reports say 1Password's CLI fails in Rex because macOS blocks its windowless server from 1Password's data.
- **Filling:** a shortcut opens a picker showing the destination host and pane; items bound to that host come first. Foo types the value into that one pane, never a broadcast group, and does not press Return. It never fills by itself, because a remote program can fake a prompt. It warns when the pane is known to be echoing input.
- **Secret handling:** values stay in memory only while filling. They never reach the clipboard, command arguments, logs, saved state or the public API.
- **SSH keys:** each host can name a provider's SSH agent, passed to `ssh` as `IdentityAgent`. An `IdentityAgent` already in your `ssh_config` works from milestone 1.
- **Agent forwarding** is separate from using a key to connect. It follows `ssh_config`, is otherwise off, and can be set per host in Foo. Settings warn that one 1Password approval can cover any of your processes on that host. When enabled, shells get a stable agent socket path that survives reconnects.

## Repository
```
proto/                    protocol definitions
server/crates/            foo-proto, foo-vt (libghostty-vt bindings), foo-hold, foo-server, foo-cli
mac/FooCore/              Swift package, no UI: protocol, tmux parser, policy, config (builds on Linux)
mac/providers/            password manager providers (1password first) + protocol tests
vscode/                   VS Code extension
mac/Foo/                  app; project generated by XcodeGen from project.yml
vendor/ghostty/           pinned revision + patches/ (remote IO, reply suppression, snapshot import, remote path handling)
.github/workflows/        ci.yml, ghosttykit.yml (cached build), release.yml
docs/                     design, protocol, permissions
```

## Milestones
Each gets its own detailed plan and ends with something you can use.

1. `foo web` with login and the page for one host: session list, one pane, resume, password field. **Built.**
2. The interface: tabs, splits, picker, filter, Activity, state, names, undocking, all four placements.
3. tmux.
4. Several hosts, settings, permissions, notifications.
5. VS Code, files and agents, as in milestones 4, 5 and 7 below.

### The Mac app's milestones, parked
0. **Feasibility gate.** On `macos-26-intel`, build patched GhosttyKit and a window that shows fed bytes and returns keystrokes and resizes. Prove that a full-screen program's screen restores from a snapshot made on Linux and that query replies can be suppressed. You run it on your Mac. *Stop and revisit rendering if any of this fails or typing lags Ghostty.*
1. **Remote terminal.** Holder, server, protocol, SSH with password/host-key prompts, no-root install you confirm per host, terminfo setup, attach, reconnect with resume (automatic retry optional, off by default), configurable scrollback, mouse selection and copy, mouse reporting to programs. Includes wire and performance budgets, and the policy core, which denies everything except forwarding set in `ssh_config`.
2. **App shell and policy.** Plain SSH terminals, with the Foo server optional per host. Sidebar tree (host > session > tab > pane), tabs, splits, rename/reorder, undocking tabs and panes into windows and back, Detached group, scrollback search, copy mode, shell integration, attaching from an SSH tab, config, permission prompts and settings, CLI with `--json`.
3. **tmux.** Attach to existing sessions as native tabs and splits, with status and search.
4. **Editors.** Openers with the VS Code, Cursor and Zed presets, `foo open`, and Cmd-click on file paths, including plain names. For Foo sessions inside VS Code: `foo attach` and the extension, shipped as a `.vsix` in GitHub releases. The Marketplace needs a publisher account, so that can come later.
5. **Files and network.** Copy both ways by drop, menu and `foo` commands, open links, port forwarding, image paste/drag with the remote path typed for you.
6. **1Password.** Provider interface, 1Password provider, fill picker with host bindings, per-host SSH agent choice.
7. **Restore and agents.** Layout and folder after reboot, plus scrollback where disk history is on; approved commands rerun. Agent and subagent tree from hooks; approved agents resume their conversation. Broadcast input.
8. **Daily-use release.** Explicit local server on the Mac, performance and security pass, docs, v0.1.

**Unscheduled ideas:** secrets for remote commands (hosts request only secrets listed on the Mac, each approved there; no permanent approval), more password managers, iPhone client, hotkey window, floating panes, host browser pane, predictive typing; in VS Code, a session tree and sending text from the editor. `FooCore` stays free of Mac-only code; nothing else is built for these.

## Details that are easy to get wrong
- **Agent status on tmux hosts:** the hook sets a tmux pane option that the app subscribes to, so no Foo install is needed. Updates arrive at most once a second. Hooks never change an agent's own permission settings.
- **Saved history** can contain secrets, which is one reason disk is opt-in. The pane shows an indicator while its history is being saved.
- **Reruns:** only commands you approved, stored as argument lists, never taken from terminal output.
- **After reboot or logout,** the server starts only if you enabled its systemd user service (with linger) during install.
- **Ghostty pin:** start from v1.4.0, which covers every 2026-10-27 advisory.
- **Signing:** a fixed self-signed certificate in GitHub secrets, so macOS should remember permissions across updates (unverified). First launch of a browser download needs Open Anyway.

## Verification
- **Local, on Linux:** `cargo nextest run`; `swift test` for FooCore in the Swift container. Every test gets its own socket, state directory and `tmux -L` server.
- **Integration:** real SSH to a container; kill the link mid-output and compare screens; kill and `systemctl --user restart` the server and confirm shells live; log out with and without linger; restart the container and confirm restore; old client against new server.
- **Windows:** undock and dock tabs and panes on both backends; no gap or placeholder is left; positions survive restart and a removed display; closing windows never ends a program.
- **Agents:** nested subagents three deep, parallel ones, parents that exit first, missed stop events, and agents started in other panes.
- **SSH-tab attach:** through a jump host, nested `ssh`, `sudo` and a container; `~` sequences in the data; request text printed by `cat` or a hostile program sends nothing executable to the shell; denial and timeout leave a usable prompt.
- **Files:** hostile names (`../`, absolute, control characters, clashing case), link escapes, resume after a drop, changed source, full disk, 10,000 small files; keystroke latency during a large copy stays within budget.
- **Openers:** paths with spaces, quotes, `$`, leading dashes and non-ASCII characters arrive intact and run nothing; folder detection on all three connection types; an unknown opener or missing app gives a clear error. Cmd-click: `src/a.rs:4:2`, `main.rs:42`, diff prefixes, wrapped paths, `example.com:80`, and a path that exists only on the Mac.
- **Reconnect:** with it off, no connection attempts after a drop, sleep or launch; with it on, resumes after each and stops for authentication.
- **History modes:** memory mode writes nothing under the state directory; switch modes mid-session; hit each limit; fill the filesystem; crash the server; reboot in both modes.
- **Scrollback and mouse:** fill a pane past its limit, reattach, load older lines and search them; attach to an already running vim and htop on both backends and confirm clicks, scrolling and Shift-select; copy wrapped and wide-character text.
- **tmux:** recorded transcripts plus live tests on tmux 3.6 and 3.2; flood output, resize, force-detach.
- **VS Code:** extension tests on Linux; reload the window and confirm the same session returns; attach from the Mac at the same time.
- **Password managers:** a fake provider covers the picker, bindings, lock, cancel and timeout in CI; a canary secret must not appear in logs, state files, process arguments or API output. Real 1Password is checked on your Mac, including whether macOS keeps its data-access grant after an update with self-signing.
- **SSH config:** agent and port forwards from `ssh_config` work and open only once with several sessions; an explicit Foo deny overrides each one.
- **Security:** fuzz the protocol and tmux parsers; replay hostile escape sequences and assert that nothing reaches the Mac without a policy decision.
- **Mac CI:** build, unit and UI tests on `macos-26-intel` with screenshots as artifacts. Whether Metal and UI tests run there is unverified, and milestone 0 answers it. Retry hung jobs, since that runner has an open report of them.
- **CI shape:** matrix shards with one aggregator check named `ci`.
- **On your Mac, each milestone:** a short checklist covering typing feel against Ghostty, reconnect after sleep, permission prompts and, from milestone 6, 1Password.
