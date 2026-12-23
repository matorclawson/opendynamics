-- Generated from preserved zeoerp migration 0001_books at e6b2a09.
CREATE TABLE company (
            id TEXT NOT NULL PRIMARY KEY,
            name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 500),
            base_currency TEXT NOT NULL CHECK (base_currency GLOB '[A-Z][A-Z][A-Z]'),
            base_scale INTEGER NOT NULL CHECK (base_scale BETWEEN 0 AND 9)
        ) STRICT;

CREATE TABLE account (
            company_id TEXT NOT NULL REFERENCES company(id),
            id TEXT NOT NULL,
            code TEXT NOT NULL CHECK (length(trim(code)) BETWEEN 1 AND 500),
            name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 500),
            type TEXT NOT NULL CHECK (type IN ('asset', 'liability', 'equity', 'income', 'expense')),
            archived_at TEXT CHECK (archived_at IS NULL OR (
                archived_at GLOB (
                    '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T' ||
                    '[0-9][0-9]:[0-9][0-9]:[0-9][0-9].' ||
                    '[0-9][0-9][0-9][0-9][0-9][0-9]+00:00'
                )
                AND substr(archived_at, 1, 4) <> '0000'
                AND date(substr(archived_at, 1, 10), '+0 days') IS substr(archived_at, 1, 10)
                AND substr(archived_at, 12, 2) BETWEEN '00' AND '23'
                AND substr(archived_at, 15, 2) BETWEEN '00' AND '59'
                AND substr(archived_at, 18, 2) BETWEEN '00' AND '59'
            )),
            PRIMARY KEY (company_id, id),
            UNIQUE (company_id, code)
        ) STRICT;

CREATE TABLE journal_entry (
            company_id TEXT NOT NULL REFERENCES company(id),
            id TEXT NOT NULL,
            request_key TEXT NOT NULL,
            payload_digest TEXT NOT NULL CHECK (
                length(payload_digest) = 64 AND payload_digest NOT GLOB '*[^0-9a-f]*'
            ),
            accounting_date TEXT NOT NULL CHECK (
                length(accounting_date) = 10 AND substr(accounting_date, 1, 4) <> '0000'
                AND date(accounting_date, '+0 days') IS accounting_date
            ),
            description TEXT NOT NULL CHECK (length(trim(description)) BETWEEN 1 AND 500),
            posted_at TEXT NOT NULL CHECK (julianday(posted_at) IS NOT NULL),
            sequence INTEGER NOT NULL CHECK (sequence > 0),
            reverses_id TEXT,
            currency TEXT NOT NULL CHECK (currency GLOB '[A-Z][A-Z][A-Z]'),
            scale INTEGER NOT NULL CHECK (scale BETWEEN 0 AND 9),
            base_currency TEXT NOT NULL CHECK (base_currency GLOB '[A-Z][A-Z][A-Z]'),
            base_scale INTEGER NOT NULL CHECK (base_scale BETWEEN 0 AND 9),
            valuation_note TEXT CHECK (length(trim(valuation_note)) BETWEEN 1 AND 500),
            CHECK (
                (currency = base_currency AND scale = base_scale AND valuation_note IS NULL)
                OR (currency <> base_currency AND valuation_note IS NOT NULL)
            ),
            PRIMARY KEY (company_id, id),
            UNIQUE (company_id, request_key),
            UNIQUE (company_id, sequence),
            UNIQUE (company_id, reverses_id),
            FOREIGN KEY (company_id, reverses_id) REFERENCES journal_entry(company_id, id)
        ) STRICT;

CREATE TABLE journal_line (
            company_id TEXT NOT NULL,
            entry_id TEXT NOT NULL,
            number INTEGER NOT NULL CHECK (number BETWEEN 1 AND 1000),
            account_id TEXT NOT NULL,
            currency TEXT NOT NULL CHECK (currency GLOB '[A-Z][A-Z][A-Z]'),
            scale INTEGER NOT NULL CHECK (scale BETWEEN 0 AND 9),
            side TEXT NOT NULL CHECK (side IN ('debit', 'credit')),
            amount INTEGER NOT NULL CHECK (amount > 0),
            base_amount INTEGER NOT NULL CHECK (base_amount > 0),
            PRIMARY KEY (company_id, entry_id, number),
            FOREIGN KEY (company_id, account_id) REFERENCES account(company_id, id),
            FOREIGN KEY (company_id, entry_id) REFERENCES journal_entry(company_id, id)
                DEFERRABLE INITIALLY DEFERRED
        ) STRICT;

