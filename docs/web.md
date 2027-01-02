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

## The page
- The keys are tmux's, after Ctrl+B: `%` and `"` split, arrows and `o` move
  between panes, `c` opens a tab, `x` closes a pane, `z` zooms, `?` lists them
  all, and `>` opens the pane's menu. A tmux window is a tab here. Ctrl+B twice
  in a terminal sends one to the program. Closing ends an idle shell only; anything else goes
  on running.
- ⇧⌥N new session, ⇧⌥S to the session list and back, ⇧⌥P the password field.
  Installed as an app, Ctrl+Shift+N, T and W (⌘ on a Mac) also make a session,
  make a tab and close a pane; in a browser tab they are the browser's.
- The list of sessions goes on the left, right, top or bottom: right-click it,
  or Shift+F10 in it. Ctrl+Shift+/ (⌘/) hides it, and ⇧⌥S shows it while the
  keyboard is in it. The side, width and folding are kept by the browser.
- Going to a session or pane: Ctrl+B `w` (or ⇧⌥K) opens the picker with every
  session, tab and pane, Ctrl+B `s` with the sessions. Type to narrow it; ↑ ↓
  (or Ctrl+P and Ctrl+N, which some browsers keep for themselves) move, Return
  goes, Ctrl+Return (⌘Return) shows it beside, Alt+1 to 9 (⌘ or ⌥ on a Mac)
  jump, Esc closes. ⌘K too, on a Mac.
- `/` in a list on a side, or ⇧⌥F (⌥⌘F), filters it; Esc clears it.
- ⇧⌥A (⌘.) or the eye shows Activity: what needs you, works and is done.
  Ctrl+B Alt+N or ⇧⌥U (⌥⌘N) goes to the next pane that needs you.
- In the list: arrows, Home, End and a first letter move; ← → fold; Return shows
  the session; F2 or a double-click renames; Alt and an arrow, or dragging,
  reorders. Ctrl+Shift+1 to 9 (⌘1 to 9 on a Mac, installed) shows a session by
  its place. With more than six, idle sessions fold into one row.
- After Ctrl+B on a row of the list: `$` renames its session, `,` renames a tab
  row, `&` closes it and `x` closes a pane row. On other rows `&` and `x` do
  nothing; the other keys act on the shown session, as anywhere.
- Ctrl+Shift+C copies (⌘C on a Mac). Ctrl or ⌘ and a click opens a web link.
- Without WebGL 2, text after a flag emoji is drawn one cell to the left.
- A page hidden for 10 s stops receiving output and catches up when shown. An
  idle page sends and receives nothing.
- With several pages on one session, the one used last sets the size.
- The page reconnects by itself when `foo web` restarts. It does not watch for a
  Foo server that was restarted from a shell: show the tab again, or press +,
  which also makes a session.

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
