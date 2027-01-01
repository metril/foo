#!/usr/bin/env bash
# `npm run COMMAND` in web/, in a pinned Node image, as the current user. The
# packages are installed from the lock file when it changes; npm's cache is
# under build/. The page's version is the commit it is built from.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
image=node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33
version=$(git -C "$root" describe --always --dirty 2>/dev/null || echo dev)
mkdir -p "$root/build/npm-cache"

# shellcheck disable=SC2086
exec docker run --rm -i ${FOO_DOCKER_ARGS:-} \
    --user "$(id -u):$(id -g)" \
    -v "$root:/src" \
    -e HOME=/tmp -e npm_config_cache=/src/build/npm-cache -e npm_config_update_notifier=false \
    -e FOO_WEB_VERSION="$version" \
    -w /src/web "$image" \
    sh -c '[ node_modules/.package-lock.json -nt package-lock.json ] || npm ci --no-audit --no-fund >&2
        exec npm run --silent "$@"' sh "$@"
