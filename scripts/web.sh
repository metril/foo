#!/usr/bin/env bash
# `npm run COMMAND` in web/, in a pinned Node image, as the current user. The
# packages are installed from the lock file when it changes; npm's cache is
# under build/.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
image=node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33
mkdir -p "$root/build/npm-cache"

# shellcheck disable=SC2086
exec docker run --rm -i ${FOO_DOCKER_ARGS:-} \
    --user "$(id -u):$(id -g)" \
    -v "$root:/src" \
    -e HOME=/tmp -e npm_config_cache=/src/build/npm-cache -e npm_config_update_notifier=false \
    -w /src/web "$image" \
    sh -c '[ node_modules/.package-lock.json -nt package-lock.json ] || npm ci --no-audit --no-fund >&2
        exec npm run --silent "$@"' sh "$@"
