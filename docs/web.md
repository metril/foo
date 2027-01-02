# Foo in the browser

`foo web` serves a page that shows the host's Foo sessions: one list, one
terminal. It is the same program as the server. Sessions keep running when the
page is closed, the connection drops or `foo web` stops.

**Whoever logs in has a full shell on the host, as you.** By default only the
host itself can reach the page, and every connection needs a login.

## Starting
Build the program (`scripts/build-server.sh`, needs Docker), put
`build/dist/foo` on the host, and run `foo web start`. It prints a link:
open it in a browser on the host.

| Command | |
|---|---|
| `foo web start` | start it if needed, and print a login link |
| `foo web stop`, `status` | stop it; say whether it runs and where |
| `foo web link` | another login link |
| `foo web passwd [--remove \| --stdin]` | set or remove a password |
| `foo web logout [ID \| --all]` | list logins, or end them and close their pages |
| `foo web install [--service]` | copy the program to `~/.local/bin`; with `--service`, also run it as a user service, now and at boot |

Installing Foo or starting its server never starts `foo web`.

`--service` checks that the service answers, and fails with the reason if not.
The service is tried again every 5 s, so an address that comes up late at boot
is waited for; bad settings are not retried.

After an upgrade the server that is running is still the old one. Until it is
restarted (`foo server stop`, then `foo server start`; programs keep running)
the password field may not open by itself.

## Reaching it from another machine
Without changing any setting, over ssh:

    ssh -L 8940:127.0.0.1:8940 you@host

Then open the link on your machine. If you use another local port, put it in the
link too. With tunnels to several hosts, give each its
own local port (`-L 8941:127.0.0.1:8940`). Two hosts tunnelled to the same local
address share the browser's storage for that address; the page then says that a
different host answers, and asks before it logs in.

If the host, or the machine you browse from, has other users you do not trust,
plain HTTP on loopback is not enough: use HTTPS. The different-host notice
guards against mistakes, not against someone imitating the host.

Anything else needs HTTPS. Settings are in `~/.config/foo/config.toml`. They are
read when `foo web` starts, so after a change run `foo web stop` and
`foo web start`:

```toml
[web]
listen   = "127.0.0.1:8940"            # or a list of addresses
url      = "https://foo.example.net"   # the address you open, if different
cert     = "/path/cert.pem"            # serve HTTPS itself; key is needed with it
key      = "/path/key.pem"
insecure = false
```

An address beyond the host itself needs `cert` and `key`, or an `https` `url`
with a proxy in front; otherwise `foo web` does not start and says why.
`0.0.0.0` and `[::]` also need `url`.

**Behind Caddy**, on the same host. Keep the default `listen`, set
`url = "https://foo.example.net"`, and in the Caddyfile:

    foo.example.net {
        reverse_proxy 127.0.0.1:8940
    }

**Behind `tailscale serve`**, for your tailnet only:

    tailscale serve --bg 8940

Set `url` to the `https://` address it prints.

A proxy's own sign-in works in front of the page and does not replace Foo's
login.

**`insecure = true`** serves other machines over plain HTTP. Then anyone on the
network path can read and change the traffic, passwords and keystrokes
included, and the browser keeps the login key where a script in the page can
copy it. Browsers also restrict the clipboard there.

## Logging in
- A link works once, within 10 minutes. Its code is in the part of the address
  that browsers do not send, so it stays out of logs.
- It makes a key in the browser, which the host remembers for 30 days from last
  use. Over HTTPS and on `localhost` or `127.0.0.1`, page scripts can use the key
  and cannot copy it. There are no cookies.
- A key is good for the one address it was made at.
- `foo web passwd` adds a password (at least 8 characters, stored hashed), so
  you can log in without a shell on the host, and a password manager can fill
  it. Wrong attempts slow down. So anyone who can reach the port can keep new
  logins waiting; open pages are not affected.
- Changing or removing the password ends no logins: `foo web logout --all` does.
- Right-click the host's block to log out, or use `foo web logout`.

## Using it
If you know tmux, you know most of it. One list shows the host's sessions.
A **tab** is what tmux calls a window. A tab is split into **panes**, and each
pane runs a shell or a program. You do not attach or detach: every session is
there, and closing the browser stops nothing.

