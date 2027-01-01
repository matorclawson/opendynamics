-- Disposable rehearsal only. Run inside the caller's IMMEDIATE transaction
-- after attaching the stopped, verified receipt DB as prior.
CREATE TABLE receipt(actor TEXT,device_key TEXT NOT NULL,request TEXT NOT NULL,
 action TEXT,hash TEXT NOT NULL,reason TEXT,reply TEXT NOT NULL,at TEXT,
 PRIMARY KEY(device_key,request)) STRICT;
CREATE TABLE outbox(seq INTEGER PRIMARY KEY,device_key TEXT NOT NULL,request TEXT NOT NULL,
 hash TEXT NOT NULL,UNIQUE(device_key,request),
 FOREIGN KEY(device_key,request) REFERENCES receipt(device_key,request)) STRICT;
INSERT INTO receipt SELECT actor,device_key,request,action,hash,reason,reply,at FROM prior.receipt;
INSERT INTO outbox SELECT seq,device_key,request,hash FROM prior.outbox;
CREATE TABLE stream_watermark(company_id TEXT PRIMARY KEY REFERENCES company(id),
 generation TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>=0)) STRICT;
CREATE VIEW bank_event_count AS
 SELECT id AS company_id,
 (SELECT count(*) FROM bank_import WHERE company_id=c.id)+
 (SELECT count(*) FROM bank_transaction WHERE company_id=c.id)+
 (SELECT count(*) FROM bank_category WHERE company_id=c.id)+
 (SELECT count(*) FROM bank_row_use WHERE company_id=c.id)+
 (SELECT count(*) FROM bank_row_use u JOIN journal_entry j
 ON j.company_id=u.company_id AND j.reverses_id=u.entry_id WHERE u.company_id=c.id)
 AS revision FROM company c;
INSERT INTO stream_watermark SELECT company_id,lower(hex(randomblob(16))),revision FROM bank_event_count;
CREATE TRIGGER seed_company AFTER INSERT ON company BEGIN
 INSERT INTO stream_watermark VALUES(new.id,lower(hex(randomblob(16))),0);
END;
CREATE TRIGGER bump_bank_import AFTER INSERT ON bank_import BEGIN
 UPDATE stream_watermark SET revision=revision+1 WHERE company_id=new.company_id;
 SELECT raise(ABORT,'missing bank watermark') WHERE changes()<>1;
END;
CREATE TRIGGER bump_bank_transaction AFTER INSERT ON bank_transaction BEGIN
 UPDATE stream_watermark SET revision=revision+1 WHERE company_id=new.company_id;
 SELECT raise(ABORT,'missing bank watermark') WHERE changes()<>1;
END;
CREATE TRIGGER bump_bank_category AFTER INSERT ON bank_category BEGIN
 UPDATE stream_watermark SET revision=revision+1 WHERE company_id=new.company_id;
 SELECT raise(ABORT,'missing bank watermark') WHERE changes()<>1;
END;
CREATE TRIGGER bump_bank_match AFTER INSERT ON bank_match BEGIN
 UPDATE stream_watermark SET revision=revision+1 WHERE company_id=new.company_id;
 SELECT raise(ABORT,'missing bank watermark') WHERE changes()<>1;
END;
CREATE TRIGGER bump_advance AFTER INSERT ON advance BEGIN
 UPDATE stream_watermark SET revision=revision+1 WHERE company_id=new.company_id;
 SELECT raise(ABORT,'missing bank watermark') WHERE changes()<>1;
END;
CREATE TRIGGER bump_opening_payment AFTER INSERT ON opening_payment BEGIN
 UPDATE stream_watermark SET revision=revision+1 WHERE company_id=new.company_id;
 SELECT raise(ABORT,'missing bank watermark') WHERE changes()<>1;
END;
CREATE TRIGGER bump_undo AFTER INSERT ON journal_entry WHEN new.reverses_id IS NOT NULL
 AND EXISTS(SELECT 1 FROM bank_row_use WHERE company_id=new.company_id AND entry_id=new.reverses_id)
BEGIN
 UPDATE stream_watermark SET revision=revision+1 WHERE company_id=new.company_id;
 SELECT raise(ABORT,'missing bank watermark') WHERE changes()<>1;
END;
