"""Drives the headless client, and the server's host over a side channel."""
import base64
import hashlib
import json
import os
import re
import select
import shlex
import subprocess
import tempfile

BINARY = "/e2e/foo"
CLIENT = "/e2e/bin/e2eclient"
ASKPASS = "/e2e/bin/askpass"
PROXY = "/e2e/driver/sshproxy.py"
SSHWRAP = "/e2e/bin/sshwrap"
PASSWORD = "e2e-password"
PASSPHRASE = "e2e-passphrase"
SERVERS = ["debian", "alpine"]
SERVER_COMMIT = json.loads(subprocess.check_output([BINARY, "version", "--json"]))["ghostty_commit"]


def _sha256(path):
    with open(path, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()


BINARY_SHA256 = _sha256(BINARY)
# Another build, to upgrade to. The same file when there is only one.
SECOND = "/e2e/foo-second"
SECOND_SHA256 = _sha256(SECOND)

_counter = 0


def _short_directory():
    global _counter
    _counter += 1
    path = f"/run/e2e-{os.getpid()}-{_counter}"
    os.mkdir(path, 0o700)
    return path


class Host:
    """One user on one server. `alias` is its name in ssh_config."""

    def __init__(self, server, user, auth="key"):
        self.server, self.user, self.auth = server, user, auth
        self.alias = f"{server}-{user}-{auth}"
        lines = [f"Host {self.alias}", f"  HostName {server}", f"  User {user}"]
        if auth == "password":
            lines += ["  PubkeyAuthentication no", "  PreferredAuthentications password"]
        else:
            lines += [f"  IdentityFile /keys/{'encrypted' if auth == 'encrypted' else 'plain'}"]
        with open("/root/.ssh/config", "r+") as f:
            if f"Host {self.alias}\n" not in f.read():
                f.write("\n".join(lines) + "\n")

    def run(self, command, input=None, check=True, timeout=60):
        """A command on the host by plain ssh, beside Foo's own connection."""
        done = subprocess.run(
            ["ssh", "-i", "/keys/plain", "-o", "BatchMode=yes", "-o", "LogLevel=ERROR",
             f"{self.user}@{self.server}", "sh -c " + shlex.quote(command)],
            input=input, capture_output=True, timeout=timeout)
        if check and done.returncode:
            raise AssertionError(f"{command!r} on {self.alias}: {done.returncode} {done.stderr.decode()}")
        # A noisy shell prints ahead of the command.
        return done.stdout.decode(errors="replace")

    def server_status(self):
        text = self.run("~/.local/bin/foo server status --json", check=False)
        return json.loads(text[text.index("{"):])

    def cleanup(self):
        self.run("~/.local/bin/foo server stop >/dev/null 2>&1; kill -9 -1", check=False)


class Client:
    """One run of the headless client: what one launch of the app would be."""

    def __init__(self, host, commit=SERVER_COMMIT, auto=False, proxy=False, hello=None, control=None):
        self.host = host
        self.control = control or _short_directory()
        env = dict(os.environ, HOME="/root")
        self.count_file = None
        if proxy or hello:
            self.count_file = os.path.join(tempfile.mkdtemp(), "count")
            env["FOO_E2E_COUNT"] = self.count_file
        if hello:
            env["FOO_E2E_HELLO"] = str(hello)
        self.process = subprocess.Popen(
            [CLIENT], stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env, bufsize=0)
        self._buffer = b""
        self.cursor = 0
        secret = {"password": PASSWORD, "encrypted": PASSPHRASE}.get(host.auth)
        self.call("start", control=self.control, askpass=ASKPASS, client=self.control, commit=commit,
                  autoReconnect=auto, ssh=PROXY if proxy or hello else SSHWRAP, password=secret)

    def call(self, cmd, timeout=20, **arguments):
        request = {"cmd": cmd, "timeout": timeout, **{k: v for k, v in arguments.items() if v is not None}}
        self.process.stdin.write(json.dumps(request).encode() + b"\n")
        while b"\n" not in self._buffer:
            # The client keeps its own deadline; this one catches a hung client.
            if not select.select([self.process.stdout], [], [], timeout + 15)[0]:
                self.process.kill()
                raise AssertionError(f"the client hung in {cmd}")
            data = self.process.stdout.read(1 << 16)
            if not data:
                raise AssertionError(f"the client died in {cmd}: {self.process.wait()}")
            self._buffer += data
        line, self._buffer = self._buffer.split(b"\n", 1)
        reply = json.loads(line)
        if not reply.pop("ok"):
            raise AssertionError(f"{cmd} {arguments}: {reply['error']}")
        return reply

    # Events

    def event(self, timeout=20, **match):
        """The next event, after the last one waited for, that matches."""
        reply = self.call("wait_event", timeout=timeout, since=self.cursor, match=match)
        self.cursor = reply["index"] + 1
        return reply["found"]

    def events(self):
        return self.call("events")["events"]

    def state(self, state, timeout=20, reason=None):
        match = {"event": "state", "state": state}
        if reason:
            match["reason"] = reason
        return self.event(timeout, **match)

    def connect(self):
        self.call("connect", host=self.host.alias)

    def ready(self):
        self.connect()
        return self.state("ready", timeout=40)

    def install(self):
        """What the app does on a host without Foo, after the user agrees."""
        reply = self.call("install", timeout=60, binary=BINARY, sha256=BINARY_SHA256)
        assert "failure" not in reply, reply
        self.server("server", "install")
        self.server("server", "start")

    def server(self, *args):
        reply = self.call("server", timeout=60, args=list(args))
        assert "failure" not in reply, reply

    def first_use(self):
        self.connect()
        self.state("disconnected", timeout=40, reason="notInstalled")
        self.install()
        self.ready()

    # Panes

    def create(self, cols=80, rows=24):
        self.call("create", cols=cols, rows=rows)
        return self.event(event="created")["pane"]

    def panes(self):
        self.call("list")
        return self.event(event="panes")["panes"]

    def attach(self, pane, cols=80, rows=24, **options):
        return Pane(self, pane, cols, rows, **options)

    def new_pane(self, cols=80, rows=24, **options):
        return self.attach(self.create(cols, rows), cols, rows, **options)

    def count(self):
        """Bytes of Foo's stream so far: (to the server, to the client)."""
        try:
            with open(self.count_file) as f:
                up, down = f.read().split()
        except (FileNotFoundError, ValueError):
            return (0, 0)
        return (int(up), int(down))

    def close(self):
        """Quit the app: detach nothing, end its ssh processes."""
        if self.process.poll() is None:
            try:
                self.call("shutdown")
            finally:
                self.process.stdin.close()
                try:
                    self.process.wait(timeout=15)
                except subprocess.TimeoutExpired:
                    self.process.kill()
                    self.process.wait()


class Pane:
    def __init__(self, client, pane, cols, rows, **options):
        self.client, self.id = client, pane
        client.call("attach", pane=pane, cols=cols, rows=rows, **options)

    def call(self, cmd, **arguments):
        return self.client.call(cmd, pane=self.id, **arguments)

    def send(self, data):
        if isinstance(data, str):
            data = data.encode()
        self.call("input", base64=base64.b64encode(data).decode())

    def line(self, command):
        self.send(command + "\r")

    def wait(self, regex, timeout=20, history=False, absent=False):
        self.call("wait_screen", regex=regex, timeout=timeout, history=history, absent=absent)

    def wait_same(self, text, timeout=20, history=False):
        self.call("wait_same", text=text, timeout=timeout, history=history)

    def dump(self, history=False):
        return self.call("dump", history=history)

    def text(self, history=False):
        return self.dump(history)["text"]

    def resize(self, cols, rows):
        self.call("resize", cols=cols, rows=rows)

    def echo_works(self):
        """Type a command and see its result, which the echo alone does not show."""
        global _counter
        _counter += 1
        self.line(f"echo ok$((1000+{_counter}))")
        # And the prompt after it, so that the screen is at rest.
        self.wait(f"^ok{1000 + _counter}\\n.*[$%#>]$")

    def interrupt(self):
        """Ctrl-C, again if need be, until the prompt is back. The signal goes to
        the command in front, and a shell running a loop misses it if that one
        has just ended."""
        for left in reversed(range(5)):
            self.send("\x03")
            try:
                return self.wait("[$%#>]\\n*\\z", timeout=5)
            except AssertionError:
                if not left:
                    raise

    def stream(self):
        return base64.b64decode(self.call("record")["base64"])


def numbers(text):
    """The counter's numbers. One may follow the echo of a Ctrl-C that the loop outlived."""
    return [int(n) for n in re.findall(r"^(?:\^C)?n(\d+)\r?$", text, re.MULTILINE)]


def assert_consecutive(found, start=None):
    assert found, "no numbered lines"
    first = found[0] if start is None else start
    expected = list(range(first, first + len(found)))
    if found != expected:
        at = next(i for i, (a, b) in enumerate(zip(found, expected)) if a != b)
        raise AssertionError(f"lost or repeated lines near {found[max(0, at - 3):at + 4]}")


# A numbered stream, in ash, bash and zsh alike. Ctrl-C ends it.
def counter(pause="0.02"):
    return f"i=0; while :; do i=$((i+1)); echo n$i; sleep {pause}; done"
