#!/usr/bin/env bash
# Run Ghostty's Zig tests matching FILTER, on all cores, in the container.
# Fails unless a test whose name contains FILTER ran and passed.
# Uses vendor/ghostty/src as it is; run scripts/ghostty-src.sh first.
set -euo pipefail
[ $# -eq 1 ] || { echo "usage: $0 FILTER" >&2; exit 2; }
. "$(dirname "$0")/zig-env.sh"
src=${GHOSTTY_SRC:-$root/vendor/ghostty/src}
[ -f "$src/build.zig" ] || { echo "missing Ghostty source; run scripts/ghostty-src.sh" >&2; exit 1; }
zig_image
# Zig's build succeeds when nothing matches (unnamed tests always run), so run
# the test binary again to see which tests ran. It prints "N/M name...OK".
zig_run "$src" -- sh -euc '
    rm -f zig-out/bin/ghostty-test
    zig build test -Dapp-runtime=none -Demit-test-exe "-Dtest-filter=$1" --summary all
    zig-out/bin/ghostty-test >/tmp/tests.log 2>&1 || { cat /tmp/tests.log >&2; exit 1; }
    WANT=$1 awk '\''
        # A test starts its line; its result may follow on a later one.
        /^[0-9]+\/[0-9]+ / {
            name = $0; sub(/^[^ ]* /, "", name); sub(/\.\.\..*/, "", name)
            at = index(name, ".test.")
            named = at && index(substr(name, at + 6), ENVIRON["WANT"])
        }
        named && /OK$/ { print "passed: " name; passed++; named = 0 }
        named && /SKIP$/ { named = 0 }
        END {
            if (!passed) {
                print "no test named like \"" ENVIRON["WANT"] "\" ran and passed" > "/dev/stderr"
                exit 1
            }
            print passed " matching tests passed"
        }
    '\'' /tmp/tests.log
' sh "$1"
