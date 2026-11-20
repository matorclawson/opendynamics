"""Read-only diagnostics and bounded developer maintenance; no dotenv loading."""
from __future__ import annotations

import argparse
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tabnanny
import tokenize
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
PYTHON_VERSION = "3.12.13"
UV_VERSION = "0.12.2"


def git(*args: str) -> str:
    env = dict(os.environ, GIT_NO_LAZY_FETCH="1", GIT_OPTIONAL_LOCKS="0")
    return subprocess.check_output(
        ["git", *args], cwd=ROOT, env=env, text=True, stderr=subprocess.DEVNULL
    ).strip()


def hook_path() -> Path:
    path = Path(git("rev-parse", "--git-path", "hooks/pre-push"))
    return path if path.is_absolute() else ROOT / path


def hook_installed() -> bool:
    path = hook_path()
    return (not path.is_symlink() and path.is_file()
            and os.access(path, os.X_OK)
            and path.read_bytes() == (ROOT / "scripts/pre-push").read_bytes())


def hooks() -> int:
    try:
        if hook_installed():
            print("PASS main-push guard already installed")
            return 0
        path = hook_path()
        if path.exists() or path.is_symlink():
            print("FIX pre-push: existing hook preserved; ask its owner to compose the guard, do not bypass it")
            return 1
        if path.parent.exists() and not path.parent.is_dir():
            print("FIX pre-push: configured hook parent is not a directory; preserve runner policy and ask its owner")
            return 1
        path.parent.mkdir(parents=True, exist_ok=True)
        # Exclusive create never overwrites a hook installed by a concurrent actor.
        with path.open("xb") as target:
            target.write((ROOT / "scripts/pre-push").read_bytes())
        path.chmod(0o755)
    except (OSError, subprocess.SubprocessError):
        print("FIX pre-push: hook inspection or installation unavailable; preserve current files and ask the hook owner")
        return 1
    print("PASS installed lightweight main-push guard; no gate or config change")
    return 0


def doctor(python: str, uv: str) -> int:
    failures = 0

    def report(ok: bool, label: str, fix: str) -> None:
        nonlocal failures
        print(("PASS " if ok else "FIX ") + label + ("" if ok else ": " + fix))
        failures += int(not ok)

    report(shutil.which("git") is not None, "git", "install git")
    report(shutil.which("make") is not None, "make", "install make")
    # Never print subprocess diagnostics: they may contain environment/path values.
    try:
        result = subprocess.check_output([uv, "--version"], text=True, stderr=subprocess.DEVNULL, timeout=5)
        uv_ok = result.split()[1] == UV_VERSION
    except (OSError, subprocess.SubprocessError, IndexError):
        uv_ok = False
    report(uv_ok, "uv pinned 0.12.2", "use the documented toolchain; doctor does not install it")
    try:
        result = subprocess.check_output(
            [python, "-B", "-c", "import sys; print('.'.join(map(str, sys.version_info[:3])))"],
            text=True, stderr=subprocess.DEVNULL, timeout=5,
        )
        python_ok = result.strip() == PYTHON_VERSION
    except (OSError, subprocess.SubprocessError):
        python_ok = False
    report(python_ok, "venv Python pinned 3.12.13", "run make setup on an admitted Linux build host")
    locks = [ROOT / "requirements.lock", ROOT / "requirements-dev.lock"]
    for lock in locks:
        report(lock.is_file(), lock.name, "restore the tracked hash lock")
    pins = []
    for lock in locks:
        if lock.is_file():
            pins.extend(re.findall(r"^([A-Za-z0-9_.-]+)==([^\s\\]+)", lock.read_text(), re.M))
    if python_ok:
        # Inspect installed metadata without importing application or third-party modules.
        probe = "import importlib.metadata,json; print(json.dumps({d.metadata['Name'].lower().replace('_','-'): d.version for d in importlib.metadata.distributions()}))"
        try:
            import json
            installed = json.loads(subprocess.check_output(
                [python, "-B", "-c", probe], text=True, stderr=subprocess.DEVNULL, timeout=10))
        except (OSError, subprocess.SubprocessError, ValueError):
            installed = {}
        for name, version in pins:
            report(installed.get(name.lower().replace("_", "-")) == version,
                   "locked package " + name + "==" + version, "run make setup on the build host")
    else:
        report(False, "locked package metadata", "restore the pinned venv before checking package versions")
    try:
        installed_hook = hook_installed()
    except (OSError, subprocess.SubprocessError):
        installed_hook = False
    report(installed_hook, "main-push guard", "run make hooks; preserve any existing hook")
    print("PASS environment: synthetic setup/verify/demo require no credential variables; .env is never loaded")
    print("PASS storage/services: no named volume, database server, provider or listening service required for synthetic checks")
    print("INFO live composition: injected authority, Broker custody and private storage require separate admission; not probed")
    try:
        request = urllib.request.Request("https://pypi.org/simple/", method="HEAD")
        with urllib.request.urlopen(request, timeout=5) as response:
            reachable = response.status == 200
    except (OSError, ValueError):
        reachable = False
    report(reachable, "PyPI TLS reachability (setup prerequisite)", "restore approved outbound package access; no provider connection was attempted")
    return int(bool(failures))


def format_check() -> int:
    failed = False
    for name in git("ls-files").splitlines():
        path = ROOT / name
        if not path.is_file() or path.suffix != ".py":
            continue
        text = path.read_text()
        for number, line in enumerate(text.splitlines(), 1):
            if line.rstrip() != line:
                print(f"FIX {name}:{number}: trailing whitespace")
                failed = True
        try:
            with tokenize.open(path) as stream:
                tabnanny.process_tokens(tokenize.generate_tokens(stream.readline))
        except (tabnanny.NannyNag, SyntaxError, tokenize.TokenError):
            print(f"FIX {name}: inconsistent Python indentation")
            failed = True
    if not failed:
        print("PASS tracked Python whitespace and indentation (non-mutating)")
    return int(failed)


def clean() -> int:
    path = ROOT / ".build"

    def unreadable(error: OSError) -> None:
        raise error

    try:
        try:
            mode = path.lstat().st_mode
        except FileNotFoundError:
            print("PASS no generated .build present")
            return 0
        if not stat.S_ISDIR(mode):
            print("REFUSED .build is not a real directory; no target followed")
            return 1
        # Inspect every entry before deleting anything; no symlink traversal or
        # silent omission of unreadable directories/special filesystem nodes.
        for directory, dirs, files in os.walk(path, followlinks=False, onerror=unreadable):
            for name in dirs + files:
                item = Path(directory) / name
                mode = item.lstat().st_mode
                if not (stat.S_ISDIR(mode) or (stat.S_ISREG(mode) and item.suffix == ".pyc")):
                    print("REFUSED unexpected .build content; preserve and inspect it")
                    return 1
        shutil.rmtree(path)
    except OSError:
        print("FIX .build cleanup unavailable; inspect and preserve remaining content")
        return 1
    print("PASS generated .build removed; no evidence, databases or venvs touched")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["doctor", "hooks", "format-check", "clean"])
    parser.add_argument("--python", default=".venv/bin/python")
    parser.add_argument("--uv", default="uv")
    args = parser.parse_args()
    if args.command == "doctor":
        return doctor(args.python, args.uv)
    return {"hooks": hooks, "format-check": format_check, "clean": clean}[args.command]()


if __name__ == "__main__":
    raise SystemExit(main())
