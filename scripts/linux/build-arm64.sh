#!/usr/bin/env bash
set -euo pipefail
umask 022
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
source "$here/arm64-common.sh"
require_arm64_linux

python_asset='https://github.com/astral-sh/python-build-standalone/releases/download/20260807/cpython-3.12.13%2B20260807-aarch64-unknown-linux-gnu-install_only_stripped.tar.gz'
python_digest='11e713ae1f969385907a76533cc554f6b2e3f1a84896009f91c3fc871034a170'
uv_asset='https://github.com/astral-sh/uv/releases/download/0.12.2/uv-aarch64-unknown-linux-gnu.tar.gz'
uv_digest='19b7f1f66895261fbaa07f8ea91da0f86337ad4e47efa594e87641c1718ffc52'

checkout=$(git -C "$here" rev-parse --show-toplevel)
commit=$(git -C "$checkout" rev-parse HEAD)
timestamp=$(git -C "$checkout" show -s --format=%ct "$commit")
output=${ZEOERP_LINUX_ARTIFACT:-"$checkout/dist/zeoerp-linux-arm64.tar.gz"}
zeo_root=${ZEO_ROOT:-/srv/zeo}
[[ $zeo_root == /* ]] || fail 'ZEO_ROOT must be an absolute host path'
mkdir -p -- "$zeo_root/tmp"
work=$(mktemp -d -p "$zeo_root/tmp" zeoerp-linux-arm64.XXXXXXXX)
release_tmp=''
cleanup() {
    rm -rf -- "$work"
    if [[ -n $release_tmp ]]; then rm -f -- "$release_tmp"; fi
}
trap cleanup EXIT
mkdir -p -- "$work/release" "$work/src" "$work/tools" "$work/home" "$work/tmp"
export TMPDIR="$work/tmp" TMP="$work/tmp" TEMP="$work/tmp"

# Build from committed bytes. Git refs are optional on the detached gate checkout.
git -C "$checkout" archive "$commit" src/zeoerp requirements.lock scripts/linux/zeoerp.service \
    | tar -xf - -C "$work/src"
get_asset() {
    curl -q --proto '=https' --proto-redir '=https' --tlsv1.2 --fail --show-error --silent \
        --location --retry 2 --max-time 180 --output "$2" "$1"
    verify_archive "$2" "$3"
}
get_asset "$python_asset" "$work/python.tar.gz" "$python_digest"
get_asset "$uv_asset" "$work/uv.tar.gz" "$uv_digest"
tar -xzf "$work/python.tar.gz" -C "$work/release" --no-same-owner --no-same-permissions
tar -xzf "$work/uv.tar.gz" -C "$work/tools" --strip-components=1 --no-same-owner --no-same-permissions

python="$work/release/python/bin/python3"
site="$work/release/python/lib/python3.12/site-packages"
"$python" -I -B -c 'import platform, sqlite3, sys; assert sys.version_info[:3] == (3,12,13); assert platform.machine() == "aarch64"; assert sqlite3.sqlite_version_info >= (3,38); print("Python", platform.python_version(), "SQLite", sqlite3.sqlite_version)'
env -i PATH=/usr/bin:/bin HOME="$work/home" UV_CACHE_DIR="$work/cache" \
    TMPDIR="$TMPDIR" TMP="$TMP" TEMP="$TEMP" \
    "$work/tools/uv" --no-config pip install --python "$python" --target "$site" \
    --require-hashes --only-binary :all: --link-mode=copy --default-index https://pypi.org/simple \
    -r "$work/src/requirements.lock"
cp -a -- "$work/src/src/zeoerp" "$site/"
cp -- "$work/src/scripts/linux/zeoerp.service" "$work/release/zeoerp.service"
cp -- "$work/src/requirements.lock" "$work/release/requirements.lock"
lock_hash=$(sha256sum < "$work/release/requirements.lock")
printf '%s\n' 'product=zeoerp' 'platform=linux/arm64' "commit=$commit" \
    "runtime_sha256=$python_digest" "uv_sha256=$uv_digest" "lock_sha256=${lock_hash%% *}" \
    > "$work/release/build-info"
"$python" -I -B -m zeoerp.ledger.workspace --help >/dev/null

mkdir -p -- "$(dirname -- "$output")"
release_tmp=$(mktemp -- "$output.tmp.XXXXXX")
tar --sort=name --owner=0 --group=0 --numeric-owner --mtime="@$timestamp" -cf - -C "$work/release" . \
    | gzip -n > "$release_tmp"
chmod 0644 -- "$release_tmp"
mv -fT -- "$release_tmp" "$output"
release_tmp=''
sha256sum -- "$output"
