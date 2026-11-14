"""Golden wire/domain mappings; these do not qualify transport admission."""

import unittest

from zeoerp.ordering import Refused
from zeoerp.recovery import normalize_mutation


class RecoveryMapping(unittest.TestCase):
    def test_sorted_draft_and_version_translation(self):
        lines = [{"product_id": "tea", "quantity": 1}, {"product_id": "mug", "quantity": 2}]
        normalized, payload = normalize_mutation("create_draft_order", {"lines": lines})
        self.assertEqual([x["product_id"] for x in payload], ["mug", "tea"])
        self.assertEqual(normalized, {"lines": payload})
        self.assertEqual(lines[0]["product_id"], "tea")
        for tool, key in (("confirm_order", "draft_version"), ("cancel_order", "expected_version")):
            arguments = {"order_id": "ord_" + "1" * 24, key: 3}
            self.assertEqual(normalize_mutation(tool, arguments),
                             (arguments, {"order_id": arguments["order_id"], "version": 3}))

    def test_frozen_consumer_golden_cases(self):
        import json
        from pathlib import Path
        fixture = Path(__file__).resolve().parents[1] / "examples" / "recovery_golden.json"
        for case in json.loads(fixture.read_text())["cases"]:
            with self.subTest(tool=case["tool"]):
                self.assertEqual(normalize_mutation(case["tool"], case["wire_arguments"]),
                                 (case["normalized_arguments"], case["domain_payload"]))

    def test_handoff_defaults_and_closed_inputs(self):
        self.assertEqual(normalize_mutation("request_human_handoff", {}),
                         ({"reason": "customer_request"}, {"order_id": None, "reason": "customer_request"}))
        for arguments in ({"lines": [{"product_id": "tea", "quantity": True}]},
                          {"lines": [{"product_id": "tea", "quantity": 1}] * 2},
                          {"lines": [], "sender": "not-authority"}):
            with self.assertRaises(Refused):
                normalize_mutation("create_draft_order", arguments)
