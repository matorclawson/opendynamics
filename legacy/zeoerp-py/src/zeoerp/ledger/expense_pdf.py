"""Text-only PDF extraction in a bounded child process."""

import io
import re
import resource
import subprocess
import sys
import warnings
from decimal import Decimal
from typing import Literal

from pydantic import BaseModel

MAX_DOCUMENT_BYTES = 8 * 1024 * 1024
MAX_PAGES = 32
MAX_TEXT = 100_000
METHOD = "pypdf-7.1.1/labels-v1"


class Suggestion(BaseModel):
    value: str
    page: int
    evidence: str
    confidence: Literal["labeled", "ambiguous"]


class Extraction(BaseModel):
    state: Literal["suggested", "manual", "error"]
    reason: str = ""
    method: str = METHOD
    fields: dict[str, Suggestion]
    items: tuple[Suggestion, ...] = ()
    issues: tuple[str, ...] = ()
    alternatives: dict[str, list[Suggestion]] = {}


def media_type(content: bytes) -> str:
    if content.startswith(b"%PDF-"):
        return "application/pdf"
    if content.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if content.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    raise ValueError("Upload a PDF, PNG, or JPEG with a recognizable file header")


def extract(content: bytes, media: str) -> Extraction:
    if media != "application/pdf":
        return Extraction(state="manual", reason="Image saved. Enter the invoice details manually.", fields={})
    try:
        result = subprocess.run(
            [sys.executable, "-B", "-m", "zeoerp.ledger.expense_pdf"],
            input=content, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=12, check=True,
        )
        return Extraction.model_validate_json(result.stdout)
    except (OSError, subprocess.SubprocessError, ValueError):
        return Extraction(state="error", reason="The bounded PDF reader did not complete.", fields={})


LABELS = {
    "vendor": ("vendor", "supplier"),
    "invoice_number": ("invoice", "invoice no", "invoice number", "credit note"),
    "date": ("date", "invoice date", "issue date"),
    "currency": ("currency",),
    "net": ("net", "subtotal", "net credit"),
    "tax": ("tax", "tax credit", "gst", "vat"),
    "total": ("total", "total credit", "amount due", "invoice total", "total incl tax"),
    "original_invoice": ("original invoice", "original invoice number"),
}
AMOUNT = re.compile(r"(?:[A-Z]{3}\s+|[$€£]\s*)?((?:[0-9]+|[0-9]{1,3}(?:,[0-9]{3})+)(?:\.[0-9]{1,9})?)$")


def _suggest(pages: list[str]) -> Extraction:
    fields: dict[str, Suggestion] = {}
    items: list[Suggestion] = []
    issues: set[str] = set()
    alternatives: dict[str, list[Suggestion]] = {}
    for number, page in enumerate(pages, 1):
        for line in page.splitlines():
            prefix, colon, suffix = line.partition(":")
            label, value = prefix.strip().lower().rstrip("."), suffix.strip()
            if not colon or not value or len(value) > 500:
                continue
            evidence = Suggestion(value=value, page=number, evidence=line.strip()[:600], confidence="labeled")
            if label in ("line", "line item", "item"):
                if len(items) < 250:
                    items.append(evidence)
                continue
            field = next((key for key, labels in LABELS.items() if label in labels), None)
            if field is None:
                continue
            if label == "credit note":
                fields["kind"] = evidence.model_copy(update={"value": "credit"})
            if field in {"net", "tax", "total"}:
                amount = AMOUNT.fullmatch(value)
                if not amount:
                    issues.add(f"Unreadable {field}")
                    continue
                value = amount[1].replace(",", "")
            if field == "currency" and not re.fullmatch(r"[A-Z]{3}", value):
                issues.add("Currency needs review")
                continue
            existing = fields.get(field)
            if existing and existing.value != value:
                issues.add(f"Conflicting {field}")
                fields[field] = existing.model_copy(update={"confidence": "ambiguous"})
                choices = alternatives.setdefault(field, [])
                if len(choices) < 25:
                    choices.append(evidence.model_copy(update={"value": value, "confidence": "ambiguous"}))
            elif existing is None:
                fields[field] = evidence.model_copy(update={"value": value})
    for field in ("vendor", "invoice_number", "date", "currency", "total"):
        if field not in fields:
            issues.add(f"Missing {field}")
    if {"net", "tax", "total"} <= fields.keys():
        if Decimal(fields["net"].value) + Decimal(fields["tax"].value) != Decimal(fields["total"].value):
            issues.add("Net plus tax does not equal total")

    if not fields and not items:
        return Extraction(state="manual", reason="No labeled fields found. Enter the invoice details manually.", fields={})
    return Extraction(state="suggested", fields=fields, items=tuple(items), issues=tuple(sorted(issues)), alternatives=alternatives)


def _read_pdf(content: bytes) -> Extraction:
    from pypdf import PdfReader

    try:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            document = PdfReader(io.BytesIO(content), strict=True)
            if document.is_encrypted:
                return Extraction(state="error", reason="Encrypted PDF. Supply an unlocked copy or enter details.", fields={})
            if len(document.pages) > MAX_PAGES:
                return Extraction(state="error", reason="PDF exceeds the page limit.", fields={})
            pages = []
            remaining = MAX_TEXT
            for page in document.pages:
                page_text = page.extract_text() or ""
                remaining -= len(page_text)
                if remaining < 0:
                    return Extraction(state="error", reason="PDF exceeds the extracted text limit.", fields={})
                pages.append(page_text)
    except Exception:
        return Extraction(state="error", reason="The PDF reader could not parse this document.", fields={})
    return _suggest(pages)


def _main() -> None:
    resource.setrlimit(resource.RLIMIT_AS, (768 * 1024 * 1024, 768 * 1024 * 1024))
    resource.setrlimit(resource.RLIMIT_CPU, (8, 8))
    content = sys.stdin.buffer.read(MAX_DOCUMENT_BYTES + 1)
    if not content or len(content) > MAX_DOCUMENT_BYTES:
        raise SystemExit(1)
    sys.stdout.write(_read_pdf(content).model_dump_json())


if __name__ == "__main__":
    _main()
