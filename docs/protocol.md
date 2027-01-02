# Foo protocol, versions 1 to 3

`proto/foo.proto` defines the control messages and is authoritative.
`proto/vectors/` holds example frames.

## Transport
A client talks to `foo server` over `<runtime>/server.sock` (mode 0600, peers
of the same user only). Over SSH it runs `foo connect`, which writes `FOO1\n`
and then bridges its standard input and output to that socket. The client
discards up to 64 KiB before `FOO1\n` (login banners). `connect` never starts a
server: without one it exits 3.

## Browser
`foo web` carries the same stream over a WebSocket at `/ws`, which needs an
accepted `Host` and `Origin`. Text messages are JSON with a type in `t`; binary
values are base64url without padding.

Login, one attempt within 10 seconds, messages of at most 4 KiB:

| From | Message |
|---|---|
| host | `{"t":"challenge","challenge":C,"host_id":H,"password":B}` |
| page | `{"t":"key","key":ID,"sig":S}`, `{"t":"code","code":X,"public_key":P,"sig":S}` or `{"t":"password","password":W,"public_key":P,"sig":S}` |
| host | `{"t":"in","key":ID,"name":hostname,"user":user,"version":V}`, or `{"t":"out","reason":"key"\|"code"\|"password"\|"wait","wait_s":N}` and a close |

`C` is 32 random bytes, `P` an uncompressed P-256 point, `S` an ECDSA P-256 /
SHA-256 signature (r then s) of `foo-web-login-1\n{H}\n{origin}\n{C}`, `ID`
the first 16 bytes of the SHA-256 of `P` in hex. A close with code 1013 instead
of an answer: too many pages are logged in, and nothing was used up.

After `in`, binary messages are the byte stream of `server.sock`, cut anywhere:
at most 128 KiB from the page and 64 KiB from the host. The page does
`Hello` itself, on each new stream. Text messages, from the page at most 4 KiB:

| From | Message | |
|---|---|---|
| host | `{"t":"server","up":B}` | first, and on each change; a new stream starts with each `true` |
| host | `{"t":"start_failed","message":M}` | `M` is at most 512 bytes |
| page | `{"t":"connect"}` | look for the server again |
| page | `{"t":"start"}` | start the server, then connect |
| page | `{"t":"logout"}` | end this login and close all its connections |

Unknown text messages are ignored, and so are binary ones while the server is
down. `foo web` starts a server only on `start`, and does not watch for one:
the page sends `connect` when it is shown again or the network returns. With
`url` set and no `cert`, it sends a WebSocket ping every 45 seconds.

## Frames
`varint length` (of the rest), `u8 type`, `varint channel`, payload. Varints are
minimal LEB128 `u32`. Length is at most 1 MiB; larger closes the connection.

| Type | Direction | Channel | Payload |
|---|---|---|---|
| 0x01 CONTROL | both | 0 | `ClientMessage` or `ServerMessage` |
| 0x02 OUTPUT | to client | pane | raw output; the position is counted from `Attached.start_seq` |
| 0x03 INPUT | to server | pane | raw input |
| 0x04 SNAPSHOT | to client | pane | snapshot bytes, ended by an empty frame |

Bit 0x80 on the type means the payload is one zstd frame: used over 512 bytes
when it saves 10%, never when `Hello.compression` is false. A decompressed
payload is at most 4 MiB. Unknown types are skipped.

## Session
`Hello` must come first, within 10 seconds. The server answers with the highest
version both speak; with none it answers version 0 and closes. A request's `id`
is repeated by its reply; a request without its own reply gets `Done`; `id` 0
asks for none. A connection that sends anything malformed is closed.

## Attach
`Attach` sizes the pane (unless `read_only`) and answers with `Attached`:

- `REPLAY`: `have_seq` can be replayed (at most 1 MiB behind, size changes
  known) and is under 16 KiB behind or smaller than a snapshot. OUTPUT follows
  from `start_seq`; `cols`/`rows` are the size there. `end_seq` is the position
  after the output the server already held: what comes before it is past. Older
  servers do not set it.
- `SNAPSHOT`: a libghostty-vt snapshot with at least `history_lines` of
  history (0: 2,000; the most is 100,000), cut at whole pages, in SNAPSHOT
  frames. `start_seq` is the position after it.
- `SCREEN_TEXT`: for a client with another Ghostty commit. The same, holding
  escape sequences that redraw the screen and recent history on a reset
  terminal. While a full-screen program runs, they draw the screen behind it
  with its history and then enter the alternate screen (1049) for the
  program's.

