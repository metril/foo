#!/usr/bin/env bash
# Regenerate mac/Foo/Fixtures from real sessions, using libghostty-vt built
# from the patched Ghostty, and report snapshot sizes.
# Run scripts/ghostty-src.sh first.
set -euo pipefail
. "$(dirname "$0")/../../scripts/zig-env.sh"
src=${GHOSTTY_SRC:-$root/vendor/ghostty/src}
[ -f "$src/build.zig" ] || { echo "missing Ghostty source; run scripts/ghostty-src.sh" >&2; exit 1; }

mkdir -p "$root/build"
work=$(mktemp -d "$root/build/snapshot-fixture.XXXXXX")
trap 'rm -rf "$work"' EXIT

zig_image
zig_run "$src" -v "$root/tools/snapshot-fixture:/tool:ro" -v "$work:/out" -- sh -euc '
    zig build -Demit-lib-vt=true -Doptimize=ReleaseFast --prefix /tmp/vt
    zig cc -O2 -Wall -Werror -DGHOSTTY_STATIC -I/tmp/vt/include \
        -o /tmp/snapshot-fixture /tool/main.c /tmp/vt/lib/libghostty-vt.a -lc++ -lutil
    /tmp/snapshot-fixture /out
    printf "%-14s %9s %10s %9s %10s\n" session raw raw.zst snapshot snap.zst
    for name in vim shell scrollback10k; do
        cmp /out/$name.expected.txt /out/$name.restored.txt
        printf "%-14s %9d %10d %9d %10d\n" $name \
            $(wc -c </out/$name.vt) $(zstd -3 -c /out/$name.vt | wc -c) \
            $(wc -c </out/$name.snapshot) $(zstd -3 -c /out/$name.snapshot | wc -c)
    done
'

dest=$root/mac/Foo/Fixtures
mkdir -p "$dest"
cp "$work/history-short.snapshot" "$work/history-long.snapshot" "$work/vim.snapshot" "$work/vim.expected.txt" "$work/shell.vt" "$dest/"
echo "wrote $dest"
