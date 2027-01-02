"""Reattach (2), versions (6), resize and two clients (8), history (9), full
screen programs (10)."""
import pytest

from harness import SERVERS, assert_consecutive, counter, numbers


@pytest.mark.parametrize("server", SERVERS)
def test_reattach(setup, server):
    host, client, pane = setup.pane(server)
    pane.line("export KEPT=abc123; cd /tmp; printf '\\033[1;31mred\\033[0m\\n'; seq 1 100; echo shell=$$")
    # And the prompt, or the terminal shows what is typed once before it too.
    pane.wait("^shell=\\d+\\n.*[$%#>]$")
    pane.send("echo half-typed")
    pane.wait("echo half-typed$")
    before, history = pane.dump(), pane.text(history=True)
    client.close()
    again = setup.client(host)
    again.ready()
    assert [p["pane"] for p in again.panes()] == [pane.id]
    back = again.attach(pane.id)
    back.wait_same(before["text"])
    assert back.dump()["cursor"] == before["cursor"]
    # The new terminal has the older lines too.
    assert back.text(history=True).split("\n")[-60:] == history.split("\n")[-60:]
    back.send("\r")
    back.wait("^half-typed$")
    back.line("echo $KEPT $PWD $$")
    shell = before["text"].split("shell=")[-1].split()[0]
    back.wait(f"^abc123 /tmp {shell}$")


@pytest.mark.parametrize("server", SERVERS)
def test_other_ghostty_commit(setup, server):
    host, client, pane = setup.pane(server)
    pane.line("printf '\\033[32mgreen\\033[0m\\n'; seq 1 200; echo end-$((2+2))")
    pane.wait("^end-4$")
    pane.echo_works()
    before = pane.dump()
    other = setup.client(host, commit="0" * 40)
    other.ready()
    text = other.attach(pane.id)
    other.event(event="screenText", pane=pane.id)
    text.wait_same(before["text"])
    assert text.dump()["cursor"] == before["cursor"]
    assert text.dump()["restores"] == 0
    assert "green" in text.text(history=True) and "\n1\n2\n3\n" in text.text(history=True)
    text.echo_works()


@pytest.mark.parametrize("server", SERVERS)
def test_no_common_version(setup, server):
    host, client, pane = setup.pane(server)
    other = setup.client(host, hello=2)
    other.connect()
    event = other.state("disconnected", timeout=30)
    assert event["reason"] == "versionMismatch", event
    assert "Version mismatch" in event["summary"], event
    # The server turned that client away and serves the other as before.
    pane.echo_works()


@pytest.mark.parametrize("server", SERVERS)
def test_resize_during_output(setup, server):
    host, client, pane = setup.pane(server)
    pane.line(counter("0.01"))
    pane.wait("^n20$")
    for step, (cols, rows) in enumerate([(120, 40), (60, 15), (100, 30), (40, 10), (90, 28)]):
        pane.resize(cols, rows)
        pane.wait(f"^n{20 + 40 * (step + 1)}$", history=True)
    pane.interrupt()
    pane.line("stty size")
    # And the prompt after it, so that nothing more is to come.
    pane.wait("^28 90\n[^\n]*\\$$")
    assert_consecutive(numbers(pane.text(history=True)), start=1)
    screen = pane.text()
    other = setup.client(host)
    other.ready()
    other.attach(pane.id, 90, 28).wait_same(screen)


@pytest.mark.parametrize("server", SERVERS)
def test_two_sizes(setup, server):
    host, client, wide = setup.pane(server, 100, 30)
    other = setup.client(host)
    other.ready()
    narrow = other.attach(wide.id, 60, 20)
    narrow.line("stty size")
    narrow.wait("^20 60$")
    wide.wait("^20 60$")
    wide.line("stty size")
    wide.wait("^30 100$")
    narrow.wait("^30 100$")
    # Whoever typed last sets the size; with it, both see the same cleared screen.
    narrow.line("clear; stty size; echo both")
    narrow.wait("^both$")
    wide.wait("^both$")
    assert narrow.text().split("\n")[:2] == ["20 60", "both"]
    assert wide.text().split("\n")[:2] == ["20 60", "both"]


@pytest.mark.parametrize("server", SERVERS)
def test_older_history(setup, server):
    host, client, pane = setup.pane(server)
    pane.line("seq 1 30000 | sed s/^/n/; echo end-$((2+2))")
    pane.wait("^end-4$", timeout=60)
    other = setup.client(host)
    other.ready()
    late = other.attach(pane.id)
    late.wait("^end-4$")
    first = numbers(late.text(history=True))
    assert_consecutive(first)
    # At least what was asked for: the server cuts at whole pages.
    assert first[-1] == 30000 and 2000 <= len(first) <= 4000, (first[0], len(first))
    late.call("history", lines=10000)
    late.call("wait_restore", count=2)
    some = numbers(late.text(history=True))
    assert_consecutive(some)
    assert some[-1] == 30000 and 10000 <= len(some) <= 12000, (some[0], len(some))
    late.call("history", lines=100000)
    late.call("wait_restore", count=3)
    every = numbers(late.text(history=True))
    assert_consecutive(every, start=1)
    assert len(every) == 30000


LINES = "seq 1 500 | sed 's/^/line /' > /tmp/$(id -un).txt"
PROGRAMS = {
    # start, what shows it has drawn, how to leave, then what a shell shows
    "vim": ("vim -u NONE -N -c 'set ruler laststatus=2' +100 /tmp/$(id -un).txt", "100,1 .*\\d+%", "\x1b:q!\r"),
    "less": ("less -M /tmp/$(id -un).txt", "lines 1-23/500", "q"),
    # In a shell of its own, so that stopping it is not the job shell's news.
    "htop": ("sh -c 'htop -d 100; true'", "F10Quit", "q"),
    # A fixed status line: its clock would change under the comparison. Drawn
    # once the shell inside has prompted.
    "tmux": ("tmux -f /dev/null new -s e2e -n w 'echo in-tmux; exec sh' \\; set -g status-right x",
             "(?s)in-tmux\n[^\n]*\\$.*\\[e2e\\].* x", "\x02d"),
}


@pytest.mark.parametrize("program", PROGRAMS)
@pytest.mark.parametrize("server", SERVERS)
def test_full_screen_program(setup, server, program):
    host, client, pane = setup.pane(server)
    start, drawn, leave = PROGRAMS[program]
    pane.line(LINES)
    pane.echo_works()
    pane.line(start)
    pane.wait(drawn)
    if program == "htop":
        # Stopped, so that it draws nothing while the screens are compared.
        host.run(f"pkill -STOP -u {host.user} -x htop")
    before = pane.dump()
    client.close()
    again = setup.client(host)
    again.ready()
    back = again.attach(pane.id)
    back.wait_same(before["text"])
    now = back.dump()
    assert (now["cursor"], now["alternate"]) == (before["cursor"], before["alternate"])
    if program == "htop":
        host.run(f"pkill -CONT -u {host.user} -x htop")
    back.send(leave)
    back.wait(drawn, absent=True)
    back.echo_works()
