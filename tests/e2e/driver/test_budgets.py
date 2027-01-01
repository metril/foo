"""Bytes on the wire, added latency, and the server's CPU and memory, against
docs/budgets.json.

Bytes are those of the `foo connect` stream, inside ssh: what Foo decides.
What ssh, TCP and IP add is measured on the interface and only reported."""
import json
import random
import subprocess
import time
import os
import pty
import select

import pytest

from harness import SERVERS

with open("/e2e/budgets.json") as f:
    BUDGETS = json.load(f)


def check(server, name, value):
    budget = BUDGETS[name]
    print(f"\nRESULT {server} {name} = {value:g} (budget {budget})", flush=True)
    return None if value <= budget else f"{name} = {value:g}, budget {budget}"


def wire():
    """(sent, received) by this container, everything included."""
    with open("/proc/net/dev") as f:
        for line in f:
            if line.strip().startswith("eth0:"):
                fields = line.split(":")[1].split()
                return int(fields[8]), int(fields[0])


def since(before, after):
    return after[0] - before[0], after[1] - before[1]


SAMPLE = r"""
for p in /proc/[0-9]*; do
    [ "$(stat -c %u $p)" = "$(id -u)" ] || continue
    # The server, holders and `connect` are "foo"; a screen process runs
    # itself as /proc/self/exe.
    case "$(cat $p/comm 2>/dev/null) $(tr '\0' ' ' <$p/cmdline)" in
    "foo "* | "exe /proc/self/exe screen"*) ;;
    *) continue ;;
    esac
    awk '{ sub(/.*\) /, ""); print "ticks", $12 + $13 }' $p/stat
    awk '/^(RssAnon|VmRSS):/ { print $1, $2 }' $p/status
    awk '/^Pss:/ { print "Pss:", $2 }' $p/smaps_rollup 2>/dev/null
done
getconf CLK_TCK
"""


def usage(host):
    """CPU seconds and memory in KiB of the user's foo processes."""
    ticks, memory, lines = 0, {}, host.run(SAMPLE).split("\n")
    lines = [line.split() for line in lines if line.strip()]
    for line in lines[:-1]:
        if line[0] == "ticks":
            ticks += int(line[1])
        elif len(line) == 2 and line[0].endswith(":"):
            memory[line[0][:-1]] = memory.get(line[0][:-1], 0) + int(line[1])
    return ticks / int(lines[-1][0]), memory


def build_log(lines):
    """A compiler's output: paths and names repeat, the numbers do not."""
    pick = random.Random(7)
    crates = ["serde", "tokio", "libc", "bytes", "prost", "rustix", "zstd", "tracing", "regex", "clap"]
    out = []
    for n in range(1, lines + 1):
        crate = pick.choice(crates)
        if n % 17 == 0:
            out.append(f"\x1b[33;1mwarning\x1b[0m: unused variable `v{pick.randrange(999)}` in "
                       f"{crate}/src/{pick.choice(['lib', 'de', 'io', 'sync'])}.rs:{pick.randrange(900)}:{pick.randrange(80)}")
        else:
            out.append(f"\x1b[32;1m   Compiling\x1b[0m {crate}-{pick.choice(crates)} v{pick.randrange(9)}."
                       f"{pick.randrange(40)}.{pick.randrange(200)} [{n}/{lines}] {pick.getrandbits(32):08x} "
                       f"{pick.random() * 3:.2f}s")
    return "\n".join(out) + "\n"


def server_log(lines):
    """A service's log: the usual mix of stamps, addresses and paths."""
    pick = random.Random(11)
    paths = ["/api/v1/items", "/api/v1/users", "/healthz", "/static/app.js", "/login"]
    out = []
    for n in range(lines):
        out.append(f"2026-03-04T10:{n // 60 % 60:02}:{n % 60:02}.{pick.randrange(1000):03}Z "
                   f"{pick.choice(['INFO ', 'INFO ', 'WARN ', 'DEBUG'])} request id={pick.getrandbits(48):012x} "
                   f"10.{pick.randrange(4)}.{pick.randrange(255)}.{pick.randrange(255)} "
                   f"GET {pick.choice(paths)}/{pick.randrange(10000)} {pick.choice([200, 200, 200, 304, 404])} "
                   f"{pick.randrange(1, 900)}ms")
    return "\n".join(out) + "\n"


def settle(client, quiet=1.5):
    """Until the stream has carried nothing for `quiet` seconds: the delayed
    acknowledgement is the last to go."""
    last, at = client.count(), time.monotonic()
    while time.monotonic() - at < quiet:
        time.sleep(0.1)
        now = client.count()
        if now != last:
            last, at = now, time.monotonic()
    return last


def cat_pane(setup, server, **options):
    """A pane whose terminal echoes keys and nothing else."""
    host, client, pane = setup.pane(server, **options)
    pane.line("clear; echo ready-$((1+1)); exec cat")
    pane.wait("^ready-2$")
    return host, client, pane


