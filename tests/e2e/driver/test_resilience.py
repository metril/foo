"""A black-holed link (3), a killed, stopped or upgraded server (4), floods (5)."""
import re
import socket
import subprocess
import time

import pytest

from harness import SECOND, SECOND_SHA256, SERVERS, assert_consecutive, counter, numbers


def drop(address, action):
    for chain, flag in (("INPUT", "-s"), ("OUTPUT", "-d")):
        subprocess.run(["iptables", action, chain, flag, address, "-j", "DROP"], check=True)


@pytest.mark.parametrize("server", SERVERS)
def test_black_hole(setup, server):
    host, client, pane = setup.pane(server, auto=True)
    pane.line(counter("0.05"))
    pane.wait("^n20$")
    address = socket.gethostbyname(server)
    drop(address, "-I")
    try:
        lost = time.time()
        down = client.state("disconnected", timeout=30)
        noticed = down["time"] - lost
        print(f"\nRESULT black hole noticed after {noticed:.1f} s ({server})")
        assert noticed <= 16, f"noticed only after {noticed:.1f} s"
        before = numbers(pane.text(history=True))[-1]
    finally:
        drop(address, "-D")
    client.state("ready", timeout=60)
    pane.wait(f"^n{before + 100}$", timeout=40, history=True)
    pane.send("\x03")
    pane.echo_works()
    # Every line as it arrived, the lost link and the resume in between.
    seen = [int(n) for n in re.findall(rb"n(\d+)\r\n", pane.stream())]
    assert_consecutive(seen, start=1)
    assert_consecutive(numbers(pane.text(history=True)), start=1)
    assert pane.dump()["restores"] <= 1, "resumed with a snapshot, not by replay"


@pytest.mark.parametrize("server", SERVERS)
def test_server_killed(setup, server):
    host, client, pane = setup.pane(server)
    pane.line("echo shell=$$")
    pane.wait("^shell=\\d+$")
    shell = pane.text().split("shell=")[-1].split()[0]
    pane.line(counter("0.01"))
    pane.wait("^n50$")
    pid = host.server_status()["pid"]
    host.run(f"kill -9 {pid}")
    client.state("disconnected")
    before = numbers(pane.text(history=True))[-1]
    client.connect()
    client.state("disconnected", reason="noServer")
    client.server("server", "start")
    client.ready()
    pane.wait(f"^n{before + 100}$", timeout=30, history=True)
    pane.send("\x03")
    pane.echo_works()
    assert_consecutive(numbers(pane.text(history=True)), start=1)
    assert host.server_status()["pid"] != pid
    pane.line("echo again=$$")
    pane.wait(f"^again={shell}$")


@pytest.mark.parametrize("server", SERVERS)
def test_stop_and_upgrade(setup, server):
    host, client, pane = setup.pane(server, auto=True)
    pane.line("echo shell=$$")
    pane.wait("^shell=\\d+$")
    shell = pane.text().split("shell=")[-1].split()[0]
    pane.line(counter("0.05"))
    pane.wait("^n20$")
    # What the app does when the versions differ: it asks, then installs, stops
    # and starts over the same connection. A client offering another protocol
    # version stands in for the newer app, while this one stays attached.
    pid = host.server_status()["pid"]
    newer = setup.client(host, hello=2)
    newer.connect()
    newer.state("disconnected", timeout=30, reason="versionMismatch")
    reply = newer.call("install", timeout=60, binary=SECOND, sha256=SECOND_SHA256)
    assert "failure" not in reply, reply
    newer.server("server", "stop")
    client.state("disconnected")
    host.run(f"kill -0 {shell}")
    newer.server("server", "start")
    client.ready()
    assert host.server_status()["pid"] != pid
    assert host.run("sha256sum <~/.local/bin/foo").split()[-2] == SECOND_SHA256
    before = numbers(pane.text(history=True))[-1]
    pane.wait(f"^n{before + 20}$", timeout=30, history=True)
    pane.send("\x03")
    pane.echo_works()
    assert_consecutive(numbers(pane.text(history=True)), start=1)
    pane.line("echo again=$$")
    pane.wait(f"^again={shell}$")


@pytest.mark.parametrize("server", SERVERS)
def test_flood_with_slow_client(setup, server):
    host, client, pane = setup.pane(server)
    attached = pane.dump()["restores"]
    pane.call("speed", delay=0.2)
    # From a file, in large writes: `seq` straight to a terminal writes a line
    # at a time, which on a busy host is no faster than a slow client reads.
    pane.line("seq 1 3000000 >/tmp/$(id -un).flood; cat /tmp/$(id -un).flood; echo FLOOD-$((1+1))")
    pane.wait("^FLOOD-2$", timeout=120)
    pane.call("speed", delay=0)
    dump = pane.dump()
    assert dump["restores"] > attached, "the backlog was never dropped"
    assert dump["written"] < 15_000_000, "the slow client was sent everything"
    pane.echo_works()
    # A second client's snapshot is the server's own idea of the screen.
    screen = pane.text()
    other = setup.client(host)
    other.ready()
    other.attach(pane.id).wait_same(screen)
