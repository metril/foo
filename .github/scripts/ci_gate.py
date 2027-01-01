#!/usr/bin/env python3
"""The two decisions of ci.yml.

    ci_gate.py changes [BASE]  write `mac=true|false`: whether the Mac jobs are
                               to run, for what changed since BASE. With no
                               base that can be compared with, they run.
    ci_gate.py verdict         fail unless every job in $NEEDS (`toJSON(needs)`)
                               succeeded, or is a Mac job that had no reason to.
"""
import json
import os
import subprocess
import sys

MAC_JOBS = ("ghosttykit", "mac-test", "mac-selftest")
MAC_PATHS = (
    "mac/",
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


def failures(needs):
    changes = needs.get("changes", {})
    may_skip = changes.get("result") == "success" and changes.get("outputs", {}).get("mac") == "false"
    return sorted(
        f"{name}: {job['result']}"
        for name, job in needs.items()
        if job["result"] != "success" and not (may_skip and name in MAC_JOBS and job["result"] == "skipped")
    )


def main(argv):
    if argv[0] == "changes":
        paths = changed_since(argv[1] if len(argv) > 1 else "")
        print(f"mac={'true' if paths is None or mac_changed(paths) else 'false'}")
        return 0
    needs = json.loads(os.environ["NEEDS"])
    failed = failures(needs)
    print("\n".join(failed) or "all jobs passed")
    # Nothing to require is a broken gate, not a passing one.
    return 1 if failed or not needs else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
