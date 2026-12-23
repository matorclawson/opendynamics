#!/usr/bin/env python3
"""Apply isolated reference SQL to memory and fingerprint the resulting schema."""
import argparse
import hashlib
import json
import sqlite3
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MIGRATIONS = (
    "0001_books.sql",
    "0002_expenses.sql",
    "0003_candidate_expense_no_replace.sql",
    "0004_candidate_period_lock.sql",
    "0005_candidate_audit_outbox.sql",
    "0006_candidate_bank_revisions.sql",
    "0007_candidate_latest_extraction.sql",
    "0008_candidate_expense_atomic_link.sql",
    "0009_candidate_expense_review_binding.sql",
    "0010_candidate_new_credit_limit.sql",
    "0011_candidate_expense_reversal_guard.sql",
    "0012_candidate_review_unique_keys.sql",
)


def fingerprint(connection):
    """Hash sorted, explicit sqlite_schema objects using a documented JSON encoding."""
    cursor = connection.execute("""
        SELECT type, name, tbl_name, sql FROM sqlite_schema
        WHERE sql IS NOT NULL AND substr(name, 1, 7) <> 'sqlite_'
        ORDER BY type COLLATE BINARY, name COLLATE BINARY
    """)
    cursor.row_factory = None
    rows = cursor.fetchall()
    encoded = json.dumps(rows, ensure_ascii=True, separators=(",", ":")).encode("ascii")
    return hashlib.sha256(encoded).hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--candidates", action="store_true", help="include all candidate migrations")
    args = parser.parse_args()
    files = MIGRATIONS if args.candidates else MIGRATIONS[:2]
    with sqlite3.connect(":memory:") as connection:
        connection.execute("PRAGMA foreign_keys=ON")
        for name in files:
            connection.executescript((ROOT / "docs" / "schema-reference" / name).read_text())
        if connection.execute("PRAGMA foreign_key_check").fetchall():
            raise RuntimeError("foreign key check failed")
        result = {
            "algorithm": "sqlite-schema-json-v1-sha256",
            "files": list(files),
            "sqlite_version": sqlite3.sqlite_version,
            "schema_sha256": fingerprint(connection),
        }
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
