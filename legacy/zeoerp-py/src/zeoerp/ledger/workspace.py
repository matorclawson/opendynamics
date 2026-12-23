"""Single-owner local expense and bookkeeping workspace."""

import argparse
import json
import re
import secrets
from datetime import date
from functools import partial
from html import escape
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import StringIO
from pathlib import Path
from typing import cast
from urllib.parse import parse_qs, unquote, urlencode, urlsplit

from pydantic import TypeAdapter
from sqlalchemy.exc import SQLAlchemyError

from .expense_pdf import MAX_DOCUMENT_BYTES
from .expense_reports import accountant_package, expense_csv, expense_report
from .expenses import ExpenseBook, Review, ReviewedLine
from .exports import write_account_ledger, write_trial_balance
from .models import MAX_MINOR, AccountDraft, AccountType, AccountingDate, EntryRequest, Label, ReversalRequest
from .service import Ledger
from .store import BooksError

HOST = "127.0.0.1"
FORM_LIMIT = 262_144
LABEL: TypeAdapter[str] = TypeAdapter(Label)
DATE: TypeAdapter[date] = TypeAdapter(AccountingDate)
TYPE_LABELS = {kind.value: kind.value.title() for kind in AccountType}
NAV = {"/": "Expenses", "/ledger": "Ledger", "/reports": "Reports", "/accountant": "Accountant handoff"}


def h(value) -> str:
    return escape("" if value is None else str(value), quote=True)


def url(path: str, **params) -> str:
    return path + ("?" + urlencode(params) if params else "")


def money(amount: int, scale: int) -> str:
    digits = str(abs(amount)).zfill(scale + 1)
    number = f"{digits[:-scale]}.{digits[-scale:]}" if scale else digits
    return ("−" if amount < 0 else "") + number


def minor(value: str, scale: int) -> int | None:
    if not value:
        return None
    if not 0 <= scale <= 9 or not re.fullmatch(r"[0-9]{1,19}(?:\.[0-9]{1,9})?", value):
        raise BooksError("Enter a nonnegative decimal amount without a currency symbol")
    integer, _, fraction = value.partition(".")
    if len(fraction) > scale:
        raise BooksError("An amount has more decimal places than the selected scale")
    parsed = int(integer + fraction.ljust(scale, "0"))
    if parsed > MAX_MINOR:
        raise BooksError("An amount exceeds the supported limit")
    return parsed


def input_field(label: str, name: str, value="", *, kind="text", required=False) -> str:
    return (
        f'<label>{h(label)}<input name="{h(name)}" type="{h(kind)}" value="{h(value)}"'
        f'{" required" if required else ""}></label>'
    )


def select_field(label: str, name: str, values: dict, selected="") -> str:
    options = ['<option value="">Select…</option>']
    for key, description in values.items():
        marker = " selected" if key == selected else ""
        options.append(f'<option value="{h(key)}"{marker}>{h(description)}</option>')
    return f'<label>{h(label)}<select name="{h(name)}" required>{"".join(options)}</select></label>'


def table(headers, rows, empty: str) -> str:
    header = "".join(f'<th scope="col">{h(label)}</th>' for label in headers)
    body = "".join(f"<tr>{''.join(f'<td>{value}</td>' for value in row)}</tr>" for row in rows)
    if not body:
        return f'<p class="muted">{h(empty)}</p>'
    return f'<div class="table-wrap"><table><thead><tr>{header}</tr></thead><tbody>{body}</tbody></table></div>'


def panel(title: str, body: str) -> str:
    return f'<section class="panel"><h2>{h(title)}</h2>{body}</section>'


def _document_link(row: dict) -> str:
    return f'<a href="{h(url("/document", id=row["id"]))}">{h(row["sources"][0]["label"])}</a>'


