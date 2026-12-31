# Shared by the scripts that run Zig in the container. Source from bash.
: "${BASH_SOURCE:?zig-env.sh must be sourced from bash}"
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
image=foo-zig:0.17.0
cache=${ZIG_CACHE_DIR:-$root/vendor/ghostty/.cache}

zig_image() {
    docker build --quiet -t "$image" -f "$root/docker/zig.Dockerfile" "$root/docker" >/dev/null
}

# zig_run SRC_DIR [docker args...] -- command...
zig_run() {
    local src=$1 args=()
    shift
    while [ "$1" != -- ]; do args+=("$1"); shift; done
    shift
    # Docker would create a missing mount source, owned by root.
    mkdir -p "$cache"
    # Some tests look up the current user, which the image doesn't know.
    printf 'root:x:0:0::/root:/bin/sh\nfoo:x:%s:%s::/tmp:/bin/sh\n' "$(id -u)" "$(id -g)" >"$cache/passwd"
    docker run --rm --init --user "$(id -u):$(id -g)" \
        -v "$cache/passwd:/etc/passwd:ro" \
        -e HOME=/tmp -e ZIG_GLOBAL_CACHE_DIR=/cache \
        -v "$src:/src" -v "$cache:/cache" -w /src "${args[@]}" "$image" "$@"
}
