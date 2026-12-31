# Milestone 0 checklist (Intel Mac, macOS 26)

## Install
- [ ] Download `Spike-m0-*-x86_64.zip` from the prerelease, unzip it and move `Spike.app` to Applications.
- [ ] Open it once. macOS blocks it, because it is not notarised.
- [ ] System Settings > Privacy & Security > Security: press **Open Anyway** for Spike, then confirm.

## Typing feel
The command field is at the top; Return starts a new session (empty means your login shell).
- [ ] Local shell: typing, held keys and fast output feel as good as in Ghostty.
- [ ] `ssh <host>` in the command field: password or key prompt works, and typing feels as good as over SSH in Ghostty.
- [ ] Accented and dead keys, and an input method if you use one, show the composing text in place.
- [ ] Control-C, Control-R, Option-arrows and Command-C / Command-V behave as expected.

## Backends and timing
The window subtitle shows the active choice. Changing it restarts the session.
- [ ] **Foo path** (the app owns the PTY) against **Ghostty path** (Ghostty's own): note any difference in typing feel.
- [ ] macOS AutoFill heuristics are off by default, as in Ghostty. To compare, quit Spike and run
      `open -a Spike --args -NSAutoFillHeuristicControllerEnabled YES`; the subtitle shows the state.
- [ ] **Benchmark** (about 20 s; do not type meanwhile), then **Copy** the results.
- [ ] Resize the window on both paths: note any flicker.

## Screen, mouse, clipboard
- [ ] `vim`: draws correctly, resizes with the window, and quitting restores the shell text.
- [ ] `htop`: clicking and scrolling work.
- [ ] Select by dragging, Command-C, then paste into another app.
- [ ] Right-click and Control-click: Paste and Select All, plus Copy when there is a selection. In `htop` the click goes to the program instead.
- [ ] Scroll back through long output with the trackpad.
- [ ] Move the window between displays of different scale, if you have them: text stays sharp.

## Buttons
- [ ] **Load Snapshot** shows a vim screen with no crash.
- [ ] **Flood** scrolls 100 MB; the window stays responsive and Control-C still reaches the shell.
- [ ] Press **Flood** and close the window at once: no crash, no hang, and the app quits.

## Record
- [ ] Note anything wrong, plus the `metrics` in `results.json` from the CI `selftest` artifact.
