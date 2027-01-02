import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))
from ci_gate import MAC_JOBS, WORKFLOW, e2e_faults, failures, mac_changed  # noqa: E402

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
    for path in [
        "mac/Foo/project.yml",
        "vendor/ghostty/PIN",
        "proto/foo.proto",
        "LICENSE",
        "scripts/ghostty-src.sh",
        ".github/scripts/ci_gate.py",
        ".github/workflows/ci.yml",
        ".github/workflows/ghosttykit.yml",
        ".github/actions/xcodegen/action.yml",
    ]:
        assert mac_changed(["README.md", path]), path
    assert not mac_changed(["web/src/main.tsx", "server/Cargo.toml", "docs/web.md", "macros/x"])


def test_what_decides_whether_the_mac_jobs_run(tmp_path):
    def git(*args):
        who = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"]
        return subprocess.run(["git", *who, *args], cwd=tmp_path, check=True, capture_output=True, text=True).stdout.strip()

    def commit(path):
        (tmp_path / path).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / path).write_text(path)
        git("add", "-A")
        git("commit", "-qm", path)
        return git("rev-parse", "HEAD")

    def mac(event, before="", ref="refs/heads/web-1"):
        env = {**os.environ, "GITHUB_EVENT_NAME": event, "GITHUB_REF": ref, "BEFORE": before}
        run = subprocess.run([sys.executable, SCRIPT, "changes"], cwd=tmp_path, env=env, check=True, capture_output=True, text=True)
        return run.stdout.strip()

    git("init", "-q")
    first = commit("README.md")
    git("update-ref", "refs/remotes/origin/main", first)
    second = commit("web/a")
    assert mac("pull_request", first) == "mac=false"
    # A branch is compared with where it left main, whatever the last push had.
    assert mac("push", second) == "mac=false"
    # On main every push runs them: a cancelled run's changes are not seen again.
    assert mac("push", second, "refs/heads/main") == "mac=true"
    third = commit("mac/a")
    commit("web/b")
    assert mac("push", third) == "mac=true"
    assert mac("pull_request", third) == "mac=false"
    assert mac("pull_request", first) == "mac=true"
    # Nothing to compare with: they run.
    for base in ["", "0" * 40, "f" * 40]:
        assert mac("pull_request", base) == "mac=true", base
    git("update-ref", "-d", "refs/remotes/origin/main")
    assert mac("push", second) == "mac=true"


CI = Path(WORKFLOW).read_text(encoding="utf-8")


def test_the_workflow_runs_every_browser_test():
    assert e2e_faults(CI) == []


@pytest.mark.parametrize(
    "old, new",
    [
        # Named specs, of which a new one would not be one.
        ('--shard="$SHARD/$OF"', '"$SUITE.spec"'),
        ('--shard="$SHARD/$OF"', '--shard="$SHARD/$OF" login.spec'),
        ("shard: [1, 2, 3]", "shard: [1, 2]"),
        ("of: [3]", "of: [4]"),
        ("project: [chromium, firefox, webkit]", "project: [firefox, webkit]"),
        ("- project: budgets", "- project: chromium"),
        ("        include:\n          - project: budgets", "        exclude:\n          - shard: 2\n        include:\n          - project: budgets"),
    ],
)
def test_a_workflow_that_could_leave_a_test_out_fails(old, new):
    assert CI.count(old) == 1
    assert e2e_faults(CI.replace(old, new))
