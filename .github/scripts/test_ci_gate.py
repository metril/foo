import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))
from ci_gate import MAC_JOBS, failures, mac_changed  # noqa: E402

SCRIPT = Path(__file__).with_name("ci_gate.py")
JOBS = (*MAC_JOBS, "server-test", "web-e2e")


def needs(mac="false", changes="success", **results):
    jobs = {name.replace("_", "-"): {"result": "success"} for name in JOBS}
    jobs |= {name.replace("_", "-"): {"result": result} for name, result in results.items()}
    return {**jobs, "changes": {"result": changes, "outputs": {"mac": mac} if mac else {}}}


def test_all_succeeded():
    assert failures(needs()) == []
    assert failures(needs(mac="true")) == []


@pytest.mark.parametrize("job", MAC_JOBS)
def test_a_mac_job_may_be_skipped_only_when_changes_said_so(job):
    skipped = {job.replace("-", "_"): "skipped"}
    assert failures(needs(**skipped)) == []
    assert failures(needs(mac="true", **skipped))
    assert failures(needs(mac="", **skipped))
    for changes in ("failure", "skipped", "cancelled"):
        assert f"{job}: skipped" in failures(needs(changes=changes, **skipped))


@pytest.mark.parametrize("job", ["server_test", "web_e2e"])
def test_no_other_job_may_be_skipped(job):
    assert failures(needs(**{job: "skipped"}))


@pytest.mark.parametrize("result", ["failure", "cancelled"])
def test_a_mac_job_that_ran_must_succeed(result):
    assert failures(needs(mac_test=result)) == [f"mac-test: {result}"]


@pytest.mark.parametrize("jobs, code", [(needs(), 0), (needs(web_e2e="failure"), 1), ({}, 1)])
def test_the_verdict_is_the_exit_code(jobs, code):
    env = {**os.environ, "NEEDS": json.dumps(jobs)}
    assert subprocess.run([sys.executable, SCRIPT, "verdict"], env=env, capture_output=True).returncode == code


def test_which_paths_are_the_macs():
    for path in ["mac/Foo/project.yml", "vendor/ghostty/PIN", "proto/foo.proto", ".github/workflows/ghosttykit.yml"]:
        assert mac_changed(["README.md", path]), path
    assert not mac_changed(["web/src/main.tsx", "server/Cargo.toml", "docs/web.md", "macros/x"])


def test_changes_since_a_base(tmp_path):
    def git(*args):
        who = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"]
        return subprocess.run(["git", *who, *args], cwd=tmp_path, check=True, capture_output=True, text=True).stdout.strip()

    def commit(path):
        (tmp_path / path).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / path).write_text(path)
        git("add", "-A")
        git("commit", "-qm", path)
        return git("rev-parse", "HEAD")

    def mac(*base):
        run = subprocess.run([sys.executable, SCRIPT, "changes", *base], cwd=tmp_path, check=True, capture_output=True, text=True)
        return run.stdout.strip()

    git("init", "-q")
    first = commit("README.md")
    second = commit("mac/a")
    commit("web/b")
    assert mac(second) == "mac=false"
    assert mac(first) == "mac=true"
    # Nothing to compare with: they run.
    for base in [(), ("",), ("0" * 40,), ("f" * 40,)]:
        assert mac(*base) == "mac=true", base
