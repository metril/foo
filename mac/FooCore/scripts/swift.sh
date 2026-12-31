#!/bin/sh
# Runs a command in the Swift container as the current user, with every cache
# inside the repository. Example: mac/FooCore/scripts/swift.sh swift test --parallel
set -eu
root=$(cd "$(dirname "$0")/../../.." && pwd)
mkdir -p "$root/build/swift-home" "$root/build/swiftpm-cache"
exec docker run --rm --init --user "$(id -u):$(id -g)" \
  -v "$root:/src" -w /src/mac/FooCore \
  -e HOME=/src/build/swift-home -e TMPDIR=/src/build/swift-home \
  swift:6.2 "$@"