class Workspace:
    def __init__(self, ledger: Ledger, company: str, token: str):
        self.ledger = ledger
        self.expenses = ExpenseBook(ledger.store)
        self.company = company
        self.token = token

    def page(self, path: str, title: str, content: str) -> str:
        company = self.ledger.trial_balance(self.company, date.min).company
        nav = "".join(
            f'<a href="{dest}"{" aria-current=\"page\"" if path == dest else ""}>{label}</a>'
            for dest, label in NAV.items()
        )
        return (
            '<!doctype html><html lang="en"><head><meta charset="utf-8">'
            '<meta name="viewport" content="width=device-width, initial-scale=1">'
            f'<title>{h(title)} · Zeoerp</title><link rel="stylesheet" href="/workspace.css">'
            '<script defer src="/workspace.js"></script></head><body><header><div class="header-inner">'
            f'<span class="brand">Zeoerp</span><nav aria-label="Main">{nav}</nav>'
            f'<span class="company">{h(company.name)} · {h(company.base_currency)}</span>'
            f'</div></header><main><h1>{h(title)}</h1>{content}</main></body></html>'
        )

    def form(self, action: str, body: str, button: str, *, secondary=False, **hidden) -> str:
        values = {"token": self.token, "action": action, **hidden}
        inputs = "".join(f'<input type="hidden" name="{h(name)}" value="{h(value)}">' for name, value in values.items())
        style = ' class="secondary"' if secondary else ""
        return f'<form method="post" action="/action">{inputs}{body}<button{style}>{h(button)}</button></form>'

    def index(self) -> str:
        upload = (
            '<form id="upload"><label>Original PDF, PNG, or JPEG'
            '<input type="file" name="original" accept=".pdf,.png,.jpeg,.jpg" required></label>'
            f'<input type="hidden" name="token" value="{h(self.token)}">'
            '<button>Save and read</button><p id="upload-status" role="status"></p></form>'
            '<p class="muted">Up to 8 MiB. You review the details before any journal posts.</p>'
        )
        documents = self.expenses.list_documents(self.company)
        rows = (
            (_document_link(row), h(row["state"].title()), h(row["extraction"].state.title()), h(row["received_at"][:10]))
            for row in documents
        )
        return self.page("/", "Expenses", panel("Add an expense document", upload)
                         + panel("Document register", table(("Original", "Status", "Extraction", "Received"), rows, "No documents.")))

    def document(self, identifier: str, duplicate: bool) -> str:
        row = self.expenses.inspect(self.company, identifier)
        extraction = row["extraction"]
        source = _document_link(row)
        description = (
            f'<p>{source} · {h(row["state"].title())} · {row["size"]:,} bytes</p>'
            f'<p><a class="button secondary" href="{h(url("/original", id=identifier))}">Download original</a></p>'
            f'<p class="muted">SHA-256 <code>{h(row["sha256"])}</code></p>'
        )
        if duplicate:
            description += '<p class="notice">These exact bytes are already registered. The new source was recorded on this document.</p>'
        if row["entry_id"]:
            description += f'<p>Posted journal <code>{h(row["entry_id"])}</code></p>'
        if row["dismissal_reason"]:
            description += f'<p>Dismissed. {h(row["dismissal_reason"])}</p>'
        evidence = []
        for field, entry in extraction.fields.items():
            evidence.append((h(field.replace("_", " ").title()), h(entry.value), h(entry.page),
                             h(entry.confidence), h(entry.evidence)))
            evidence.extend((h(field), h(choice.value), h(choice.page), h(choice.confidence), h(choice.evidence))
                            for choice in extraction.alternatives.get(field, ()))
        evidence.extend(("Line item", h(item.value), h(item.page), h(item.confidence), h(item.evidence))
                        for item in extraction.items)
        proposals = (
            f'<p class="muted">{h(extraction.method)} · {h(extraction.state)} · pass {row["extraction_version"]}</p>'
            + (f'<p class="notice">{h(extraction.reason)}</p>' if extraction.reason else "")
            + "".join(f'<p class="notice">{h(issue)}</p>' for issue in extraction.issues)
            + table(("Field", "Proposed", "Page", "Confidence", "Evidence"), evidence, "No values proposed.")
        )
        body = panel("Original", description) + panel("Extracted proposals", proposals)
        if row["state"] in ("pending", "duplicate"):
            body += panel("Owner review", self.review_form(row))
            version = row["version"]
            if row["state"] == "duplicate":
                body += '<p class="notice">This vendor and document number already has a journal. The duplicate is held.</p>'
            elif version and row["review"].extraction_version == row["extraction_version"]:
                amount = money(row["review"].total, row["review"].scale)
                body += panel("Confirm and post", self.form(
                    "confirm", f'<p>Post review {version} for {h(amount)} {h(row["review"].currency)}.</p>',
                    "Confirm and post", id=identifier, version=version, digest=row["sha256"],
                ))
            body += '<div class="grid">'
            body += panel("Read the original again", self.form("extract", "", "Retry extraction", secondary=True, id=identifier))
            body += panel("Dismiss without posting", self.form(
                "dismiss", input_field("Reason", "reason", required=True), "Dismiss document", secondary=True, id=identifier,
            )) + "</div>"
        elif row["review"]:
            posted = row["review"]
            body += panel("Saved review", table(
                ("Vendor", "Number", "Amount", "Expense account", "Counter-account"),
                [(h(posted.vendor), h(posted.invoice_number), h(f"{money(posted.total, posted.scale)} {posted.currency}"),
                  h(posted.expense_account), h(posted.counter_account))], "No reviewed values.",
            ))
        return self.page("/", "Expense document", body)

    def review_form(self, row: dict) -> str:
        extraction = row["extraction"]
        review = row["review"]
        chart = self.ledger.trial_balance(self.company, date.min)
        choices = {item.account.id: f"{item.account.code} · {item.account.name}" for item in chart.accounts
                   if item.account.archived_at is None and item.account.type == "expense"}
        counters = {item.account.id: f"{item.account.code} · {item.account.name}" for item in chart.accounts
                    if item.account.archived_at is None and item.account.type in ("asset", "liability")}

        def value(field, default=""):
            draft = extraction.fields.get(field)
            if review:
                return getattr(review, "accounting_date" if field == "date" else field)
            return draft.value if draft and draft.confidence == "labeled" else default

        currency = value("currency")
        scale = review.scale if review else (chart.company.base_scale if currency == chart.company.base_currency else "")
        kind = value("kind", "invoice")
        fields = '<div class="fields">' + "".join((
            select_field("Document type", "kind", {"invoice": "Invoice", "credit": "Credit note"}, kind),
            input_field("Vendor", "vendor", value("vendor"), required=True),
            input_field("Invoice or credit note number", "invoice_number", value("invoice_number"), required=True),
            input_field("Accounting date", "date", value("date"), kind="date", required=True),
            input_field("Original invoice number for a credit", "original_invoice", value("original_invoice")),
            input_field("Currency", "currency", currency, required=True),
            input_field("Minor unit scale", "scale", scale, kind="number", required=True),
        ))
        for name in ("net", "tax", "total"):
            amount = value(name)
            if review and amount is not None:
                amount = money(amount, review.scale)
            fields += input_field(name.title(), name, amount, required=name == "total")
        fields += select_field("Expense account", "expense_account", choices, review.expense_account if review else "")
        fields += select_field("Cash or payable account", "counter_account", counters, review.counter_account if review else "")
        base = money(review.base_total, chart.company.base_scale) if review and review.base_total is not None else ""
        fields += input_field(f"Base total in {chart.company.base_currency} for foreign currency", "base_total", base)
        fields += input_field("Valuation note for foreign currency", "valuation_note", review.valuation_note if review else "")
        fields += input_field("Review note", "review_note", review.review_note if review else "")
        if review:
            review_lines = "\n".join(
                f"{line.description} | {line.quantity or ''} | {money(line.net, review.scale) if line.net is not None else ''}"
                for line in review.lines
            )
        else:
            review_lines = "\n".join(
                re.sub(r"(\| )quantity |(\| )net ", "| ", item.value, flags=re.IGNORECASE)
                for item in extraction.items if item.value.count("|") == 2
            )
        fields += (
            '</div><label>Reviewed line items<textarea name="lines">'
            + h(review_lines) + '</textarea><small>One item per line. Use description | quantity | net.</small></label>'
        )
        return self.form("review", fields, "Save reviewed values", id=row["id"],
                         previous=row["version"] or 0, extraction=row["extraction_version"])

    def ledger_page(self, cutoff: date, account: str = "") -> str:
        report = self.ledger.trial_balance(self.company, cutoff)
        scale = report.company.base_scale
        unit = report.company.base_currency
        report_rows = (
            (
                f'<a href="{h(url("/ledger", through=cutoff, account=row.account.id))}">{h(row.account.code)}</a>',
                h(row.account.name), h(row.account.type), h("Archived" if row.account.archived_at else "Open"),
                h(money(row.debit_base, scale)), h(money(row.credit_base, scale)), h(money(row.balance_base, scale)),
            ) for row in report.accounts
        )
        controls = (
            f'<form method="get" action="/ledger">{input_field("Through", "through", cutoff, kind="date", required=True)}'
            '<div class="actions"><button>Show trial balance</button>'
            f'<a href="{h(url("/download", export="trial", through=cutoff))}">Trial balance CSV</a></div></form>'
        )
        trial = controls + f'<p>Base currency {h(unit)} · Debits {h(money(report.debit_base, scale))} · Credits {h(money(report.credit_base, scale))}</p>'
        trial += table(("Code", "Name", "Type", "Status", "Debits", "Credits", "Balance"), report_rows, "No accounts.")
        body = panel("Trial balance", trial)
        if account:
            listing = self.ledger.account_ledger(self.company, account, cutoff)
            rows = (
                (h(item.accounting_date), h(item.sequence), h(item.description), h(item.line.side),
                 h(f"{money(item.line.amount, item.line.scale)} {item.line.currency}"),
                 h(money(item.running_base, scale)), f"<code>{h(item.entry_id)}</code>")
                for item in listing.movements
            )
            content = f'<p><a href="{h(url("/download", export="account", through=cutoff, account=account))}">Account ledger CSV</a></p>'
            content += table(("Date", "Sequence", "Description", "Side", "Original", f"Running {unit}", "Journal"), rows, "No movements.")
            body += panel(listing.account.name, content)
        options = {row.account.id: f"{row.account.code} · {row.account.name}" for row in report.accounts}
        setup = self.form(
            "account", '<div class="fields">' + "".join((
                input_field("Account identifier", "id", required=True),
                input_field("Code", "code", required=True),
                input_field("Name", "name", required=True),
                select_field("Type", "type", TYPE_LABELS),
            )) + "</div>", "Create account",
        )
        rename = self.form(
            "rename", select_field("Account", "account", options) + input_field("New name", "name", required=True), "Rename",
        )
        archive = self.form("archive", select_field("Account", "account", options), "Archive", secondary=True)
        body += panel("Create an account", setup)
        body += '<div class="grid">' + panel("Rename an account", rename) + panel("Archive an account", archive) + "</div>"
        post = self.form(
            "journal", '<label>Balanced journal request JSON<textarea name="journal" required></textarea></label>',
            "Post journal",
        )
        reverse = self.form("reverse", '<div class="fields">' + "".join((
            input_field("Original journal ID", "original", required=True),
            input_field("Request key", "key", required=True),
            input_field("Accounting date", "date", cutoff, kind="date", required=True),
            input_field("Description", "description", required=True),
        )) + "</div>", "Post reversal")
        return self.page("/ledger", "Ledger", body + '<div class="grid">' + panel("Post a general journal", post)
                         + panel("Reverse a journal", reverse) + "</div>")

    def reports(self, start: date, end: date) -> str:
        report = expense_report(self.expenses, self.company, start, end)
        company = report["company"]
        totals = ((h(month), h(category), h(vendor), h(money(amount, company.base_scale)))
                  for (_, category, vendor, month), amount in sorted(report["base"].items()))
        original = ((h(month), h(category), h(vendor), h(currency), h(money(amount, scale)))
                    for (_, category, vendor, month, currency, scale), amount in sorted(report["original"].items()))
        activity = (
            (h(row["accounting_date"]), h(row["category"]), h(row["vendor"]),
             f'<a href="{h(url("/document", id=row["document_id"]))}">{h(row["invoice_number"])}</a>',
             h(money(row["base_amount"], company.base_scale))) for row in report["rows"]
        )
        pending = ((_document_link(row), h(row["state"].title()), h(row["extraction"].state.title()))
                   for row in report["pending"])
        filters = period_form("/reports", start, end, "Show expenses")
        filters += f'<p><a href="{h(url("/download", export="expenses", start=start, end=end))}">Expense activity CSV</a></p>'
        return self.page("/reports", "Expense reports",
                         panel("Period", filters)
                         + panel(f"Net expenses in {company.base_currency}", table(("Month", "Category", "Vendor", "Amount"), totals, "No posted expenses."))
                         + panel("Original currency totals", table(("Month", "Category", "Vendor", "Currency", "Amount"), original, "No posted expenses."))
                         + panel("Expense activity", table(("Date", "Category", "Vendor", "Source", company.base_currency), activity, "No activity."))
                         + panel("Unresolved documents", table(("Original", "Status", "Extraction"), pending, "No unresolved documents.")))

    def accountant(self, start: date, end: date) -> str:
        form = period_form("/download", start, end, "Download accountant ZIP", export="accountant")
        return self.page("/accountant", "Accountant handoff", panel(
            "Books export",
            '<p>The ZIP contains the closing trial balance, journals for the selected period, '
            'expense activity, the document register and an accountant checklist.</p>'
            '<p class="notice">Keep this private. The company records, closing review and filing requirements '
            'still need to be confirmed before submission.</p>' + form,
        ))

    def save(self, form: dict[str, str]) -> str:
        action, identifier = form.get("action"), form.get("id", "")
        if action == "review":
            options = self.ledger.trial_balance(self.company, date.min).company
            scale = int(form["scale"])
            lines = []
            for item in form.get("lines", "").splitlines():
                if item.strip():
                    parts = [part.strip() for part in item.split("|")]
                    if len(parts) != 3:
                        raise BooksError("Each reviewed line must contain description, quantity, and net")
                    description, quantity, net = parts
                    lines.append(ReviewedLine(description=description, quantity=quantity or None, net=minor(net, scale)))
            review = Review.model_validate({
                "extraction_version": int(form["extraction"]), "kind": form["kind"], "vendor": form["vendor"],
                "invoice_number": form["invoice_number"], "accounting_date": form["date"],
                "currency": form["currency"], "scale": scale, "net": minor(form.get("net", ""), scale),
                "tax": minor(form.get("tax", ""), scale), "total": minor(form.get("total", ""), scale),
                "lines": tuple(lines), "expense_account": form["expense_account"], "counter_account": form["counter_account"],
                "original_invoice": form.get("original_invoice") or None,
                "base_total": minor(form.get("base_total", ""), options.base_scale),
                "valuation_note": form.get("valuation_note") or None, "review_note": form.get("review_note") or None,
            })
            self.expenses.save_review(self.company, identifier, int(form["previous"]), review)
        elif action == "confirm":
            self.expenses.confirm(self.company, identifier, int(form["version"]), form["digest"])
        elif action == "extract":
            self.expenses.retry_extraction(self.company, identifier)
        elif action == "dismiss":
            self.expenses.dismiss(self.company, identifier, LABEL.validate_python(form["reason"]))
        elif action == "account":
            self.ledger.create_account(self.company, AccountDraft.model_validate({
                "id": identifier, "code": form["code"], "name": form["name"], "type": form["type"],
            }))
        elif action == "archive":
            self.ledger.archive_account(self.company, form["account"])
        elif action == "rename":
            self.ledger.rename_account(self.company, form["account"], form["name"])
        elif action == "journal":
            self.ledger.post(self.company, EntryRequest.model_validate_json(form["journal"]))
        elif action == "reverse":
            self.ledger.reverse(self.company, ReversalRequest(
                original_id=form["original"], request_key=form["key"],
                accounting_date=DATE.validate_python(form["date"]), description=form["description"],
            ))
        else:
            raise BooksError("Unknown workspace action")
        return url("/document", id=identifier) if action in ("review", "confirm", "extract", "dismiss") else "/ledger"


