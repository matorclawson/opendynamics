"""Behavioral checks for the preserved predecessor SQL, not the M0 schema."""
import hashlib
import json
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch
from tools.audit_credit_history_reference import audit
from tools.fingerprint_schema_reference import fingerprint

SCHEMA = Path(__file__).resolve().parents[1] / "docs" / "schema-reference"


class SchemaReferenceTest(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.db.execute("PRAGMA foreign_keys=ON")
        for name in ("0001_books.sql", "0002_expenses.sql"):
            self.db.executescript((SCHEMA / name).read_text())
        self.db.executemany("INSERT INTO company VALUES (?, ?, ?, ?)", [
            ("c", "Company", "SGD", 2), ("other", "Other", "SGD", 2),
        ])
        self.db.executemany("INSERT INTO account VALUES (?, ?, ?, ?, ?, ?)", [
            ("c", "cash", "100", "Cash", "asset", None),
            ("c", "income", "200", "Income", "income", None),
            ("c", "auditexpense", "299", "Audit expense", "expense", None),
            ("other", "foreign", "100", "Cash", "asset", None),
        ])
        self.db.commit()

    def tearDown(self):
        self.db.close()

    def post(self, entry="j", sequence=1, debit=100, credit=100,
             debit_base=None, credit_base=None, account="cash", reverses=None,
             date="2026-12-22", flip=False, counter="income"):
        debit_base = debit if debit_base is None else debit_base
        credit_base = credit if credit_base is None else credit_base
        lines = [
            ("c", entry, 1, account, "SGD", 2, "credit" if flip else "debit", debit, debit_base),
            ("c", entry, 2, counter, "SGD", 2, "debit" if flip else "credit", credit, credit_base),
        ]
        self.db.executemany("INSERT INTO journal_line VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", lines)
        self.db.execute("INSERT INTO journal_entry VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                        ("c", entry, entry, "a" * 64, date, "Entry", "2026-12-22T00:00:00Z",
                         sequence, reverses, "SGD", 2, "SGD", 2, None))

    def test_balanced_large_integer_and_immutable_history(self):
        with self.db:
            self.post(debit=2**53 + 1, credit=2**53 + 1)
        for sql in ("UPDATE journal_line SET amount=1", "DELETE FROM journal_entry",
                    "INSERT OR REPLACE INTO journal_line SELECT * FROM journal_line"):
            with self.subTest(sql=sql), self.assertRaises(sqlite3.IntegrityError):
                self.db.execute(sql)
        self.assertEqual(self.db.execute("PRAGMA foreign_key_check").fetchall(), [])
        self.assertEqual(self.db.execute("PRAGMA integrity_check").fetchone()[0], "ok")

    def test_journal_replacement_rejects_all_identity_conflicts(self):
        self.db.execute('PRAGMA recursive_triggers=OFF')
        with self.db:
            self.post(entry='original')
            self.post(entry='reversal', sequence=2, reverses='original', flip=True)
        before = self.db.execute('SELECT * FROM journal_entry ORDER BY sequence').fetchall()
        # The candidate identity may collide through any individual unique key.
        for label, entry, request, sequence, reverses in (
            ('id', 'original', 'fresh', 3, None),
            ('request_key', 'fresh', 'original', 3, None),
            ('sequence', 'fresh', 'fresh', 1, None),
            ('reverses_id', 'fresh', 'fresh', 3, 'original'),
        ):
            with self.subTest(key=label), self.assertRaisesRegex(sqlite3.IntegrityError, 'identity or reversal'):
                self.db.execute('INSERT OR REPLACE INTO journal_entry VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                                ('c', entry, request, 'b' * 64, '2026-12-23', 'Replacement',
                                 '2026-12-23T00:00:00Z', sequence, reverses, 'SGD', 2, 'SGD', 2, None))
        with self.assertRaisesRegex(sqlite3.IntegrityError, 'immutable'):
            self.db.execute("UPDATE OR REPLACE journal_entry SET request_key='original' WHERE id='reversal'")
        self.assertEqual(self.db.execute('SELECT * FROM journal_entry ORDER BY sequence').fetchall(), before)
        self.assertEqual(self.db.execute('PRAGMA foreign_key_check').fetchall(), [])
        self.assertEqual(self.db.execute('PRAGMA integrity_check').fetchone()[0], 'ok')

    def test_schema_fingerprint_ignores_data_and_detects_schema_changes(self):
        before = fingerprint(self.db)
        with self.db:
            self.db.execute("INSERT INTO company VALUES ('more', 'More', 'SGD', 2)")
        self.assertEqual(fingerprint(self.db), before)
        self.db.execute("CREATE TABLE example (id INTEGER PRIMARY KEY) STRICT")
        self.assertNotEqual(fingerprint(self.db), before)

    def test_credit_audit_rejects_split_invoice_as_unsupported(self):
        # A balanced three-line posting must not be mistaken for the supported
        # predecessor two-line model merely because lines 1 and 2 exist.
        with self.db:
            self.db.executemany("INSERT INTO journal_line VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", [
                ("c", "split", 1, "cash", "SGD", 2, "debit", 100, 100),
                ("c", "split", 2, "income", "SGD", 2, "credit", 60, 60),
                ("c", "split", 3, "income", "SGD", 2, "credit", 40, 40),
            ])
            self.db.execute("INSERT INTO journal_entry VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            ("c", "split", "split", "a" * 64, "2026-12-22", "Split", "2026-12-22T00:00:00Z",
                             1, None, "SGD", 2, "SGD", 2, None))
            self.db.execute("INSERT INTO expense_document VALUES (?, ?, ?, ?, ?, ?)",
                            ("c", "doc", "a" * 64, "application/pdf", b"original", "now"))
            self.db.execute("INSERT INTO expense_extraction VALUES ('c','doc',1,'{}','now')")
            self.db.execute("INSERT INTO expense_review VALUES ('c','doc',1,1,'{}','now')")
            self.db.execute("INSERT INTO expense_posting VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            ("c", "doc", "a" * 64, 1, "split", "invoice", "vendor", "1", None))
        self.assertIn('missing_invoice_journal_or_lines', [item['code'] for item in audit(self.db)])

    def test_credit_audit_reports_backdated_mismatched_credit(self):
        # The predecessor SQL permits these links even though the service-level
        # family rules require matching vendors and chronological events.
        with self.db:
            self.post(entry="invoice", date="2026-12-22", account="auditexpense", counter="cash")
            self.post(entry="credit", sequence=2, debit=40, credit=40,
                      date="2026-12-21", account="cash", counter="auditexpense")
            for doc, digest in (("inv", "a" * 64), ("cr", "b" * 64)):
                self.db.execute("INSERT INTO expense_document VALUES (?, ?, ?, ?, ?, ?)",
                                ("c", doc, digest, "application/pdf", b"original", "now"))
                self.db.execute("INSERT INTO expense_extraction VALUES (?, ?, 1, '{}', 'now')", ("c", doc))
                self.db.execute("INSERT INTO expense_review VALUES (?, ?, 1, 1, '{}', 'now')", ("c", doc))
            self.db.execute("INSERT INTO expense_posting VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            ("c", "inv", "a" * 64, 1, "invoice", "invoice", "vendor", "1", None))
            self.db.execute("INSERT INTO expense_posting VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            ("c", "cr", "b" * 64, 1, "credit", "credit", "other-vendor", "2", "inv"))
        findings = audit(self.db)
        self.assertIn({'company_id': 'c', 'document_id': 'cr', 'code': 'credit_identity_mismatch'}, findings)
        self.assertIn({'company_id': 'c', 'document_id': 'cr', 'code': 'family_event_backdated'}, findings)
        self.assertEqual(self.db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_credit_audit_flags_corrupted_reversal_content(self):
        with self.db:
            self.post(entry="invoice", account="auditexpense", counter="cash")
            self.post(entry="reverse", sequence=2, reverses="invoice", flip=True, account="auditexpense", counter="cash")
            self.db.execute("INSERT INTO expense_document VALUES (?, ?, ?, ?, ?, ?)",
                            ("c", "doc", "a" * 64, "application/pdf", b"original", "now"))
            self.db.execute("INSERT INTO expense_extraction VALUES ('c','doc',1,'{}','now')")
            self.db.execute("INSERT INTO expense_review VALUES ('c','doc',1,1,'{}','now')")
            self.db.execute("INSERT INTO expense_posting VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            ("c", "doc", "a" * 64, 1, "invoice", "invoice", "vendor", "1", None))
        self.assertEqual(audit(self.db), [])
        # Simulate a corrupted historical database, not a normal write path.
        self.db.execute("DROP TRIGGER journal_line_update")
        self.db.execute("UPDATE journal_line SET amount=99 WHERE entry_id='reverse' AND number=1")
        self.assertIn({'company_id': 'c', 'document_id': 'doc', 'code': 'invalid_reversal_content'},
                      audit(self.db))

    def test_credit_audit_flags_unbalanced_posting_root(self):
        with self.db:
            self.post(entry="invoice", account="auditexpense", counter="cash")
            self.db.execute("INSERT INTO expense_document VALUES (?, ?, ?, ?, ?, ?)",
                            ("c", "doc", "a" * 64, "application/pdf", b"original", "now"))
            self.db.execute("INSERT INTO expense_extraction VALUES ('c','doc',1,'{}','now')")
            self.db.execute("INSERT INTO expense_review VALUES ('c','doc',1,1,'{}','now')")
            self.db.execute("INSERT INTO expense_posting VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            ("c", "doc", "a" * 64, 1, "invoice", "invoice", "vendor", "1", None))
        self.assertEqual(audit(self.db), [])
        # Model corruption outside the ordinary immutable write path.
        self.db.execute("DROP TRIGGER journal_line_update")
        self.db.execute("UPDATE journal_line SET amount=99 WHERE entry_id='invoice' AND number=2")
        self.assertIn({'company_id': 'c', 'document_id': 'doc', 'code': 'invalid_posting_lines'},
                      audit(self.db))

    def test_credit_audit_flags_balanced_but_inconsistent_base_amount(self):
        with self.db:
            self.post(entry="invoice", account="auditexpense", counter="cash")
            self.db.execute("INSERT INTO expense_document VALUES (?, ?, ?, ?, ?, ?)",
                            ("c", "doc", "a" * 64, "application/pdf", b"original", "now"))
            self.db.execute("INSERT INTO expense_extraction VALUES ('c','doc',1,'{}','now')")
            self.db.execute("INSERT INTO expense_review VALUES ('c','doc',1,1,'{}','now')")
            self.db.execute("INSERT INTO expense_posting VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            ("c", "doc", "a" * 64, 1, "invoice", "invoice", "vendor", "1", None))
        self.assertEqual(audit(self.db), [])
        # Both sides remain balanced, but their base amount differs from SGD.
        self.db.execute("DROP TRIGGER journal_line_update")
        self.db.execute("UPDATE journal_line SET base_amount=99 WHERE entry_id='invoice'")
        self.assertIn({'company_id': 'c', 'document_id': 'doc', 'code': 'invalid_posting_lines'},
                      audit(self.db))

    def test_credit_audit_flags_reversed_root_line_order(self):
        with self.db:
            # Balanced, but the candidate predecessor posting protocol puts the
            # debit on line 1 and credit on line 2 for both invoices and credits.
            self.post(entry="invoice", flip=True, account="auditexpense", counter="cash")
            self.db.execute("INSERT INTO expense_document VALUES (?, ?, ?, ?, ?, ?)",
                            ("c", "doc", "a" * 64, "application/pdf", b"original", "now"))
            self.db.execute("INSERT INTO expense_extraction VALUES ('c','doc',1,'{}','now')")
            self.db.execute("INSERT INTO expense_review VALUES ('c','doc',1,1,'{}','now')")
            self.db.execute("INSERT INTO expense_posting VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            ("c", "doc", "a" * 64, 1, "invoice", "invoice", "vendor", "1", None))
        self.assertIn({'company_id': 'c', 'document_id': 'doc', 'code': 'invalid_posting_lines'},
                      audit(self.db))

    def test_credit_audit_rejects_wrong_company_base_unit(self):
        with self.db:
            self.post(entry="invoice", account="auditexpense", counter="cash")
            self.db.execute("INSERT INTO expense_document VALUES (?, ?, ?, ?, ?, ?)",
                            ("c", "doc", "a" * 64, "application/pdf", b"original", "now"))
            self.db.execute("INSERT INTO expense_extraction VALUES ('c','doc',1,'{}','now')")
            self.db.execute("INSERT INTO expense_review VALUES ('c','doc',1,1,'{}','now')")
            self.db.execute("INSERT INTO expense_posting VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            ("c", "doc", "a" * 64, 1, "invoice", "invoice", "vendor", "1", None))
        self.assertEqual(audit(self.db), [])
        # The altered header is internally consistent but contradicts the company.
        self.db.execute("DROP TRIGGER journal_entry_update")
        self.db.execute("UPDATE journal_entry SET base_currency='USD', valuation_note='rate' WHERE id='invoice'")
        self.assertIn({'company_id': 'c', 'document_id': 'doc', 'code': 'invalid_posting_lines'},
                      audit(self.db))

    def test_credit_audit_cli_reads_existing_database_without_creating_missing_one(self):
        script = SCHEMA.parents[1] / "tools" / "audit_credit_history_reference.py"
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "books.sqlite"
            with closing(sqlite3.connect(path)) as target:
                self.db.backup(target)
            result = subprocess.run([sys.executable, "-B", str(script), str(path)],
                                    capture_output=True, text=True, check=False)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(json.loads(result.stdout), {
                "report_version": 1, "sqlite_version": sqlite3.sqlite_version, "schema_fingerprint": None,
                "checks": {"foreign_keys": True, "schema_fingerprint": False, "evidence_digests": False,
                           "review_bindings": False},
                "scope": {"companies": 2, "posted_documents": 0, "stored_documents": 0,
                          "dismissed_documents": 0, "pending_documents": 0,
                          "posted_and_dismissed_documents": 0, "evidence_digests_checked": None,
                          "review_bindings_checked": None, "review_json_checked": None},
                "findings": [],
            })
            missing = Path(directory) / "missing.sqlite"
            result = subprocess.run([sys.executable, "-B", str(script), str(missing)],
                                    capture_output=True, text=True, check=False)
            self.assertEqual(result.returncode, 2)
            self.assertEqual(result.stdout, '')
            self.assertIn('credit history audit failed:', result.stderr)
            self.assertFalse(missing.exists())
            invalid = Path(directory) / "invalid.sqlite"
            invalid.write_bytes(b"not a SQLite database")
            result = subprocess.run([sys.executable, "-B", str(script), str(invalid)],
                                    capture_output=True, text=True, check=False)
            self.assertEqual(result.returncode, 2)
            self.assertEqual(result.stdout, '')
            self.assertIn('credit history audit failed:', result.stderr)

    def test_credit_audit_findings_are_stable_across_query_order(self):
        # The predecessor accepts credits pointing to another credit: the FK
        # establishes existence, but not the kind of the original document.
        with self.db:
            for index, doc in enumerate(("inv", "credit", "bad-z", "bad-a"), 1):
                digest = str(index) * 64
                self.post(entry=doc, sequence=index, account="auditexpense" if index == 1 else "cash",
                          counter="cash" if index == 1 else "auditexpense")
                self.db.execute("INSERT INTO expense_document VALUES (?, ?, ?, ?, ?, ?)",
                                ("c", doc, digest, "application/pdf", b"original", "now"))
                self.db.execute("INSERT INTO expense_extraction VALUES (?, ?, 1, '{}', 'now')", ("c", doc))
                self.db.execute("INSERT INTO expense_review VALUES (?, ?, 1, 1, '{}', 'now')", ("c", doc))
                kind = "invoice" if index == 1 else "credit"
                original = None if index == 1 else ("inv" if index == 2 else "credit")
                self.db.execute("INSERT INTO expense_posting VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                                ("c", doc, digest, 1, doc, kind, "vendor", doc, original))
        normal = audit(self.db)
        self.db.execute("PRAGMA reverse_unordered_selects=ON")
        reversed_order = audit(self.db)
        self.assertEqual(normal, reversed_order)
        self.assertEqual([f['document_id'] for f in normal if f['code'] == 'invalid_original_invoice'],
                         ['bad-a', 'bad-z'])

    def test_credit_audit_flags_wrong_account_roles(self):
        with self.db:
            # Balanced journal, but neither account is an expense account.
            self.post(entry="invoice")
            self.db.execute("INSERT INTO expense_document VALUES (?, ?, ?, ?, ?, ?)",
                            ("c", "doc", "a" * 64, "application/pdf", b"original", "now"))
            self.db.execute("INSERT INTO expense_extraction VALUES ('c','doc',1,'{}','now')")
            self.db.execute("INSERT INTO expense_review VALUES ('c','doc',1,1,'{}','now')")
            self.db.execute("INSERT INTO expense_posting VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            ("c", "doc", "a" * 64, 1, "invoice", "invoice", "vendor", "1", None))
        self.assertIn({'company_id': 'c', 'document_id': 'doc', 'code': 'invalid_posting_accounts'},
                      audit(self.db))

    def test_credit_audit_fails_closed_on_foreign_key_violations(self):
        self.db.execute("PRAGMA foreign_keys=OFF")
        with self.db:
            self.db.execute("INSERT INTO account VALUES ('missing','orphan','999','Orphan','asset',NULL)")
        with self.assertRaisesRegex(sqlite3.IntegrityError, 'foreign key violations'):
            audit(self.db)
        # A failed audit must not leave a savepoint or change the caller's factory.
        self.assertIsNone(self.db.row_factory)
        self.assertFalse(self.db.in_transaction)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'invalid-history.sqlite'
            with closing(sqlite3.connect(path)) as target:
                self.db.backup(target)
            script = SCHEMA.parents[1] / 'tools' / 'audit_credit_history_reference.py'
            result = subprocess.run([sys.executable, '-B', str(script), str(path)],
                                    capture_output=True, text=True, check=False)
            self.assertEqual(result.returncode, 2)
            self.assertEqual(result.stdout, '')
            self.assertIn('foreign key violations', result.stderr)

    def test_credit_audit_flags_invalid_historical_event_date(self):
        with self.db:
            self.post(entry="invoice", account="auditexpense", counter="cash")
            self.db.execute("INSERT INTO expense_document VALUES (?, ?, ?, ?, ?, ?)",
                            ("c", "doc", "a" * 64, "application/pdf", b"original", "now"))
            self.db.execute("INSERT INTO expense_extraction VALUES ('c','doc',1,'{}','now')")
            self.db.execute("INSERT INTO expense_review VALUES ('c','doc',1,1,'{}','now')")
            self.db.execute("INSERT INTO expense_posting VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            ("c", "doc", "a" * 64, 1, "invoice", "invoice", "vendor", "1", None))
        self.assertEqual(audit(self.db), [])
        # Simulate a history written with checks and immutability disabled.
        self.db.execute("DROP TRIGGER journal_entry_update")
        self.db.execute("PRAGMA ignore_check_constraints=ON")
        self.db.execute("UPDATE journal_entry SET accounting_date='2026-02-30' WHERE id='invoice'")
        self.assertIn({'company_id': 'c', 'document_id': 'doc', 'code': 'invalid_event_date'},
                      audit(self.db))

    def test_credit_audit_can_gate_on_schema_fingerprint(self):
        expected = fingerprint(self.db)
        self.db.row_factory = sqlite3.Row
        self.assertEqual(fingerprint(self.db), expected)
        self.assertEqual(audit(self.db, expected), [])
        self.assertIs(self.db.row_factory, sqlite3.Row)
        self.db.row_factory = None
        with self.assertRaisesRegex(sqlite3.DatabaseError, 'schema fingerprint mismatch'):
            audit(self.db, '0' * 64)
        self.assertFalse(self.db.in_transaction)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'books.sqlite'
            with closing(sqlite3.connect(path)) as target:
                self.db.backup(target)
            script = SCHEMA.parents[1] / 'tools' / 'audit_credit_history_reference.py'
            for digest, expected_code in ((expected, 0), ('0' * 64, 2), ('invalid', 2)):
                result = subprocess.run([sys.executable, '-B', str(script), str(path),
                                         '--expected-schema-sha256', digest],
                                        capture_output=True, text=True, check=False)
                self.assertEqual(result.returncode, expected_code, result.stderr)
                if expected_code:
                    self.assertEqual(result.stdout, '')
                else:
                    report = json.loads(result.stdout)
                    self.assertTrue(report['checks']['schema_fingerprint'])
                    self.assertEqual(report['schema_fingerprint'],
                                     {'algorithm': 'sqlite-schema-json-v1-sha256', 'sha256': expected})

    def test_schema_gated_credit_audit_uses_one_wal_snapshot(self):
        with tempfile.TemporaryDirectory() as directory:
            path = str(Path(directory) / 'schema-snapshot.sqlite')
            reader = sqlite3.connect(path)
            writer = sqlite3.connect(path)
            try:
                self.db.backup(reader)
                self.assertEqual(reader.execute('PRAGMA journal_mode=WAL').fetchone()[0], 'wal')
                expected = fingerprint(reader)
                wrote = []

                def alter_schema_after_fingerprint(sql):
                    if not wrote and sql.startswith('SELECT id,base_currency,base_scale FROM company'):
                        wrote.append(True)
                        writer.execute('CREATE TABLE concurrent_schema_change (id INTEGER)')
                        writer.commit()

                reader.set_trace_callback(alter_schema_after_fingerprint)
                self.assertEqual(audit(reader, expected), [])
                reader.set_trace_callback(None)
                self.assertTrue(wrote)
                with self.assertRaisesRegex(sqlite3.DatabaseError, 'schema fingerprint mismatch'):
                    audit(reader, expected)
            finally:
                reader.close()
                writer.close()

    def test_credit_audit_terminates_on_cyclic_reversal_history(self):
        with self.db:
            self.post(entry='invoice', account='auditexpense', counter='cash')
            self.post(entry='reverse', sequence=2, reverses='invoice', flip=True,
                      account='auditexpense', counter='cash')
            self.db.execute("INSERT INTO expense_document VALUES (?, ?, ?, ?, ?, ?)",
                            ('c', 'doc', 'a' * 64, 'application/pdf', b'original', 'now'))
            self.db.execute("INSERT INTO expense_extraction VALUES ('c','doc',1,'{}','now')")
            self.db.execute("INSERT INTO expense_review VALUES ('c','doc',1,1,'{}','now')")
            self.db.execute("INSERT INTO expense_posting VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            ('c', 'doc', 'a' * 64, 1, 'invoice', 'invoice', 'vendor', '1', None))
        self.db.execute('DROP TRIGGER journal_entry_update')
        self.db.execute("UPDATE journal_entry SET reverses_id='reverse' WHERE id='invoice'")
        self.assertIn({'company_id': 'c', 'document_id': 'doc', 'code': 'posting_root_is_reversal'},
                      audit(self.db))

    def test_credit_audit_option_checks_stored_evidence_digest(self):
        content = b'synthetic-evidence'
        digest = hashlib.sha256(content).hexdigest()
        with self.db:
            self.post(entry='invoice', account='auditexpense', counter='cash')
            self.db.execute("INSERT INTO expense_document VALUES (?, ?, ?, ?, ?, ?)",
                            ('c', 'doc', digest, 'application/pdf', content, 'now'))
            self.db.execute("INSERT INTO expense_extraction VALUES ('c','doc',1,'{}','now')")
            self.db.execute("INSERT INTO expense_review VALUES ('c','doc',1,1,'{}','now')")
            self.db.execute("INSERT INTO expense_posting VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            ('c', 'doc', digest, 1, 'invoice', 'invoice', 'vendor', '1', None))
        self.assertEqual(audit(self.db, verify_evidence=True), [])
        with tempfile.TemporaryDirectory() as directory:
            path = str(Path(directory) / 'evidence-snapshot.sqlite')
            reader = sqlite3.connect(path)
            writer = sqlite3.connect(path)
            try:
                self.db.backup(reader)
                self.assertEqual(reader.execute('PRAGMA journal_mode=WAL').fetchone()[0], 'wal')
                writer.execute('DROP TRIGGER expense_document_update')
                writer.commit()
                changed = []

                def alter_evidence_after_snapshot(sql):
                    if not changed and sql.startswith('SELECT document.company_id,document.id,document.sha256'):
                        changed.append(True)
                        with writer:
                            writer.execute("UPDATE expense_document SET content=? WHERE id='doc'", (b'altered',))
                            added = b'concurrent-document'
                            writer.execute("INSERT INTO expense_document VALUES (?, ?, ?, ?, ?, ?)",
                                           ('c', 'concurrent', hashlib.sha256(added).hexdigest(),
                                            'application/pdf', added, 'now'))

                reader.set_trace_callback(alter_evidence_after_snapshot)
                findings, scope = audit(reader, verify_evidence=True, include_scope=True)
                reader.set_trace_callback(None)
                self.assertEqual(findings, [])
                self.assertEqual((scope['stored_documents'], scope['evidence_digests_checked']), (1, 1))
                self.assertTrue(changed)
                findings, scope = audit(reader, verify_evidence=True, include_scope=True)
                self.assertIn('evidence_digest_mismatch', [item['code'] for item in findings])
                self.assertEqual((scope['stored_documents'], scope['evidence_digests_checked']), (2, 2))
            finally:
                reader.close()
                writer.close()
        self.db.execute('DROP TRIGGER expense_document_update')
        self.db.execute("UPDATE expense_document SET content=? WHERE id='doc'", (b'altered',))
        pending = b'pending-original'
        self.db.execute("INSERT INTO expense_document VALUES (?, ?, ?, ?, ?, ?)",
                        ('c', 'pending', hashlib.sha256(pending).hexdigest(), 'application/pdf', pending, 'now'))
        self.db.execute("UPDATE expense_document SET content=? WHERE id='pending'", (b'altered-pending',))
        self.assertEqual(audit(self.db), [])
        findings = audit(self.db, verify_evidence=True)
        self.assertIn({'company_id': 'c', 'document_id': 'doc', 'code': 'evidence_digest_mismatch'}, findings)
        self.assertIn({'company_id': 'c', 'document_id': 'pending', 'code': 'evidence_digest_mismatch'}, findings)
        self.db.commit()
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'evidence.sqlite'
            with closing(sqlite3.connect(path)) as target:
                self.db.backup(target)
            script = SCHEMA.parents[1] / 'tools' / 'audit_credit_history_reference.py'
            result = subprocess.run([sys.executable, '-B', str(script), str(path), '--verify-evidence'],
                                    capture_output=True, text=True, check=False)
            self.assertEqual(result.returncode, 1, result.stderr)
            report = json.loads(result.stdout)
            self.assertTrue(report['checks']['evidence_digests'])
            self.assertEqual(report['scope'], {'companies': 2, 'posted_documents': 1,
                                               'stored_documents': 2, 'dismissed_documents': 0,
                                               'pending_documents': 1, 'posted_and_dismissed_documents': 0,
                                               'evidence_digests_checked': 2, 'review_bindings_checked': None, 'review_json_checked': None})
            self.assertIn('evidence_digest_mismatch', [item['code'] for item in report['findings']])
            self.assertNotIn('altered', result.stdout)

    def test_credit_audit_fails_on_invalid_company_base_unit(self):
        self.db.execute('PRAGMA ignore_check_constraints=ON')
        self.db.execute("UPDATE company SET base_currency='BAD!' WHERE id='c'")
        self.db.commit()
        self.db.execute('PRAGMA ignore_check_constraints=OFF')
        with self.assertRaisesRegex(sqlite3.IntegrityError, 'invalid company base unit'):
            audit(self.db)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'invalid.sqlite'
            with closing(sqlite3.connect(path)) as target:
                self.db.backup(target)
            script = SCHEMA.parents[1] / 'tools' / 'audit_credit_history_reference.py'
            result = subprocess.run([sys.executable, '-B', str(script), str(path)],
                                    capture_output=True, text=True, check=False)
            self.assertEqual(result.returncode, 2)
            self.assertEqual(result.stdout, '')
            self.assertIn('invalid company base unit', result.stderr)

    @unittest.skipUnless(sqlite3.sqlite_version == '3.53.4', 'characterizes SQLite 3.53.4 behavior')
    def test_readonly_integrity_check_can_miss_check_constraint(self):
        self.db.execute('PRAGMA ignore_check_constraints=ON')
        self.db.execute("UPDATE company SET base_currency='BAD!' WHERE id='c'")
        self.db.commit()
        self.db.execute('PRAGMA ignore_check_constraints=OFF')
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'invalid.sqlite'
            with closing(sqlite3.connect(path)) as target:
                self.db.backup(target)
            with closing(sqlite3.connect(path)) as writable:
                self.assertIn('CHECK constraint failed', writable.execute('PRAGMA integrity_check').fetchone()[0])
            with closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)) as readonly:
                self.assertEqual(readonly.execute('PRAGMA integrity_check').fetchone()[0], 'ok')
                with self.assertRaisesRegex(sqlite3.IntegrityError, 'invalid company base unit'):
                    audit(readonly)

    def test_credit_audit_flags_invalid_reversal_side(self):
        with self.db:
            self.post(entry='invoice', account='auditexpense', counter='cash')
            self.post(entry='reverse', sequence=2, reverses='invoice', flip=True,
                      account='auditexpense', counter='cash')
            self.db.execute("INSERT INTO expense_document VALUES (?, ?, ?, ?, ?, ?)",
                            ('c', 'doc', 'a' * 64, 'application/pdf', b'original', 'now'))
            self.db.execute("INSERT INTO expense_extraction VALUES ('c','doc',1,'{}','now')")
            self.db.execute("INSERT INTO expense_review VALUES ('c','doc',1,1,'{}','now')")
            self.db.execute("INSERT INTO expense_posting VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            ('c', 'doc', 'a' * 64, 1, 'invoice', 'invoice', 'vendor', '1', None))
        self.assertEqual(audit(self.db), [])
        self.db.execute('DROP TRIGGER journal_line_update')
        self.db.execute('PRAGMA ignore_check_constraints=ON')
        self.db.execute("UPDATE journal_line SET side='invalid' WHERE entry_id='reverse' AND number=1")
        self.db.execute('PRAGMA ignore_check_constraints=OFF')
        self.assertIn({'company_id': 'c', 'document_id': 'doc', 'code': 'invalid_reversal_content'},
                      audit(self.db))

    def test_credit_audit_flags_invalid_transaction_unit(self):
        with self.db:
            self.post(entry='invoice', account='auditexpense', counter='cash')
            self.db.execute("INSERT INTO expense_document VALUES (?, ?, ?, ?, ?, ?)",
                            ('c', 'doc', 'a' * 64, 'application/pdf', b'original', 'now'))
            self.db.execute("INSERT INTO expense_extraction VALUES ('c','doc',1,'{}','now')")
            self.db.execute("INSERT INTO expense_review VALUES ('c','doc',1,1,'{}','now')")
            self.db.execute("INSERT INTO expense_posting VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            ('c', 'doc', 'a' * 64, 1, 'invoice', 'invoice', 'vendor', '1', None))
        self.db.execute('DROP TRIGGER journal_entry_update')
        self.db.execute('DROP TRIGGER journal_line_update')
        self.db.execute('PRAGMA ignore_check_constraints=ON')
        self.db.execute("UPDATE journal_entry SET currency='$$$', valuation_note='rate' WHERE id='invoice'")
        self.db.execute("UPDATE journal_line SET currency='$$$' WHERE entry_id='invoice'")
        self.db.execute('PRAGMA ignore_check_constraints=OFF')
        self.assertIn({'company_id': 'c', 'document_id': 'doc', 'code': 'invalid_posting_lines'},
                      audit(self.db))

    def test_credit_audit_reports_posted_and_dismissed_document(self):
        with self.db:
            self.post(entry='invoice', account='auditexpense', counter='cash')
            self.db.execute("INSERT INTO expense_document VALUES (?, ?, ?, ?, ?, ?)",
                            ('c', 'doc', 'a' * 64, 'application/pdf', b'original', 'now'))
            self.db.execute("INSERT INTO expense_extraction VALUES ('c','doc',1,'{}','now')")
            self.db.execute("INSERT INTO expense_review VALUES ('c','doc',1,1,'{}','now')")
            self.db.execute("INSERT INTO expense_posting VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            ('c', 'doc', 'a' * 64, 1, 'invoice', 'invoice', 'vendor', '1', None))
            self.db.execute("INSERT INTO expense_document VALUES (?, ?, ?, ?, ?, ?)",
                            ('other', 'doc', 'b' * 64, 'application/pdf', b'other', 'now'))
            self.db.execute("INSERT INTO expense_dismissal VALUES ('other','doc','reason','now')")
        findings, scope = audit(self.db, include_scope=True)
        self.assertEqual(findings, [])
        self.assertEqual((scope['posted_documents'], scope['dismissed_documents'],
                          scope['posted_and_dismissed_documents'], scope['pending_documents']), (1, 1, 0, 0))
        self.db.execute('DROP TRIGGER expense_dismissal_validate')
        self.db.execute("INSERT INTO expense_dismissal VALUES ('c','doc','reason','now')")
        findings, scope = audit(self.db, include_scope=True)
        self.assertIn({'company_id': 'c', 'document_id': 'doc', 'code': 'posted_and_dismissed'}, findings)
        self.assertEqual((scope['posted_documents'], scope['dismissed_documents'],
                          scope['posted_and_dismissed_documents'], scope['pending_documents']), (1, 2, 1, 0))

    def test_candidate_review_guard_rejects_duplicate_keys_at_any_depth(self):
        self.db.execute('PRAGMA recursive_triggers=OFF')
        self.db.executescript((SCHEMA / '0003_candidate_expense_no_replace.sql').read_text())
        self.db.executescript((SCHEMA / '0012_candidate_review_unique_keys.sql').read_text())
        with self.db:
            self.db.execute("INSERT INTO expense_document VALUES (?, ?, ?, ?, ?, ?)",
                            ('c', 'doc', 'a' * 64, 'application/pdf', b'original', 'now'))
            self.db.execute("INSERT INTO expense_extraction VALUES ('c','doc',1,'{}','now')")
        for payload in ('{"total":100,"total":1}',
                        '{"outer":{"x":1,"x":2}}',
                        r'{"total":100,"tot\u0061l":1}',
                        '{"items":[{"x":1,"x":2}]}'):
            with self.subTest(payload=payload), self.assertRaisesRegex(sqlite3.IntegrityError, 'duplicate object keys'):
                self.db.execute("INSERT INTO expense_review VALUES ('c','doc',1,1,?,'now')", (payload,))
        # Repeated keys in different objects or array elements are independent.
        with self.db:
            self.db.execute("INSERT INTO expense_review VALUES ('c','doc',1,1,?,'now')",
                            ('{"a":{"x":1},"b":{"x":2},"items":[{"x":3},{"x":4}]}',))
        original = self.db.execute("SELECT payload FROM expense_review WHERE document_id='doc'").fetchone()[0]
        for payload in ('{"replacement":true}', '{"x":1,"x":2}'):
            with self.subTest(replacement=payload), self.assertRaises(sqlite3.IntegrityError):
                self.db.execute("INSERT OR REPLACE INTO expense_review VALUES ('c','doc',1,1,?,'later')", (payload,))
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("UPDATE expense_review SET payload=? WHERE document_id='doc'", ('{"x":1,"x":2}',))
        self.assertEqual(self.db.execute("SELECT payload FROM expense_review WHERE document_id='doc'").fetchone()[0], original)
        self.assertEqual(self.db.execute("SELECT count(*) FROM expense_review").fetchone()[0], 1)
        self.assertEqual(self.db.execute('PRAGMA foreign_key_check').fetchall(), [])

    def test_review_preflight_checks_unposted_review_versions(self):
        with self.db:
            self.db.execute("INSERT INTO expense_document VALUES (?, ?, ?, ?, ?, ?)",
                            ('c', 'pending', 'a' * 64, 'application/pdf', b'original', 'now'))
            self.db.execute("INSERT INTO expense_extraction VALUES ('c','pending',1,'{}','now')")
            self.db.execute("INSERT INTO expense_review VALUES ('c','pending',1,1,?,'now')",
                            ('{"x":1,"x":2}',))
            self.db.execute("INSERT INTO expense_review VALUES ('c','pending',2,1,?,'later')", ('{}',))
        findings, scope = audit(self.db, include_scope=True, verify_review_binding=True)
        self.assertIn({'company_id': 'c', 'document_id': 'pending', 'code': 'review_duplicate_key',
                       'review_version': 1}, findings)
        self.assertEqual(scope['review_json_checked'], 2)
        self.assertEqual(scope['review_bindings_checked'], 0)
        self.assertEqual(scope['pending_documents'], 1)
        # A valid integer exceeding Python's conversion limit is not a duplicate key.
        self.db.execute("INSERT INTO expense_review VALUES ('c','pending',3,1,?,'later')",
                        ('{"large":' + '9' * 5000 + '}',))
        findings, scope = audit(self.db, include_scope=True, verify_review_binding=True)
        self.assertNotIn({'company_id': 'c', 'document_id': 'pending', 'code': 'review_duplicate_key',
                          'review_version': 3}, findings)
        self.assertEqual(scope['review_json_checked'], 3)
        for label, payload in (('nonfinite', '{"x":NaN}'),
                               ('duplicate_then_invalid', '{"nested":{"x":1,"x":2},"later": }'),
                               ('sqlite_nesting_limit', '[' * 2001 + '0' + ']' * 2001)):
            with self.subTest(invalid_payload=label):
                self.db.execute('SAVEPOINT invalid_review')
                self.db.execute('PRAGMA ignore_check_constraints=ON')
                self.db.execute("INSERT INTO expense_review VALUES ('c','pending',4,1,?,'later')", (payload,))
                self.db.execute('PRAGMA ignore_check_constraints=OFF')
                with self.assertRaisesRegex(sqlite3.DatabaseError, 'invalid review JSON'):
                    audit(self.db, verify_review_binding=True)
                self.db.execute('ROLLBACK TO invalid_review')
                self.db.execute('RELEASE invalid_review')

    def test_review_preflight_fails_closed_on_parser_nesting_limit(self):
        self.db.execute("INSERT INTO expense_document VALUES (?, ?, ?, ?, ?, ?)",
                        ('c', 'nested', 'a' * 64, 'application/pdf', b'original', 'now'))
        self.db.execute("INSERT INTO expense_extraction VALUES ('c','nested',1,'{}','now')")
        self.db.execute("INSERT INTO expense_review VALUES ('c','nested',1,1,?,'now')",
                        ('[' * 200 + '0' + ']' * 200,))
        # Some Python versions parse deeply nested arrays iteratively; inject
        # the failure to cover the error path across parser implementations.
        with patch('tools.audit_credit_history_reference.json.loads', side_effect=RecursionError):
            with self.assertRaisesRegex(sqlite3.DatabaseError, 'review JSON exceeds parser nesting limit'):
                audit(self.db, verify_review_binding=True)
        self.assertTrue(self.db.in_transaction)

    def test_credit_audit_does_not_commit_callers_transaction(self):
        self.db.execute("BEGIN")
        self.db.execute("UPDATE company SET name='temporary' WHERE id='c'")
        self.assertEqual(audit(self.db), [])
        self.assertTrue(self.db.in_transaction)
        self.db.rollback()
        self.assertEqual(self.db.execute("SELECT name FROM company WHERE id='c'").fetchone()[0], "Company")

    def test_unbalanced_or_mismatched_base_rolls_back(self):
        for kwargs in ({"credit": 99}, {"credit_base": 99}):
            with self.subTest(kwargs=kwargs), self.assertRaises(sqlite3.IntegrityError):
                with self.db:
                    self.post(**kwargs)
            self.assertEqual(self.db.execute("SELECT count(*) FROM journal_line").fetchone()[0], 0)

    def test_deferred_header_and_company_scope_are_enforced(self):
        with self.assertRaises(sqlite3.IntegrityError):
            with self.db:
                self.db.execute("INSERT INTO journal_line VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                                ("c", "missing", 1, "cash", "SGD", 2, "debit", 1, 1))
        with self.assertRaises(sqlite3.IntegrityError):
            with self.db:
                self.post(account="foreign")

    def test_reversal_must_oppose_original_and_cannot_repeat(self):
        with self.db:
            self.post()
        for kwargs in ({"flip": False}, {"flip": True, "date": "2026-12-21"}):
            with self.subTest(kwargs=kwargs), self.assertRaises(sqlite3.IntegrityError):
                with self.db:
                    self.post(entry="r", sequence=2, reverses="j", **kwargs)
        with self.db:
            self.post(entry="r", sequence=2, reverses="j", flip=True)
        with self.assertRaises(sqlite3.IntegrityError):
            with self.db:
                self.post(entry="r2", sequence=3, reverses="j", flip=True)

    def test_account_archive_blocks_new_post_but_allows_reversal(self):
        with self.db:
            self.post()
            self.db.execute("UPDATE account SET archived_at=? WHERE company_id='c' AND id='cash'",
                            ("2026-12-22T00:00:00.000000+00:00",))
        with self.assertRaises(sqlite3.IntegrityError):
            with self.db:
                self.post(entry="new", sequence=2)
        with self.db:
            self.post(entry="r", sequence=2, reverses="j", flip=True)

    def test_reference_expense_replace_bypasses_immutability(self):
        # Characterize a predecessor defect, not desired OpenDynamics behavior.
        # SQLite normally suppresses REPLACE's implicit DELETE triggers unless
        # recursive_triggers is enabled on the connection.
        self.db.execute("PRAGMA recursive_triggers=OFF")
        with self.db:
            self.db.execute("INSERT INTO expense_document VALUES (?, ?, ?, ?, ?, ?)",
                            ("c", "doc", "a" * 64, "application/pdf", b"old", "now"))
            self.db.execute("INSERT OR REPLACE INTO expense_document VALUES (?, ?, ?, ?, ?, ?)",
                            ("c", "doc", "b" * 64, "application/pdf", b"new", "later"))
        self.assertEqual(self.db.execute(
            "SELECT sha256, content FROM expense_document WHERE company_id='c' AND id='doc'"
        ).fetchone(), ("b" * 64, b"new"))

    def test_candidate_rejects_expense_replacement_conflicts(self):
        self.db.execute("PRAGMA recursive_triggers=OFF")
        self.db.executescript((SCHEMA / "0003_candidate_expense_no_replace.sql").read_text())
        with self.db:
            self.post()
            for doc, digest in (("d1", "a" * 64), ("d2", "b" * 64)):
                self.db.execute("INSERT INTO expense_document VALUES (?, ?, ?, ?, ?, ?)",
                                ("c", doc, digest, "application/pdf", b"original", "now"))
            self.db.execute("INSERT INTO expense_source VALUES ('c','d1','s','source','now')")
            self.db.execute("INSERT INTO expense_extraction VALUES ('c','d1',1,'{}','now')")
            self.db.execute("INSERT INTO expense_review VALUES ('c','d1',1,1,'{}','now')")
            self.db.execute("INSERT INTO expense_posting VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            ("c", "d1", "a" * 64, 1, "j", "invoice", "vendor", "number", None))
            self.db.execute("INSERT INTO expense_dismissal VALUES ('c','d2','reason','now')")
        tables = ("expense_document", "expense_source", "expense_extraction",
                  "expense_review", "expense_posting", "expense_dismissal")
        for table in tables:
            before = self.db.execute(f"SELECT * FROM {table}").fetchall()
            with self.subTest(table=table, operation="insert"), self.assertRaises(sqlite3.IntegrityError):
                self.db.execute(f"INSERT OR REPLACE INTO {table} SELECT * FROM {table} LIMIT 1")
            with self.subTest(table=table, operation="update"), self.assertRaises(sqlite3.IntegrityError):
                self.db.execute(f"UPDATE OR REPLACE {table} SET company_id=company_id")
            self.assertEqual(self.db.execute(f"SELECT * FROM {table}").fetchall(), before)
        # Non-primary unique keys must not implicitly delete an existing row.
        conflicts = [
            ("INSERT OR REPLACE INTO expense_document VALUES (?, ?, ?, ?, ?, ?)",
             ("c", "new", "a" * 64, "application/pdf", b"new", "later")),
            ("INSERT OR REPLACE INTO expense_posting VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
             ("c", "new", "c" * 64, 1, "j", "invoice", "other", "other", None)),
            ("INSERT OR REPLACE INTO expense_posting VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
             ("c", "new", "c" * 64, 1, "other", "invoice", "vendor", "number", None)),
        ]
        for sql, params in conflicts:
            with self.subTest(params=params), self.assertRaises(sqlite3.IntegrityError):
                self.db.execute(sql, params)
        self.assertEqual(self.db.execute("SELECT sha256,content FROM expense_document WHERE id='d1'").fetchone(),
                         ("a" * 64, b"original"))
        self.assertEqual(self.db.execute("PRAGMA foreign_key_check").fetchall(), [])
        self.assertEqual(self.db.execute("PRAGMA integrity_check").fetchone()[0], "ok")

    def test_reference_accepts_credit_exceeding_invoice_via_direct_sql(self):
        # Characterize the missing database-level family balance check.
        with self.db:
            self.post(entry="invoice", debit=100, credit=100, account="auditexpense", counter="cash")
            self.post(entry="credit", sequence=2, debit=150, credit=150, account="cash", counter="auditexpense")
            for doc, digest in (("inv", "a" * 64), ("cr", "b" * 64)):
                self.db.execute("INSERT INTO expense_document VALUES (?, ?, ?, ?, ?, ?)",
                                ("c", doc, digest, "application/pdf", b"original", "now"))
                self.db.execute("INSERT INTO expense_extraction VALUES (?, ?, 1, '{}', 'now')", ("c", doc))
                self.db.execute("INSERT INTO expense_review VALUES (?, ?, 1, 1, '{}', 'now')", ("c", doc))
            self.db.execute("INSERT INTO expense_posting VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            ("c", "inv", "a" * 64, 1, "invoice", "invoice", "vendor", "1", None))
            self.db.execute("INSERT INTO expense_posting VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            ("c", "cr", "b" * 64, 1, "credit", "credit", "vendor", "2", "inv"))
        amounts = self.db.execute("""
            SELECT p.kind, l.amount FROM expense_posting p
            JOIN journal_line l ON l.company_id=p.company_id AND l.entry_id=p.entry_id AND l.number=1
            ORDER BY p.kind
        """).fetchall()
        self.assertEqual(amounts, [("credit", 150), ("invoice", 100)])
        self.assertEqual(self.db.execute("PRAGMA foreign_key_check").fetchall(), [])
        self.assertIn('credit_exceeds_active_invoice', [item['code'] for item in audit(self.db)])
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'over-credit.sqlite'
            with closing(sqlite3.connect(path)) as target:
                self.db.backup(target)
            script = SCHEMA.parents[1] / 'tools' / 'audit_credit_history_reference.py'
            result = subprocess.run([sys.executable, '-B', str(script), str(path)],
                                    capture_output=True, text=True, check=False)
            self.assertEqual(result.returncode, 1, result.stderr)
            self.assertIn('credit_exceeds_active_invoice',
                          [item['code'] for item in json.loads(result.stdout)['findings']])
        # A concurrent reversal after the first audit query must not be mixed
        # into the audit's already established WAL snapshot.
        with tempfile.TemporaryDirectory() as directory:
            path = str(Path(directory) / 'snapshot.sqlite')
            reader = sqlite3.connect(path)
            writer = sqlite3.connect(path)
            try:
                self.db.backup(reader)
                self.assertEqual(reader.execute('PRAGMA journal_mode=WAL').fetchone()[0], 'wal')
                writer.execute('PRAGMA foreign_keys=ON')
                wrote = []

                def concurrent_write(sql):
                    if not wrote and sql.startswith('WITH RECURSIVE chains'):
                        wrote.append(True)
                        with writer:
                            writer.execute("""INSERT INTO journal_line
                                SELECT company_id, 'external_reverse', number, account_id, currency, scale,
                                       CASE side WHEN 'debit' THEN 'credit' ELSE 'debit' END, amount, base_amount
                                FROM journal_line WHERE company_id='c' AND entry_id='invoice'""")
                            writer.execute('INSERT INTO journal_entry VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                                           ('c', 'external_reverse', 'external_reverse', 'd' * 64, '2026-12-22', 'Reversal',
                                            '2026-12-22T00:00:00Z', 3, 'invoice', 'SGD', 2, 'SGD', 2, None))

                reader.set_trace_callback(concurrent_write)
                snapshot_codes = [item['code'] for item in audit(reader)]
                reader.set_trace_callback(None)
                self.assertTrue(wrote)
                self.assertNotIn('invoice_reversed_with_active_credits', snapshot_codes)
                self.assertIn('invoice_reversed_with_active_credits', [item['code'] for item in audit(reader)])
            finally:
                reader.close()
                writer.close()
        with self.db:
            self.db.execute("""INSERT INTO journal_line
                SELECT company_id, 'reverse_invoice', number, account_id, currency, scale,
                       CASE side WHEN 'debit' THEN 'credit' ELSE 'debit' END, amount, base_amount
                FROM journal_line WHERE company_id='c' AND entry_id='invoice'""")
            self.db.execute("INSERT INTO journal_entry VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            ("c", "reverse_invoice", "reverse_invoice", "c" * 64, "2026-12-22", "Reversal",
                             "2026-12-22T00:00:00Z", 3, "invoice", "SGD", 2, "SGD", 2, None))
        self.assertIn('invoice_reversed_with_active_credits', [item['code'] for item in audit(self.db)])

    def test_candidate_rejects_posting_a_review_of_stale_extraction(self):
        with self.db:
            self.db.execute("INSERT INTO expense_document VALUES (?, ?, ?, ?, ?, ?)",
                            ("c", "doc", "a" * 64, "application/pdf", b"original", "now"))
            self.db.execute("INSERT INTO expense_extraction VALUES ('c','doc',1,'{}','now')")
            self.db.execute("INSERT INTO expense_review VALUES ('c','doc',1,1,'{}','now')")
            self.db.execute("INSERT INTO expense_extraction VALUES ('c','doc',2,'{}','later')")
        posting = ("c", "doc", "a" * 64, 1, "j", "invoice", "vendor", "number", None)
        # The unmodified predecessor accepts this stale review via direct SQL.
        self.db.execute("BEGIN IMMEDIATE")
        self.post()
        self.db.execute("INSERT INTO expense_posting VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", posting)
        self.db.rollback()
        self.db.executescript((SCHEMA / "0007_candidate_latest_extraction.sql").read_text())
        with self.assertRaises(sqlite3.IntegrityError):
            with self.db:
                self.post()
                self.db.execute("INSERT INTO expense_posting VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", posting)
        self.assertEqual(self.db.execute("SELECT count(*) FROM journal_entry").fetchone()[0], 0)
        self.assertEqual(self.db.execute("SELECT count(*) FROM journal_line").fetchone()[0], 0)
        with self.db:
            self.db.execute("INSERT INTO expense_review VALUES ('c','doc',2,2,'{}','later')")
            self.post()
            self.db.execute("INSERT INTO expense_posting VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            ("c", "doc", "a" * 64, 2, "j", "invoice", "vendor", "number", None))
        self.assertEqual(self.db.execute("SELECT version FROM expense_posting").fetchone()[0], 2)
        self.assertEqual(self.db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_candidate_expense_intent_atomically_links_posting(self):
        for migration in ("0007_candidate_latest_extraction.sql", "0008_candidate_expense_atomic_link.sql"):
            self.db.executescript((SCHEMA / migration).read_text())
        with self.db:
            self.db.execute("INSERT INTO expense_document VALUES (?, ?, ?, ?, ?, ?)",
                            ("c", "doc", "a" * 64, "application/pdf", b"original", "now"))
            self.db.execute("INSERT INTO expense_extraction VALUES ('c','doc',1,'{}','now')")
            self.db.execute("INSERT INTO expense_review VALUES ('c','doc',1,1,'{}','now')")
        intent = ("c", "j", "doc", "a" * 64, 1, "invoice", "vendor", "number", None)
        with self.assertRaises(sqlite3.IntegrityError):
            with self.db:
                self.db.execute("INSERT INTO expense_post_intent VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", intent)
        self.assertEqual(self.db.execute("SELECT count(*) FROM expense_post_intent").fetchone()[0], 0)
        with self.db:
            self.db.execute("INSERT INTO expense_post_intent VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", intent)
            self.post()
        self.assertEqual(self.db.execute("SELECT document_id,entry_id FROM expense_posting").fetchall(), [("doc", "j")])
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("DELETE FROM expense_post_intent")
        self.assertEqual(self.db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_candidate_expense_intent_rejects_stale_review_without_partial_journal(self):
        for migration in ("0007_candidate_latest_extraction.sql", "0008_candidate_expense_atomic_link.sql"):
            self.db.executescript((SCHEMA / migration).read_text())
        with self.db:
            self.db.execute("INSERT INTO expense_document VALUES (?, ?, ?, ?, ?, ?)",
                            ("c", "doc", "a" * 64, "application/pdf", b"original", "now"))
            self.db.execute("INSERT INTO expense_extraction VALUES ('c','doc',1,'{}','now')")
            self.db.execute("INSERT INTO expense_review VALUES ('c','doc',1,1,'{}','now')")
            self.db.execute("INSERT INTO expense_extraction VALUES ('c','doc',2,'{}','later')")
        with self.assertRaises(sqlite3.IntegrityError):
            with self.db:
                self.db.execute("INSERT INTO expense_post_intent VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                                ("c", "j", "doc", "a" * 64, 1, "invoice", "vendor", "number", None))
                self.post()
        for table in ("expense_post_intent", "journal_entry", "journal_line", "expense_posting"):
            self.assertEqual(self.db.execute(f"SELECT count(*) FROM {table}").fetchone()[0], 0)

    def test_candidate_expense_link_cannot_attach_to_preexisting_journal(self):
        for migration in ("0007_candidate_latest_extraction.sql", "0008_candidate_expense_atomic_link.sql"):
            self.db.executescript((SCHEMA / migration).read_text())
        with self.db:
            self.db.execute("INSERT INTO expense_document VALUES (?, ?, ?, ?, ?, ?)",
                            ("c", "doc", "a" * 64, "application/pdf", b"original", "now"))
            self.db.execute("INSERT INTO expense_extraction VALUES ('c','doc',1,'{}','now')")
            self.db.execute("INSERT INTO expense_review VALUES ('c','doc',1,1,'{}','now')")
            self.post()
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("INSERT INTO expense_posting VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            ("c", "doc", "a" * 64, 1, "j", "invoice", "vendor", "number", None))
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("INSERT INTO expense_post_intent VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            ("c", "j", "doc", "a" * 64, 1, "invoice", "vendor", "number", None))

    def test_candidate_expense_journal_matches_reviewed_amount_and_accounts(self):
        for migration in ("0007_candidate_latest_extraction.sql", "0008_candidate_expense_atomic_link.sql",
                          "0009_candidate_expense_review_binding.sql"):
            self.db.executescript((SCHEMA / migration).read_text())
        review = {"extraction_version": 1, "kind": "invoice", "accounting_date": "2026-12-22",
                  "currency": "SGD", "scale": 2, "valuation_note": None, "total": 100,
                  "base_total": None, "expense_account": "expense", "counter_account": "cash"}
        with self.db:
            self.db.execute("INSERT INTO account VALUES ('c','expense','300','Expense','expense',NULL)")
            self.db.execute("INSERT INTO expense_document VALUES (?, ?, ?, ?, ?, ?)",
                            ("c", "doc", "a" * 64, "application/pdf", b"original", "now"))
            self.db.execute("INSERT INTO expense_extraction VALUES ('c','doc',1,'{}','now')")
            self.db.execute("INSERT INTO expense_review VALUES (?, ?, ?, ?, ?, ?)",
                            ("c", "doc", 1, 1, json.dumps(review), "now"))

        def post_reviewed(amount, first_account):
            self.db.execute("INSERT INTO expense_post_intent VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            ("c", "j", "doc", "a" * 64, 1, "invoice", "vendor", "number", None))
            self.db.executemany("INSERT INTO journal_line VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", [
                ("c", "j", 1, first_account, "SGD", 2, "debit", amount, amount),
                ("c", "j", 2, "cash", "SGD", 2, "credit", amount, amount),
            ])
            self.db.execute("INSERT INTO journal_entry VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            ("c", "j", "j", "b" * 64, "2026-12-22", "Entry", "2026-12-22T00:00:00Z",
                             1, None, "SGD", 2, "SGD", 2, None))

        for amount, account in ((101, "expense"), (100, "income")):
            with self.subTest(amount=amount, account=account), self.assertRaises(sqlite3.IntegrityError):
                with self.db:
                    post_reviewed(amount, account)
            self.assertEqual(self.db.execute("SELECT count(*) FROM journal_entry").fetchone()[0], 0)
        with self.db:
            post_reviewed(100, "expense")
        self.assertEqual(self.db.execute("SELECT entry_id FROM expense_posting").fetchone()[0], "j")

    def test_candidate_expense_link_process_exit_boundaries(self):
        for migration in ("0007_candidate_latest_extraction.sql", "0008_candidate_expense_atomic_link.sql",
                          "0009_candidate_expense_review_binding.sql", "0010_candidate_new_credit_limit.sql",
                          "0011_candidate_expense_reversal_guard.sql"):
            self.db.executescript((SCHEMA / migration).read_text())
        review = {"extraction_version": 1, "kind": "invoice", "accounting_date": "2026-12-22",
                  "currency": "SGD", "scale": 2, "valuation_note": None, "total": 100,
                  "base_total": None, "expense_account": "expense", "counter_account": "cash"}
        with self.db:
            self.db.execute("INSERT INTO account VALUES ('c','expense','300','Expense','expense',NULL)")
            self.db.execute("INSERT INTO expense_document VALUES (?, ?, ?, ?, ?, ?)",
                            ("c", "doc", "a" * 64, "application/pdf", b"original", "now"))
            self.db.execute("INSERT INTO expense_extraction VALUES ('c','doc',1,'{}','now')")
            self.db.execute("INSERT INTO expense_review VALUES (?, ?, 1, 1, ?, 'now')", ("c", "doc", json.dumps(review)))
        child = """
import os, sqlite3, sys
db = sqlite3.connect(sys.argv[1])
db.execute('PRAGMA foreign_keys=ON')
db.execute('BEGIN IMMEDIATE')
db.execute('INSERT INTO expense_post_intent VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
           ('c','j','doc','a'*64,1,'invoice','vendor','number',None))
if sys.argv[2] != 'intent':
    db.executemany('INSERT INTO journal_line VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [
        ('c','j',1,'expense','SGD',2,'debit',100,100), ('c','j',2,'cash','SGD',2,'credit',100,100)])
    db.execute('INSERT INTO journal_entry VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
               ('c','j','j','b'*64,'2026-12-22','Entry','2026-12-22T00:00:00Z',1,None,'SGD',2,'SGD',2,None))
if sys.argv[2] == 'commit':
    db.commit()
os._exit(23)
"""
        for mode in ("delete", "wal"):
            for boundary in ("intent", "header", "commit"):
                with self.subTest(mode=mode, boundary=boundary), tempfile.TemporaryDirectory() as directory:
                    path = str(Path(directory) / "source.sqlite")
                    with closing(sqlite3.connect(path)) as initial:
                        self.db.backup(initial)
                        self.assertEqual(initial.execute(f"PRAGMA journal_mode={mode}").fetchone()[0], mode)
                    result = subprocess.run([sys.executable, "-B", "-c", child, path, boundary],
                                            capture_output=True, text=True, timeout=10)
                    self.assertEqual(result.returncode, 23, result.stderr)
                    with closing(sqlite3.connect(path)) as reopened:
                        reopened.execute("PRAGMA foreign_keys=ON")
                        expected = 1 if boundary == "commit" else 0
                        for table in ("expense_post_intent", "journal_entry", "expense_posting"):
                            self.assertEqual(reopened.execute(f"SELECT count(*) FROM {table}").fetchone()[0], expected)
                        self.assertEqual(reopened.execute("SELECT count(*) FROM journal_line").fetchone()[0], expected * 2)
                        self.assertEqual(reopened.execute("PRAGMA foreign_key_check").fetchall(), [])
                        self.assertEqual(reopened.execute("PRAGMA integrity_check").fetchone()[0], "ok")

    def test_candidate_expense_binding_handles_foreign_invoice_and_credit(self):
        for migration in ("0007_candidate_latest_extraction.sql", "0008_candidate_expense_atomic_link.sql",
                          "0009_candidate_expense_review_binding.sql"):
            self.db.executescript((SCHEMA / migration).read_text())
        with self.db:
            self.db.execute("INSERT INTO account VALUES ('c','expense','300','Expense','expense',NULL)")
            for doc, digest, kind, total, base in (("inv", "a" * 64, "invoice", 100, 120),
                                                   ("cr", "b" * 64, "credit", 30, 36)):
                review = {"extraction_version": 1, "kind": kind, "accounting_date": "2026-12-22",
                          "currency": "USD", "scale": 2, "valuation_note": "rate", "total": total,
                          "base_total": base, "expense_account": "expense", "counter_account": "cash"}
                self.db.execute("INSERT INTO expense_document VALUES (?, ?, ?, ?, ?, ?)",
                                ("c", doc, digest, "application/pdf", b"original", "now"))
                self.db.execute("INSERT INTO expense_extraction VALUES (?, ?, 1, '{}', 'now')", ("c", doc))
                self.db.execute("INSERT INTO expense_review VALUES (?, ?, 1, 1, ?, 'now')",
                                ("c", doc, json.dumps(review)))

        def post(doc, entry, digest, kind, amount, base, sequence):
            original = None if kind == "invoice" else "inv"
            self.db.execute("INSERT INTO expense_post_intent VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            ("c", entry, doc, digest, 1, kind, "vendor", doc, original))
            debit, credit = ("expense", "cash") if kind == "invoice" else ("cash", "expense")
            self.db.executemany("INSERT INTO journal_line VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", [
                ("c", entry, 1, debit, "USD", 2, "debit", amount, base),
                ("c", entry, 2, credit, "USD", 2, "credit", amount, base),
            ])
            self.db.execute("INSERT INTO journal_entry VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            ("c", entry, entry, "c" * 64, "2026-12-22", "Entry", "2026-12-22T00:00:00Z",
                             sequence, None, "USD", 2, "SGD", 2, "rate"))

        with self.db:
            post("inv", "invoice", "a" * 64, "invoice", 100, 120, 1)
        with self.assertRaises(sqlite3.IntegrityError):
            with self.db:
                post("cr", "credit", "b" * 64, "credit", 30, 37, 2)
        self.assertEqual(self.db.execute("SELECT count(*) FROM journal_entry").fetchone()[0], 1)
        with self.db:
            post("cr", "credit", "b" * 64, "credit", 30, 36, 2)
        self.assertEqual(self.db.execute("SELECT count(*) FROM expense_posting").fetchone()[0], 2)
        self.assertEqual(self.db.execute("PRAGMA foreign_key_check").fetchall(), [])
        self.assertEqual(audit(self.db), [])
        self.assertEqual(audit(self.db, verify_review_binding=True), [])
        self.db.execute("DROP TRIGGER expense_review_update")
        original = self.db.execute("SELECT payload FROM expense_review WHERE document_id='inv'").fetchone()[0]
        ambiguous = original.replace('"total": 100', '"total": 100, "total": 1')
        self.assertNotEqual(ambiguous, original)
        self.db.execute("UPDATE expense_review SET payload=? WHERE document_id='inv'", (ambiguous,))
        ambiguous_findings = audit(self.db, verify_review_binding=True)
        self.assertIn({'company_id': 'c', 'document_id': 'inv', 'code': 'review_duplicate_key', 'review_version': 1},
                      ambiguous_findings)
        self.assertNotIn('review_posting_mismatch', [item['code'] for item in ambiguous_findings])
        self.db.execute("UPDATE expense_review SET payload=? WHERE document_id='inv'", (original,))
        self.db.execute("UPDATE expense_review SET payload=json_set(payload,'$.total',99) WHERE document_id='inv'")
        self.assertIn({'company_id': 'c', 'document_id': 'inv', 'code': 'review_posting_mismatch'},
                      audit(self.db, verify_review_binding=True))
        self.db.commit()
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'review-mismatch.sqlite'
            with closing(sqlite3.connect(path)) as target:
                self.db.backup(target)
            script = SCHEMA.parents[1] / 'tools' / 'audit_credit_history_reference.py'
            result = subprocess.run([sys.executable, '-B', str(script), str(path), '--verify-review-binding'],
                                    capture_output=True, text=True, check=False)
            self.assertEqual(result.returncode, 1, result.stderr)
            report = json.loads(result.stdout)
            self.assertTrue(report['checks']['review_bindings'])
            self.assertEqual(report['scope']['review_bindings_checked'], 2)
            self.assertEqual(report['scope']['review_json_checked'], 2)
            self.assertIn('review_posting_mismatch', [item['code'] for item in report['findings']])
        self.db.execute("UPDATE expense_review SET payload=json_set(payload,'$.total',100) WHERE document_id='inv'")
        # Model a historical credit whose journal and lines agree with each
        # other but use a different currency from the original invoice.
        self.db.execute("DROP TRIGGER journal_entry_update")
        self.db.execute("DROP TRIGGER journal_line_update")
        self.db.execute("UPDATE journal_entry SET currency='EUR' WHERE id='credit'")
        self.db.execute("UPDATE journal_line SET currency='EUR' WHERE entry_id='credit'")
        self.assertIn({'company_id': 'c', 'document_id': 'cr', 'code': 'credit_identity_mismatch'},
                      audit(self.db))

    def test_candidate_new_credit_limit_rejects_overallocation(self):
        for migration in ("0007_candidate_latest_extraction.sql", "0008_candidate_expense_atomic_link.sql",
                          "0009_candidate_expense_review_binding.sql", "0010_candidate_new_credit_limit.sql",
                          "0011_candidate_expense_reversal_guard.sql"):
            self.db.executescript((SCHEMA / migration).read_text())
        with self.db:
            self.db.execute("INSERT INTO account VALUES ('c','expense','300','Expense','expense',NULL)")
            for doc, digit, kind, amount in (("inv", "a", "invoice", 100), ("c1", "b", "credit", 60),
                                              ("c2", "c", "credit", 50), ("c3", "d", "credit", 40),
                                              ("big_inv", "1", "invoice", 2**63-1),
                                              ("big_c1", "2", "credit", 2**63-2),
                                              ("big_c2", "3", "credit", 2), ("big_c3", "4", "credit", 1)):
                review = {"extraction_version": 1, "kind": kind, "accounting_date": "2026-12-22",
                          "currency": "SGD", "scale": 2, "valuation_note": None, "total": amount,
                          "base_total": None, "expense_account": "expense", "counter_account": "cash"}
                self.db.execute("INSERT INTO expense_document VALUES (?, ?, ?, ?, ?, ?)",
                                ("c", doc, digit * 64, "application/pdf", b"original", "now"))
                self.db.execute("INSERT INTO expense_extraction VALUES (?, ?, 1, '{}', 'now')", ("c", doc))
                self.db.execute("INSERT INTO expense_review VALUES (?, ?, 1, 1, ?, 'now')", ("c", doc, json.dumps(review)))

        def post(doc, digit, kind, amount, sequence, db=None, invoice="inv"):
            connection = self.db if db is None else db
            original = None if kind == "invoice" else invoice
            connection.execute("INSERT INTO expense_post_intent VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            ("c", doc, doc, digit * 64, 1, kind, "vendor", doc, original))
            debit, credit = ("expense", "cash") if kind == "invoice" else ("cash", "expense")
            connection.executemany("INSERT INTO journal_line VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", [
                ("c", doc, 1, debit, "SGD", 2, "debit", amount, amount),
                ("c", doc, 2, credit, "SGD", 2, "credit", amount, amount),
            ])
            connection.execute("INSERT INTO journal_entry VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            ("c", doc, doc, "e" * 64, "2026-12-22", "Entry", "2026-12-22T00:00:00Z",
                             sequence, None, "SGD", 2, "SGD", 2, None))

        with self.db:
            post("inv", "a", "invoice", 100, 1)

        # On a WAL database, serialized writers must re-check the balance after
        # the first credit commits; a retry must not reuse a stale decision.
        with tempfile.TemporaryDirectory() as directory:
            path = str(Path(directory) / "credits.sqlite")
            first = sqlite3.connect(path, timeout=0)
            second = sqlite3.connect(path, timeout=0)
            try:
                self.db.backup(first)
                self.assertEqual(first.execute("PRAGMA journal_mode=WAL").fetchone()[0], "wal")
                for connection in (first, second):
                    connection.execute("PRAGMA foreign_keys=ON")
                first.execute("BEGIN IMMEDIATE")
                post("c1", "b", "credit", 60, 2, first)
                with self.assertRaises(sqlite3.OperationalError) as busy:
                    second.execute("BEGIN IMMEDIATE")
                self.assertEqual(busy.exception.sqlite_errorcode, sqlite3.SQLITE_BUSY)
                first.commit()
                second.execute("BEGIN IMMEDIATE")
                with self.assertRaisesRegex(sqlite3.IntegrityError, "credit exceeds"):
                    post("c2", "c", "credit", 50, 3, second)
                second.rollback()
                self.assertEqual(second.execute("SELECT count(*) FROM journal_entry").fetchone()[0], 2)
                # Once the credit has committed, the invoice reversal must fail.
                second.execute("BEGIN IMMEDIATE")
                second.execute("""INSERT INTO journal_line
                    SELECT company_id, 'reverse-inv', number, account_id, currency, scale,
                           CASE side WHEN 'debit' THEN 'credit' ELSE 'debit' END, amount, base_amount
                    FROM journal_line WHERE company_id='c' AND entry_id='inv'""")
                with self.assertRaisesRegex(sqlite3.IntegrityError, 'expense reversal violates'):
                    second.execute("INSERT INTO journal_entry VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                                   ('c', 'reverse-inv', 'reverse-inv', 'f' * 64, '2026-12-22', 'Reversal',
                                    '2026-12-22T00:00:00Z', 3, 'inv', 'SGD', 2, 'SGD', 2, None))
                second.rollback()
                self.assertEqual(second.execute("SELECT count(*) FROM journal_line WHERE entry_id='reverse-inv'").fetchone()[0], 0)
                self.assertEqual(second.execute("PRAGMA foreign_key_check").fetchall(), [])
            finally:
                first.close()
                second.close()

        # In the other order, a credit blocked by a pending invoice reversal
        # must observe the committed reversal on retry and roll back entirely.
        with tempfile.TemporaryDirectory() as directory:
            path = str(Path(directory) / "reversal-first.sqlite")
            first = sqlite3.connect(path, timeout=0)
            second = sqlite3.connect(path, timeout=0)
            try:
                self.db.backup(first)
                self.assertEqual(first.execute("PRAGMA journal_mode=WAL").fetchone()[0], "wal")
                for connection in (first, second):
                    connection.execute("PRAGMA foreign_keys=ON")
                first.execute("BEGIN IMMEDIATE")
                first.execute("""INSERT INTO journal_line
                    SELECT company_id, 'reverse-inv', number, account_id, currency, scale,
                           CASE side WHEN 'debit' THEN 'credit' ELSE 'debit' END, amount, base_amount
                    FROM journal_line WHERE company_id='c' AND entry_id='inv'""")
                first.execute("INSERT INTO journal_entry VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                              ('c', 'reverse-inv', 'reverse-inv', 'f' * 64, '2026-12-22', 'Reversal',
                               '2026-12-22T00:00:00Z', 2, 'inv', 'SGD', 2, 'SGD', 2, None))
                with self.assertRaises(sqlite3.OperationalError) as busy:
                    second.execute("BEGIN IMMEDIATE")
                self.assertEqual(busy.exception.sqlite_errorcode, sqlite3.SQLITE_BUSY)
                first.commit()
                second.execute("BEGIN IMMEDIATE")
                with self.assertRaisesRegex(sqlite3.IntegrityError, 'credit exceeds active invoice'):
                    post("c1", "b", "credit", 60, 3, second)
                second.rollback()
                self.assertEqual(second.execute("SELECT count(*) FROM journal_entry").fetchone()[0], 2)
                self.assertEqual(second.execute("SELECT count(*) FROM expense_post_intent WHERE entry_id='c1'").fetchone()[0], 0)
                self.assertEqual(second.execute("PRAGMA foreign_key_check").fetchall(), [])
            finally:
                first.close()
                second.close()

        with self.db:
            post("c1", "b", "credit", 60, 2)
        with self.assertRaises(sqlite3.IntegrityError):
            with self.db:
                post("c2", "c", "credit", 50, 3)
        self.assertEqual(self.db.execute("SELECT count(*) FROM journal_entry").fetchone()[0], 2)
        with self.db:
            post("c3", "d", "credit", 40, 3)
        self.assertEqual(self.db.execute("SELECT count(*) FROM expense_posting").fetchone()[0], 3)

        child = """
import os, sqlite3, sys
connection = sqlite3.connect(sys.argv[1])
connection.execute('PRAGMA foreign_keys=ON')
connection.execute('BEGIN IMMEDIATE')
connection.execute('''INSERT INTO journal_line
    SELECT company_id, 'crash-reverse', number, account_id, currency, scale,
           CASE side WHEN 'debit' THEN 'credit' ELSE 'debit' END, amount, base_amount
    FROM journal_line WHERE company_id='c' AND entry_id='c1' ''')
if sys.argv[2] == 'lines':
    os._exit(23)
connection.execute('INSERT INTO journal_entry VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                   ('c', 'crash-reverse', 'crash-reverse', 'f' * 64, '2026-12-22', 'Reversal',
                    '2026-12-22T00:00:00Z', 4, 'c1', 'SGD', 2, 'SGD', 2, None))
if sys.argv[2] == 'commit':
    connection.commit()
os._exit(23)
"""
        for mode in ('delete', 'wal'):
            for boundary in ('lines', 'header', 'commit'):
                with self.subTest(mode=mode, boundary=boundary), tempfile.TemporaryDirectory() as directory:
                    path = str(Path(directory) / 'credit-reversal.sqlite')
                    with closing(sqlite3.connect(path)) as initial:
                        self.db.backup(initial)
                        self.assertEqual(initial.execute(f'PRAGMA journal_mode={mode}').fetchone()[0], mode)
                    result = subprocess.run([sys.executable, '-B', '-c', child, path, boundary],
                                            capture_output=True, text=True, timeout=10)
                    self.assertEqual(result.returncode, 23, result.stderr)
                    with closing(sqlite3.connect(path)) as recovered:
                        expected = 1 if boundary == 'commit' else 0
                        self.assertEqual(recovered.execute("SELECT count(*) FROM journal_entry WHERE id='crash-reverse'").fetchone()[0], expected)
                        self.assertEqual(recovered.execute("SELECT count(*) FROM journal_line WHERE entry_id='crash-reverse'").fetchone()[0], expected * 2)
                        self.assertEqual(audit(recovered), [])
                        self.assertEqual(recovered.execute('PRAGMA foreign_key_check').fetchall(), [])
                        self.assertEqual(recovered.execute('PRAGMA integrity_check').fetchone()[0], 'ok')

        def reverse(original, entry, sequence, date="2026-12-22"):
            self.db.execute("""INSERT INTO journal_line
                SELECT company_id, ?, number, account_id, currency, scale,
                       CASE side WHEN 'debit' THEN 'credit' ELSE 'debit' END, amount, base_amount
                FROM journal_line WHERE company_id='c' AND entry_id=?""", (entry, original))
            self.db.execute("INSERT INTO journal_entry VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            ("c", entry, entry, "f" * 64, date, "Reversal", "2026-12-22T00:00:00Z",
                             sequence, original, "SGD", 2, "SGD", 2, None))

        # An invoice cannot be reversed while either credit remains active.
        with self.assertRaises(sqlite3.IntegrityError):
            with self.db:
                reverse("inv", "ri", 4)
        with self.db:
            reverse("c1", "rc1", 4)
            post("c2", "c", "credit", 50, 5)
        # Reactivating 60 would exceed 100 while 40 + 50 remain active.
        with self.assertRaises(sqlite3.IntegrityError):
            with self.db:
                reverse("rc1", "rrc1", 6)
        with self.db:
            reverse("c3", "rc3", 6, date="2026-12-23")
        # A different credit chain cannot be backdated before the latest family event.
        with self.assertRaises(sqlite3.IntegrityError):
            with self.db:
                reverse("c2", "rc2", 7, date="2026-12-22")
        with self.db:
            reverse("c2", "rc2", 7, date="2026-12-23")
            reverse("rc1", "rrc1", 8, date="2026-12-23")
        self.assertEqual(self.db.execute("PRAGMA foreign_key_check").fetchall(), [])
        # Checked aggregation must reject one unit over int64 without overflow.
        with self.db:
            post("big_inv", "1", "invoice", 2**63-1, 9)
            post("big_c1", "2", "credit", 2**63-2, 10, invoice="big_inv")
        with self.assertRaisesRegex(sqlite3.IntegrityError, "credit exceeds"):
            with self.db:
                post("big_c2", "3", "credit", 2, 11, invoice="big_inv")
        with self.db:
            post("big_c3", "4", "credit", 1, 11, invoice="big_inv")
        self.assertEqual(self.db.execute("PRAGMA integrity_check").fetchone()[0], "ok")
        self.assertEqual(audit(self.db), [])

    def test_candidate_period_locks_block_posts_and_reversals(self):
        self.db.execute("PRAGMA recursive_triggers=OFF")
        self.db.executescript((SCHEMA / "0004_candidate_period_lock.sql").read_text())
        with self.db:
            self.post(date="2026-11-30")
            self.db.execute("INSERT INTO period_lock VALUES (?, ?, ?, ?, ?, ?, ?)",
                            ("c", "2026-12-01", "2026-12-31", "v1", "2027-01-01T00:00:00Z", "actor", "closed"))
            self.db.execute("INSERT INTO period_lock VALUES (?, ?, ?, ?, ?, ?, ?)",
                            ("other", "2027-01-01", "2027-01-31", "v1", "2027-02-01T00:00:00Z", "actor", "closed"))
        for day in ("2026-12-01", "2026-12-22", "2026-12-31"):
            with self.subTest(day=day), self.assertRaises(sqlite3.IntegrityError):
                with self.db:
                    self.post(entry="r", sequence=2, reverses="j", flip=True, date=day)
            self.assertEqual(self.db.execute("SELECT count(*) FROM journal_line WHERE entry_id='r'").fetchone()[0], 0)
        with self.db:
            self.post(entry="r", sequence=2, reverses="j", flip=True, date="2027-01-01")
        self.assertEqual(self.db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_candidate_period_locks_reject_overlap_and_mutation(self):
        self.db.execute("PRAGMA recursive_triggers=OFF")
        self.db.executescript((SCHEMA / "0004_candidate_period_lock.sql").read_text())
        with self.db:
            self.db.execute("INSERT INTO period_lock VALUES (?, ?, ?, ?, ?, ?, ?)",
                            ("c", "2026-12-01", "2026-12-31", "v1", "2027-01-01T00:00:00Z", "actor", "closed"))
        for start, end in (("2026-11-01", "2026-12-01"), ("2026-12-31", "2027-01-31"),
                           ("2026-12-01", "2026-12-31"), ("2026-02-30", "2026-03-03")):
            with self.subTest(start=start, end=end), self.assertRaises(sqlite3.IntegrityError):
                with self.db:
                    self.db.execute("INSERT OR REPLACE INTO period_lock VALUES (?, ?, ?, ?, ?, ?, ?)",
                                    ("c", start, end, "v1", "2027-01-01T00:00:00Z", "actor", "closed"))
        for sql in ("UPDATE period_lock SET reason='changed'", "DELETE FROM period_lock"):
            with self.subTest(sql=sql), self.assertRaises(sqlite3.IntegrityError):
                self.db.execute(sql)
        with self.db:
            self.db.execute("INSERT INTO period_lock VALUES (?, ?, ?, ?, ?, ?, ?)",
                            ("c", "2027-01-01", "2027-01-31", "v1", "2027-02-01T00:00:00Z", "actor", "closed"))
        self.assertEqual(self.db.execute("SELECT count(*) FROM period_lock WHERE company_id='c'").fetchone()[0], 2)

    def test_candidate_period_lock_serializes_competing_writers(self):
        self.db.executescript((SCHEMA / "0004_candidate_period_lock.sql").read_text())
        with tempfile.TemporaryDirectory() as directory:
            path = str(Path(directory) / "books.sqlite")
            first = sqlite3.connect(path, timeout=0)
            second = sqlite3.connect(path, timeout=0)
            try:
                self.db.backup(first)
                for connection in (first, second):
                    connection.execute("PRAGMA foreign_keys=ON")
                # A posting holds the write lock until all lines and its header commit.
                first.execute("BEGIN IMMEDIATE")
                first.executemany("INSERT INTO journal_line VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", [
                    ("c", "j", 1, "cash", "SGD", 2, "debit", 100, 100),
                    ("c", "j", 2, "income", "SGD", 2, "credit", 100, 100),
                ])
                with self.assertRaises(sqlite3.OperationalError) as locked:
                    second.execute("BEGIN IMMEDIATE")
                self.assertEqual(locked.exception.sqlite_errorcode, sqlite3.SQLITE_BUSY)
                first.execute("INSERT INTO journal_entry VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                              ("c", "j", "j", "a" * 64, "2026-12-22", "Entry", "2026-12-22T00:00:00Z",
                               1, None, "SGD", 2, "SGD", 2, None))
                first.commit()
                second.execute("BEGIN IMMEDIATE")
                second.execute("INSERT INTO period_lock VALUES (?, ?, ?, ?, ?, ?, ?)",
                               ("c", "2026-12-01", "2026-12-31", "v1", "2027-01-01T00:00:00Z", "actor", "closed"))
                # A lock held by the closing transaction excludes another writer.
                with self.assertRaises(sqlite3.OperationalError) as locked:
                    first.execute("BEGIN IMMEDIATE")
                self.assertEqual(locked.exception.sqlite_errorcode, sqlite3.SQLITE_BUSY)
                second.commit()
                first.execute("BEGIN IMMEDIATE")
                first.executemany("INSERT INTO journal_line VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", [
                    ("c", "r", 1, "cash", "SGD", 2, "credit", 100, 100),
                    ("c", "r", 2, "income", "SGD", 2, "debit", 100, 100),
                ])
                with self.assertRaises(sqlite3.IntegrityError):
                    first.execute("INSERT INTO journal_entry VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                                  ("c", "r", "r", "b" * 64, "2026-12-23", "Reverse", "2026-12-23T00:00:00Z",
                                   2, "j", "SGD", 2, "SGD", 2, None))
                first.rollback()
                self.assertEqual(first.execute("SELECT count(*) FROM journal_line WHERE entry_id='r'").fetchone()[0], 0)
                self.assertEqual(first.execute("PRAGMA foreign_key_check").fetchall(), [])
            finally:
                first.close()
                second.close()

    def test_candidate_period_lock_wal_stale_snapshot_requires_retry(self):
        self.db.executescript((SCHEMA / "0004_candidate_period_lock.sql").read_text())
        with tempfile.TemporaryDirectory() as directory:
            path = str(Path(directory) / "books.sqlite")
            reader = sqlite3.connect(path, timeout=0)
            closer = sqlite3.connect(path, timeout=0)
            try:
                self.db.backup(reader)
                self.assertEqual(reader.execute("PRAGMA journal_mode=WAL").fetchone()[0], "wal")
                for connection in (reader, closer):
                    connection.execute("PRAGMA foreign_keys=ON")
                reader.execute("BEGIN")
                self.assertEqual(reader.execute("SELECT count(*) FROM period_lock").fetchone()[0], 0)
                closer.execute("BEGIN IMMEDIATE")
                closer.execute("INSERT INTO period_lock VALUES (?, ?, ?, ?, ?, ?, ?)",
                               ("c", "2026-12-01", "2026-12-31", "v1", "2027-01-01T00:00:00Z", "actor", "closed"))
                closer.commit()
                # The old read snapshot cannot be promoted into a writer after the close.
                with self.assertRaises(sqlite3.OperationalError) as stale:
                    reader.execute("INSERT INTO journal_line VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                                   ("c", "j", 1, "cash", "SGD", 2, "debit", 100, 100))
                self.assertEqual(stale.exception.sqlite_errorcode, sqlite3.SQLITE_BUSY_SNAPSHOT)
                reader.rollback()
                # A fresh write transaction observes the lock and cannot post.
                reader.execute("BEGIN IMMEDIATE")
                reader.executemany("INSERT INTO journal_line VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", [
                    ("c", "j", 1, "cash", "SGD", 2, "debit", 100, 100),
                    ("c", "j", 2, "income", "SGD", 2, "credit", 100, 100),
                ])
                with self.assertRaises(sqlite3.IntegrityError):
                    reader.execute("INSERT INTO journal_entry VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                                   ("c", "j", "j", "a" * 64, "2026-12-22", "Entry", "2026-12-22T00:00:00Z",
                                    1, None, "SGD", 2, "SGD", 2, None))
                reader.rollback()
                self.assertEqual(reader.execute("SELECT count(*) FROM journal_line").fetchone()[0], 0)
                self.assertEqual(reader.execute("PRAGMA foreign_key_check").fetchall(), [])
            finally:
                reader.close()
                closer.close()

    def test_candidate_outbox_atomicity_and_immutable_delivery(self):
        self.db.execute("PRAGMA recursive_triggers=OFF")
        self.db.executescript((SCHEMA / "0005_candidate_audit_outbox.sql").read_text())
        event = ("c", "event", "entry", 1, "posted", "a" * 64, "blob/ref", "2026-12-22T00:00:00Z", "pending", None)
        with self.assertRaisesRegex(RuntimeError, "simulated"):
            with self.db:
                self.post()
                self.db.execute("INSERT INTO audit_outbox VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", event)
                raise RuntimeError("simulated failure before commit")
        self.assertEqual(self.db.execute("SELECT count(*) FROM journal_entry").fetchone()[0], 0)
        self.assertEqual(self.db.execute("SELECT count(*) FROM audit_outbox").fetchone()[0], 0)
        with self.db:
            self.post()
            self.db.execute("INSERT INTO audit_outbox VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", event)
        conflicts = [event, ("c", "other", "entry", 1, *event[4:])]
        for duplicate in conflicts:
            with self.subTest(event=duplicate[1]), self.assertRaises(sqlite3.IntegrityError):
                self.db.execute("INSERT OR REPLACE INTO audit_outbox VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", duplicate)
        for sql in ("UPDATE audit_outbox SET payload_ref='changed'", "DELETE FROM audit_outbox",
                    "UPDATE audit_outbox SET stream_state='delivered', stream_receipt=''",):
            with self.subTest(sql=sql), self.assertRaises(sqlite3.IntegrityError):
                self.db.execute(sql)
        with self.db:
            self.db.execute("UPDATE audit_outbox SET stream_state='delivered', stream_receipt='receipt' WHERE event_id='event'")
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("UPDATE audit_outbox SET stream_state='pending', stream_receipt=NULL")
        self.assertEqual(self.db.execute("SELECT payload_ref, stream_state, stream_receipt FROM audit_outbox").fetchone(),
                         ("blob/ref", "delivered", "receipt"))
        self.assertEqual(self.db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_outbox_and_journal_recover_together_after_process_exit(self):
        self.db.executescript((SCHEMA / "0005_candidate_audit_outbox.sql").read_text())
        child = """
import os, sqlite3, sys
connection = sqlite3.connect(sys.argv[1])
connection.execute('PRAGMA foreign_keys=ON')
connection.execute('BEGIN IMMEDIATE')
connection.executemany('INSERT INTO journal_line VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [
    ('c', 'j', 1, 'cash', 'SGD', 2, 'debit', 100, 100),
    ('c', 'j', 2, 'income', 'SGD', 2, 'credit', 100, 100),
])
connection.execute('INSERT INTO journal_entry VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                   ('c', 'j', 'j', 'a' * 64, '2026-12-22', 'Entry', '2026-12-22T00:00:00Z',
                    1, None, 'SGD', 2, 'SGD', 2, None))
if sys.argv[2] == 'journal':
    os._exit(23)
connection.execute('INSERT INTO audit_outbox VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                   ('c', 'event', 'journal:j', 1, 'posted', 'b' * 64, 'blob/ref',
                    '2026-12-22T00:00:00Z', 'pending', None))
if sys.argv[2] == 'commit':
    connection.commit()
os._exit(23)
"""
        for mode in ("delete", "wal"):
            for boundary in ("journal", "outbox", "commit"):
                with self.subTest(mode=mode, boundary=boundary), tempfile.TemporaryDirectory() as directory:
                    path = str(Path(directory) / "source.sqlite")
                    with closing(sqlite3.connect(path)) as initial:
                        self.db.backup(initial)
                        self.assertEqual(initial.execute(f"PRAGMA journal_mode={mode}").fetchone()[0], mode)
                    result = subprocess.run([sys.executable, "-B", "-c", child, path, boundary],
                                            capture_output=True, text=True, timeout=10)
                    self.assertEqual(result.returncode, 23, result.stderr)
                    with closing(sqlite3.connect(path)) as reopened:
                        expected = 1 if boundary == "commit" else 0
                        self.assertEqual(reopened.execute("SELECT count(*) FROM journal_entry").fetchone()[0], expected)
                        self.assertEqual(reopened.execute("SELECT count(*) FROM journal_line").fetchone()[0], expected * 2)
                        self.assertEqual(reopened.execute("SELECT count(*) FROM audit_outbox").fetchone()[0], expected)
                        self.assertEqual(reopened.execute("PRAGMA foreign_key_check").fetchall(), [])
                        self.assertEqual(reopened.execute("PRAGMA integrity_check").fetchone()[0], "ok")

    def test_candidate_bank_revisions_preserve_scope_and_history(self):
        self.db.execute("PRAGMA recursive_triggers=OFF")
        self.db.executescript((SCHEMA / "0006_candidate_bank_revisions.sql").read_text())
        revision = ("c", "revolut", "sandbox", "t1", "a" * 64, "blob/one", "completed", None, None, "2026-12-22T00:00:00Z", 1)
        leg = ("c", "revolut", "sandbox", "t1", "a" * 64, "leg1", "account", -(2**53 + 1), "SGD", 2, None, None, "transfer")
        with self.db:
            self.db.execute("INSERT INTO bank_leg VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", leg)
            self.db.execute("INSERT INTO bank_transaction_revision VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", revision)
            self.db.execute("INSERT INTO bank_transaction_revision VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            ("c", "revolut", "production", "t1", "a" * 64, "blob/two", "completed", None, None, "2026-12-22T00:00:00Z", 0))
            self.db.execute("INSERT INTO bank_transaction_revision VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            ("c", "revolut", "sandbox", "t1", "b" * 64, "blob/three", "completed", None, None, "2026-12-22T00:00:00Z", 0))
        for table in ("bank_transaction_revision", "bank_leg"):
            for sql in (f"INSERT OR REPLACE INTO {table} SELECT * FROM {table} LIMIT 1",
                        f"UPDATE OR REPLACE {table} SET company_id=company_id", f"DELETE FROM {table}"):
                with self.subTest(sql=sql), self.assertRaises(sqlite3.IntegrityError):
                    self.db.execute(sql)
        with self.assertRaises(sqlite3.IntegrityError):
            with self.db:
                self.db.execute("INSERT INTO bank_leg VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                                ("other", *leg[1:]))
        with self.assertRaises(sqlite3.IntegrityError):
            with self.db:
                self.db.execute("INSERT INTO bank_leg VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                                (*leg[:5], "late", *leg[6:]))
        with self.assertRaises(sqlite3.IntegrityError):
            with self.db:
                self.db.execute("INSERT INTO bank_transaction_revision VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                                ("c", "revolut", "sandbox", "missing", "c" * 64, "blob/four", "pending", None, None, "2026-12-22T00:00:00Z", 1))
        self.assertEqual(self.db.execute("SELECT amount_minor FROM bank_leg").fetchone()[0], -(2**53 + 1))
        self.assertEqual(self.db.execute("SELECT count(*) FROM bank_transaction_revision").fetchone()[0], 3)
        self.assertEqual(self.db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_candidate_bank_revision_incomplete_batch_rolls_back(self):
        self.db.executescript((SCHEMA / "0006_candidate_bank_revisions.sql").read_text())
        leg = ("c", "revolut", "production", "t1", "a" * 64, "leg1", "account", 100, "SGD", 2, None, None, "transfer")
        with self.assertRaises(sqlite3.IntegrityError):
            with self.db:
                self.db.execute("INSERT INTO bank_leg VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", leg)
                self.db.execute("INSERT INTO bank_transaction_revision VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                                ("c", "revolut", "production", "t1", "a" * 64, "blob", "completed", None, None,
                                 "2026-12-22T00:00:00Z", 2))
        self.assertEqual(self.db.execute("SELECT count(*) FROM bank_leg").fetchone()[0], 0)
        self.assertEqual(self.db.execute("SELECT count(*) FROM bank_transaction_revision").fetchone()[0], 0)
        self.assertEqual(self.db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_candidate_bank_revision_process_exit_before_and_after_commit(self):
        self.db.executescript((SCHEMA / "0006_candidate_bank_revisions.sql").read_text())
        child = """
import os, sqlite3, sys
db = sqlite3.connect(sys.argv[1])
db.execute('PRAGMA foreign_keys=ON')
db.execute('BEGIN IMMEDIATE')
db.execute('INSERT INTO bank_leg VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
           ('c', 'provider', 'production', 'txn', 'a'*64, 'leg', 'acct', 10, 'SGD', 2, None, None, 'payment'))
if sys.argv[2] == 'commit':
    db.execute('INSERT INTO bank_transaction_revision VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
               ('c', 'provider', 'production', 'txn', 'a'*64, 'ref', 'complete', None, None, '2026-12-22T00:00:00Z', 1))
    db.commit()
os._exit(23)
"""
        for mode in ("delete", "wal"):
            for boundary in ("staged", "commit"):
                with self.subTest(mode=mode, boundary=boundary), tempfile.TemporaryDirectory() as directory:
                    path = str(Path(directory) / "source.sqlite")
                    with closing(sqlite3.connect(path)) as initial:
                        self.db.backup(initial)
                        self.assertEqual(initial.execute(f"PRAGMA journal_mode={mode}").fetchone()[0], mode)
                    result = subprocess.run([sys.executable, "-B", "-c", child, path, boundary],
                                            capture_output=True, text=True, timeout=10)
                    self.assertEqual(result.returncode, 23, result.stderr)
                    with closing(sqlite3.connect(path)) as reopened:
                        reopened.execute("PRAGMA foreign_keys=ON")
                        expected = 1 if boundary == "commit" else 0
                        self.assertEqual(reopened.execute("SELECT count(*) FROM bank_leg").fetchone()[0], expected)
                        self.assertEqual(reopened.execute("SELECT count(*) FROM bank_transaction_revision").fetchone()[0], expected)
                        self.assertEqual(reopened.execute("PRAGMA foreign_key_check").fetchall(), [])
                        self.assertEqual(reopened.execute("PRAGMA integrity_check").fetchone()[0], "ok")

    def test_candidate_migration_failure_rolls_back_and_retries(self):
        baseline = fingerprint(self.db)
        migration = (SCHEMA / "0004_candidate_period_lock.sql").read_text()
        with self.assertRaises(sqlite3.OperationalError):
            self.db.executescript("BEGIN IMMEDIATE;\n" + migration + "\nINSERT INTO missing_table VALUES (1);")
        self.assertTrue(self.db.in_transaction)
        self.db.rollback()
        self.assertEqual(fingerprint(self.db), baseline)
        self.assertEqual(self.db.execute("SELECT count(*) FROM company").fetchone()[0], 2)
        self.db.executescript("BEGIN IMMEDIATE;\n" + migration + "\nCOMMIT;")
        self.assertNotEqual(fingerprint(self.db), baseline)
        self.assertEqual(self.db.execute("PRAGMA integrity_check").fetchone()[0], "ok")

    def test_process_exit_mid_migration_preserves_old_schema(self):
        baseline = fingerprint(self.db)
        migrations = [SCHEMA / name for name in ("0004_candidate_period_lock.sql",
                                                   "0005_candidate_audit_outbox.sql",
                                                   "0006_candidate_bank_revisions.sql")]
        child = """
import os, sqlite3, sys
from pathlib import Path
db = sqlite3.connect(sys.argv[1])
db.execute('PRAGMA foreign_keys=ON')
db.executescript('BEGIN IMMEDIATE;\\n' + '\\n'.join(Path(path).read_text() for path in sys.argv[2:]))
os._exit(23)
"""
        for mode in ("delete", "wal"):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as directory:
                path = str(Path(directory) / "source.sqlite")
                with closing(sqlite3.connect(path)) as initial:
                    self.db.backup(initial)
                    self.assertEqual(initial.execute(f"PRAGMA journal_mode={mode}").fetchone()[0], mode)
                result = subprocess.run([sys.executable, "-B", "-c", child, path, *map(str, migrations)],
                                        capture_output=True, text=True, timeout=10)
                self.assertEqual(result.returncode, 23, result.stderr)
                with closing(sqlite3.connect(path)) as reopened:
                    reopened.execute("PRAGMA foreign_keys=ON")
                    self.assertEqual(fingerprint(reopened), baseline)
                    self.assertEqual(reopened.execute("SELECT count(*) FROM company").fetchone()[0], 2)
                    reopened.executescript("BEGIN IMMEDIATE;\n" + "\n".join(path.read_text() for path in migrations) + "\nCOMMIT;")
                    self.assertNotEqual(fingerprint(reopened), baseline)
                    for table in ("period_lock", "audit_outbox", "bank_transaction_revision", "bank_leg"):
                        self.assertEqual(reopened.execute("SELECT count(*) FROM sqlite_schema WHERE type='table' AND name=?", (table,)).fetchone()[0], 1)
                    self.assertEqual(reopened.execute("PRAGMA foreign_key_check").fetchall(), [])
                    self.assertEqual(reopened.execute("PRAGMA integrity_check").fetchone()[0], "ok")

    def test_wal_online_backup_restores_committed_state_and_schema(self):
        for migration in ("0004_candidate_period_lock.sql", "0005_candidate_audit_outbox.sql",
                          "0006_candidate_bank_revisions.sql"):
            self.db.executescript((SCHEMA / migration).read_text())
        evidence = b"synthetic-evidence"
        evidence_hash = hashlib.sha256(evidence).hexdigest()
        with self.db:
            self.post(account="auditexpense", counter="cash")
            self.db.execute("INSERT INTO expense_document VALUES (?, ?, ?, ?, ?, ?)",
                            ("c", "doc", evidence_hash, "application/pdf", evidence, "now"))
            self.db.execute("INSERT INTO expense_extraction VALUES ('c','doc',1,'{}','now')")
            self.db.execute("INSERT INTO expense_review VALUES ('c','doc',1,1,'{}','now')")
            self.db.execute("INSERT INTO expense_posting VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            ("c", "doc", evidence_hash, 1, "j", "invoice", "vendor", "1", None))
            self.db.execute("INSERT INTO audit_outbox VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            ("c", "event", "journal:j", 1, "posted", "a" * 64, "blob/event", "2026-12-22T00:00:00Z", "pending", None))
            self.db.execute("INSERT INTO bank_leg VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            ("c", "revolut", "sandbox", "tx", "b" * 64, "leg", "account", -100, "SGD", 2, None, None, "transfer"))
            self.db.execute("INSERT INTO bank_transaction_revision VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            ("c", "revolut", "sandbox", "tx", "b" * 64, "blob/bank", "completed", None, None, "2026-12-22T00:00:00Z", 1))
        with tempfile.TemporaryDirectory() as directory:
            path = str(Path(directory) / "source.sqlite")
            backup_path = str(Path(directory) / "backup.sqlite")
            writer = sqlite3.connect(path)
            reader = sqlite3.connect(path)
            restored = sqlite3.connect(backup_path)
            try:
                self.db.backup(writer)
                self.assertEqual(writer.execute("PRAGMA journal_mode=WAL").fetchone()[0], "wal")
                for connection in (writer, reader, restored):
                    connection.execute("PRAGMA foreign_keys=ON")
                with writer:
                    writer.execute("INSERT INTO company VALUES ('committed', 'Committed', 'SGD', 2)")
                writer.execute("BEGIN IMMEDIATE")
                writer.execute("INSERT INTO company VALUES ('uncommitted', 'Pending', 'SGD', 2)")
                writer.execute("UPDATE audit_outbox SET stream_state='delivered', stream_receipt='receipt' WHERE event_id='event'")
                writer.execute("INSERT INTO bank_leg VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                               ("c", "revolut", "sandbox", "tx2", "c" * 64, "leg", "account", -20, "SGD", 2, None, None, "transfer"))
                writer.execute("INSERT INTO bank_transaction_revision VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                               ("c", "revolut", "sandbox", "tx2", "c" * 64, "blob/other", "completed", None, None, "2026-12-22T00:00:00Z", 1))
                # A separate reader's online backup sees committed WAL state only.
                reader.backup(restored)
                writer.rollback()
                restored.close()
                restored = sqlite3.connect(backup_path)
                restored.execute("PRAGMA foreign_keys=ON")
                self.assertEqual(fingerprint(restored), fingerprint(self.db))
                self.assertEqual(restored.execute("SELECT count(*) FROM journal_entry").fetchone()[0], 1)
                entry_id, saved_hash, saved_evidence = restored.execute("""SELECT p.entry_id, d.sha256, d.content
                    FROM expense_posting AS p JOIN expense_document AS d
                    ON d.company_id=p.company_id AND d.id=p.document_id
                    WHERE p.company_id='c' AND p.document_id='doc'""").fetchone()
                self.assertEqual((entry_id, saved_hash, saved_evidence), ("j", evidence_hash, evidence))
                self.assertEqual(hashlib.sha256(saved_evidence).hexdigest(), saved_hash)
                self.assertEqual(audit(restored), [])
                self.assertEqual(restored.execute("SELECT stream_state,stream_receipt FROM audit_outbox WHERE event_id='event'").fetchone(), ("pending", None))
                self.assertEqual(restored.execute("SELECT upstream_id,leg_id,amount_minor FROM bank_leg").fetchall(), [("tx", "leg", -100)])
                self.assertEqual(restored.execute("SELECT upstream_id,leg_count FROM bank_transaction_revision").fetchall(), [("tx", 1)])
                self.assertEqual(restored.execute("SELECT count(*) FROM company WHERE id='committed'").fetchone()[0], 1)
                self.assertEqual(restored.execute("SELECT count(*) FROM company WHERE id='uncommitted'").fetchone()[0], 0)
                self.assertEqual(restored.execute("PRAGMA foreign_key_check").fetchall(), [])
                self.assertEqual(restored.execute("PRAGMA integrity_check").fetchone()[0], "ok")
            finally:
                writer.close()
                reader.close()
                restored.close()


if __name__ == "__main__":
    unittest.main()