- Press `Ctrl+B`, then a key, as in tmux. The pane's header shows `Ctrl+B` while
  it waits. `Esc` or a key that does nothing ends it.
- The prefix cannot be changed yet.
- `Ctrl+B w` opens the picker: every session, tab and pane. Type to narrow it.
  `↑` `↓` (or `Ctrl+P`, `Ctrl+N`) move, `Return` goes, `Ctrl+Return`
  (`⌘Return` on a Mac) shows it beside, `Alt+1` to `9` (`⌘` or `⌥` on a Mac)
  jump, `Esc` closes. `Ctrl+B s` lists sessions only.
- `Shift+Alt+S` goes to the list and back. There, arrows, `Home`, `End` and a
  first letter move; `←` `→` fold; `Return` shows the session; `F2` or a
  double-click renames; `Alt` and an arrow, or dragging, reorders. `/` filters
  (a list on a side only), `Esc` clears.
- On a row of the list, `Ctrl+B $` renames its session, `Ctrl+B ,` its tab,
  `Ctrl+B &` closes its tab and `Ctrl+B x` its pane. On other rows `&` and `x`
  do nothing.
- Right-click the list, or press `Shift+F10` in it, to put it left, right, top or
  bottom. Right-click the host's block to log out.
- The eye, or Activity, lists what needs you, works and is done. With more than
  six sessions, idle ones fold into one row.
- `Ctrl+B >`, or right-click on a pane's header, opens its menu: everything that
  can be done with that pane, also moving it and ending its session.
- With the mouse: drag a gap to resize, a header to move a pane. `Ctrl` or `⌘`
  and a click opens a web link. `Ctrl+Shift+C` copies the selection (`⌘C` on a
  Mac).

**The browser's own keys.** In a normal browser tab, `Ctrl+W`, `Ctrl+N` and
`Ctrl+T` (`⌘` on a Mac) belong to the browser, and `Ctrl+W` closes the tab.
A program in a pane gets them only in an installed window (the browser's
"Install app"). The same holds for the `Ctrl+Shift` forms marked `*` below.

### Shortcuts
Keys marked `*` work only in an installed window.

<!-- shortcuts -->
| Does | Linux and Windows | Mac |
|---|---|---|
| Go to a session or pane | `Ctrl+B w`, `Shift+Alt+K` | `⌃B w`, `⌥⇧K`, `⌘K` |
| Go to a session | `Ctrl+B s` | `⌃B s` |
| Activity | `Shift+Alt+A` | `⌥⇧A`, `⌘.` |
| Next pane that needs you | `Ctrl+B Alt+n`, `Shift+Alt+U` | `⌃B ⌥n`, `⌥⇧U`, `⌥⌘N` |
| Filter the list | `Shift+Alt+F` | `⌥⇧F`, `⌥⌘F` |
| Split right | `Ctrl+B %`, `Ctrl+Shift+D` | `⌃B %`, `⌘D` |
| Split down | `Ctrl+B "`, `Ctrl+Shift+E` | `⌃B "`, `⇧⌘D` |
| Zoom | `Ctrl+B z` | `⌃B z` |
| Close pane | `Ctrl+B x`, `Shift+Alt+W`, `Ctrl+Shift+W` \* | `⌃B x`, `⌥⇧W`, `⌘W` \* |
| Move to a new tab | `Ctrl+B !` | `⌃B !` |
| Swap with the pane before | `Ctrl+B {` | `⌃B {` |
| Swap with the pane after | `Ctrl+B }` | `⌃B }` |
| Open in its own window, or dock back | `Shift+Alt+O` | `⌥⇧O`, `⌥⌘U` |
| Go to the pane on that side | `Ctrl+B arrow` | `⌃B arrow`, `⌥⌘arrow` |
| Next pane | `Ctrl+B o` | `⌃B o` |
| Last pane | `Ctrl+B ;` | `⌃B ;` |
| Resize by 1 cell | `Ctrl+B Ctrl+arrow` | `⌃B ⌃arrow` |
| Resize by 5 cells | `Ctrl+B Alt+arrow` | `⌃B ⌥arrow` |
| Scroll back and copy | `Ctrl+B [` | `⌃B [` |
| Scroll back a page | `Ctrl+B Page Up` | `⌃B Page Up` |
| New tab | `Ctrl+B c`, `Shift+Alt+T`, `Ctrl+Shift+T` \* | `⌃B c`, `⌥⇧T`, `⌘T` \* |
| Close tab | `Ctrl+B &` | `⌃B &` |
| Rename tab | `Ctrl+B ,` | `⌃B ,` |
| Next tab | `Ctrl+B n` | `⌃B n` |
| Previous tab | `Ctrl+B p` | `⌃B p` |
| Last tab | `Ctrl+B l` | `⌃B l` |
| Tab by number | `Ctrl+B 0–9` | `⌃B 0–9` |
| New session | `Shift+Alt+N`, `Ctrl+Shift+N` \* | `⌥⇧N`, `⌘N` \* |
| Rename session | `Ctrl+B $` | `⌃B $` |
| Previous session | `Ctrl+B (` | `⌃B (` |
| Next session | `Ctrl+B )` | `⌃B )` |
| Last session | `Ctrl+B L` | `⌃B L` |
| Take the session out of the window | `Ctrl+B d` | `⌃B d` |
| To the session list, and back | `Shift+Alt+S` | `⌥⇧S` |
| Hide or show sessions | `Ctrl+Shift+/` | `⌘/` |
| Session by number | `Ctrl+Shift+1–9` | `⌘1–9` \* |
| Paste | `Ctrl+B ]` | `⌃B ]` |
| Password field | `Shift+Alt+P` | `⌥⇧P` |
| Pane menu | `Ctrl+B >` | `⌃B >` |
| Keyboard shortcuts | `Ctrl+B ?` | `⌃B ?` |
| Send Ctrl+B to the program | `Ctrl+B Ctrl+B` | `⌃B ⌃B` |
<!-- /shortcuts -->

