#!/usr/bin/env bash
# Fetch the pinned Ghostty into vendor/ghostty/src and apply our patches.
# GHOSTTY_REMOTE overrides the fetch URL (the commit is still verified).
set -euo pipefail

vendor=$(cd "$(dirname "$0")/../vendor/ghostty" && pwd)
pin() { sed -n "s/^$1=//p" "$vendor/PIN"; }
tag=$(pin tag) commit=$(pin commit) url=${GHOSTTY_REMOTE:-$(pin url)}
src=$vendor/src

# Always name the repository, so git can never act on an enclosing one.
git_src() { git --git-dir="$src/.git" --work-tree="$src" "$@"; }

[ -d "$src/.git" ] || git init --quiet "$src"
if ! git_src cat-file -e "$commit^{commit}" 2>/dev/null; then
    git_src fetch --quiet --depth 1 "$url" "refs/tags/$tag:refs/tags/$tag"
    got=$(git_src rev-parse "$tag^{commit}")
    [ "$got" = "$commit" ] || { echo "tag $tag is $got, expected $commit" >&2; exit 1; }
fi

git_src checkout --quiet --force --detach "$commit"
git_src clean --quiet -fdx -e .zig-cache -e zig-out -e zig-pkg
[ "$(git_src rev-parse HEAD)" = "$commit" ]

shopt -s nullglob
for patch in "$vendor"/patches/*.patch; do
    echo "apply ${patch##*/}"
    (cd "$src" && git apply --whitespace=error-all "$patch")
done