CREATE INDEX journal_date ON journal_entry (company_id, accounting_date, sequence);

CREATE INDEX journal_account ON journal_line (company_id, account_id, entry_id);

CREATE TRIGGER journal_entry_update BEFORE UPDATE ON journal_entry
                BEGIN SELECT RAISE(ABORT, 'journal history is immutable'); END;

CREATE TRIGGER journal_entry_delete BEFORE DELETE ON journal_entry
                BEGIN SELECT RAISE(ABORT, 'journal history is immutable'); END;

CREATE TRIGGER journal_line_update BEFORE UPDATE ON journal_line
                BEGIN SELECT RAISE(ABORT, 'journal history is immutable'); END;

CREATE TRIGGER journal_line_delete BEFORE DELETE ON journal_line
                BEGIN SELECT RAISE(ABORT, 'journal history is immutable'); END;

CREATE TRIGGER company_protect BEFORE UPDATE ON company
        WHEN NEW.id <> OLD.id OR (
            (NEW.base_currency <> OLD.base_currency OR NEW.base_scale <> OLD.base_scale)
            AND EXISTS (SELECT 1 FROM journal_entry WHERE company_id = OLD.id)
        )
        BEGIN SELECT RAISE(ABORT, 'company identity or posted base unit is fixed'); END;

CREATE TRIGGER company_no_replace BEFORE INSERT ON company
        WHEN EXISTS (SELECT 1 FROM company WHERE id = NEW.id)
        BEGIN SELECT RAISE(ABORT, 'company already exists'); END;

CREATE TRIGGER account_protect BEFORE UPDATE ON account
        WHEN NEW.company_id <> OLD.company_id OR NEW.id <> OLD.id
            OR (OLD.archived_at IS NOT NULL AND NEW.archived_at IS NOT OLD.archived_at)
            OR ((NEW.code <> OLD.code OR NEW.type <> OLD.type) AND EXISTS (
                SELECT 1 FROM journal_line WHERE company_id = OLD.company_id AND account_id = OLD.id
            ))
        BEGIN SELECT RAISE(ABORT, 'account identity, archive or posted classification is fixed'); END;

CREATE TRIGGER account_no_replace BEFORE INSERT ON account
        WHEN EXISTS (
            SELECT 1 FROM account WHERE company_id = NEW.company_id
                AND (id = NEW.id OR code = NEW.code)
        )
        BEGIN SELECT RAISE(ABORT, 'account or account code already exists'); END;

CREATE TRIGGER account_code_collision BEFORE UPDATE OF code ON account
        WHEN EXISTS (
            SELECT 1 FROM account WHERE company_id = OLD.company_id AND code = NEW.code AND id <> OLD.id
        )
        BEGIN SELECT RAISE(ABORT, 'account code already exists'); END;

CREATE TRIGGER journal_line_before_post BEFORE INSERT ON journal_line
        WHEN EXISTS (
            SELECT 1 FROM journal_entry WHERE company_id = NEW.company_id AND id = NEW.entry_id
        ) OR EXISTS (
            SELECT 1 FROM journal_line WHERE company_id = NEW.company_id AND entry_id = NEW.entry_id
                AND number = NEW.number
        )
        BEGIN SELECT RAISE(ABORT, 'journal line already exists or entry is posted'); END;

