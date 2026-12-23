#!/usr/bin/env bash
set -euo pipefail
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
source "$here/arm64-common.sh"
require_arm64_linux
artifact=${ZEOERP_LINUX_ARTIFACT:-dist/zeoerp-linux-arm64.tar.gz}
verify_archive "$artifact" "${ZEOERP_LINUX_SHA256:-}"

require_zeo_root
work=$(mktemp -d -p "$ZEO_ROOT/tmp" zeoerp-smoke-arm64.XXXXXXXX)
trap 'rm -rf -- "$work"' EXIT
mkdir -- "$work/release"
tar -xzf "$artifact" -C "$work/release" --no-same-owner --no-same-permissions
grep -Fxq 'product=zeoerp' "$work/release/build-info" || fail 'artifact is not Zeoerp'
grep -Fxq 'platform=linux/arm64' "$work/release/build-info" || fail 'artifact is not for Linux ARM64'
cat -- "$work/release/build-info"
"$work/release/python/bin/python3" -I -B - "$work" <<'PY'
from http.client import HTTPConnection
from pathlib import Path
import platform
import re
import select
import sqlite3
import subprocess
import sys

assert platform.machine() == "aarch64"
assert sys.version_info[:3] == (3, 12, 13)
assert sqlite3.sqlite_version_info >= (3, 38)
books = str(Path(sys.argv[1]) / "smoke-books.sqlite")
base = [sys.executable, "-I", "-B", "-m", "zeoerp.ledger", "--books", books]
subprocess.run([*base, "init"], check=True, timeout=20)
subprocess.run([*base, "company-create", "smoke", "Synthetic ARM gate", "SGD", "2"], check=True, timeout=20)
command = [sys.executable, "-I", "-B", "-m", "zeoerp.ledger.workspace",
           "--books", books, "--company", "smoke", "--port", "0"]
with subprocess.Popen(command, stdout=subprocess.PIPE, text=True) as process:
    try:
        readable, _, _ = select.select([process.stdout], [], [], 15)
        if not readable:
            raise RuntimeError("Packaged workspace did not announce startup")
        match = re.fullmatch(r"Open http://127\.0\.0\.1:(\d+)\n", process.stdout.readline())
        if match is None:
            raise RuntimeError("Packaged workspace did not announce a loopback address")
        connection = HTTPConnection("127.0.0.1", int(match[1]), timeout=10)
        try:
            connection.request("GET", "/")
            response = connection.getresponse()
            if response.status != 200 or b"Synthetic ARM gate" not in response.read():
                raise RuntimeError("Packaged workspace did not return the synthetic company")
        finally:
            connection.close()
        print("ARM64 archive startup and private loopback response passed")
    finally:
        process.terminate()
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=5)
PY
