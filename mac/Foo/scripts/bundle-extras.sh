#!/bin/sh
# Adds licences and, when built, the server binary to Foo.app, then signs it.
# Usage: bundle-extras.sh APP DERIVED_DATA. Run from the repository root after
# the build. GHOSTTY_LICENSES names the licences packed with GhosttyKit.
set -eu
app=$1
checkouts=$2/SourcePackages/checkouts
licenses=$app/Contents/Resources/Licenses
mkdir -p "$licenses"
cp LICENSE "$licenses/Foo-LICENSE"
cp vendor/ghostty/NOTICE.md "$licenses/ghostty-patches-NOTICE.md"
cp mac/Foo/NOTICE.md "$licenses/app-NOTICE.md"
cp -R "${GHOSTTY_LICENSES:?}/." "$licenses/"
cp "$checkouts/swift-protobuf/LICENSE.txt" "$licenses/swift-protobuf-LICENSE.txt"
cp "$checkouts/zstd/LICENSE" "$licenses/zstd-LICENSE"
if [ -f build/dist/foo ]; then
  mkdir -p "$app/Contents/Resources/server"
  cp build/dist/foo "$app/Contents/Resources/server/foo"
  # The binary is not shipped without the licences of what it links.
  cp -R build/dist/server-licenses "$licenses/server-crates"
  cp -R build/dist/web-licenses "$licenses/web"
fi
codesign --force --sign - "$app/Contents/MacOS/foo-askpass"
codesign --force --sign - "$app"
codesign --verify --strict "$app"
