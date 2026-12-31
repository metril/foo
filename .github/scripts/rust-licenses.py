"""Copies the licence texts of every crate linked into a binary.

usage: rust-licenses.py METADATA_JSON PACKAGE OUT_DIR

METADATA_JSON is `cargo metadata --format-version 1 --filter-platform TARGET`.
Exits non-zero if a crate from outside the workspace has no licence text.
"""
import json
import shutil
import sys
from pathlib import Path

TEXTS = ("LICENSE", "LICENCE", "COPYING", "UNLICENSE")


def linked(metadata, root):
    """The packages `root` links: no dev or build dependencies, nothing behind a proc macro."""
    packages = {p["id"]: p for p in metadata["packages"]}
    nodes = {n["id"]: n for n in metadata["resolve"]["nodes"]}
    todo = [p["id"] for p in metadata["packages"] if p["name"] == root and p["source"] is None]
    if not todo:
        sys.exit(f"no package {root} in the workspace")
    seen = set()
    while todo:
        identifier = todo.pop()
        package = packages[identifier]
        if identifier in seen or any("proc-macro" in t["kind"] for t in package["targets"]):
            continue
        seen.add(identifier)
        todo += [d["pkg"] for d in nodes[identifier]["deps"] if any(k["kind"] is None for k in d["dep_kinds"])]
    return [packages[i] for i in seen]


def main(metadata_path, root, out):
    missing = []
    for package in sorted(linked(json.loads(Path(metadata_path).read_text()), root), key=lambda p: p["id"]):
        if package["source"] is None:
            continue
        directory = Path(package["manifest_path"]).parent
        texts = {f for f in directory.iterdir() if f.is_file() and f.name.upper().startswith(TEXTS)}
        if package.get("license_file"):
            named = directory / package["license_file"]
            if named.is_file():
                texts.add(named)
        name = f"{package['name']} {package['version']}"
        if not texts:
            missing.append(name)
            continue
        target = Path(out) / name.replace(" ", "-")
        target.mkdir(parents=True, exist_ok=True)
        for file in texts | {f for f in directory.glob("NOTICE*") if f.is_file()}:
            shutil.copyfile(file, target / file.name)
    if missing:
        sys.exit("no licence text in: " + ", ".join(missing))


if __name__ == "__main__":
    main(*sys.argv[1:])
