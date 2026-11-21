#!/usr/bin/env bash
set -euo pipefail
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
source "$here/arm64-common.sh"
require_arm64_linux
[[ $EUID == 0 ]] || fail 'disposable systemd smoke requires root'
[[ ${ZEOERP_DISPOSABLE_ARM_SMOKE:-} == yes ]] || fail 'set DISPOSABLE_ARM_SMOKE=yes only on a disposable test host'
for path in /opt/zeoerp /etc/zeoerp /var/lib/zeoerp /etc/systemd/system/zeoerp.service; do
    [[ ! -e $path && ! -L $path ]] || fail "refusing to test against existing location $path"
done
if getent passwd zeoerp >/dev/null || getent group zeoerp >/dev/null; then
    fail 'refusing to test against an existing Zeoerp identity'
fi

bash "$here/manage-arm64.sh" install
bash "$here/manage-arm64.sh" install
[[ $(systemctl is-enabled zeoerp.service) == enabled ]]
[[ $(systemctl show zeoerp.service --property=User --value) == zeoerp ]]
[[ $(id -u zeoerp) != 0 ]]
python=/opt/zeoerp/current/python/bin/python3
books=/var/lib/zeoerp/books.sqlite
runuser -u zeoerp -- "$python" -I -B -m zeoerp.ledger --books "$books" init
runuser -u zeoerp -- "$python" -I -B -m zeoerp.ledger --books "$books" company-create local "Synthetic systemd gate" SGD 2
systemctl start zeoerp.service
response=$(curl -q --fail --silent --show-error --noproxy '*' --connect-timeout 2 --max-time 15 \
    --retry 8 --retry-connrefused http://127.0.0.1:8765/)
[[ $response == *'Synthetic systemd gate'* ]]
systemctl is-active --quiet zeoerp.service
systemctl stop zeoerp.service
before=$(sha256sum -- "$books" /etc/zeoerp/workspace.env)

bash "$here/manage-arm64.sh" uninstall
bash "$here/manage-arm64.sh" uninstall
[[ ! -e /etc/systemd/system/zeoerp.service && ! -L /opt/zeoerp/current && ! -e /opt/zeoerp/releases ]]
[[ $before == "$(sha256sum -- "$books" /etc/zeoerp/workspace.env)" ]]
printf 'ARM64 systemd install, repeated commands, startup, and state retention passed\n'
