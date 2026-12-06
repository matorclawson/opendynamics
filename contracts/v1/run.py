"""Run versioned receipt-money cases against JSON-lines drivers."""

import argparse
import itertools
import json
from pathlib import Path
import shlex
import subprocess
import sys


ROOT = Path(__file__).resolve().parent
TIMEOUT_SECONDS = 60


def unique_fields(entries):
    result = {}
    for key, value in entries:
        if key in result:
            raise ValueError(f"duplicate JSON field {key!r}")
        result[key] = value
    return result


def load_json(text):
    return json.loads(text, object_pairs_hook=unique_fields)


def run_segment(command, steps):
    for number, step in enumerate(steps, 1):
        if ("expect" in step) == ("error" in step):
            raise ValueError(f"step {number} ({step['op']}): specify exactly one of expect or error")
    requests = [
        {key: value for key, value in step.items() if key not in ("expect", "error")}
        for step in steps
    ]
    data = "".join(json.dumps(request) + "\n" for request in requests)
    result = subprocess.run(
        command, input=data.encode("utf-8"), capture_output=True,
        check=True, timeout=TIMEOUT_SECONDS,
    )
    replies = result.stdout.split(b"\n")
    if replies.pop():
        raise ValueError("driver replies must end with a line feed")
    if len(replies) != len(steps):
        raise ValueError(f"expected {len(steps)} replies, got {len(replies)}")
    for number, (step, line) in enumerate(zip(steps, replies, strict=True), 1):
        if b"\r" in line:
            raise ValueError(f"step {number} ({step['op']}): reply contains a raw carriage return")
        reply = load_json(line.decode("utf-8"))
        if not isinstance(reply, dict):
            raise ValueError(f"step {number} ({step['op']}): reply must be an object")
        if "error" in step:
            passed = (
                reply.get("ok") is False
                and reply.get("error") == step["error"]
                and reply.keys() <= {"ok", "error", "message"}
                and isinstance(reply.get("message", ""), str)
            )
        else:
            passed = (
                reply.get("ok") is True
                and reply.keys() == {"ok", "result"}
                and reply["result"] == step["expect"]
            )
        if not passed:
            raise ValueError(f"step {number} ({step['op']}): unexpected reply {reply!r}")


def run_case(case, writer, reader):
    first, second = [], []
    steps = first
    for step in case["steps"]:
        if step == {"switch": True}:
            if steps is second or not first:
                raise ValueError("a switch must follow requests and occur once")
            steps = second
        else:
            steps.append(step)
    if not steps:
        raise ValueError("a case must end with a request")
    run_segment(writer, first)
    if second:
        run_segment(reader, second)


def engine(value):
    name, separator, command = value.partition("=")
    argv = shlex.split(command)
    if not separator or not name or not argv:
        raise argparse.ArgumentTypeError("an engine must be NAME=COMMAND")
    return name, argv


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--engine", action="append", type=engine, metavar="NAME=COMMAND")
    args = parser.parse_args()
    entries = args.engine or [("python", [sys.executable, "-B", str(ROOT / "drivers/python.py")])]
    engines = dict(entries)
    if len(engines) != len(entries):
        parser.error("engine names must be unique")

    paths = sorted((ROOT / "cases").glob("*/*.json"))
    if not paths:
        parser.error("no contract cases found")
    passed = failed = 0
    for path in paths:
        case = load_json(path.read_text(encoding="utf-8"))
        if case.get("contract") != "v1":
            parser.error(f"{path.name} must declare contract v1")
        switches = any(step == {"switch": True} for step in case["steps"])
        pairs = itertools.product(engines, repeat=2) if switches else ((name, name) for name in engines)
        for writer, reader in pairs:
            label = f"{path.stem} [{writer}->{reader}]"
            try:
                run_case(case, engines[writer], engines[reader])
            except (OSError, ValueError, subprocess.SubprocessError) as error:
                print(f"FAIL {label}: {error}")
                failed += 1
            else:
                print(f"PASS {label}")
                passed += 1
    print(f"{passed} passed, {failed} failed")
    return int(failed != 0)


if __name__ == "__main__":
    raise SystemExit(main())
