#!/bin/sh
# Regenerates Sources/FooCore/Generated from proto/foo.proto. Downloads a pinned
# protoc into the repository's build directory; nothing is installed.
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
root=$(cd "$here/../.." && pwd)
version=33.1
tools=$root/build/protoc-$version
if [ ! -x "$tools/bin/protoc" ]; then
  mkdir -p "$tools"
  curl -fsSL -o "$tools/protoc.zip" \
    "https://github.com/protocolbuffers/protobuf/releases/download/v$version/protoc-$version-linux-x86_64.zip"
  docker run --rm --user "$(id -u):$(id -g)" -v "$tools:/t" swift:6.4.3-noble \
    unzip -oq /t/protoc.zip -d /t
fi
"$here/scripts/swift.sh" sh -c "
  set -eu
  swift build -j ${JOBS:-4} --cache-path /src/build/swiftpm-cache --product protoc-gen-swift
  /src/build/protoc-$version/bin/protoc \
    --plugin=protoc-gen-swift=\$(swift build --show-bin-path)/protoc-gen-swift \
    --swift_opt=Visibility=Public -I /src/proto \
    --swift_out=Sources/FooCore/Generated /src/proto/foo.proto
"
cp "$root/proto/foo.proto" "$here/Sources/FooCore/Generated/foo.proto.snapshot"
