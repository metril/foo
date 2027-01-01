#!/usr/bin/env python3
"""`ssh`, but the stream of `foo connect` passes through here to be counted.

FOO_E2E_COUNT names a file that always holds "<bytes up> <bytes down>".
FOO_E2E_HELLO=N makes the client's Hello offer only protocol version N.
Every other use of ssh is ssh itself, with the same process id.
"""
import os
import selectors
import signal
import subprocess
import sys

SSH = "/e2e/bin/sshwrap"


def main():
    args = sys.argv[1:]
    if not args or args[-1] != "connect":
        os.execv(SSH, [SSH, *args])
    child = subprocess.Popen([SSH, *args], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    signal.signal(signal.SIGTERM, lambda *_: child.terminate())
    count_file = os.environ.get("FOO_E2E_COUNT")
    count = os.open(count_file, os.O_WRONLY | os.O_CREAT, 0o600) if count_file else None
    hello = os.environ.get("FOO_E2E_HELLO")
    totals = [0, 0]
    pipes = {0: (child.stdin.fileno(), 0), child.stdout.fileno(): (1, 1)}
    selector = selectors.DefaultSelector()
    for source in pipes:
        selector.register(source, selectors.EVENT_READ)
    open_output = True
    while open_output:
        for key, _ in selector.select():
            target, direction = pipes[key.fd]
            data = os.read(key.fd, 65536)
            if not data:
                selector.unregister(key.fd)
                if direction == 0:
                    child.stdin.close()
                else:
                    open_output = False
                continue
            if direction == 0 and hello and totals[0] == 0:
                version = int(hello)
                data = data.replace(bytes([8, 1, 16, 1]), bytes([8, version, 16, version]), 1)
            totals[direction] += len(data)
            if count is not None:
                os.pwrite(count, b"%20d %20d\n" % tuple(totals), 0)
            try:
                while data:
                    data = data[os.write(target, data):]
            except BrokenPipeError:
                open_output = direction == 0 and open_output
    status = child.wait()
    sys.exit(status if status >= 0 else 128 - status)


main()
