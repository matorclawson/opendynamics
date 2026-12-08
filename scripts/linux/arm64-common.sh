# Common checks for the native Linux release commands.

fail() {
    printf 'zeoerp: %s\n' "$*" >&2
    exit 1
}

require_arm64_linux() {
    if [[ $(uname -s) != Linux || $(uname -m) != aarch64 ]]; then
        fail 'this command requires Linux ARM64 (aarch64)'
    fi
}

verify_archive() {
    local archive=$1 expected=$2 actual
    [[ $expected =~ ^[a-f0-9]{64}$ ]] || fail 'a lowercase SHA-256 digest is required'
    actual=$(sha256sum < "$archive")
    [[ ${actual%% *} == "$expected" ]] || fail "SHA-256 mismatch for $archive"
}

# Host-layout SOW 03: scratch lives under $ZEO_ROOT/tmp, never the system temporary directory.
require_zeo_root() {
    ZEO_ROOT=${ZEO_ROOT:-/srv/zeo}
    [[ $ZEO_ROOT == /* ]] || fail 'ZEO_ROOT must be an absolute host path'
    mkdir -p -- "$ZEO_ROOT/tmp"
}
