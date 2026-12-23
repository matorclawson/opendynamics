-- Review follow-ups, as a forward migration.
-- 1. Bound extraction JSON BEFORE json_tree traverses it (table CHECKs run after BEFORE triggers).
DROP TRIGGER expense_extraction_next;
CREATE TRIGGER expense_extraction_next BEFORE INSERT ON expense_extraction
BEGIN
  SELECT RAISE(ABORT, 'extraction JSON too large')
  WHERE length(CAST(NEW.result AS BLOB)) > 1048576;
  SELECT RAISE(ABORT, 'extraction version must be next')
  WHERE NEW.version <> COALESCE((SELECT max(version) FROM expense_extraction WHERE company_id = NEW.company_id AND document_id = NEW.document_id), 0) + 1;
  SELECT RAISE(ABORT, 'document already posted')
  WHERE EXISTS (SELECT 1 FROM expense_link WHERE company_id = NEW.company_id AND document_id = NEW.document_id);
  SELECT RAISE(ABORT, 'extraction JSON contains duplicate object keys')
  WHERE EXISTS (SELECT 1 FROM json_tree(NEW.result) WHERE typeof(key) = 'text' GROUP BY parent, key HAVING count(*) > 1);
END;

-- 2. Identifiers must be 1..64 characters, matching company.id.
CREATE TRIGGER document_id_bounds BEFORE INSERT ON document WHEN length(NEW.id) NOT BETWEEN 1 AND 64
BEGIN SELECT RAISE(ABORT, 'identifier length out of bounds'); END;
CREATE TRIGGER account_id_bounds BEFORE INSERT ON account WHEN length(NEW.id) NOT BETWEEN 1 AND 64
BEGIN SELECT RAISE(ABORT, 'identifier length out of bounds'); END;
CREATE TRIGGER journal_entry_id_bounds BEFORE INSERT ON journal_entry WHEN length(NEW.id) NOT BETWEEN 1 AND 64
BEGIN SELECT RAISE(ABORT, 'identifier length out of bounds'); END;

-- Rows written before this migration are not rewritten; refuse to upgrade if any violate the bound.
CREATE TABLE migration_0004_guard (bad INTEGER NOT NULL CHECK (bad = 0)) STRICT;
INSERT INTO migration_0004_guard
  SELECT (SELECT count(*) FROM document WHERE length(id) NOT BETWEEN 1 AND 64)
       + (SELECT count(*) FROM account WHERE length(id) NOT BETWEEN 1 AND 64)
       + (SELECT count(*) FROM journal_entry WHERE length(id) NOT BETWEEN 1 AND 64);
DROP TABLE migration_0004_guard;
