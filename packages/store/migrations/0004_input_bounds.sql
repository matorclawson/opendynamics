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

-- 2. Identifiers must be 1..64 characters with no NUL. Text length() stops at the first NUL, so NUL is
--    rejected on the full byte value. Includes company.id, whose table CHECK has the same gap.
CREATE TRIGGER company_id_bounds BEFORE INSERT ON company
WHEN length(NEW.id) NOT BETWEEN 1 AND 64 OR instr(CAST(NEW.id AS BLOB), X'00') > 0
BEGIN SELECT RAISE(ABORT, 'identifier length or content out of bounds'); END;
CREATE TRIGGER document_id_bounds BEFORE INSERT ON document
WHEN length(NEW.id) NOT BETWEEN 1 AND 64 OR instr(CAST(NEW.id AS BLOB), X'00') > 0
BEGIN SELECT RAISE(ABORT, 'identifier length or content out of bounds'); END;
CREATE TRIGGER account_id_bounds BEFORE INSERT ON account
WHEN length(NEW.id) NOT BETWEEN 1 AND 64 OR instr(CAST(NEW.id AS BLOB), X'00') > 0
BEGIN SELECT RAISE(ABORT, 'identifier length or content out of bounds'); END;
CREATE TRIGGER journal_entry_id_bounds BEFORE INSERT ON journal_entry
WHEN length(NEW.id) NOT BETWEEN 1 AND 64 OR instr(CAST(NEW.id AS BLOB), X'00') > 0
BEGIN SELECT RAISE(ABORT, 'identifier length or content out of bounds'); END;

-- Rows written before this migration are not rewritten; refuse to upgrade if any violate the bound.
CREATE TABLE migration_0004_guard (bad INTEGER NOT NULL CHECK (bad = 0)) STRICT;
INSERT INTO migration_0004_guard
  SELECT count(*) FROM (
    SELECT id FROM company UNION ALL SELECT id FROM document
    UNION ALL SELECT id FROM account UNION ALL SELECT id FROM journal_entry)
  WHERE length(id) NOT BETWEEN 1 AND 64 OR instr(CAST(id AS BLOB), X'00') > 0;
DROP TABLE migration_0004_guard;
