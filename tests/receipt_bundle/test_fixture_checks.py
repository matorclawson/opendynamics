"""Optimized-Python regression cases with a false-state store, never PostgreSQL."""
from pathlib import Path
import subprocess
import sys
import textwrap
import unittest

from fixture_checks import require_fixture


class FixtureCheckScenarios(unittest.TestCase):
    def test_details_are_lazy_and_failed_check_always_raises(self):
        def detail():
            raise RuntimeError("details evaluated")
        require_fixture(True, detail)
        with self.assertRaisesRegex(RuntimeError, "details evaluated"):
            require_fixture(False, detail)
        with self.assertRaisesRegex(AssertionError, "fixture expectation failed"):
            require_fixture(False)

    def test_actual_schema_harness_rejects_wrong_state_and_wrong_sqlstate_when_optimized(self):
        root = Path(__file__).resolve().parents[2]
        fixtures = Path(__file__).resolve().parent
        for optimization in ([], ["-O"], ["-OO"]):
            for kind, expected in (("wrong_state", "actual PG state differs"),
                                   ("wrong_sqlstate", "not the intended PostgreSQL constraint refusal")):
                script = textwrap.dedent('''
                    import sys
                    from types import SimpleNamespace
                    sys.path[:0] = [SOURCE, FIXTURES]
                    from pg_schema_cases import run_new_disposable_schema_cases, _TABLES
                    from zeoerp.persistence import PsqlStatementError
                    class FalseStateStore:
                        _target = SimpleNamespace(company_id="synthetic-company")
                        def initialize_company(self, **kwargs):
                            pass
                        def _execute(self, script, **kwargs):
                            if KIND == "wrong_state":
                                return b"999"
                            if b"TRUNCATE TABLE" in script:
                                raise PsqlStatementError(3, "a" * 64, "23505")
                            # The snapshot query contains nested SELECT counts;
                            # recognize its outer projection before table counts.
                            if b"SELECT concat" in script:
                                return b"1:1:1"
                            if b"SELECT count" in script:
                                return str(len(_TABLES)).encode()
                            return b""
                    try:
                        run_new_disposable_schema_cases(FalseStateStore(), b"synthetic", lambda: 1)
                    except AssertionError as error:
                        if __EXPECTED__ not in str(error):
                            raise
                        print("REFUSED_EXPECTED_FALSE_STATE")
                    else:
                        raise SystemExit("false-state harness did not refuse")
                ''').replace("SOURCE", repr(str(root / "src"))).replace(
                    "FIXTURES", repr(str(fixtures))).replace("KIND", repr(kind)).replace(
                    "__EXPECTED__", repr(expected))
                with self.subTest(optimization=optimization, kind=kind):
                    result = subprocess.run([sys.executable, "-I", "-B", *optimization, "-c", script],
                                            capture_output=True, text=True, timeout=10)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(result.stdout.strip(), "REFUSED_EXPECTED_FALSE_STATE")


if __name__ == "__main__":
    unittest.main()
