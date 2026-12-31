# Milestone 1 checklist (Intel Mac, macOS 26)

## Install
- [ ] Download `Foo-m1-*-x86_64.zip` from the prerelease, unzip it and move `Foo.app` to Applications.
- [ ] Open it once. macOS blocks it, because it is not notarised.
- [ ] System Settings > Privacy & Security > Security: press **Open Anyway** for Foo, then confirm.

## Connect and install the server
- [ ] Type a host, press Return. Password, passphrase, 2FA and new-host-key questions appear in a sheet naming the host.
- [ ] A wrong password shows ssh's own message. Cancel stops connecting.
- [ ] On a host without Foo: the sheet says what goes where; **Install**, then **Start**. Allow local network access if asked.
- [ ] A host with a changed key shows ssh's warning, with nothing to accept.
- [ ] A host whose shell prints a banner, and one reached through a jump host, both connect.
- [ ] The host appears in the field's list next time.

## Panes
- [ ] **New Pane** (Command-N); type, run `vim` and `htop`, select, copy and paste.
- [ ] Choose a pane (Command-P): arrows and Return work without the mouse.
- [ ] **Load Older Lines** (Shift-Command-O) after long output, then scroll up.
- [ ] Close the window. Reopen the app and attach: the program is still running and the screen is right.
- [ ] `exit` in a pane: the status says so.
- [ ] Flood (`yes | head -c 200M`): the app stays responsive and Control-C works.

## Losing the connection
- [ ] Turn Wi-Fi off during output: within 15 s the pane dims with the reason and stays readable.
- [ ] Return reconnects with nothing lost or repeated.
- [ ] With **Reconnect automatically** on: sleep and wake, and switch networks; it resumes by itself.
- [ ] With it off, nothing reconnects by itself.

## Typing and resizing
- [ ] Typing feels as good as `ssh` in Ghostty.
- [ ] Debug > Benchmark, then **Copy**, and compare with `docs/m0-results.md`.
- [ ] Drag-resize with `htop` running: flicker no worse than Ghostty.

## Accessibility and cleanup
- [ ] VoiceOver names the host field, the connection state and the terminal.
- [ ] After quitting, `pgrep -fl 'ssh.*foo-'` prints nothing.

## Record
- [ ] A day of real work, including sleep and a network change. Note anything wrong.

## Failure cases

- [ ] A jump host that asks for a password: answer after more than 10 seconds; it still connects. **Cancel** stops the attempt at any point.
- [ ] Disconnected pane: type another name in the host field, click the pane, press Return. It reconnects to the pane's own host. A reconnect does not take focus from the field or a sheet.
- [ ] Force quit while connected, then launch: `pgrep -fl "ssh -N -M"` shows no old connection. A second copy (`open -n`) says Foo is already running.
- [ ] With `StrictHostKeyChecking no` and a changed host key: the warning stays in the window until **Dismiss**.
- [ ] Quit with a password sheet or the pane list open: the app quits and no `ssh` is left.
- [ ] `seq 100000`, disconnect, reconnect, scroll up: older lines appear by themselves, the view does not jump or flicker, and scrolling goes on. Not while `vim` or `less` is open.