CREATE TRIGGER journal_entry_post BEFORE INSERT ON journal_entry
        BEGIN
            SELECT CASE WHEN EXISTS (
                SELECT 1 FROM journal_entry WHERE company_id = NEW.company_id AND (
                    id = NEW.id OR request_key = NEW.request_key OR sequence = NEW.sequence
                    OR reverses_id = NEW.reverses_id
                )
            ) THEN RAISE(ABORT, 'journal identity or reversal already exists') END;
            SELECT CASE WHEN NEW.sequence <> coalesce((
                SELECT max(sequence) FROM journal_entry WHERE company_id = NEW.company_id
            ), 0) + 1 THEN RAISE(ABORT, 'journal sequence is not next') END;
            SELECT CASE WHEN NOT EXISTS (
                SELECT 1 FROM company WHERE id = NEW.company_id AND base_currency = NEW.base_currency
                    AND base_scale = NEW.base_scale
            ) THEN RAISE(ABORT, 'journal base unit does not match the company') END;
            SELECT CASE WHEN (
                SELECT count(*) < 2 OR count(*) <> max(number) FROM journal_line WHERE company_id = NEW.company_id AND entry_id = NEW.id
            ) THEN RAISE(ABORT, 'journal requires at least two consecutive lines') END;
            SELECT CASE WHEN EXISTS (
                SELECT 1 FROM journal_line AS line
                LEFT JOIN account AS a ON a.company_id = line.company_id AND a.id = line.account_id
                WHERE line.company_id = NEW.company_id AND line.entry_id = NEW.id AND (
                    a.id IS NULL OR (NEW.reverses_id IS NULL AND a.archived_at IS NOT NULL)
                    OR line.currency <> NEW.currency OR line.scale <> NEW.scale
                    OR (NEW.currency = NEW.base_currency AND line.amount <> line.base_amount)
                )
            ) THEN RAISE(ABORT, 'journal account or money unit is invalid') END;
            
            SELECT CASE WHEN (
                SELECT sum((CASE side WHEN 'debit' THEN amount ELSE -amount END) / 1000000) + sum((CASE side WHEN 'debit' THEN amount ELSE -amount END) % 1000000) / 1000000 <> 0
                    OR sum((CASE side WHEN 'debit' THEN amount ELSE -amount END) % 1000000) % 1000000 <> 0
                FROM journal_line WHERE company_id = NEW.company_id AND entry_id = NEW.id
            ) THEN RAISE(ABORT, 'journal amount is unbalanced') END;
        
            SELECT CASE WHEN (
                SELECT sum((CASE side WHEN 'debit' THEN base_amount ELSE -base_amount END) / 1000000) + sum((CASE side WHEN 'debit' THEN base_amount ELSE -base_amount END) % 1000000) / 1000000 <> 0
                    OR sum((CASE side WHEN 'debit' THEN base_amount ELSE -base_amount END) % 1000000) % 1000000 <> 0
                FROM journal_line WHERE company_id = NEW.company_id AND entry_id = NEW.id
            ) THEN RAISE(ABORT, 'journal base_amount is unbalanced') END;
        
            SELECT CASE WHEN EXISTS (
                SELECT 1 FROM journal_entry AS original
                WHERE original.company_id = NEW.company_id AND original.id = NEW.reverses_id
                    AND original.accounting_date > NEW.accounting_date
            ) THEN RAISE(ABORT, 'reversal cannot predate its original') END;
            SELECT CASE WHEN NEW.reverses_id IS NOT NULL AND (
                NOT EXISTS (
                    SELECT 1 FROM journal_entry AS original
                    WHERE original.company_id = NEW.company_id AND original.id = NEW.reverses_id
                        AND original.currency = NEW.currency AND original.scale = NEW.scale
                        AND original.base_currency = NEW.base_currency
                        AND original.base_scale = NEW.base_scale
                        AND original.valuation_note IS NEW.valuation_note
                )
                OR (SELECT count(*) FROM journal_line WHERE company_id = NEW.company_id AND entry_id = NEW.id) <> (
                    SELECT count(*) FROM journal_line
                    WHERE company_id = NEW.company_id AND entry_id = NEW.reverses_id
                )
                OR EXISTS (
                    SELECT 1 FROM journal_line AS line
                    LEFT JOIN journal_line AS original ON original.company_id = line.company_id
                        AND original.entry_id = NEW.reverses_id AND original.number = line.number
                    WHERE line.company_id = NEW.company_id AND line.entry_id = NEW.id AND (
                        original.number IS NULL OR original.account_id <> line.account_id
                        OR original.side = line.side OR original.amount <> line.amount
                        OR original.base_amount <> line.base_amount
                    )
                )
            ) THEN RAISE(ABORT, 'journal reversal must exactly oppose the original') END;
        END;