@pytest.mark.parametrize("server", SERVERS)
def test_idle_and_one_key(setup, server):
    host, client, pane = cat_pane(setup, server, proxy=True)
    failures = []
    start = settle(client, 3)
    cpu, memory = usage(host)
    on_wire = wire()
    # The measurement itself: a minute with nobody doing anything.
    time.sleep(60)
    up, down = since(start, client.count())
    idle_wire = since(on_wire, wire())
    cpu_after, _ = usage(host)
    print(f"\nRESULT {server} idle 60 s on the interface (keepalives): {idle_wire[0]} up, {idle_wire[1]} down")
    failures.append(check(server, "idle_bytes_up", up))
    failures.append(check(server, "idle_bytes_down", down))
    failures.append(check(server, "idle_server_cpu_seconds", cpu_after - cpu))
    for name, value in memory.items():
        print(f"\nRESULT {server} memory, one pane: {name} {value} KiB")
    failures.append(check(server, "memory_private_kib", memory["RssAnon"]))

    start, on_wire = client.count(), wire()
    pane.send("x")
    pane.wait("^x$")
    up, down = since(start, settle(client))
    key_wire = since(on_wire, wire())
    print(f"\nRESULT {server} one key on the interface: {key_wire[0]} up, {key_wire[1]} down")
    failures.append(check(server, "key_bytes_up", up))
    failures.append(check(server, "key_bytes_down", down))
    # Foo's own cost: all of it, less the key and its echo.
    failures.append(check(server, "key_framing_bytes", up + down - 2))
    assert not any(failures), [f for f in failures if f]


@pytest.mark.parametrize("server", SERVERS)
def test_build_log_and_reattach(setup, server):
    # Wide enough that no log line wraps: history is counted in rows.
    host, client, pane = setup.pane(server, 120, 30, proxy=True)
    log = build_log(4000)
    realistic = server_log(2500)
    host.run("cat >build.log", input=log.encode())
    host.run("cat >server.log", input=realistic.encode())
    failures = []

    start, on_wire = settle(client), wire()
    cpu, _ = usage(host)
    pane.line("cat ~/build.log; echo built-$((1+1))")
    pane.wait("^built-2$", timeout=60)
    up, down = since(start, settle(client))
    cpu_after, _ = usage(host)
    total = since(on_wire, wire())
    print(f"\nRESULT {server} build log of {len(log)} bytes; on the interface {total[0]} up, {total[1]} down")
    failures.append(check(server, "build_log_bytes_up", up))
    failures.append(check(server, "build_log_bytes_down", down))
    failures.append(check(server, "build_log_server_cpu_seconds", cpu_after - cpu))

    pane.line("clear; cat ~/server.log; echo logged-$((1+1))")
    pane.wait("^logged-2$", timeout=60)
    settle(client)
    _, memory = usage(host)
    failures.append(check(server, "memory_private_after_logs_kib", memory["RssAnon"]))
    client.close()

    again = setup.client(host, proxy=True)
    on_wire = wire()
    again.ready()
    back = again.attach(pane.id, 120, 30)
    back.wait("^logged-2$")
    up, down = settle(again)
    total = since(on_wire, wire())
    lines = back.text(history=True).count(" request id=")
    assert lines >= 1900, f"only {lines} log lines came back"
    print(f"\nRESULT {server} reattach with {lines} log lines; on the interface, login included, "
          f"{total[0]} up, {total[1]} down")
    failures.append(check(server, "reattach_bytes_up", up))
    failures.append(check(server, "reattach_bytes_down", down))
    assert not any(failures), [f for f in failures if f]


def ssh_echo_times(host, count):
    """The same keys through ssh alone: a terminal on the host, echoing."""
    primary, secondary = pty.openpty()
    ssh = subprocess.Popen(
        ["ssh", "-tt", "-o", "LogLevel=QUIET",
         # ssh holds keys of a terminal session back to 20 ms marks; Foo's
         # connection has no terminal, so is not held. Compare the paths.
         "-o", "ObscureKeystrokeTiming=no", host.alias, "exec sh -c 'echo ready; exec cat'"],
        stdin=secondary, stdout=secondary, stderr=subprocess.DEVNULL, start_new_session=True)
    os.close(secondary)

    def read_until(want):
        seen = b""
        while want not in seen:
            assert select.select([primary], [], [], 10)[0], seen
            seen += os.read(primary, 4096)

    try:
        read_until(b"ready\r\n")
        samples = []
        for index in range(count):
            key = bytes([ord("a") + index % 26])
            start = time.perf_counter()
            os.write(primary, key)
            read_until(key)
            samples.append((time.perf_counter() - start) * 1000)
        return samples
    finally:
        ssh.kill()
        ssh.wait()
        os.close(primary)


def p95(samples):
    return sorted(samples)[int(len(samples) * 0.95) - 1]


@pytest.mark.parametrize("server", SERVERS)
def test_added_latency(setup, server):
    host, client, pane = cat_pane(setup, server)
    foo, ssh = [], []
    # In turns, so that a busy moment on the machine falls on both.
    for _ in range(5):
        foo += pane.call("latency", count=60)["ms"]
        pane.send("\r")
        ssh += ssh_echo_times(host, 60)
    print(f"\nRESULT {server} echo p95: foo {p95(foo):.3f} ms, ssh alone {p95(ssh):.3f} ms; "
          f"medians {sorted(foo)[150]:.3f} and {sorted(ssh)[150]:.3f}")
    failure = check(server, "added_latency_p95_ms", round(p95(foo) - p95(ssh), 3))
    assert not failure, failure
