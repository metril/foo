#!/usr/bin/env python3
"""The decisions of ci.yml.

    ci_gate.py changes  write `mac=true|false`: whether the Mac jobs are to
                        run. Always on a push to main; else for what changed
                        since a branch left main, or since a pull request's
                        base ($BEFORE). With nothing to compare with, they run.
    ci_gate.py verdict         fail unless every job in $NEEDS (`toJSON(needs)`)
                               succeeded, or is a Mac job that had no reason to.
    ci_gate.py e2e             fail if the web-e2e job could leave a browser
                               test out.
"""
import json
import os
import re
import subprocess
import sys

WORKFLOW = os.path.join(os.path.dirname(__file__), "../workflows/ci.yml")
MAC_JOBS = ("ghosttykit", "mac-test", "mac-selftest")
# What the Mac jobs are made from, and what decides whether they run.
MAC_PATHS = (
    "mac/",
    "LICENSE",
    "scripts/ghostty-src.sh",
    ".github/scripts/ci_gate.py",
    "vendor/ghostty/",
    "proto/",
    ".github/workflows/ci.yml",
    ".github/workflows/ghosttykit.yml",
    ".github/actions/",
)


def mac_changed(paths):
    return any(path.startswith(MAC_PATHS) for path in paths)


def changed_since(base):
    """The paths that differ, or None if that cannot be said."""
    if not base or set(base) == {"0"}:
        return None
    diff = subprocess.run(
        ["git", "diff", "--name-only", "--no-renames", "-z", base, "HEAD", "--"],
        capture_output=True, text=True,
    )
    return diff.stdout.split("\0")[:-1] if diff.returncode == 0 else None


def base_of(event, ref, before):
    """What to compare with, or None if the Mac jobs are to run whatever changed."""
    if event != "push":
        return before
    # A run on main may be cancelled by the next push, which would not look back.
    if ref == "refs/heads/main":
        return None
    # The whole branch, so that a cancelled run loses nothing.
    found = subprocess.run(["git", "merge-base", "origin/main", "HEAD"], capture_output=True, text=True)
    return found.stdout.strip()


def failures(needs):
    changes = needs.get("changes", {})
    may_skip = changes.get("result") == "success" and changes.get("outputs", {}).get("mac") == "false"
    return sorted(
        f"{name}: {job['result']}"
        for name, job in needs.items()
        if job["result"] != "success" and not (may_skip and name in MAC_JOBS and job["result"] == "skipped")
    )


# All of web/e2e, as no file is named.
E2E_RUN = 'scripts/web.sh e2e --project="$PROJECT" --shard="$SHARD/$OF"'


def e2e_faults(workflow):
    """Why web-e2e might not run every spec; nothing if it does."""
    found = re.search(r"^  web-e2e:\n((?:    .*\n|\n)+)", workflow, re.M)
    job = found.group(1) if found else ""

    def numbers(key):
        values = re.search(rf"^        {key}: \[([\d, ]+)\]$", job, re.M)
        return [int(v) for v in values.group(1).split(",")] if values else []

    faults = []
    if [line.strip() for line in job.splitlines() if "web.sh e2e" in line] != [E2E_RUN]:
        faults.append(f"web-e2e must run exactly `{E2E_RUN}`, naming no spec")
    of = numbers("of")
    if len(of) != 1 or numbers("shard") != list(range(1, of[0] + 1)):
        faults.append("web-e2e's shards must be 1 to `of`, every one of them")
    if "        project: [chromium, firefox, webkit]\n" not in job:
        faults.append("web-e2e must run chromium, firefox and webkit")
    if "          - project: budgets\n            shard: 1\n            of: 1\n" not in job:
        faults.append("web-e2e must run all of the budgets")
    if re.search(r"^\s*exclude:", job, re.M):
        faults.append("web-e2e's matrix must exclude nothing")
    return faults


def main(argv):
    if argv[0] == "changes":
        env = os.environ.get
        paths = changed_since(base_of(env("GITHUB_EVENT_NAME"), env("GITHUB_REF"), env("BEFORE")))
        print(f"mac={'true' if paths is None or mac_changed(paths) else 'false'}")
        return 0
    if argv[0] == "e2e":
        with open(WORKFLOW, encoding="utf-8") as workflow:
            faults = e2e_faults(workflow.read())
        print("\n".join(faults) or "every browser test is run")
        return 1 if faults else 0
    needs = json.loads(os.environ["NEEDS"])
    failed = failures(needs)
    print("\n".join(failed) or "all jobs passed")
    # Nothing to require is a broken gate, not a passing one.
    return 1 if failed or not needs else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
