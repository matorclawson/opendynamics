"""Transport checks for the receipt money conformance runner."""

import importlib.util
from pathlib import Path
import sys
import unittest


RUNNER_PATH = Path(__file__).resolve().parents[1] / "contracts/v1/run.py"
SPEC = importlib.util.spec_from_file_location("receipt_contract_runner", RUNNER_PATH)
assert SPEC is not None and SPEC.loader is not None
RUNNER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(RUNNER)


class ReceiptContractRunnerTests(unittest.TestCase):
    def run_reply(self, reply, step):
        command = [sys.executable, "-B", "-c", f"import sys; sys.stdout.buffer.write({reply!r})"]
        RUNNER.run_segment(command, [step])

    def test_strict_utf8_and_line_feed_transport(self):
        step = {"op": "fixture", "expect": {"canonical": "a\u2028b\n"}}
        reply = '{"ok":true,"result":{"canonical":"a\u2028b\\n"}}'.encode()
        self.run_reply(reply + b"\n", step)
        for ending in (b"", b"\r", b"\r\n"):
            with self.subTest(ending=ending), self.assertRaises(ValueError):
                self.run_reply(reply + ending, step)
        with self.assertRaises(UnicodeDecodeError):
            self.run_reply(b'{"ok":true,"result":"\xff"}\n', step)

    def test_duplicate_case_fields_and_reply_fields_are_rejected(self):
        with self.assertRaisesRegex(ValueError, "duplicate JSON field"):
            RUNNER.load_json('{"op":"first","op":"second"}')
        step = {"op": "fixture", "error": "invalid"}
        with self.assertRaisesRegex(ValueError, "duplicate JSON field"):
            self.run_reply(b'{"ok":false,"error":"other","error":"invalid"}\n', step)

    def test_reply_cannot_contain_both_result_and_error(self):
        reply = b'{"ok":false,"error":"invalid","result":{}}\n'
        with self.assertRaisesRegex(ValueError, "unexpected reply"):
            self.run_reply(reply, {"op": "fixture", "error": "invalid"})
        reply = b'{"ok":true,"error":"invalid","result":{}}\n'
        with self.assertRaisesRegex(ValueError, "unexpected reply"):
            self.run_reply(reply, {"op": "fixture", "expect": {}})

    def test_fixture_requires_one_assertion_before_invoking_the_driver(self):
        command = ["/nonexistent-contract-driver"]
        for step in (
            {"op": "fixture"},
            {"op": "fixture", "expect": {}, "error": "invalid"},
        ):
            with self.subTest(step=step), self.assertRaisesRegex(ValueError, "exactly one"):
                RUNNER.run_segment(command, [step])
