#!/usr/bin/env bash
# `npm run COMMAND` in web/, in a pinned Node image, as the current user. The
# packages are installed from the lock file when it changes; npm's cache is
# under build/. The page's version is the commit it is built from.
#
# `web.sh e2e [PLAYWRIGHT ARGS]` runs the browser tests against build/dist/foo,
# in an image made from Playwright's (web/e2e/Dockerfile). With no arguments:
# the three browsers, and then the budgets alone.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
image=node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33
version=$(git -C "$root" describe --always --dirty 2>/dev/null || echo dev)
mkdir -p "$root/build/npm-cache"

# npm run, or with no command only the install.
node_run() {
    # shellcheck disable=SC2086
    docker run --rm -i ${FOO_DOCKER_ARGS:-} \
    --user "$(id -u):$(id -g)" \
    -v "$root:/src" \
    -e HOME=/tmp -e npm_config_cache=/src/build/npm-cache -e npm_config_update_notifier=false \
    -e FOO_WEB_VERSION="$version" \
    -w /src/web "$image" \
        sh -c '[ node_modules/.package-lock.json -nt package-lock.json ] || npm ci --no-audit --no-fund >&2
            [ $# -eq 0 ] || exec npm run --silent "$@"' sh "$@"
}

if [ "${1:-}" != e2e ]; then
    node_run "$@"
    exit
fi
shift
[ -x "$root/build/dist/foo" ] || { echo "no build/dist/foo; run scripts/build-server.sh" >&2; exit 1; }
# The tests import the protocol, which is generated and not in git.
node_run gen
docker build --quiet -t foo-web-e2e "$root/web/e2e" >/dev/null

# The container has no way in and publishes nothing.
e2e() {
    # shellcheck disable=SC2086
    docker run --rm --init ${FOO_DOCKER_ARGS:-} --shm-size=1g \
        -v "$root:/src" -w /src/web -e CI \
        -e E2E_UID="$(id -u)" -e E2E_GID="$(id -g)" -e E2E_PASSWORD=e2e-password \
        foo-web-e2e "$@"
}

if [ $# -gt 0 ]; then
    e2e "$@"
else
    e2e --project=chromium --project=firefox --project=webkit
    e2e --project=budgets
fi
