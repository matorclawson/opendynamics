#!/usr/bin/env bash
set -euo pipefail
umask 022
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
source "$here/arm64-common.sh"
require_arm64_linux

mode=${1:-}
[[ $mode == install || $mode == uninstall ]] || fail 'use install or uninstall'
[[ $EUID == 0 ]] || fail 'the system service installation requires root'
# Ubuntu supplies systemd and the standard account tools used below.
source /etc/os-release
[[ ${ID:-} == ubuntu && -d /run/systemd/system ]] || fail 'use an Ubuntu system running systemd'

root=/opt/zeoerp
releases=$root/releases
current=$root/current
marker=$root/.zeoerp-install
config=/etc/zeoerp
state=/var/lib/zeoerp
unit=/etc/systemd/system/zeoerp.service
account=zeoerp
stage=''
new_link=''

cleanup() {
    if [[ -n $stage ]]; then rm -rf -- "$stage"; fi
    if [[ -n $new_link ]]; then rm -f -- "$new_link"; fi
}
trap cleanup EXIT
exec 9>/run/zeoerp-install.lock
flock -x 9

for directory in "$root" "$releases" "$config" "$state"; do
    [[ ! -L $directory ]] || fail "refusing redirected path $directory"
done
if [[ -e $root && ! -f $marker ]]; then
    fail "$root exists without the managed-install marker"
fi

if [[ $mode == uninstall ]]; then
    if [[ ! -f $marker ]]; then exit 0; fi
    if [[ -e $unit || -L $unit ]]; then
        systemctl disable --now zeoerp.service
        rm -f -- "$unit"
        systemctl daemon-reload
    fi
    rm -f -- "$current"
    rm -rf -- "$releases"
    printf 'Zeoerp removed. Books and configuration retained in %s and %s.\n' "$state" "$config"
    exit 0
fi

artifact=${ZEOERP_LINUX_ARTIFACT:-dist/zeoerp-linux-arm64.tar.gz}
expected=${ZEOERP_LINUX_SHA256:-}
[[ $expected =~ ^[a-f0-9]{64}$ ]] || fail 'set LINUX_SHA256 to the trusted artifact digest'
[[ -f $artifact ]] || fail "missing artifact $artifact"
[[ ( ! -e $unit && ! -L $unit ) || -f $marker ]] || fail "refusing to overwrite an unmanaged unit at $unit"

# Copy into privileged storage before verification so the opened input cannot be swapped.
stage=$(mktemp -d /opt/.zeoerp-stage.XXXXXX)
cp -- "$artifact" "$stage/input.tar.gz"
verify_archive "$stage/input.tar.gz" "$expected"
mkdir -- "$stage/release"
tar -xzf "$stage/input.tar.gz" -C "$stage/release" --no-same-owner --no-same-permissions
grep -Fxq 'product=zeoerp' "$stage/release/build-info" || fail 'artifact is not Zeoerp'
grep -Fxq 'platform=linux/arm64' "$stage/release/build-info" || fail 'artifact is not for Linux ARM64'
[[ -x $stage/release/python/bin/python3 && -f $stage/release/zeoerp.service ]] || fail 'artifact is incomplete'

if getent passwd "$account" >/dev/null; then
    IFS=: read -r existing _ uid gid _ account_home account_shell < <(getent passwd "$account")
    group_gid=$(getent group "$account" | cut -d: -f3)
    [[ $existing == "$account" && $uid != 0 && $gid == "$group_gid" &&
        $account_home == "$state" && $account_shell == /usr/sbin/nologin ]] ||
        fail 'existing zeoerp account does not match the service account'
else
    if getent group "$account" >/dev/null; then fail 'zeoerp group exists without the service user'; fi
    useradd --system --user-group --home-dir "$state" --no-create-home --shell /usr/sbin/nologin "$account"
fi
install -d -m 0755 -o root -g root -- "$root" "$releases"
install -m 0644 -o root -g root -- /dev/null "$marker"
install -d -m 0750 -o root -g "$account" -- "$config"
install -d -m 0700 -o "$account" -g "$account" -- "$state"

if [[ ! -e $config/workspace.env && ! -L $config/workspace.env ]]; then
    printf '%s\n' 'ZEOERP_COMPANY_ID=local' 'ZEOERP_PORT=8765' > "$stage/workspace.env"
    install -m 0640 -o root -g "$account" -- "$stage/workspace.env" "$config/workspace.env"
fi
[[ -f $config/workspace.env && ! -L $config/workspace.env ]] || fail 'workspace environment file must be a regular file'

target=$releases/$expected
[[ ! -L $target ]] || fail 'refusing redirected release directory'
changed=0
if [[ ! -d $target ]]; then
    chmod 0755 -- "$stage/release"
    mv -T -- "$stage/release" "$target"
fi
desired="releases/$expected"
if [[ $(readlink -- "$current" || true) != "$desired" ]]; then
    [[ ! -e $current || -L $current ]] || fail 'current release path is not a symlink'
    new_link="$root/.current.new"
    ln -sfn -- "$desired" "$new_link"
    mv -Tf -- "$new_link" "$current"
    new_link=''
    changed=1
fi
if ! cmp -s -- "$target/zeoerp.service" "$unit"; then
    install -m 0644 -o root -g root -- "$target/zeoerp.service" "$unit"
    systemctl daemon-reload
    changed=1
fi
systemctl enable zeoerp.service
if [[ -f $state/books.sqlite ]]; then
    if (( changed )); then
        systemctl restart zeoerp.service
    elif ! systemctl is-active --quiet zeoerp.service; then
        systemctl start zeoerp.service
    fi
else
    printf 'Initialize private books at %s/books.sqlite and select a company before starting zeoerp.service.\n' "$state"
fi
printf 'Zeoerp ARM64 install: %s\n' "$expected"
