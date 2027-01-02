#!/usr/bin/env bash
# End to end tests: the Mac app's connection code, headless on Linux, over the
# real ssh to Debian and Alpine containers. Nothing is published on the host, and
# every container, network and image made here is removed on the way out.
#
#   tests/e2e/run.sh [SHARD...]   basics resilience screens budgets (default: all)
#
# E2E_SERVER and E2E_SECOND name server binaries to test instead of the one
# built here. E2E_SKIP_BUILD=1 reuses the last binaries. FOO_VT_LIB_DIR (musl) and
# FOO_VT_GNU_LIB_DIR name libghostty-vt already built. E2E_JOBS shards run at
# once (default 3); budgets runs alone, so that nothing disturbs its timing.
# The log of a shard that failed is kept in build/e2e/failed.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
e2e=$root/tests/e2e
out=$root/build/e2e
# Not one before 6.4.2, nor 6.4.4: their libdispatch can crash when a pipe being
# read is closed at its other end (event_epoll.c, EPOLLHUP).
# noble, because the client runs on the older glibc of its image.
swift_image=${FOO_SWIFT_IMAGE:-swift:6.4.3-noble}
cpus=${E2E_CPUS:-4}
# The server under test, and another build of it to upgrade to.
server_binary=${E2E_SERVER:-$root/build/dist/foo}
second_binary=${E2E_SECOND:-$server_binary}
[ $# -gt 0 ] || set -- basics resilience screens budgets
run=foo-e2e-$$-$RANDOM
work=$out/$run

cleanup() {
    status=$?
    trap - EXIT INT TERM HUP
    ids=$(docker ps -aq --filter "label=foo-e2e-run=$run")
    # shellcheck disable=SC2086
    [ -z "$ids" ] || docker rm -f -v $ids >/dev/null
    for net in $(docker network ls -q --filter "label=foo-e2e-run=$run"); do docker network rm "$net" >/dev/null; done
    for image in client debian alpine; do docker rmi "foo-e2e-$image:$run" >/dev/null 2>&1 || true; done
    rm -rf "$work"
    exit "$status"
}
trap cleanup EXIT INT TERM HUP
mkdir -p "$work/keys" "$work/authorized" "$out/home" "$out/cache"

if [ -z "${E2E_SKIP_BUILD:-}" ]; then
    FOO_DOCKER_ARGS="--cpus $cpus --label foo-e2e-run=$run" FOO_BUILD_JOBS=$cpus "$root/scripts/build-server.sh"
    vt=${FOO_VT_GNU_LIB_DIR:-$("$root/scripts/libghostty-vt.sh" x86_64-unknown-linux-gnu)}
    rm -rf "$out/vt-gnu" && cp -r "$vt" "$out/vt-gnu"
    rm -f "$out/vt-gnu/lib/"*.so* # link the static archive
    docker run --rm --init --label "foo-e2e-run=$run" --cpus "$cpus" --user "$(id -u):$(id -g)" \
        -v "$root:/src" -w /src/tests/e2e/client -e HOME=/src/build/e2e/home "$swift_image" \
        swift build -c release -j "$cpus" --static-swift-stdlib \
        --scratch-path /src/build/e2e/swift --cache-path /src/build/e2e/cache \
        -Xcc -I/src/build/e2e/vt-gnu/include -Xlinker -L/src/build/e2e/vt-gnu/lib
    docker run --rm --init --label "foo-e2e-run=$run" --cpus "$cpus" --user "$(id -u):$(id -g)" \
        -v "$root:/src" "$swift_image" \
        clang -O2 -Wall -Werror -o /src/build/e2e/swift/sshwrap /src/tests/e2e/client/sshwrap.c
    mkdir -p "$out/bin"
    cp "$out/swift/release/e2eclient" "$out/swift/release/askpass" "$out/swift/sshwrap" "$out/bin/"
fi

ssh-keygen -q -t ed25519 -N '' -C plain -f "$work/keys/plain"
ssh-keygen -q -t ed25519 -N e2e-passphrase -C encrypted -f "$work/keys/encrypted"
cat "$work/keys/"*.pub >"$work/authorized/authorized_keys"
chmod 755 "$work/authorized" && chmod 644 "$work/authorized/authorized_keys"

for image in client debian alpine; do
    docker build -q -t "foo-e2e-$image:$run" -f "$e2e/images/$image.Dockerfile" "$e2e/images" >/dev/null
done

shard() { # name, cpus of the client, cpus of each server
    local name=$run-$1
    docker network create --internal --label "foo-e2e-run=$run" "$name" >/dev/null
    for server in debian alpine; do
        docker run -d --init --name "$name-$server" --label "foo-e2e-run=$run" --cpus "$3" \
            --network "$name" --network-alias "$server" --hostname "$server" \
            -v "$work/authorized:/keys:ro" "foo-e2e-$server:$run" >/dev/null
    done
    for server in debian alpine; do
        # Follows the log until sshd says it listens.
        exec 3< <(exec docker logs -f "$name-$server" 2>&1)
        local follow=$!
        timeout 60 grep -q -m1 'Server listening' <&3
        kill "$follow" 2>/dev/null || true
        exec 3<&-
    done
    local code=0
    docker run --rm --init --name "$name-client" --label "foo-e2e-run=$run" --cpus "$2" \
        --network "$name" --cap-add NET_ADMIN --tmpfs /run -e PYTHONDONTWRITEBYTECODE=1 \
        -v "$e2e/driver:/e2e/driver:ro" -v "$out/bin:/e2e/bin:ro" -v "$server_binary:/e2e/foo:ro" -v "$second_binary:/e2e/foo-second:ro" \
        -v "$work/keys:/keys:ro" -v "$root/docs/budgets.json:/e2e/budgets.json:ro" \
        "foo-e2e-client:$run" \
        timeout 900 python3 -m pytest -p no:cacheprovider -q -rfE -s "/e2e/driver/test_$1.py" ${E2E_PYTEST:-} || code=$?
    docker rm -f -v "$name-debian" "$name-alpine" >/dev/null
    return $code
}

jobs=${E2E_JOBS:-3}
failed=0
keep() { # the log of a failed shard
    mkdir -p "$out/failed"
    cp "$work/$1.log" "$out/failed/$run-$1.log"
    echo "=== $1 failed: kept build/e2e/failed/$run-$1.log"
}
alone=
running=()
# A shard run by itself, as in CI, gets the whole allowance.
parallel=0
for name in "$@"; do [ "$name" = budgets ] || parallel=$((parallel + 1)); done
[ "$parallel" -ge "$jobs" ] || [ "$parallel" = 0 ] || jobs=$parallel
for name in "$@"; do
    if [ "$name" = budgets ]; then alone=budgets; continue; fi
    while [ "$(jobs -rp | wc -l)" -ge "$jobs" ]; do wait -n || true; done
    share=$(awk "BEGIN { print $cpus / $jobs }")
    shard "$name" "$(awk "BEGIN { print $share * 0.5 }")" "$(awk "BEGIN { print $share * 0.25 }")" \
        >"$work/$name.log" 2>&1 &
    running+=("$name:$!")
done
for entry in ${running[@]+"${running[@]}"}; do
    code=0
    wait "${entry#*:}" || code=$?
    echo "=== ${entry%:*}: exit $code"
    cat "$work/${entry%:*}.log"
    [ $code = 0 ] || { failed=1; keep "${entry%:*}"; }
done
if [ -n "$alone" ]; then
    echo "=== budgets"
    shard budgets 2 1 2>&1 | tee "$work/budgets.log" || { failed=1; keep budgets; }
fi
exit $failed