Panes run with `TERM=xterm-256color`. The server answers their queries, once,
as xterm.js 6.0.0 would where an answer says what the terminal is or can do.

No OUTPUT arrives for a pane between `Attached` and the empty frame. A new
`Attached` for a pane replaces what came before, including an unfinished
snapshot. `Event.resized` is in order with output and applies from its place.

`cols`/`rows` of a snapshot are the size of the terminal in it; if the pane's
size differs by `start_seq`, `Event.resized` follows the empty frame.

## Flow control
`Ack{pane, seq}` says the client's terminal has processed all output before
`seq`. A client must send it:

1. as soon as it has consumed the end of a snapshot (the empty frame), with
   `Attached.start_seq`, although that counts no new bytes. After restarting a
   pane whose screen was behind, the server sends nothing more until this;
2. once 256 KiB or more has been consumed since the last acknowledgement;
3. for anything less, within a short time (FooCore: 500 ms).

Nothing is consumed while a snapshot is arriving. More than 1 MiB of
unacknowledged output drops the backlog; once the client owes less than 256 KiB
(what was sent before a restart still counts until the next `Ack`), the server
sends `Attached` with id 0 and a snapshot. It does the same if output was lost.

When a pane ends, a client that is behind gets a last `Attached` (the pending
request's id, else 0) and snapshot of the final screen before `Event.exited`.

## Sizes, focus and input
The client that last attached, typed, resized or focused is the active one and
its size applies. `Focus` also gives a pane priority on that connection: while
it has a backlog, the others share about a fifth of the link, and never wait
more than 500 ms for it. Input needs a writable attachment. After a size change output is
held until it pauses for 5 ms (50 ms at most, or until input), then sent
together.

## Password prompts
Version 2. A pane asks while its terminal does not echo and is either reading
lines or echoing newlines. `PaneInfo.asks_secret` says so, and `Event.asks_secret`
follows each change; version 1 clients get no such event.
`PaneInfo.can_check_secret` is false when the pane's holder predates this, and
then `asks_secret` stays false.

`SendSecret` needs a writable attachment and makes the client active. The value
is 1 to 1024 bytes of UTF-8 without control characters; Return is added. It is
written only if the program still asks and no input is queued or unread, and is
never queued itself. A line typed only in part is discarded first, with the
terminal's kill character, if the terminal reads lines and has one; otherwise
nothing is added, and bytes the program has already read stay its own. With the
kill character disabled (`VKILL` undef), a partly typed line at a line-mode
prompt does join the secret.

One prompt takes one secret: of two answers sent together, or while the program
has yet to read the first, the later gets `secret_ended`. A program that has
read its line but keeps echo off beyond the holder's next look can be given
another.

It is answered by `Done` or one of `secret_ended`, `secret_invalid`,
`secret_unsupported`, `not_attached`. It is never logged, stored or repeated.

## Policy requests
Sent to the active client only; with none, the request is dropped. No reply
means deny, and the server waits for none. `clipboard_write`: `detail` is the
text to set (empty clears; over 512 KiB is dropped). `notifications`: `detail`
is `title: body`. A newer request replaces an unsent one of the same category
and pane.

## Sessions, tabs and panes
A session holds tabs, and a tab a tree of panes and splits. One counter numbers
panes, tabs, sessions and splits; none is reused while the runtime directory
lasts. A session or tab made by `Create` takes its pane's number; one made by
`Place` or a kept `Close` takes a fresh one. An empty `argv` is the login
shell, a zero size 80x24. Names and titles are at most 256 bytes and paths
4096, without control or text-reordering characters. `Event.exited` carries the
exit status, or 128 plus the signal; it follows the pane's last output.

`Create.target` says where the pane goes; without one it is a new session at
the end. A `Create.name` given for a pane that makes a session is the session's
name too, as if typed. A target that cannot be used is an error; one that has gone by the
time the program has started puts the pane in a session of its own. An empty
`cwd` is the folder that the program of the pane it goes beside (or of the
first pane of the session it joins) is in, else the one that pane last
reported, if still a folder, else the home directory.

`PaneInfo.session` and `tab` always say where the pane is. The rest is version
3 only:

- `HelloReply.instance` is 32 hex digits, the same for as long as numbers are
  not reused on this host.
- `HelloReply.home` is the `HOME` the server's shells are started with, up to
  4096 bytes, so that a client can show a folder under it as `~`. It is empty
  below version 3, and a server that does not know the field sends none: then a
  client takes no folder for the home.
- `ListReply.sessions` are all of them, in order, and `now_ms` the host's
  clock.
- `Place` moves a pane or a tab, `SetWeights` resizes a split, `Rename` names a
  session or a tab and `MoveSession` reorders the sessions. Each is answered by
  `Done` or an error.
- `Swap` makes two panes of one or two tabs change places; the weights stay
  with the places. It is answered and told as `Place` is.
- `Close` closes a pane on the screen. An idle shell (the pane's program is a
  known shell, given no `-c`, nothing but short options and `--login`,
  `--posix`, `--interactive`, `--norc`, `--noprofile`, `--no-rcs` or
  `--no-config`, and is in the foreground;
  no command mark is open; no process of its session is stopped, as by
  Ctrl-Z; no Return was sent to it in the last second, as the shell may not
  have started the command) is ended: `CloseReply` says `ENDED`. Jobs running
  in the background do not count: `&` jobs end with their shell. Anything else
  is `KEPT`, in a new session right
  after its old one, or where it is if it was that session's only pane.
  `CloseReply.session` is where it is. `Kill` ends any pane.
- `EndSession` ends every pane of a session, deciding and acting in one step.
  Without `force`, if any pane is one `Close` would keep, nothing is ended and
  `EndSessionReply.busy` names those panes. Otherwise, and with `force`, all
  are ended and `busy` is empty.

Each change is saved in `<runtime>/layout` and then told to every client of
version 3, with pane 0: `Event.session` for each session that is new or has
changed, then `session_closed`, then `order`, if adding new sessions at the end
would not give the order. An unsent event of a session may be replaced by a
newer one. `Event.created` comes before the session that holds the pane. When a
pane ends, its session's change is sent after `Event.exited` is queued, and a
client may see it first. A session may for a moment name a pane that `List`
leaves out because it is ending: clients skip it, and `exited` follows. A
restarted server drops the panes that have gone, or that it cannot reach, and
gives those it does not know of sessions of their own: a pane out of reach at
one start is a new session once a later server adopts it.

The layout, `instance` and the next number are lost with the runtime directory,
and rewritten when the server stops. Without linger it is in `/tmp`, where
systemd ages out files after 10 days: the server and each pane's holder hold a
shared `flock` on the directory, which makes `systemd-tmpfiles` skip it. With
neither alive, as after a `kill -9` of a server with no panes, 10 quiet days
lose all three, and the next start begins afresh under a new `instance`. A pane
started by an older Foo holds no lock: left for 10 days without a server, it
keeps running and can be reached, but may lose its place, names, titles and
older history.

## Pane status
Version 3. `PaneInfo.status` says what a pane is doing, and `Event.status`
sends it whole on each change to every client, attached or not. It is absent
until something is known. Nothing is read from the screen, and times are the
host's clock in Unix milliseconds.

- `command` is the latest between OSC 133 marks: `C` opens it, and `D`, or
  else the next prompt (`A` or `P`), ends it. `number` changes with each new
  command seen (several in one write are seen as one). Absent without shell
  integration. Ending one clears `agent`, `agent_name` and `title_by_program`.
- `program` is the name of the foreground process group's leader. It is looked
  up when a command starts or ends, the title changes, the screen switches, an
  agent reports, on `Close`, and when a restarted server adopts the pane.
  Lookups for marks, titles and screen switches are at most one each 250 ms,
  the last one always made. With
  no command open, finding the pane's own idle shell (as for `Close`) also
  clears the three above.
- `title_by_program`: the title was set while a command was open.
- `attention` is the latest bell or notification (`title: body`, at most 1024
  bytes). A bell does not replace a notification under 5 s old.
- `agent` and `agent_name` come from `Report`, which needs no attachment and is
  answered by `Done` or an error. Text is cut at 1024 bytes and a name at 256,
  both cleaned like names. An empty name removes it; `at_ms` is ignored.

The first change is sent at once, then at most one status a second for each
pane, the last one always arriving. An unsent status may be replaced by a newer
one. The status survives a server restart, and output parsed before it changes
nothing again.

`command` and `full_screen` are state, kept with the screen's position: a crash
or a flood of output does not lose how they now are. The times of a command
seen only after a restart are the restart's, and of several that ran unseen
only the last is told. A bell, a notification, `title_by_program`, `program`
or a report still waiting its second may be lost in a crash, and the first
three in a flood.

## Error codes
`bad_request`, `bad_size`, `no_such_pane`, `not_attached`, `spawn_failed`,
`input_dropped` (the program is not reading; over 4 MiB queued),
`screen_reset` (output that broke the screen process was skipped),
`screen_disabled`, `secret_ended` (not asking, or input is queued),
`secret_invalid`, `secret_unsupported` (an older holder), `no_such_session`,
`no_such_tab`, `no_such_split`, `bad_layout` (the request would make no valid
layout).

## Limits
256 panes, 64 clients, 512 MiB of history shared evenly between panes (at most
256 MiB each), 100,000 lines per pane (`foo server start --scrollback-lines N`
or `FOO_SCROLLBACK_LINES`).

# Command line

| Command | |
|---|---|
| `foo server start [--scrollback-lines N]` | start a detached server; does nothing if one runs |
| `foo server stop` | stop it; programs keep running |
| `foo server status` | exit 3 when not running, 1 when running but not answering |
| `foo server install [--service]`, `uninstall` | under the home directory only |
| `foo new [NAME] [--cwd DIR] [-- CMD...]` | starts the server if needed |
| `foo ls`, `foo kill PANE` | `PANE` is a number, or a name: a pane's own, or the one typed for a session of one pane. A session with its one pane's name, as `foo new NAME` makes, still means that pane. A name of several panes kills none |
| `foo agent working \| waiting [TEXT] \| done [--stdin]`, `foo name [TEXT]` | sends `Report` for the pane in `FOO_PANE`; see [agents.md](agents.md) |
| `foo connect`, `foo version` | |
| `foo web start` | start it detached if needed, and print a login link |
| `foo web stop`, `status`, `link` | exit 3 when not running |
| `foo web logout [ID \| --all]` | list logins, or end them and close their pages |
| `foo web passwd [--remove \| --stdin]` | at least 8 characters; asked twice, or one line of standard input |
| `foo web install [--service]` | as `server install`; `server uninstall` removes both |

Exit status: 0, 1 failure, 2 usage, 3 no server (or no `foo web`), and 78 from
`web run` for settings it cannot serve.

A running `foo web` listens on `<runtime>/web.sock` (mode 0600, same user only)
for the commands, one JSON line each way. It logs to `<state>/web.log` when
started detached; links are never logged.

`sandboxed` says whether the kernel confines every pane's screen process, and
is null with no panes. `panes_left` is null if the server could not be asked.

## `--json`
One object on standard output. Fields may be added, never renamed or removed.

| Command | Object |
|---|---|
| `server start` | `{"running":true,"pid":N,"already_running":B}` |
| `server stop` | `{"stopped":B,"panes_left":N\|null}` |
| `server status` | `{"running":B,"pid":N\|null,"version":S\|null,"panes":N\|null,"sandboxed":B\|null,"runtime_dir":S,"runtime_dir_reason":S,"linger":B,"kill_user_processes":B,"warnings":[S]}` |
| `server install` | `{"installed":[S],"service":B,"warnings":[S]}` |
| `server uninstall` | `{"removed":[S],"warnings":[S]}` |
| `new` | `{"pane":N}` |
| `ls` | `{"panes":[{"pane":N,"session":N,"tab":N,"name":S,"title":S,"cwd":S,"cols":N,"rows":N,"session_name":S\|null,"tab_name":S\|null,"status":STATUS\|null}]}` |
| `kill` | `{"killed":N}` |
| `agent`, `name` | `{"pane":N}`, or nothing at all when there was nobody to tell |
| `version` | `{"version":S,"protocol":N,"ghostty_commit":S}` |
| `web start` | `{"running":true,"pid":N,"already_running":B,"url":S}` |
| `web stop` | `{"stopped":true}` |
| `web status` | `{"running":B,"pid":N\|null,"version":S\|null,"addresses":[S],"pages":N\|null,"server":B\|null}` |
| `web link` | `{"url":S}` |
| `web logout` | `{"logins":[{"id":S,"browser":S,"origin":S,"used":N}]}`, or `{"ended":N}` |
| `web passwd` | `{"password":B}` |
| `web install` | `{"installed":[S],"service":B,"warnings":[S]}` |

`STATUS` is `{"program":S\|null,"full_screen":B,"running":B\|null,"exit":N\|null,"attention":{"kind":"bell"\|"notification","text":S,"at_ms":N}\|null,"agent":{"state":"working"\|"waiting"\|"done","text":S,"at_ms":N}\|null,"agent_name":S\|null}`,
as under [Pane status](#pane-status); `running` and `exit` are of the latest
command, null without shell integration.

Errors go to standard error as `{"error":{"code":S,"message":S}}`, with code
`usage`, `no_server`, `not_running` or `failed`. `connect` writes only the bridge to standard
output.
