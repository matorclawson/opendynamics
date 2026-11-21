# Local expense workspace

Use an initialized ledger database on the supported Linux environment. Keep its SQLite file outside the repository. After updating from the ledger-only revision, back up the private books and run the ledger `init` command against the selected file to apply the expense migration. The combined schema uses SQLite 3.38 or later. Company and account setup starts in the [ledger CLI](LEDGER.md).

```bash
PYTHONPATH=src .venv/bin/python -m zeoerp.ledger.workspace \
  --books /private/path/books.sqlite --company sample
```

Open the printed loopback URL. Run this workspace only on a machine and desktop session controlled by the books owner. The server binds to IPv4 loopback and the process fixes a single company. There is no account login. Keep the port local and do not proxy it to a network.

1. On **Expenses**, upload a PDF, PNG, or JPEG from the private books machine. The workspace saves the exact bytes, hash, source name, path-independent identifier, media type, and import time. Each repeat import of the same bytes records the new source against the existing document.
2. Inspect the downloaded original and the side-by-side evidence fields. The text PDF adapter proposes labeled vendor, invoice number, printed date, explicit currency, net, tax, total, and labeled line items, with the source text and page. A labeled value identifies a label match. An ambiguous value has conflicting labeled evidence. Missing fields and arithmetic disagreements are visible. There is no inference from a bare currency symbol. Encrypted or malformed PDFs retain their original with an error. Scans and images are retained for manual entry. This version performs no image decoding or OCR.
3. Correct the values, select an expense and an asset or liability account, and save a review. Resolve extraction conflicts with a note. Enter explicit reporting currency amounts and a valuation note for foreign-currency entries. The number of fractional digits must fit the selected currency scale. Printed tax is retained as a reviewed amount within the gross expense. Tax eligibility needs separate accounting review.
4. Confirm the saved version and its original hash. Confirmation creates the journal and the linked document outcome in one SQLite transaction. Repeating this exact confirmation returns the same journal. A changed review after posting cannot post again. For a correction, reverse the journal explicitly and retain the posting history. A confirmed vendor and invoice number duplicate remains held. Dismiss it with a reason after comparing the originals. The key uses case-folding and whitespace normalization. A credit note uses a distinct number, references its posted invoice and credits the original expense account. Reverse active credits before reversing their invoice. A reversal of a credit restores the available amount, and a reversal of that reversal must fit the effective invoice balance. Date linked corrections on or after the latest journal event for that invoice and its credits.
5. Use **Ledger** for the dated trial balance, account activity, reversals and CSV. **Reports** shows linked activity by account category, vendor, and month, separates original currencies, and lists documents still awaiting review or duplicate resolution. Choose a date range and download the committed expense activity as CSV.

Limits are 8 MiB per original, 32 pages, 100,000 characters of extracted text, and a 12-second wall limit on the PDF subprocess. It has separate address space and CPU bounds. Originals are served as downloads. No hosted extraction service receives documents.

The pinned addition to the existing runtime is [pypdf 7.1.1](https://pypi.org/project/pypdf/7.1.1/) (BSD-3-Clause). Its universal wheel is pinned by SHA-256 in the lock. It adds no transitive runtime package on Python 3.12. The source uses no Pillow or Tesseract.

Tests use the Dreamhuggers intake contributor's invented PDF and PNG fixtures and a temporary books database. The fixture acceptance record in `tests/fixtures/expenses/` describes expected behavior. Its original execution status refers to the contributor packet before ERP integration.