Arrows after `Ctrl+B` repeat without the prefix for half a second.

### Copy mode
`Ctrl+B [` reads back through a pane and copies, with the keys of tmux's
`mode-keys vi` and some of its emacs ones. The keys are the same on a Mac. In a
browser tab copy with `Return` or `y`: `Ctrl+W` closes the tab.

<!-- copy keys -->
| Does | Keys |
|---|---|
| Move | `←` `→` `↑` `↓` `h` `j` `k` `l` `Ctrl+P` `Ctrl+N` |
| Word forward, back, to its end | `w` `b` `e` |
| The same, words ending only at blanks | `W` `B` `E` |
| Start of the line, first letter, end | `0` `Home` `Ctrl+A` `^` `$` `End` `Ctrl+E` |
| Top, middle, bottom of the screen | `H` `M` `L` |
| Oldest line, newest line | `g` `G` |
| Paragraph up, down | `{` `}` |
| Page up, down | `Page Up` `Alt+V` `Page Down` `Ctrl+F` `Ctrl+V` |
| Half a page up, down | `Ctrl+U` `Ctrl+D` |
| Scroll a line down, up | `J` `K` |
| Search down, up | `/` `Ctrl+S` `?` `Ctrl+R` |
| Next match, the other way | `n` `N` |
| Start selecting | `Space` `v` `Ctrl+Space` |
| Select whole lines | `V` |
| Go to the selection's other end | `o` |
| Copy and leave | `Return` `y` `Ctrl+W` `Alt+W` |
| Copy to the line's end and leave | `D` |
| Copy and stay | `Ctrl+Shift+C` |
| Drop the selection, else leave | `Esc` |
| Leave | `q` `Ctrl+C` |
<!-- /copy keys -->

A search is for plain words, not a pattern. Upper and lower case are the same
unless you type a capital. It starts when you press `Return`.

### tmux keys that Foo does not have
After the prefix:

