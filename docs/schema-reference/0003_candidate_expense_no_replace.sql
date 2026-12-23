-- Candidate hardening for the predecessor reference only; not an OpenDynamics migration.
-- Reject conflicts before SQLite's REPLACE can implicitly delete history.
CREATE TRIGGER expense_document_no_replace BEFORE INSERT ON expense_document
WHEN EXISTS (SELECT 1 FROM expense_document WHERE company_id = NEW.company_id
             AND (id = NEW.id OR sha256 = NEW.sha256))
BEGIN SELECT RAISE(ABORT, 'expense document already exists'); END;

CREATE TRIGGER expense_source_no_replace BEFORE INSERT ON expense_source
WHEN EXISTS (SELECT 1 FROM expense_source WHERE company_id = NEW.company_id
             AND document_id = NEW.document_id AND id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'expense source already exists'); END;

CREATE TRIGGER expense_extraction_no_replace BEFORE INSERT ON expense_extraction
WHEN EXISTS (SELECT 1 FROM expense_extraction WHERE company_id = NEW.company_id
             AND document_id = NEW.document_id AND version = NEW.version)
BEGIN SELECT RAISE(ABORT, 'expense extraction already exists'); END;

CREATE TRIGGER expense_review_no_replace BEFORE INSERT ON expense_review
WHEN EXISTS (SELECT 1 FROM expense_review WHERE company_id = NEW.company_id
             AND document_id = NEW.document_id AND version = NEW.version)
BEGIN SELECT RAISE(ABORT, 'expense review already exists'); END;

CREATE TRIGGER expense_posting_no_replace BEFORE INSERT ON expense_posting
WHEN EXISTS (SELECT 1 FROM expense_posting WHERE company_id = NEW.company_id AND (
             document_id = NEW.document_id OR entry_id = NEW.entry_id OR
             (kind = NEW.kind AND vendor_key = NEW.vendor_key AND number_key = NEW.number_key)))
BEGIN SELECT RAISE(ABORT, 'expense posting already exists'); END;

CREATE TRIGGER expense_dismissal_no_replace BEFORE INSERT ON expense_dismissal
WHEN EXISTS (SELECT 1 FROM expense_dismissal WHERE company_id = NEW.company_id
             AND document_id = NEW.document_id)
BEGIN SELECT RAISE(ABORT, 'expense dismissal already exists'); END;
