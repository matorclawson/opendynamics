"""Add company-scoped original documents, review history, and posting links."""

from alembic import op

revision = "0002_expenses"
down_revision = "0001_books"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
        CREATE TABLE expense_document (
            company_id TEXT NOT NULL REFERENCES company(id),
            id TEXT NOT NULL,
            sha256 TEXT NOT NULL CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
            media_type TEXT NOT NULL CHECK (media_type IN ('application/pdf', 'image/png', 'image/jpeg')),
            content BLOB NOT NULL CHECK (length(content) BETWEEN 1 AND 8388608),
            received_at TEXT NOT NULL,
            PRIMARY KEY (company_id, id),
            UNIQUE (company_id, sha256),
            UNIQUE (company_id, id, sha256)
        ) STRICT
    """)
    op.execute("""
        CREATE TABLE expense_source (
            company_id TEXT NOT NULL,
            document_id TEXT NOT NULL,
            id TEXT NOT NULL,
            label TEXT NOT NULL,
            received_at TEXT NOT NULL,
            PRIMARY KEY (company_id, document_id, id),
            FOREIGN KEY (company_id, document_id) REFERENCES expense_document(company_id, id)
        ) STRICT
    """)
    op.execute("""
        CREATE TABLE expense_extraction (
            company_id TEXT NOT NULL,
            document_id TEXT NOT NULL,
            version INTEGER NOT NULL CHECK (version > 0),
            result TEXT NOT NULL CHECK (json_valid(result)),
            extracted_at TEXT NOT NULL,
            PRIMARY KEY (company_id, document_id, version),
            FOREIGN KEY (company_id, document_id) REFERENCES expense_document(company_id, id)
        ) STRICT
    """)
    op.execute("""
        CREATE TABLE expense_review (
            company_id TEXT NOT NULL,
            document_id TEXT NOT NULL,
            version INTEGER NOT NULL CHECK (version > 0),
            extraction_version INTEGER NOT NULL,
            payload TEXT NOT NULL CHECK (json_valid(payload)),
            reviewed_at TEXT NOT NULL,
            PRIMARY KEY (company_id, document_id, version),
            FOREIGN KEY (company_id, document_id, extraction_version)
                REFERENCES expense_extraction(company_id, document_id, version)
        ) STRICT
    """)
    op.execute("""
        CREATE TABLE expense_posting (
            company_id TEXT NOT NULL,
            document_id TEXT NOT NULL,
            sha256 TEXT NOT NULL,
            version INTEGER NOT NULL,
            entry_id TEXT NOT NULL,
            kind TEXT NOT NULL CHECK (kind IN ('invoice', 'credit')),
            vendor_key TEXT NOT NULL,
            number_key TEXT NOT NULL,
            original_document_id TEXT,
            CHECK ((kind = 'credit') = (original_document_id IS NOT NULL)),
            PRIMARY KEY (company_id, document_id),
            UNIQUE (company_id, kind, vendor_key, number_key),
            UNIQUE (company_id, entry_id),
            FOREIGN KEY (company_id, document_id, version) REFERENCES expense_review(company_id, document_id, version),
            FOREIGN KEY (company_id, document_id, sha256) REFERENCES expense_document(company_id, id, sha256),
            FOREIGN KEY (company_id, original_document_id) REFERENCES expense_posting(company_id, document_id),
            FOREIGN KEY (company_id, entry_id) REFERENCES journal_entry(company_id, id)
        ) STRICT
    """)
    op.execute("""
        CREATE TABLE expense_dismissal (
            company_id TEXT NOT NULL,
            document_id TEXT NOT NULL,
            reason TEXT NOT NULL CHECK (length(trim(reason)) BETWEEN 1 AND 500),
            dismissed_at TEXT NOT NULL,
            PRIMARY KEY (company_id, document_id),
            FOREIGN KEY (company_id, document_id) REFERENCES expense_document(company_id, id)
        ) STRICT
    """)
    for table in (
        "expense_document", "expense_source", "expense_extraction", "expense_review",
        "expense_posting", "expense_dismissal",
    ):
        for action in ("UPDATE", "DELETE"):
            op.execute(f"""
                CREATE TRIGGER {table}_{action.lower()} BEFORE {action} ON {table}
                BEGIN SELECT RAISE(ABORT, 'expense history is immutable'); END
            """)
    op.execute("""
        CREATE TRIGGER expense_posting_validate BEFORE INSERT ON expense_posting
        WHEN EXISTS (SELECT 1 FROM expense_dismissal
                     WHERE company_id = NEW.company_id AND document_id = NEW.document_id)
          OR NEW.version IS NOT (SELECT max(version) FROM expense_review
                                WHERE company_id = NEW.company_id AND document_id = NEW.document_id)
        BEGIN SELECT RAISE(ABORT, 'expense requires the latest active review'); END
    """)
    op.execute("""
        CREATE TRIGGER expense_dismissal_validate BEFORE INSERT ON expense_dismissal
        WHEN EXISTS (SELECT 1 FROM expense_posting
                     WHERE company_id = NEW.company_id AND document_id = NEW.document_id)
        BEGIN SELECT RAISE(ABORT, 'posted expense cannot be dismissed'); END
    """)


def downgrade() -> None:
    raise RuntimeError("Books downgrades require an explicit data migration")
