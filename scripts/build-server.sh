#!/usr/bin/env bash
# Build the static x86-64 musl `foo` binary in Docker, into build/dist/foo, and
# print its size and SHA-256. FOO_VT_LIB_DIR may name a musl libghostty-vt
# already built by scripts/libghostty-vt.sh; FOO_BUILD_JOBS and
# FOO_DOCKER_ARGS limit the load. The web page in the binary is FOO_WEB_DIST's,
# with its licences beside it in licenses/; without one, scripts/web.sh builds
# it first.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
base=${FOO_RUST_IMAGE:-rust:1.100-alpine3.23}
image=foo-rust-musl
lib=${FOO_VT_LIB_DIR:-$("$root/scripts/libghostty-vt.sh" x86_64-unknown-linux-musl)}
lib=$(cd "$lib" && pwd)
jobs=${FOO_BUILD_JOBS:-4}
web=${FOO_WEB_DIST:-}
if [ -z "$web" ]; then
    "$root/scripts/web.sh" build
    web=$root/build/web/dist
fi
web=$(cd "$web" && pwd)
mkdir -p "$root/build/dist" "$root/build/cargo-home" "$root/build/server-musl"

# foo's build compiles the terminfo entry with tic, from ncurses.
printf 'FROM %s\nRUN apk add --no-cache ncurses\n' "$base" | docker build --quiet -t "$image" - >/dev/null

# shellcheck disable=SC2086
docker run --rm ${FOO_DOCKER_ARGS:-} \
    --user "$(id -u):$(id -g)" \
    -v "$root:/src:ro" \
    -v "$root/build/server-musl:/target" \
    -v "$root/build/cargo-home:/cargo" \
    -v "$lib:/vt:ro" \
    -v "$web:/web:ro" \
    -e HOME=/tmp -e CARGO_HOME=/cargo -e CARGO_TARGET_DIR=/target \
    -e FOO_VT_LIB_DIR=/vt \
    -e FOO_WEB_DIST=/web \
    -w /src/server "$image" \
    sh -c 'cargo build --release --locked -p foo-cli -j "$1" &&
        cp "$(rustc --print sysroot)/share/doc/rust/COPYRIGHT-library.html" /target/' sh "$jobs"

# Licences of what the toolchain links in; crates are collected separately.
mkdir -p "$root/build/dist/server-licenses"
cp "$root/build/server-musl/COPYRIGHT-library.html" "$root/build/dist/server-licenses/rust-std-COPYRIGHT.html"
cp "$root/server/licenses/musl-COPYRIGHT" "$root/build/dist/server-licenses/"
rm -rf "$root/build/dist/web-licenses"
cp -R "$web/../licenses" "$root/build/dist/web-licenses"
install -m 755 "$root/build/server-musl/release/foo" "$root/build/dist/foo"
echo "$root/build/dist/foo"
echo "size: $(stat -c %s "$root/build/dist/foo") bytes"
echo "sha256: $(sha256sum "$root/build/dist/foo" | cut -d' ' -f1)"