| tmux | Instead |
|---|---|
| `Space`, `E`, `M-1` to `M-7` (layouts) | Not there. Drag a gap or resize; double-click a gap to even its sides. |
| `C-o`, `M-o` (rotate panes) | Swap with `{` and `}`. |
| `.` (move window) | Not there. Tabs keep their order. |
| `'` (window by index) | `0` to `9`, or the picker (`w`). |
| `f` (find window) | The picker (`w`). |
| `q` (pane numbers) | Arrows, `o` or the picker. |
| `m`, `M` (mark a pane) | The pane's menu, Arrange. |
| `<` (window menu) | Right-click a tab, or a row of the list. |
| `M-p` (previous window with an alert) | `M-n` goes to the next pane that needs you, and Activity lists them all. |
| `#`, `=`, `-` (paste buffers) | One clipboard, the system's. `]` pastes it. |
| `:` (command prompt) | Not there. Use the pane's menu, or `foo` in a shell. |
| `/`, `~` (describe a key, messages) | `?` lists the keys. |
| `C`, `D` (customise, choose client) | Not there. No settings yet; every page sees every session. |
| `i` (window info) | The pane's header and the list say it. |
| `r` (redraw) | Reload the page. |
| `t` (clock) | Not there. |
| `C-z` (suspend client) | Close or switch the browser tab. |
| `Delete`, `Shift`+arrows (pan a larger window) | Not there. The page in use sets the size. |

`x` and `&` do not ask, and do not kill: see Closing a pane.

In copy mode, against `copy-mode-vi`:

| tmux | Instead |
|---|---|
| `v`, `C-v` (rectangle) | Not there. `v` starts a selection, `C-v` pages down. |
| `f` `F` `t` `T` `;` `,` (jump to a letter) | Search, or move by words. |
| `#` `*` (search the word here) | Type it after `/` or `?`. |
| `%` (matching bracket) | Search for it. |
| `1` to `9` (repeat) | Hold the key. |
| `:` (go to a line) | Search, page, `g` or `G`. |
| `A` (append to the buffer) | Not there. Copy again. |
| `X`, `M-x` (set and go to a mark) | Not there. |
| `P` (hide the position) | Not there. |
| `z` (scroll the line to the middle) | `J` and `K`. |
| `r` (refresh) | The pane is always current. |
| `C-e`, `C-y`, `C-Up`, `C-Down` (scroll a line) | `J` and `K`. `C-e` goes to the line's end. |
| `BSpace`, `C-h` | `h` or `←`. |
| `C-j` | `Return`. |
| `C-b` (page up) | `Ctrl+B` is the prefix. `Page Up`. |

Against `copy-mode` (emacs), also not there or different:

