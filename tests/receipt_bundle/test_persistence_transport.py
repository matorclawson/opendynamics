"""Transport refusal/encoding checks; mocked psql is NOT real-PG acceptance."""
from dataclasses import replace
import hashlib
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from zeoerp.documents import OriginalRef
from zeoerp.persistence import (
    ControllerDatabase, PersistenceError, PsqlStore, PsqlTool, _copy_payload,
)
from zeoerp.serialization import load_canonical_json


class PsqlTransportRefusals(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        root = Path(self.temp.name)
        self.home = root / "empty-home"
        self.home.mkdir()
        self.binary = root / "synthetic-psql-tool"
        self.binary.write_bytes(b"synthetic tool pin, subprocess always mocked\n")
        self.tool = PsqlTool(str(self.binary), hashlib.sha256(self.binary.read_bytes()).hexdigest())
        self.binding = ControllerDatabase("fixture-a", str(root / "socket"), 55991,
                                           "erp_fixture_a", "fixture_role", str(self.home))
        self.store = PsqlStore(self.binding, self.tool)
        self.original = OriginalRef("fixture-a", "original-a", 1, "blob-a", "a" * 64, 5)

    def test_statement_failure_is_refused_even_if_stdout_looks_successful(self):
        result = subprocess.CompletedProcess([], 3, b"SUCCESS\nCOMMIT\n", b"private SQL value")
        with patch("zeoerp.persistence.subprocess.run", return_value=result) as run:
            with self.assertRaises(PersistenceError) as error:
                self.store.check_company_schema(timeout=10)
        self.assertEqual(run.call_count, 1)
        self.assertNotIn("private SQL value", str(error.exception))
        self.assertIn("exit=3", str(error.exception))

    def test_every_call_is_one_fail_fast_transaction_without_user_rc_or_password_prompt(self):
        result = subprocess.CompletedProcess([], 0, b"", b"")
        with patch("zeoerp.persistence.subprocess.run", return_value=result) as run:
            self.store.check_company_schema(timeout=10)
        args = run.call_args.args[0]
        self.assertIn("-X", args)
        self.assertIn("--set=ON_ERROR_STOP=1", args)
        self.assertIn("--single-transaction", args)
        self.assertIn("--no-password", args)
        self.assertIn("--file=-", args)
        self.assertIn("--host=" + self.binding.socket_directory, args)
        self.assertIn("--dbname=erp_fixture_a", args)
        self.assertNotIn("shell", run.call_args.kwargs)

    def test_ambient_pg_options_host_and_home_do_not_choose_the_target(self):
        result = subprocess.CompletedProcess([], 0, b"", b"")
        with patch.dict(os.environ, {"PGHOST": "foreign-host", "PGDATABASE": "foreign_db",
                                      "PGOPTIONS": "-c search_path=foreign", "HOME": "/foreign"}):
            with patch("zeoerp.persistence.subprocess.run", return_value=result) as run:
                self.store.check_company_schema(timeout=10)
        env = run.call_args.kwargs["env"]
        self.assertNotIn("PGHOST", env)
        self.assertNotIn("PGDATABASE", env)
        self.assertNotIn("PGOPTIONS", env)
        self.assertEqual(env["HOME"], str(self.home))
        self.assertEqual(env["PGPASSFILE"], "/dev/null")
        self.assertEqual(env["PGSERVICEFILE"], "/dev/null")

    def test_payload_quotes_newlines_and_copy_terminators_stay_one_data_row(self):
        value = {"company_id": "fixture-a", "text": "' ; DROP TABLE x;\n\\.\n\\q\tend"}
        encoded = _copy_payload(value)
        prefix = b"CREATE TEMP TABLE zeoerp_input (value text NOT NULL) ON COMMIT DROP;\nCOPY zeoerp_input (value) FROM STDIN;\n"
        self.assertTrue(encoded.startswith(prefix))
        self.assertTrue(encoded.endswith(b"\n\\.\n"))
        row = encoded[len(prefix):-len(b"\n\\.\n")]
        self.assertNotIn(b"\n", row)
        restored = row.replace(b"\\\\", b"\\") + b"\n"
        self.assertEqual(load_canonical_json(restored), value)
        self.assertEqual(encoded.count(b"\n\\.\n"), 1)

    def test_original_metadata_is_not_interpolated_into_sql_or_command_arguments(self):
        unusual = replace(self.original, document_id="document'; SELECT 'fixture\n\\.\nend")
        result = subprocess.CompletedProcess([], 0, b"", b"")
        with patch("zeoerp.persistence.subprocess.run", return_value=result) as run:
            self.store.append_original_metadata(unusual, blob_version="v1", provenance_ref="source-1", timeout=10)
        self.assertNotIn(unusual.document_id, run.call_args.args[0])
        script = run.call_args.kwargs["input"]
        self.assertIn(b"INSERT INTO zeoerp_original_versions", script)
        self.assertNotIn(b"document'; SELECT 'fixture\n\\.\n", script)
        self.assertIn(b"wrong company or schema version", script)

    def test_foreign_company_refuses_before_process_start(self):
        with patch("zeoerp.persistence.subprocess.run") as run:
            with self.assertRaises(PersistenceError):
                self.store.append_original_metadata(replace(self.original, company_id="fixture-b"),
                                                    blob_version="v1", provenance_ref="source", timeout=10)
        run.assert_not_called()

    def test_changed_tool_or_credential_home_refuses_before_process_start(self):
        self.binary.write_bytes(b"changed tool")
        with patch("zeoerp.persistence.subprocess.run") as run:
            with self.assertRaises(PersistenceError):
                self.store.check_company_schema(timeout=10)
        run.assert_not_called()
        self.binary.write_bytes(b"synthetic tool pin, subprocess always mocked\n")
        (self.home / ".pgpass").write_text("synthetic forbidden file, not a credential\n")
        with patch("zeoerp.persistence.subprocess.run") as run:
            with self.assertRaises(PersistenceError):
                self.store.check_company_schema(timeout=10)
        run.assert_not_called()

    def test_timeout_or_os_failure_is_not_retried_or_reported_as_success(self):
        for error in (subprocess.TimeoutExpired("synthetic", 1), OSError("synthetic transport error")):
            with self.subTest(error=type(error).__name__):
                with patch("zeoerp.persistence.subprocess.run", side_effect=error) as run:
                    with self.assertRaises(PersistenceError):
                        self.store.check_company_schema(timeout=1)
                self.assertEqual(run.call_count, 1)

    def test_invalid_ports_targets_and_unbounded_deadlines_refuse(self):
        for port in (True, 55000, 65536):
            with self.subTest(port=port), self.assertRaises(PersistenceError):
                replace(self.binding, port=port)
        with self.assertRaises(PersistenceError):
            replace(self.binding, database="request-selected; DROP DATABASE x")
        with self.assertRaises(PersistenceError):
            replace(self.binding, socket_directory="foreign-host")
        for timeout in (0, -1, 301, True, float("nan")):
            with self.subTest(timeout=timeout), self.assertRaises(PersistenceError):
                self.store.check_company_schema(timeout=timeout)


    def test_nonce_lookup_uses_same_ledger_and_requires_boolean_result(self):
        store = PsqlStore(self.binding, self.tool, nonce_lookup_budget=lambda: 10)
        for seen, raw in ((True, b'{"seen":true}\n'), (False, b'{"seen":false}\n')):
            with patch("zeoerp.persistence.subprocess.run", return_value=subprocess.CompletedProcess([], 0, raw, b"")) as run:
                actual = store.authorization_nonce_seen(company_id="fixture-a", issuer="issuer", nonce="nonce")
            self.assertIs(actual, seen)
            self.assertIn(b"zeoerp_effect_claims", run.call_args.kwargs["input"])
            self.assertNotIn("nonce", run.call_args.args[0])
        for raw in (b"", b'{"seen":0}', b'{"seen":null}', b'{"seen":false,"other":1}'):
            with patch("zeoerp.persistence.subprocess.run", return_value=subprocess.CompletedProcess([], 0, raw, b"")):
                with self.assertRaises(PersistenceError):
                    store.authorization_nonce_seen(company_id="fixture-a", issuer="issuer", nonce="nonce")

    def test_nonce_unknown_budget_or_foreign_company_refuses_without_process(self):
        with patch("zeoerp.persistence.subprocess.run") as run:
            with self.assertRaises(PersistenceError):
                self.store.authorization_nonce_seen(company_id="fixture-a", issuer="issuer", nonce="nonce")
            store = PsqlStore(self.binding, self.tool, nonce_lookup_budget=lambda: 10)
            with self.assertRaises(PersistenceError):
                store.authorization_nonce_seen(company_id="fixture-b", issuer="issuer", nonce="nonce")
        run.assert_not_called()


    def test_missing_or_changed_migration_resource_refuses_before_process(self):
        with patch("zeoerp.persistence.subprocess.run") as run:
            with self.assertRaises(PersistenceError):
                self.store.initialize_company(timeout=10)
            with self.assertRaises(PersistenceError):
                self.store.initialize_company(migration_bytes=b"SELECT 'not the pinned schema';", timeout=10)
        run.assert_not_called()

    def test_connection_guard_precedes_values_and_errors_expose_only_sqlstate(self):
        result = subprocess.CompletedProcess([], 3, b"", b"psql:stdin:1: ERROR:  Z1001\n")
        with patch("zeoerp.persistence.subprocess.run", return_value=result) as run:
            with self.assertRaises(PersistenceError) as caught:
                self.store.check_company_schema(timeout=10)
        self.assertEqual(caught.exception.sqlstate, "Z1001")
        self.assertEqual(caught.exception.exit_code, 3)
        self.assertIn("--set=VERBOSITY=sqlstate", run.call_args.args[0])
        script = run.call_args.kwargs["input"]
        self.assertLess(script.index(b"server_encoding"), script.index(b"COPY zeoerp_input"))
        self.assertIn(b"SET LOCAL search_path = pg_catalog, public", script)


    def test_connection_loss_is_unknown_even_with_success_looking_stdout(self):
        from zeoerp.persistence import TransactionOutcomeUnknown
        for code in (1, 2, -15):
            result = subprocess.CompletedProcess([], code, b"COMMIT\n", b"connection lost")
            with self.subTest(code=code), patch("zeoerp.persistence.subprocess.run", return_value=result):
                with self.assertRaises(TransactionOutcomeUnknown):
                    self.store.check_company_schema(timeout=10)


if __name__ == "__main__":
    unittest.main()
