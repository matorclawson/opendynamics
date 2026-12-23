import csv
import io
import json
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import date
from http.client import HTTPConnection
from pathlib import Path
from unittest.mock import patch
from urllib.parse import urlencode, urlsplit
from zipfile import ZipFile

from alembic import command
from alembic.config import Config
from pypdf import PdfWriter

from zeoerp.ledger import BooksError, Ledger
from zeoerp.ledger.expense_reports import accountant_package, expense_csv, expense_report
from zeoerp.ledger.expenses import ExpenseBook, Review, ReviewedLine
from zeoerp.ledger.models import AccountDraft, Company, ReversalRequest
from zeoerp.ledger.workspace import Workspace, server

FIXTURES = Path(__file__).parent / "fixtures" / "expenses"
START = date(2026, 11, 1)
END = date(2026, 11, 30)


class ExpenseTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.path = Path(temporary.name) / "books.sqlite"
        self.ledger = Ledger(self.path)
        self.ledger.initialize()
        self.book = ExpenseBook(self.ledger.store)
        for company in ("sample", "other"):
            self.ledger.create_company(Company(id=company, name="Demo Example", base_currency="SGD", base_scale=2))
            self.ledger.create_account(company, AccountDraft(id="services", code="6100", name="Services", type="expense"))
            self.ledger.create_account(company, AccountDraft(id="payable", code="2100", name="Payables", type="liability"))

    def add(self, prefix, company="sample"):
        source = next(FIXTURES.glob(f"{prefix}-*"))
        identifier, _ = self.book.import_document(company, source.name, source.read_bytes())
        return identifier

    def review(self, identifier, **changes):
        row = self.book.inspect("sample", identifier)
        fields = {
            "extraction_version": row["extraction_version"], "vendor": "Example Fixture Vendor",
            "invoice_number": "SYN-100", "accounting_date": START, "currency": "SGD", "scale": 2,
            "total": 10900, "net": 10000, "tax": 900,
            "expense_account": "services", "counter_account": "payable",
        }
        fields.update(changes)
        version = self.book.save_review("sample", identifier, row["version"] or 0, Review(**fields))
        return version, row["sha256"]

    def test_text_pdf_exact_duplicate_and_immutable_first_post(self):
        identifier = self.add("01")
        snapshot = self.book.inspect("sample", identifier)
        self.assertEqual(snapshot["extraction"].state, "suggested")
        self.assertEqual(
            {field: hint.value for field, hint in snapshot["extraction"].fields.items()},
            {"vendor": "Example Fixture Vendor", "invoice_number": "SYN-100", "date": "2026-11-01",
             "currency": "SGD", "net": "100.00", "tax": "9.00", "total": "109.00"},
        )
        self.assertEqual(snapshot["extraction"].items[0].page, 1)
        self.assertEqual(self.add("02"), identifier)
        self.assertEqual(len(self.book.inspect("sample", identifier)["sources"]), 2)
        self.assertEqual(self.ledger.trial_balance("sample", END).debit_base, 0)
        version, digest = self.review(identifier, lines=(ReviewedLine(description="Service", net=10000),))
        with self.assertRaisesRegex(BooksError, "hash"):
            self.book.confirm("sample", identifier, version, "0" * 64)
        journal = self.book.confirm("sample", identifier, version, digest)
        reopened = ExpenseBook(Ledger(self.path).store)
        self.assertEqual(reopened.confirm("sample", identifier, version, digest), journal)
        with self.assertRaisesRegex(BooksError, "different review"):
            reopened.confirm("sample", identifier, version + 1, digest)
        self.assertEqual(reopened.inspect("sample", identifier)["entry_id"], journal.id)
        self.assertEqual(self.ledger.trial_balance("sample", END).debit_base, 10900)
        self.assertNotEqual(self.add("01", "other"), identifier)
        with self.assertRaises(BooksError):
            reopened.original("other", identifier)

    def test_business_duplicate_and_credit(self):
        identifier = self.add("01")
        invoice = self.book.confirm("sample", identifier, *self.review(identifier))
        duplicate = self.add("03")
        confirmation = self.review(duplicate, vendor="example  fixture vendor")
        self.assertEqual(self.book.inspect("sample", duplicate)["state"], "duplicate")
        with self.assertRaisesRegex(BooksError, "Duplicate"):
            self.book.confirm("sample", duplicate, *confirmation)
        self.book.dismiss("sample", duplicate, "Same invoice in another file")
        credit = self.add("06")
        result = self.book.confirm("sample", credit, *self.review(
            credit, kind="credit", invoice_number="SYN-C100", original_invoice="SYN-100",
            accounting_date=date(2026, 11, 4),
        ))
        self.assertEqual(result.lines[0].account_id, "payable")
        self.assertEqual(result.lines[1].account_id, "services")
        report = expense_report(self.book, "sample", START, END)
        self.assertEqual(list(report["base"].values()), [0])
        self.assertEqual([row["entry_id"] for row in report["rows"]], [invoice.id, result.id])
        export = list(csv.DictReader(io.StringIO(expense_csv(report))))
        self.assertEqual(sum(int(row["expense_base_minor"]) for row in export), 0)

    def test_effective_credit_limits_across_reversal_chains(self):
        identifier = self.add("01")
        invoice = self.book.confirm("sample", identifier, *self.review(identifier))
        credit = self.add("06")
        credited = self.book.confirm("sample", credit, *self.review(
            credit, kind="credit", invoice_number="SYN-C100", original_invoice="SYN-100",
        ))

        def reverse(entry, key, day=6):
            return self.ledger.reverse("sample", ReversalRequest(
                request_key=key, original_id=entry.id, accounting_date=date(2026, 11, day),
                description="Synthetic correction",
            ))

        with self.assertRaisesRegex(BooksError, "active credit notes"):
            reverse(invoice, "invoice-with-credit")
        undo_credit = reverse(credited, "credit-reversal")

        source = next(FIXTURES.glob("06-*")).read_bytes()
        replacement, _ = self.book.import_document("sample", "replacement.pdf", source + b"\n% synthetic copy\n")
        replaced = self.book.confirm("sample", replacement, *self.review(
            replacement, kind="credit", invoice_number="SYN-C101", original_invoice="SYN-100",
            accounting_date=date(2026, 11, 7),
        ))
        with self.assertRaisesRegex(BooksError, "effective invoice balance"):
            reverse(undo_credit, "over-limit-reactivation", day=8)
        reverse(replaced, "replacement-credit-reversal", day=8)
        undo_invoice = reverse(invoice, "invoice-reversal", day=9)
        with self.assertRaisesRegex(BooksError, "effective invoice balance"):
            reverse(undo_credit, "credit-with-reversed-invoice", day=10)
        reverse(undo_invoice, "invoice-reinstated", day=10)
        reverse(undo_credit, "credit-reinstated", day=11)
        with self.assertRaisesRegex(BooksError, "active credit notes"):
            reverse(reverse(undo_invoice, "invoice-reinstated", day=10), "reinstated-invoice-reversal", day=12)
        report = expense_report(self.book, "sample", START, END)
        self.assertEqual(list(report["base"].values()), [0])

    def test_uncertain_and_invalid_input_retains_original(self):
        for prefix, state in (("04", "suggested"), ("05", "suggested"), ("07", "manual"), ("08", "error"), ("09", "manual")):
            with self.subTest(prefix=prefix):
                identifier = self.add(prefix)
                row = self.book.inspect("sample", identifier)
                self.assertEqual(row["extraction"].state, state)
                if prefix == "04":
                    self.assertNotIn("currency", row["extraction"].fields)
                if prefix == "05":
                    self.assertIn("Net plus tax does not equal total", row["extraction"].issues)
                self.assertEqual(self.book.original("sample", identifier)[1], next(FIXTURES.glob(f"{prefix}-*")).read_bytes())
                self.assertEqual(row["state"], "pending")

        output = io.BytesIO()
        writer = PdfWriter()
        writer.add_blank_page(width=20, height=20)
        writer.encrypt("synthetic")
        writer.write(output)
        identifier, _ = self.book.import_document("sample", "encrypted fixture", output.getvalue())
        self.assertIn("Encrypted", self.book.inspect("sample", identifier)["extraction"].reason)
        self.assertEqual(self.ledger.trial_balance("sample", END).debit_base, 0)

    def test_stale_review_concurrent_confirmation_and_rollback(self):
        identifier = self.add("04")
        with self.assertRaisesRegex(BooksError, "Explain"):
            self.review(identifier)
        first = self.review(identifier, invoice_number="SYN-101", review_note="Confirmed SGD")
        self.book.retry_extraction("sample", identifier)
        with self.assertRaisesRegex(BooksError, "extraction changed"):
            self.book.confirm("sample", identifier, *first)
        second = self.review(identifier, invoice_number="SYN-101", review_note="Confirmed SGD", currency="USD")
        with self.assertRaisesRegex(BooksError, "valuation"):
            self.book.confirm("sample", identifier, *second)
        self.assertEqual(self.book.inspect("sample", identifier)["state"], "pending")
        self.assertEqual(self.ledger.trial_balance("sample", END).debit_base, 0)
        third = self.review(
            identifier, invoice_number="SYN-101", review_note="Confirmed SGD",
            total=1500, net=1500, tax=0,
        )
        barrier = threading.Barrier(3)

        def confirm():
            barrier.wait(timeout=10)
            return ExpenseBook(Ledger(self.path).store).confirm("sample", identifier, *third)

        with ThreadPoolExecutor(max_workers=3) as pool:
            tasks = [pool.submit(confirm) for _ in range(3)]
            ids = {task.result(timeout=25).id for task in tasks}
        self.assertEqual(len(ids), 1)
        self.assertEqual(self.ledger.trial_balance("sample", END).debit_base, 1500)

    def test_failed_link_rolls_back_the_inserted_journal(self):
        identifier = self.add("01")
        confirmation = self.review(identifier)
        original = ExpenseBook._post_review

        def fail_link(connection, company, document, version, review):
            original(connection, company, document, version, review)
            connection.exec_driver_sql(
                "INSERT INTO expense_dismissal VALUES (?, 'missing', 'synthetic failure', '2026-11-21')",
                (company,),
            )

        with patch.object(ExpenseBook, "_post_review", side_effect=fail_link):
            with self.assertRaisesRegex(BooksError, "FOREIGN KEY"):
                self.book.confirm("sample", identifier, *confirmation)
        self.assertEqual(self.ledger.trial_balance("sample", END).debit_base, 0)
        self.assertIsNone(self.book.inspect("sample", identifier)["entry_id"])
        self.assertEqual(self.book.confirm("sample", identifier, *confirmation).sequence, 1)

    def test_explicit_ledger_upgrade_preserves_company(self):
        from zeoerp.ledger import store

        path = self.path.with_name("v1.sqlite")
        path.touch()
        ledger = Ledger(path)
        config = Config()
        config.set_main_option("script_location", str(Path(store.__file__).with_name("migrations")))
        with ledger.store._transaction(write=True) as connection:
            config.attributes["connection"] = connection
            command.upgrade(config, "0001_books")
            connection.exec_driver_sql("INSERT INTO company VALUES ('prior', 'Prior company', 'SGD', 2)")
        with self.assertRaisesRegex(BooksError, "Run init"):
            ledger.trial_balance("prior", END)
        ledger.initialize()
        self.assertEqual(ledger.trial_balance("prior", END).company.name, "Prior company")
        self.assertEqual(ExpenseBook(ledger.store).list_documents("prior"), [])

    def test_accountant_snapshot_and_reversal_report(self):
        identifier = self.add("01")
        journal = self.book.confirm("sample", identifier, *self.review(identifier))
        self.add("07")
        self.add("03", "other")
        self.ledger.reverse("sample", ReversalRequest(
            request_key="undo", original_id=journal.id, accounting_date=date(2026, 11, 5), description="Correction",
        ))
        amount = list(expense_report(self.book, "sample", START, END)["base"].values())
        self.assertEqual(amount, [0])
        with ZipFile(io.BytesIO(accountant_package(self.book, "sample", START, END))) as package:
            checklist = json.loads(package.read("checklist.json"))
            self.assertEqual(checklist["status"], "owner_and_accountant_review_required")
            self.assertEqual(checklist["documents_pending"], 1)
            records = list(csv.DictReader(io.StringIO(package.read("document-register.csv").decode())))
            self.assertEqual(len(records), 2)
            journal_rows = list(csv.DictReader(io.StringIO(package.read("journal.csv").decode())))
            self.assertEqual(len(journal_rows), 4)
            self.assertEqual({row["base_currency"] for row in journal_rows}, {"SGD"})
            self.assertEqual(len(package.namelist()), 5)

    def test_browser_upload_review_and_post(self):
        workspace = Workspace(self.ledger, "sample", "synthetic-token")
        listener = server(workspace, 0)
        worker = threading.Thread(target=listener.serve_forever, daemon=True)
        worker.start()
        self.addCleanup(listener.server_close)
        self.addCleanup(listener.shutdown)
        self.addCleanup(worker.join, 0.1)

        def request(method, path, body=None, headers=None):
            connection = HTTPConnection("127.0.0.1", listener.server_port, timeout=20)
            try:
                connection.request(method, path, body=body, headers=headers or {})
                response = connection.getresponse()
                return response.status, dict(response.getheaders()), response.read()
            finally:
                connection.close()

        self.assertEqual(request("GET", "/", headers={"Host": "other.test"})[0], 400)
        self.assertIn(b"Add an expense document", request("GET", "/")[2])
        fixture = next(FIXTURES.glob("01-*")).read_bytes()
        self.assertEqual(request("POST", "/upload", fixture)[0], 400)
        status, _, body = request("POST", "/upload", fixture, {
            "X-Books-Token": "synthetic-token", "X-Original-Label": "fake%20%3Ctag%3E.pdf",
        })
        self.assertEqual(status, 200)
        location = json.loads(body)["location"]
        identifier = urlsplit(location).query.split("&")[0].partition("=")[2]
        html = request("GET", location)[2]
        self.assertIn(b"fake &lt;tag&gt;.pdf", html)
        self.assertIn(b"Example Fixture Vendor", html)
        self.assertNotIn(b"fake <tag>.pdf", html)
        self.assertEqual(request("GET", f"/original?id={identifier}")[2], fixture)

        fields = {
            "token": "synthetic-token", "action": "review", "id": identifier, "previous": "0",
            "extraction": "1", "kind": "invoice", "vendor": "Example Fixture Vendor", "invoice_number": "SYN-100",
            "date": "2026-11-01", "currency": "SGD", "scale": "2", "net": "100", "tax": "9", "total": "109",
            "expense_account": "services", "counter_account": "payable",
        }
        headers = {"Content-Type": "application/x-www-form-urlencoded"}
        self.assertEqual(request("POST", "/action", urlencode(fields), headers)[0], 303)
        state = self.book.inspect("sample", identifier)
        self.assertEqual(state["state"], "pending")
        self.assertEqual(self.ledger.trial_balance("sample", END).debit_base, 0)
        confirmation = {"token": "synthetic-token", "action": "confirm", "id": identifier,
                        "version": state["version"], "digest": state["sha256"]}
        self.assertEqual(request("POST", "/action", urlencode(confirmation), headers)[0], 303)
        self.assertIn(b"Posted journal", request("GET", location)[2])
        self.assertEqual(self.ledger.trial_balance("sample", END).debit_base, 10900)
        self.assertEqual(request("GET", "/download?export=accountant&start=2026-11-01&end=2026-11-30")[0], 200)
