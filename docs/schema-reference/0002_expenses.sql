-- Generated from preserved zeoerp migration 0002_expenses at e6b2a09.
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
        ) STRICT;

CREATE TABLE expense_source (
            company_id TEXT NOT NULL,
            document_id TEXT NOT NULL,
            id TEXT NOT NULL,
            label TEXT NOT NULL,
            received_at TEXT NOT NULL,
            PRIMARY KEY (company_id, document_id, id),
            FOREIGN KEY (company_id, document_id) REFERENCES expense_document(company_id, id)
        ) STRICT;

CREATE TABLE expense_extraction (
            company_id TEXT NOT NULL,
            document_id TEXT NOT NULL,
            version INTEGER NOT NULL CHECK (version > 0),
            result TEXT NOT NULL CHECK (json_valid(result)),
            extracted_at TEXT NOT NULL,
            PRIMARY KEY (company_id, document_id, version),
            FOREIGN KEY (company_id, document_id) REFERENCES expense_document(company_id, id)
        ) STRICT;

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
        ) STRICT;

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
        ) STRICT;

CREATE TABLE expense_dismissal (
            company_id TEXT NOT NULL,
            document_id TEXT NOT NULL,
            reason TEXT NOT NULL CHECK (length(trim(reason)) BETWEEN 1 AND 500),
            dismissed_at TEXT NOT NULL,
            PRIMARY KEY (company_id, document_id),
            FOREIGN KEY (company_id, document_id) REFERENCES expense_document(company_id, id)
        ) STRICT;

CREATE TRIGGER expense_document_update BEFORE UPDATE ON expense_document
                BEGIN SELECT RAISE(ABORT, 'expense history is immutable'); END;

CREATE TRIGGER expense_document_delete BEFORE DELETE ON expense_document
                BEGIN SELECT RAISE(ABORT, 'expense history is immutable'); END;

CREATE TRIGGER expense_source_update BEFORE UPDATE ON expense_source
                BEGIN SELECT RAISE(ABORT, 'expense history is immutable'); END;

CREATE TRIGGER expense_source_delete BEFORE DELETE ON expense_source
                BEGIN SELECT RAISE(ABORT, 'expense history is immutable'); END;

CREATE TRIGGER expense_extraction_update BEFORE UPDATE ON expense_extraction
                BEGIN SELECT RAISE(ABORT, 'expense history is immutable'); END;

CREATE TRIGGER expense_extraction_delete BEFORE DELETE ON expense_extraction
                BEGIN SELECT RAISE(ABORT, 'expense history is immutable'); END;

CREATE TRIGGER expense_review_update BEFORE UPDATE ON expense_review
                BEGIN SELECT RAISE(ABORT, 'expense history is immutable'); END;

CREATE TRIGGER expense_review_delete BEFORE DELETE ON expense_review
                BEGIN SELECT RAISE(ABORT, 'expense history is immutable'); END;

CREATE TRIGGER expense_posting_update BEFORE UPDATE ON expense_posting
                BEGIN SELECT RAISE(ABORT, 'expense history is immutable'); END;

CREATE TRIGGER expense_posting_delete BEFORE DELETE ON expense_posting
                BEGIN SELECT RAISE(ABORT, 'expense history is immutable'); END;

CREATE TRIGGER expense_dismissal_update BEFORE UPDATE ON expense_dismissal
                BEGIN SELECT RAISE(ABORT, 'expense history is immutable'); END;

CREATE TRIGGER expense_dismissal_delete BEFORE DELETE ON expense_dismissal
                BEGIN SELECT RAISE(ABORT, 'expense history is immutable'); END;

CREATE TRIGGER expense_posting_validate BEFORE INSERT ON expense_posting
        WHEN EXISTS (SELECT 1 FROM expense_dismissal
                     WHERE company_id = NEW.company_id AND document_id = NEW.document_id)
          OR NEW.version IS NOT (SELECT max(version) FROM expense_review
                                WHERE company_id = NEW.company_id AND document_id = NEW.document_id)
        BEGIN SELECT RAISE(ABORT, 'expense requires the latest active review'); END;

CREATE TRIGGER expense_dismissal_validate BEFORE INSERT ON expense_dismissal
        WHEN EXISTS (SELECT 1 FROM expense_posting
                     WHERE company_id = NEW.company_id AND document_id = NEW.document_id)
        BEGIN SELECT RAISE(ABORT, 'posted expense cannot be dismissed'); END;
