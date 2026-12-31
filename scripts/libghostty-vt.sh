#!/usr/bin/env bash
# Build the static libghostty-vt for a Rust target from the pinned, patched
# Ghostty, in the container. Prints the directory holding lib/ and include/.
# Run scripts/ghostty-src.sh first. The source is copied, never written to.
# Cached by pin, patches, toolchain and this script (which holds the flags).
set -euo pipefail
[ $# -eq 1 ] || { echo "usage: $0 RUST_TARGET" >&2; exit 2; }
case $1 in
    x86_64-unknown-linux-musl) zig_target=x86_64-linux-musl ;;
    x86_64-unknown-linux-gnu) zig_target=x86_64-linux-gnu.2.31 ;;
    *) echo "unsupported target $1" >&2; exit 2 ;;
esac
. "$(dirname "$0")/zig-env.sh"
src=${GHOSTTY_SRC:-$root/vendor/ghostty/src}

key=$(cd "$root" && sha256sum vendor/ghostty/PIN vendor/ghostty/patches/*.patch \
    docker/zig.Dockerfile scripts/zig-env.sh scripts/libghostty-vt.sh | sha256sum | cut -c1-16)
store=$root/build/libghostty-vt
out=$store/$key-$zig_target
mkdir -p "$store"
exec 9>"$store/.lock"
flock 9
if [ ! -f "$out/lib/libghostty-vt.a" ]; then
    [ -f "$src/build.zig" ] || { echo "missing Ghostty source; run scripts/ghostty-src.sh" >&2; exit 1; }
    work=$(mktemp -d "$store/work.XXXXXX")
    trap 'rm -rf "$work"' EXIT
    mkdir "$work/src" "$work/out"
    tar -C "$src" --exclude=./.git --exclude=./.zig-cache --exclude=./zig-out -cf - . | tar -C "$work/src" -xf -
    zig_image
    zig_run "$work/src" -v "$work/out:/out" -- \
        zig build -j"${FOO_ZIG_JOBS:-3}" -Demit-lib-vt=true -Doptimize=ReleaseFast \
        -Dtarget="$zig_target" -Dcpu=baseline --prefix /out >&2
    rm -rf "$out"
    mv "$work/out" "$out"
fi
echo "$out"
