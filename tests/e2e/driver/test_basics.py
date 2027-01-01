"""First use (1) and shells that print on login (7)."""
import pytest

from harness import SERVERS


@pytest.mark.parametrize("auth", ["key", "password", "encrypted"])
@pytest.mark.parametrize("server", SERVERS)
def test_first_use(setup, server, auth):
    host = setup.host(server, auth=auth)
    assert host.run("command -v foo; ls ~/.local 2>/dev/null", check=False) == ""
    client = setup.client(host)
    client.first_use()
    pane = client.new_pane()
    pane.send("echo typed-$((6*7))")
    pane.wait("echo typed-")
    pane.send("\r")
    pane.wait("^typed-42$")
    prompts = [e for e in client.events() if e["event"] == "prompt"]
    if auth == "key":
        assert not prompts, prompts
    else:
        # One login for everything: the install and the client share it.
        assert len(prompts) == 1, prompts
        assert ("passphrase" if auth == "encrypted" else "password") in prompts[0]["prompt"].lower()
    status = host.server_status()
    assert status["running"] and status["sandboxed"] is not None, status


@pytest.mark.parametrize("user", ["noisy", "fishy", "zshy"])
@pytest.mark.parametrize("server", SERVERS)
def test_noisy_login_shell(setup, server, user):
    host = setup.host(server, user=user)
    client = setup.client(host)
    client.first_use()
    pane = client.new_pane()
    if user == "fishy":
        pane.wait("Welcome from config.fish")
        pane.line("echo typed-(math '6*7')")
    else:
        pane.line("echo typed-$((6*7))")
    pane.wait("^typed-42$")
    client.close()
    again = setup.client(host)
    again.ready()
    again.attach(pane.id).wait("^typed-42$")
