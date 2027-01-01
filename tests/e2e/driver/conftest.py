import os

import pytest

import harness

# Each shard has its own server containers, and each test its own user on them.
_users = iter(range(20))


@pytest.fixture(autouse=True, scope="session")
def ssh_config():
    os.makedirs("/root/.ssh", mode=0o700, exist_ok=True)
    with open("/root/.ssh/config", "w") as f:
        f.write("Host *\n  StrictHostKeyChecking accept-new\n")


@pytest.fixture
def setup():
    """Makes hosts and clients, and ends them afterwards."""

    class Setup:
        hosts, clients = [], []

        def host(self, server, user=None, auth="key"):
            host = harness.Host(server, user or f"u{next(_users)}", auth)
            self.hosts.append(host)
            return host

        def client(self, host, **options):
            client = harness.Client(host, **options)
            self.clients.append(client)
            return client

        def pane(self, server, cols=80, rows=24, **options):
            """A new host with Foo on it and one attached pane."""
            host = self.host(server)
            client = self.client(host, **options)
            client.first_use()
            pane = client.new_pane(cols, rows, record=True)
            pane.echo_works()
            return host, client, pane

    made = Setup()
    made.hosts, made.clients = [], []
    yield made
    for client in made.clients:
        try:
            client.close()
        except AssertionError:
            client.process.kill()
    for host in made.hosts:
        host.cleanup()
