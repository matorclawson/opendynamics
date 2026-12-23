-- M0 slice 1: company + immutable content-addressed document. Not the full schema.
CREATE TABLE company (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 64),
  base_currency TEXT NOT NULL CHECK (length(base_currency) = 3 AND base_currency NOT GLOB '*[^A-Z]*')
) STRICT;

CREATE TABLE document (
  company_id TEXT NOT NULL REFERENCES company(id),
  id TEXT NOT NULL,
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
  media_type TEXT NOT NULL CHECK (media_type IN ('application/pdf','image/png','image/jpeg')),
  size INTEGER NOT NULL CHECK (size BETWEEN 1 AND 8388608),
  received_at TEXT NOT NULL,
  PRIMARY KEY (company_id, id),
  UNIQUE (company_id, sha256)
) STRICT;

-- Immutability: update/delete rejected.
CREATE TRIGGER company_update BEFORE UPDATE ON company BEGIN SELECT RAISE(ABORT, 'company is immutable'); END;
CREATE TRIGGER company_delete BEFORE DELETE ON company BEGIN SELECT RAISE(ABORT, 'company is immutable'); END;
CREATE TRIGGER document_update BEFORE UPDATE ON document BEGIN SELECT RAISE(ABORT, 'document is immutable'); END;
CREATE TRIGGER document_delete BEFORE DELETE ON document BEGIN SELECT RAISE(ABORT, 'document is immutable'); END;

-- No-replace: reject every primary/unique-key conflict BEFORE SQLite can run REPLACE's implicit
-- delete (which skips delete triggers when recursive_triggers is OFF). Also aborts OR IGNORE/UPSERT.
CREATE TRIGGER company_no_replace BEFORE INSERT ON company
WHEN EXISTS (SELECT 1 FROM company WHERE id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'company already exists'); END;
CREATE TRIGGER document_no_replace BEFORE INSERT ON document
WHEN EXISTS (SELECT 1 FROM document WHERE company_id = NEW.company_id AND (id = NEW.id OR sha256 = NEW.sha256))
BEGIN SELECT RAISE(ABORT, 'document already exists'); END;
