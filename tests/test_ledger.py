import csv
import json
import os
import sqlite3
import stat
import subprocess
import sys
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import date, timedelta
from pathlib import Path

from pydantic import ValidationError
from sqlalchemy.exc import IntegrityError, OperationalError

from zeoerp.ledger import BooksError, Ledger, PostingConflict
from zeoerp.ledger.exports import write_account_ledger, write_trial_balance
from zeoerp.ledger.models import MAX_MINOR, AccountDraft, Company, EntryRequest, ReversalRequest


EARLY = date(2026, 11, 20)
LATE = date(2026, 11, 21)


def posting(key="opening", *, debit="cash", credit="equity", amount=500, day=EARLY, description="Opening"):
    return {
        "request_key": key, "accounting_date": day, "description": description, "currency": "SGD", "scale": 2,
        "lines": [
            {"account_id": debit, "side": "debit", "currency": "SGD", "scale": 2, "amount": amount},
            {"account_id": credit, "side": "credit", "currency": "SGD", "scale": 2, "amount": amount},
        ],
    }


class LedgerTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name)
        self.path = self.directory / "new books #1?.sqlite"
        self.book = Ledger(self.path)
        self.book.initialize()
        self.company("sample")
        self.company("other")

    def company(self, company_id):
        self.book.create_company(Company(id=company_id, name="Example", base_currency="SGD", base_scale=2))
        for account_id, code, name, kind in (
            ("cash", "1000", "Cash", "asset"), ("equity", "3000", "Equity", "equity"),
            ("expense", "6000", "=Example, café", "expense"), ("payable", "2000", "Payable", "liability"),
        ):
            self.book.create_account(company_id, AccountDraft(id=account_id, code=code, name=name, type=kind))

    def test_schema_revision_and_existing_files(self):
        self.book.initialize()
        self.assertEqual(stat.S_IMODE(self.path.stat().st_mode), 0o600)
        self.assertEqual(self.book.trial_balance("sample", EARLY).debit_base, 0)
        self.assertEqual(self.book.account_ledger("sample", "cash", EARLY).movements, ())
        foreign = self.directory / "commerce.sqlite"
        with sqlite3.connect(foreign) as connection:
            connection.execute("CREATE TABLE commerce (id INTEGER)")
        before = foreign.read_bytes()
        with self.assertRaises(BooksError):
            Ledger(foreign).initialize()
        self.assertEqual(foreign.read_bytes(), before)
        missing = self.directory / "missing.sqlite"
        with self.assertRaises(OperationalError) as failure:
            Ledger(missing).trial_balance("sample", EARLY)
        self.assertIn("unable to open database file", str(failure.exception))
        self.assertFalse(missing.exists())
        with self.book.store.transaction(write=True) as connection:
            connection.exec_driver_sql("UPDATE alembic_version SET version_num = 'future'")
        before = self.path.read_bytes()
        with self.assertRaises(BooksError):
            self.book.initialize()
        with self.assertRaises(BooksError):
            self.book.trial_balance("sample", EARLY)
        self.assertEqual(self.path.read_bytes(), before)

    def test_post_reverse_archive_restart_and_company_isolation(self):
        opening = EntryRequest(**posting())
        start = self.book.post("sample", opening)
        self.assertEqual((start.sequence, self.book.post("other", opening).sequence), (1, 1))
        request = EntryRequest(**posting("bill", debit="expense", credit="payable", amount=120))
        expense = self.book.post("sample", request)
        balance = self.book.trial_balance("sample", EARLY)
        self.assertEqual((balance.debit_base, balance.credit_base), (620, 620))
        self.assertEqual(self.book.trial_balance("other", EARLY).debit_base, 500)
        renamed = self.book.rename_account("sample", "expense", "Revised expenses")
        self.assertEqual(renamed.name, "Revised expenses")
        archived = self.book.archive_account("sample", "expense")
        self.assertIsNotNone(archived.archived_at)
        self.assertEqual(archived.archived_at.utcoffset(), timedelta(0))
        self.assertEqual(self.book.archive_account("sample", "expense"), archived)
        with self.assertRaises(BooksError):
            self.book.post("sample", request.model_copy(update={"request_key": "another"}))
        with self.assertRaises(PostingConflict):
            self.book.post("sample", request.model_copy(update={"description": "Changed"}))
        reversal = ReversalRequest(
            original_id=expense.id, request_key="undo", accounting_date=LATE, description="Credit note",
        )
        with self.assertRaises(BooksError):
            self.book.reverse("other", reversal)
        undone = self.book.reverse("sample", reversal)
        self.assertEqual(undone.sequence, 3)

        reopened = Ledger(self.path)
        self.assertEqual(reopened.post("sample", opening), start)
        self.assertEqual(reopened.post("sample", request), expense)
        self.assertEqual(reopened.reverse("sample", reversal), undone)
        with self.assertRaises(PostingConflict):
            reopened.reverse("sample", reversal.model_copy(update={"request_key": "another-undo"}))
        with self.assertRaises(PostingConflict):
            reopened.reverse("sample", reversal.model_copy(update={"description": "Changed reversal"}))
        totals = {row.account.id: row.balance_base for row in reopened.trial_balance("sample", LATE).accounts}
        self.assertEqual(totals, {"cash": 500, "equity": -500, "expense": 0, "payable": 0})
        self.assertEqual(reopened.trial_balance("sample", EARLY).debit_base, 620)
        movements = reopened.account_ledger("sample", "expense", LATE).movements
        self.assertEqual([row.running_base for row in movements], [120, 0])
        self.assertEqual([row.entry_id for row in movements], [expense.id, undone.id])

    def test_exact_amounts_currencies_and_wrong_company(self):
        for value in (5.0, True, "500", 0, -1, MAX_MINOR + 1):
            payload = posting(amount=value)
            with self.subTest(value=value), self.assertRaises(ValidationError):
                EntryRequest(**payload)
        for value in (0, "20261120", "2026-11-20T00:00:00", "2026-02-30"):
            payload = posting(day=value)
            with self.subTest(day=value), self.assertRaises(ValidationError):
                EntryRequest(**payload)
        self.book.create_account("other", AccountDraft(id="foreign", code="9999", name="Foreign", type="income"))
        with self.assertRaises(BooksError):
            self.book.post("sample", EntryRequest(**posting(credit="foreign")))

        payload = posting()
        payload["lines"][1]["amount"] = 499
        with self.assertRaises(BooksError):
            self.book.post("sample", EntryRequest(**payload))
        payload["lines"][1].update(amount=500, currency="USD")
        with self.assertRaises(BooksError):
            self.book.post("sample", EntryRequest(**payload))
        payload.update(currency="USD", valuation_note="Reviewed conversion")
        for line in payload["lines"]:
            line["currency"] = "USD"
        with self.assertRaises(BooksError):
            self.book.post("sample", EntryRequest(**payload))
        payload["lines"][0]["base_amount"] = 610
        payload["lines"][1]["base_amount"] = 611
        with self.assertRaises(BooksError):
            self.book.post("sample", EntryRequest(**payload))
        payload["lines"][1]["base_amount"] = 610
        del payload["valuation_note"]
        with self.assertRaises(BooksError):
            self.book.post("sample", EntryRequest(**payload))
        payload["valuation_note"] = "Reviewed conversion"
        accepted = self.book.post("sample", EntryRequest(**payload))
        self.assertEqual((accepted.sequence, accepted.currency, accepted.base_currency), (1, "USD", "SGD"))
        self.assertEqual((accepted.lines[0].amount, accepted.lines[0].base_amount), (500, 610))

    def test_exact_balances_beyond_one_sqlite_integer(self):
        payload = posting(amount=MAX_MINOR)
        payload["lines"] *= 2
        saved = self.book.post("sample", EntryRequest(**payload))
        self.assertEqual(len(saved.lines), 4)
        self.assertEqual(self.book.trial_balance("sample", EARLY).debit_base, 2 * MAX_MINOR)

    def test_concurrent_post_retry_and_payload_conflict(self):
        barrier = threading.Barrier(3)
        normal = EntryRequest(**posting())
        changed = normal.model_copy(update={"description": "Race"})
        self.book.post("sample", normal)

        def post(request):
            barrier.wait(timeout=10)
            try:
                return Ledger(self.path).post("sample", request).sequence
            except PostingConflict:
                return "conflict"

        with ThreadPoolExecutor(max_workers=3) as pool:
            futures = [pool.submit(post, request) for request in (normal, normal, changed)]
            self.assertEqual([future.result(timeout=20) for future in futures], [1, 1, "conflict"])

        new = normal.model_copy(update={"request_key": "fresh"})
        barrier = threading.Barrier(3)
        with ThreadPoolExecutor(max_workers=3) as pool:
            futures = [pool.submit(post, new) for _ in range(3)]
            self.assertEqual([future.result(timeout=20) for future in futures], [2, 2, 2])
        self.assertEqual(self.book.trial_balance("sample", LATE).debit_base, 1000)

    def test_direct_writes_and_failed_finalization_roll_back(self):
        saved = self.book.post("sample", EntryRequest(**posting()))
        writes = (
            ("UPDATE journal_entry SET description = 'changed'", ()),
            ("DELETE FROM journal_entry", ()),
            ("UPDATE journal_line SET amount = amount + 1", ()),
            ("DELETE FROM journal_line", ()),
            ("UPDATE company SET base_currency = 'USD' WHERE id = 'sample'", ()),
            ("UPDATE account SET type = 'income' WHERE company_id = 'sample' AND id = 'cash'", ()),
            ("DELETE FROM account WHERE company_id = 'sample' AND id = 'cash'", ()),
            ("UPDATE account SET archived_at = 'invalid' WHERE company_id = 'sample' AND id = 'cash'", ()),
            ("UPDATE account SET archived_at = '12:30:00' WHERE company_id = 'sample' AND id = 'cash'", ()),
            ("UPDATE account SET archived_at = '2026-02-30T12:30:00.000000+00:00' WHERE id = 'cash'", ()),
            ("INSERT OR REPLACE INTO company SELECT * FROM company WHERE id = 'sample'", ()),
            ("INSERT OR REPLACE INTO journal_entry SELECT * FROM journal_entry", ()),
            ("INSERT INTO journal_line VALUES ('sample', ?, 3, 'cash', 'SGD', 2, 'debit', 1, 1)", (saved.id,)),
            ("INSERT INTO journal_line VALUES ('sample', 'orphan', 1, 'cash', 'SGD', 2, 'debit', 1, 1)", ()),
        )
        for sql, parameters in writes:
            with self.subTest(sql=sql), self.assertRaises(IntegrityError):
                with self.book.store.transaction(write=True) as connection:
                    connection.exec_driver_sql(sql, parameters)

        with self.assertRaisesRegex(IntegrityError, "unbalanced"):
            with self.book.store.transaction(write=True) as connection:
                connection.exec_driver_sql("""
                    INSERT INTO journal_line VALUES
                        ('sample', 'bad', 1, 'cash', 'SGD', 2, 'debit', 4, 4),
                        ('sample', 'bad', 2, 'equity', 'SGD', 2, 'credit', 5, 5)
                """)
                connection.exec_driver_sql("""
                    INSERT INTO journal_entry
                    SELECT company_id, 'bad', 'bad', payload_digest, accounting_date, description,
                           posted_at, 2, NULL, currency, scale, base_currency, base_scale, valuation_note
                    FROM journal_entry WHERE id = ?
                """, (saved.id,))
        with self.assertRaisesRegex(IntegrityError, "exactly oppose"):
            with self.book.store.transaction(write=True) as connection:
                connection.exec_driver_sql("""
                    INSERT INTO journal_line
                    SELECT company_id, 'fake', number, account_id, currency, scale, side, amount, base_amount
                    FROM journal_line WHERE entry_id = ?
                """, (saved.id,))
                connection.exec_driver_sql("""
                    INSERT INTO journal_entry
                    SELECT company_id, 'fake', 'fake', payload_digest, accounting_date, description,
                           posted_at, 2, id, currency, scale, base_currency, base_scale, valuation_note
                    FROM journal_entry WHERE id = ?
                """, (saved.id,))
        with self.book.store.transaction() as connection:
            self.assertEqual(connection.exec_driver_sql("SELECT count(*) FROM journal_line").scalar_one(), 2)
        next_entry = self.book.post("sample", EntryRequest(**posting("next")))
        self.assertEqual(next_entry.sequence, 2)

    def test_reversals_cannot_predate_original_at_either_boundary(self):
        original = self.book.post("sample", EntryRequest(**posting(day=LATE)))
        request = ReversalRequest(
            original_id=original.id, request_key="reversal", accounting_date=EARLY, description="Early reversal",
        )
        with self.assertRaisesRegex(BooksError, "cannot predate"):
            self.book.reverse("sample", request)
        with self.assertRaisesRegex(IntegrityError, "cannot predate"):
            with self.book.store.transaction(write=True) as connection:
                connection.exec_driver_sql("""
                    INSERT INTO journal_line
                    SELECT company_id, 'early', number, account_id, currency, scale,
                           CASE side WHEN 'debit' THEN 'credit' ELSE 'debit' END, amount, base_amount
                    FROM journal_line WHERE entry_id = ?
                """, (original.id,))
                connection.exec_driver_sql("""
                    INSERT INTO journal_entry
                    SELECT company_id, 'early', 'early', payload_digest, ?, description,
                           posted_at, 2, id, currency, scale, base_currency, base_scale, valuation_note
                    FROM journal_entry WHERE id = ?
                """, (EARLY.isoformat(), original.id))
        self.assertEqual(self.book.trial_balance("sample", EARLY).debit_base, 0)
        self.assertEqual(self.book.account_ledger("sample", "cash", EARLY).movements, ())
        saved = self.book.reverse("sample", request.model_copy(update={"accounting_date": LATE}))
        self.assertEqual(saved.sequence, 2)
        self.assertEqual(
            [event.running_base for event in self.book.account_ledger("sample", "cash", LATE).movements],
            [500, 0],
        )

    def test_independent_csv_totals_and_dated_order(self):
        self.book.post("sample", EntryRequest(**posting(day=LATE, description="+A, café\nsecond line")))
        self.book.post("sample", EntryRequest(**posting("older", amount=120)))
        self.book.post("other", EntryRequest(**posting(amount=900)))
        reopened = Ledger(self.path)
        trial_path = self.directory / "trial.csv"
        with trial_path.open("w", encoding="utf-8", newline="") as output:
            write_trial_balance(reopened.trial_balance("sample", LATE), output)
        with trial_path.open(encoding="utf-8", newline="") as source:
            rows = list(csv.DictReader(source))
        self.assertEqual({row["company_id"] for row in rows}, {"sample"})
        self.assertEqual({row["schema_v1"] for row in rows}, {"zeoerp_trial_balance_v1"})
        self.assertEqual(sum(int(row["debit_base_minor"]) for row in rows), 620)
        self.assertEqual(sum(int(row["credit_base_minor"]) for row in rows), 620)
        self.assertIn("'=Example, café", {row["account_name"] for row in rows})

        account_path = self.directory / "account.csv"
        with account_path.open("w", encoding="utf-8", newline="") as output:
            write_account_ledger(reopened.account_ledger("sample", "cash", LATE), output)
        with account_path.open(encoding="utf-8", newline="") as source:
            movements = list(csv.DictReader(source))
        self.assertEqual([row["sequence"] for row in movements], ["2", "1"])
        self.assertEqual([row["running_base_minor"] for row in movements], ["120", "620"])
        self.assertEqual([row["debit_minor"] for row in movements], ["120", "500"])
        self.assertEqual(movements[1]["description"], "'+A, café\nsecond line")
        self.assertEqual({(row["currency"], row["scale"]) for row in movements}, {("SGD", "2")})

    def test_cli_normal_entry_point(self):
        root = Path(__file__).resolve().parents[1]
        command = [sys.executable, "-B", "-m", "zeoerp.ledger", "--books", str(self.path)]
        environment = {**os.environ, "PYTHONPATH": str(root / "src")}
        payload = posting()
        payload["accounting_date"] = EARLY.isoformat()
        posted = subprocess.run(
            [*command, "post", "sample", "-"], input=json.dumps(payload), env=environment,
            cwd=root, capture_output=True, text=True, check=True,
        )
        self.assertEqual(json.loads(posted.stdout)["sequence"], 1)
        report = subprocess.run(
            [*command, "account-ledger", "sample", "cash", "--through", LATE.isoformat(), "--format", "csv"],
            env=environment, cwd=root, capture_output=True, text=True, check=True,
        )
        self.assertEqual(list(csv.DictReader(report.stdout.splitlines()))[0]["running_base_minor"], "500")