def period_form(path: str, start: date, end: date, button: str, *, export="") -> str:
    hidden = f'<input type="hidden" name="export" value="{h(export)}">' if export else ""
    return (
        f'<form method="get" action="{h(path)}">{hidden}<div class="fields">'
        + input_field("Start date", "start", start, kind="date", required=True)
        + input_field("End date", "end", end, kind="date", required=True)
        + f"</div><button>{h(button)}</button></form>"
    )


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"

    def __init__(self, workspace: Workspace, *args, **kwargs):
        self.workspace = workspace
        super().__init__(*args, **kwargs)

    def setup(self):
        super().setup()
        self.connection.settimeout(15)

    def log_message(self, format, *args):
        # Request URLs and labels can contain private accounting identifiers.
        return

    def _send(self, code: int, content: bytes, media: str, **headers):
        self.send_response(code)
        self.send_header("Content-Type", media)
        self.send_header("Content-Length", str(len(content)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy",
                         "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; "
                         "form-action 'self'; frame-ancestors 'none'; base-uri 'none'")
        for name, value in headers.items():
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(content)

    def _html(self, value: str, code=200):
        self._send(code, value.encode("utf-8"), "text/html; charset=utf-8")

    def _json(self, value: dict, code=200):
        self._send(code, json.dumps(value).encode("utf-8"), "application/json; charset=utf-8")

    def _download(self, content: bytes, filename: str, media: str):
        self._send(200, content, media, **{"Content-Disposition": f'attachment; filename="{filename}"'})

    def _host(self) -> str:
        return f"{HOST}:{cast(ThreadingHTTPServer, self.server).server_port}"

    def _validate_host(self):
        if self.headers.get_all("Host", []) != [self._host()]:
            raise BooksError("Open the workspace at its printed local address")

    def _token(self, value: str):
        if not value.isascii() or not secrets.compare_digest(self.workspace.token, value):
            raise BooksError("Reload the workspace and retry the action")

    def _data(self, limit: int) -> bytes:
        if self.headers.get_all("Transfer-Encoding", []):
            raise BooksError("Streaming uploads are unsupported")
        lengths = self.headers.get_all("Content-Length", [])
        if len(lengths) != 1 or not re.fullmatch(r"[0-9]{1,10}", lengths[0]):
            raise BooksError("A valid request length is required")
        length = int(lengths[0])
        if not 1 <= length <= limit:
            raise BooksError("Request is empty or exceeds the size limit")
        content = self.rfile.read(length)
        if len(content) != length:
            raise BooksError("Incomplete request")
        return content

    def _error(self, error: Exception, *, upload=False):
        message = "The books operation failed." if isinstance(error, SQLAlchemyError) else str(error)
        if upload:
            self._json({"error": message}, 400)
        else:
            self._html(f'<!doctype html><meta charset="utf-8"><h1>Could not complete the request</h1><p>{h(message)}</p>'
                       '<p><a href="/">Return to expenses</a></p>', 400)

    def do_GET(self):
        try:
            self._validate_host()
            request = urlsplit(self.path)
            query = {key: values[0] for key, values in parse_qs(request.query, max_num_fields=12).items()}
            self._get(request.path, query)
        except (ValueError, KeyError, SQLAlchemyError) as error:
            self._error(error)

    def _get(self, path: str, query: dict):
        work = self.workspace
        today = date.today()
        if path in ("/workspace.css", "/workspace.js"):
            asset = Path(__file__).with_name(path[1:]).read_bytes()
            self._send(200, asset, "text/css; charset=utf-8" if path.endswith(".css") else "text/javascript; charset=utf-8")
        elif path == "/":
            self._html(work.index())
        elif path == "/document":
            self._html(work.document(query["id"], query.get("duplicate") == "1"))
        elif path == "/original":
            media, content = work.expenses.original(work.company, query["id"])
            extension = {"application/pdf": ".pdf", "image/png": ".png", "image/jpeg": ".jpg"}[media]
            self._download(content, "original" + extension, "application/octet-stream")
        elif path == "/ledger":
            self._html(work.ledger_page(DATE.validate_python(query.get("through", today)), query.get("account", "")))
        elif path in ("/reports", "/accountant", "/download"):
            start = DATE.validate_python(query.get("start", today.replace(day=1)))
            end = DATE.validate_python(query.get("end", today))
            if path == "/reports":
                self._html(work.reports(start, end))
            elif path == "/accountant":
                self._html(work.accountant(start, end))
            else:
                self._export(query, start, end)
        else:
            self._html("<h1>Page not found</h1>", 404)

    def _export(self, query: dict, start: date, end: date):
        work = self.workspace
        name = query["export"]
        if name == "accountant":
            value = accountant_package(work.expenses, work.company, start, end)
            self._download(value, "zeoerp-accountant.zip", "application/zip")
            return
        output = StringIO(newline="")
        if name == "trial":
            write_trial_balance(work.ledger.trial_balance(work.company, DATE.validate_python(query["through"])), output)
        elif name == "account":
            write_account_ledger(work.ledger.account_ledger(work.company, query["account"],
                                                            DATE.validate_python(query["through"])), output)
        elif name == "expenses":
            output.write(expense_csv(expense_report(work.expenses, work.company, start, end)))
        else:
            raise BooksError("Unknown report")
        self._download(output.getvalue().encode("utf-8"), name + ".csv", "text/csv; charset=utf-8")

    def do_POST(self):
        upload = self.path == "/upload"
        try:
            self._validate_host()
            if self.headers.get("Origin") not in (None, f"http://{self._host()}"):
                raise BooksError("Request must come from the local workspace")
            if upload:
                self._token(self.headers.get("X-Books-Token", ""))
                label = LABEL.validate_python(unquote(self.headers.get("X-Original-Label", "")))
                document, reused = self.workspace.expenses.import_document(
                    self.workspace.company, label, self._data(MAX_DOCUMENT_BYTES),
                )
                self._json({"location": url("/document", id=document, duplicate=int(reused))})
            elif self.path == "/action" and self.headers.get_content_type() == "application/x-www-form-urlencoded":
                fields = parse_qs(self._data(FORM_LIMIT).decode("utf-8"), keep_blank_values=True, max_num_fields=40)
                form = {key: values[0] for key, values in fields.items()}
                self._token(form.get("token", ""))
                destination = self.workspace.save(form)
                self._send(303, b"", "text/plain", Location=destination)
            else:
                self._html("<h1>Page not found</h1>", 404)
        except (OSError, ValueError, KeyError, SQLAlchemyError) as error:
            self._error(error, upload=upload)


def server(workspace: Workspace, port: int) -> ThreadingHTTPServer:
    return ThreadingHTTPServer((HOST, port), partial(Handler, workspace))


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--books", required=True, type=Path)
    parser.add_argument("--company", required=True)
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args(argv)
    try:
        ledger = Ledger(args.books)
        ledger.trial_balance(args.company, date.min)
        workspace = Workspace(ledger, args.company, secrets.token_urlsafe(32))
        with server(workspace, args.port) as http:
            print(f"Open http://{HOST}:{http.server_port}", flush=True)
            http.serve_forever()
    except KeyboardInterrupt:
        return 0
    except (OSError, ValueError, SQLAlchemyError) as error:
        parser.exit(1, f"workspace: {error}\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
