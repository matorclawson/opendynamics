-- Candidate for the predecessor expense reference only; not a production migration.
-- Existing 0002 validation already requires the latest review version.
CREATE TRIGGER expense_posting_latest_extraction BEFORE INSERT ON expense_posting
WHEN NOT EXISTS (
    SELECT 1 FROM expense_review AS review
    WHERE review.company_id = NEW.company_id AND review.document_id = NEW.document_id
      AND review.version = NEW.version
      AND review.extraction_version = (
          SELECT max(extraction.version) FROM expense_extraction AS extraction
          WHERE extraction.company_id = NEW.company_id AND extraction.document_id = NEW.document_id
      )
)
BEGIN SELECT RAISE(ABORT, 'expense review must use the latest extraction'); END;
