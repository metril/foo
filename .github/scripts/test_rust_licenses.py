import json
import subprocess
import sys
from pathlib import Path

SCRIPT = Path(__file__).with_name("rust-licenses.py")


def package(root, name, files=(), kind="lib", source="registry", license_file=None):
    directory = root / name
    directory.mkdir()
    for file in files:
        (directory / file).write_text(f"{name} {file}\n")
    return {"id": name, "name": name, "version": "1.0.0", "source": source,
            "manifest_path": str(directory / "Cargo.toml"), "license_file": license_file,
            "targets": [{"kind": [kind]}]}


def run(tmp_path, packages, edges):
    nodes = [{"id": p["id"], "deps": [{"pkg": to, "dep_kinds": [{"kind": kind}]}
                                      for of, to, kind in edges if of == p["id"]]} for p in packages]
    metadata = tmp_path / "metadata.json"
    metadata.write_text(json.dumps({"packages": packages, "resolve": {"nodes": nodes}}))
    return subprocess.run([sys.executable, "-I", SCRIPT, metadata, "foo-cli", tmp_path / "out"],
                          capture_output=True, text=True)


def test_copies_linked_crates_only(tmp_path):
    packages = [
        package(tmp_path, "foo-cli", source=None),
        package(tmp_path, "prost", ["LICENSE", "NOTICE"]),
        package(tmp_path, "zstd-sys", ["LICENSE.MIT", "COPYING"]),
        package(tmp_path, "own-file", ["TERMS"], license_file="TERMS"),
        package(tmp_path, "derive", kind="proc-macro"),
        package(tmp_path, "syn"),
        package(tmp_path, "cc"),
        package(tmp_path, "test-only"),
    ]
    result = run(tmp_path, packages, [
        ("foo-cli", "prost", None), ("prost", "zstd-sys", None), ("prost", "own-file", None),
        ("prost", "derive", None), ("derive", "syn", None), ("zstd-sys", "cc", "build"),
        ("foo-cli", "test-only", "dev"),
    ])
    assert result.returncode == 0, result.stderr
    copied = sorted(str(f.relative_to(tmp_path / "out")) for f in (tmp_path / "out").rglob("*") if f.is_file())
    assert copied == ["own-file-1.0.0/TERMS", "prost-1.0.0/LICENSE", "prost-1.0.0/NOTICE",
                      "zstd-sys-1.0.0/COPYING", "zstd-sys-1.0.0/LICENSE.MIT"]


def test_fails_and_names_a_crate_without_licence_text(tmp_path):
    packages = [package(tmp_path, "foo-cli", source=None), package(tmp_path, "bare", ["NOTICE", "README.md"])]
    result = run(tmp_path, packages, [("foo-cli", "bare", None)])
    assert result.returncode != 0
    assert "bare 1.0.0" in result.stderr
