-- Candidate for the predecessor reference only. Requires 0002 and 0007.
-- Stage the intent, then journal lines, then the journal header in one transaction.
CREATE TABLE expense_post_intent (
    company_id TEXT NOT NULL,
    entry_id TEXT NOT NULL,
    document_id TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    version INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('invoice', 'credit')),
    vendor_key TEXT NOT NULL,
    number_key TEXT NOT NULL,
    original_document_id TEXT,
    CHECK ((kind = 'credit') = (original_document_id IS NOT NULL)),
    PRIMARY KEY (company_id, entry_id),
    UNIQUE (company_id, document_id),
    FOREIGN KEY (company_id, document_id, version) REFERENCES expense_review(company_id, document_id, version),
    FOREIGN KEY (company_id, document_id, sha256) REFERENCES expense_document(company_id, id, sha256),
    FOREIGN KEY (company_id, original_document_id) REFERENCES expense_posting(company_id, document_id),
    FOREIGN KEY (company_id, entry_id) REFERENCES journal_entry(company_id, id) DEFERRABLE INITIALLY DEFERRED
) STRICT;

CREATE TRIGGER expense_intent_insert_guard BEFORE INSERT ON expense_post_intent
WHEN EXISTS (SELECT 1 FROM journal_entry WHERE company_id=NEW.company_id AND id=NEW.entry_id)
 OR EXISTS (SELECT 1 FROM expense_post_intent WHERE company_id=NEW.company_id
            AND (entry_id=NEW.entry_id OR document_id=NEW.document_id))
BEGIN SELECT RAISE(ABORT, 'expense intent exists or journal already posted'); END;
CREATE TRIGGER expense_intent_no_update BEFORE UPDATE ON expense_post_intent
BEGIN SELECT RAISE(ABORT, 'expense intent is immutable'); END;
CREATE TRIGGER expense_intent_no_delete BEFORE DELETE ON expense_post_intent
BEGIN SELECT RAISE(ABORT, 'expense intent is immutable'); END;

CREATE TRIGGER expense_posting_requires_intent BEFORE INSERT ON expense_posting
WHEN NOT EXISTS (
    SELECT 1 FROM expense_post_intent AS intent
    WHERE intent.company_id=NEW.company_id AND intent.entry_id=NEW.entry_id
      AND intent.document_id=NEW.document_id AND intent.sha256=NEW.sha256 AND intent.version=NEW.version
      AND intent.kind=NEW.kind AND intent.vendor_key=NEW.vendor_key AND intent.number_key=NEW.number_key
      AND intent.original_document_id IS NEW.original_document_id
)
BEGIN SELECT RAISE(ABORT, 'expense posting requires matching intent'); END;

CREATE TRIGGER expense_intent_link AFTER INSERT ON journal_entry
WHEN EXISTS (SELECT 1 FROM expense_post_intent WHERE company_id=NEW.company_id AND entry_id=NEW.id)
BEGIN
    INSERT INTO expense_posting (company_id, document_id, sha256, version, entry_id, kind, vendor_key, number_key, original_document_id)
    SELECT company_id, document_id, sha256, version, entry_id, kind, vendor_key, number_key, original_document_id
    FROM expense_post_intent WHERE company_id=NEW.company_id AND entry_id=NEW.id;
END;