| tmux | Instead |
|---|---|
| `Space` (page down) | Starts a selection. `Page Down`. |
| `C-f`, `C-b` (a letter right, left) | `→`, `←`. `C-f` pages down. |
| `g` (go to a line) | `g` goes to the oldest line. |
| `R` (rectangle) | Not there. |
| `M-b`, `M-f` | `b`, `e`. |
| `M-m` | `^`. |
| `M-<`, `M->` | `g`, `G`. |
| `M-R`, `M-r` | `H`, `M`. |
| `M-{`, `M-}` | `{`, `}`. |
| `M-Up`, `M-Down` | `C-u`, `C-d`. |
| `M-1` to `M-9` (repeat) | Hold the key. |
| `M-l`, `C-l` (centre) | Not there. |
| `C-g` (drop the selection) | `Esc`. |
| `C-k` (copy to the line's end) | `D`. |
| `C-M-f`, `C-M-b` (brackets) | Search. |
| `Escape` (leave) | Drops a selection first, then leaves. |

The mouse works as on a web page: drag to select, the wheel to scroll.

### Windows of their own
The header's button, or the pane's menu, opens a pane in its own browser window;
a tab's menu does the same for a tab. "Dock back" returns it. Closing the window
puts it back too.

### Also
- `Shift+Alt+N` makes a session and `Shift+Alt+P` opens the password field.
- Without WebGL 2, text after a flag emoji is drawn one cell to the left.
- A page hidden for 10 s stops receiving output and catches up when shown. An
  idle page sends and receives nothing.
- With several pages on one session, the one used last sets the size.
- The page reconnects by itself when `foo web` restarts. It does not watch for a
  Foo server that was restarted from a shell: show the tab again, or press +,
  which also makes a session.

### Limits
- A browser that blocks popups opens one window per click: "Reopen windows" then
  needs a press for each.
- On a plain-http address other than the host's own (`insecure`), a window that
  closes or crashes without a word is noticed only when you return to the main
  page, choose its row or reload.
- After more than about 1 MB of output at once, copy mode may drop the selection,
  and may land on another copy of repeated lines.
- Entering copy mode just as a program clears and reprints can show the new
  history instead of its end.
- The page keeps 10,000 lines of each pane.
- A second split asked for before the first is answered divides the old pane.
- Two unnamed shells in one folder look alike.
- When a pane ends, the last key typed in it decides where the keyboard goes.
  After `Return` or `Ctrl+D` it goes on to the neighbour; otherwise the
  neighbour says "Return to type here".

## Closing a pane
Closing ends an idle shell, and its `&` jobs end with it. A pane running
anything, one with a stopped (Ctrl-Z) program, or one sent a Return within the
last second is kept, in a session of its own. "End session" ends every pane:
the page asks first, naming what runs, if the host finds one that a close would
keep. With a server older than this it always asks.

## Shell integration
A login shell started by Foo marks its prompts and commands (OSC 133) and
reports its folder (OSC 7): bash 5.1 or later, zsh and fish 3 or later. The
marks are printed by hooks: `PS1`, `PROMPT` and the like are left as they are.
No startup file is changed, and shells started from that one are left alone. To
turn it off, put this at the top of `config.toml`; new shells read it:

```toml
shell_integration = false
```

- A shell is left without marks when they could change how it behaves: an older
  bash, a system `zshenv` that sets `ZDOTDIR`, a home with no zsh startup file,
  a `DEBUG` trap without bash-preexec, an exported or read-only `PS0` or
  `PROMPT_COMMAND`, `set -a` on in bash, an exported function whose name bash's
  posix mode would lose, or a `conf.d/foo.fish` of your own.
- A theme that replaces zsh's hooks removes the marks. Taking the hooks out
  after the first command leaves that command shown as running.
- bash and zsh mark a prompt with `133;P`, since `A` would start a new line on
  the server's screen only.
- bash startup files see `PROMPT_COMMAND` as an array, with one entry of Foo's
  that is gone by the first prompt.
- A prompt theme may send the marks too; that does no harm.
- `exec` is not marked as a command. In bash, `exec` of another shell stays
  shown as running.
- fish 4 marks commands itself, on or off. It ends a command when `read` shows
  its prompt, so closing the pane then counts the shell as idle.

Where a shell still differs from one without Foo:
- `set -e` in a bash startup file does not end the shell when a later command
  there fails.
- `$0` inside `.zshenv` is not that file's path.
- A distribution's fish 3, with `XDG_DATA_DIRS` unset, also reads `conf.d` files
  under `/usr/local/share/fish`.
- bash older than 5.1: after a startup file ending in `return N`, the first `$?`
  is N rather than the status before it.

## Passwords
When a program asks for a password, a field opens at the prompt. A password
manager can offer there. Return sends it; Esc closes the field and you type into
the terminal; Ctrl-C and Ctrl-D go to the program.

**What Foo checks.** A program counts as asking when its terminal does not echo,
and either reads whole lines or echoes the newline (`sudo`, `sudo-rs`, `ssh`,
`read -s`, `getpass`). The host looks when output pauses, and again right before
writing what you sent. If the program has stopped asking, nothing is written, so
a password does not land in a shell or its history. A field that has the keyboard
or text then stays until Return or Esc, so that what you are still typing goes
nowhere.

**What it cannot check.**
- A prompt on a further host, reached with `ssh` inside a pane.
- Programs that draw their own prompt, and prompts that print nothing.
- Panes started by an older Foo.

For these, ⇧⌥P opens the field without the check, and says so: what you enter
goes to whatever is in front. Foo cannot tell a real prompt from a program that
imitates one; it never fills anything itself.

## Not there yet
tmux sessions, several hosts in one page, settings,
notifications, and programs setting or reading the clipboard.

## Testing
`scripts/web.sh e2e` drives Chromium, Firefox and WebKit against
`build/dist/foo`, in a container made from Playwright's image, and then checks
the budgets in `docs/budgets.json`.
