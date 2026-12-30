import test from "node:test";
import assert from "node:assert/strict";
import { openDatabase, migrate, schemaFingerprint } from "../src/index.ts";

const H1 = "a".repeat(64), H2 = "b".repeat(64);
function fresh() {
  const db = openDatabase(":memory:");
  migrate(db);
  db.exec("PRAGMA recursive_triggers = OFF");
  db.exec("INSERT INTO company VALUES ('c1','SGD'),('c2','SGD')");
  db.prepare("INSERT INTO document VALUES ('c1','d1',?, 'application/pdf', 10, 't')").run(H1);
  return db;
}
const doc = (db: ReturnType<typeof fresh>, verb: string, co: string, id: string, sha: string) =>
  db.prepare(`${verb} INTO document VALUES (?,?,?, 'application/pdf', 99, 't2')`).run(co, id, sha);

test("migrate is idempotent, fingerprint stable, FK enforced", () => {
  const db = openDatabase(":memory:");
  assert.deepEqual(migrate(db), ["0001_documents.sql", "0002_journal.sql", "0003_expense_evidence.sql", "0004_input_bounds.sql", "0005_bank.sql", "0006_reconciliation.sql", "0007_no_advance_payment.sql", "0008_opening_balance.sql", "0009_credit_note.sql", "0010_advance.sql", "0011_advance_check_speed.sql", "0012_opening_payment.sql"]);
  const f = schemaFingerprint(db);
  assert.deepEqual(migrate(db), []);
  assert.equal(schemaFingerprint(db), f);
  assert.throws(() => db.prepare("INSERT INTO document VALUES ('nope','d',?, 'image/png',1,'t')").run(H1));
});
test("INSERT OR REPLACE rejected on id and sha256 conflicts with recursive triggers off", () => {
  const db = fresh();
  assert.throws(() => doc(db, "INSERT OR REPLACE", "c1", "d1", H2), /already exists/);
  assert.throws(() => doc(db, "INSERT OR REPLACE", "c1", "d9", H1), /already exists/);
  assert.throws(() => doc(db, "INSERT OR IGNORE", "c1", "d1", H2), /already exists/);
  assert.equal((db.prepare("SELECT size FROM document WHERE id='d1'").get() as { size: number }).size, 10);
});
test("UPDATE OR REPLACE and DELETE rejected; other company unaffected", () => {
  const db = fresh();
  doc(db, "INSERT", "c2", "d1", H1);
  assert.throws(() => db.exec("UPDATE OR REPLACE document SET sha256 = '" + H2 + "' WHERE company_id='c1'"), /immutable/);
  assert.throws(() => db.exec("DELETE FROM document"), /immutable/);
  assert.throws(() => db.exec("INSERT OR REPLACE INTO company VALUES ('c1','USD')"), /already exists/);
  assert.equal((db.prepare("SELECT count(*) n FROM document").get() as { n: number }).n, 2);
});
test("changed applied migration is detected", () => {
  const db = openDatabase(":memory:");
  migrate(db);
  db.prepare("UPDATE schema_migration SET sha256 = 'x'").run();
  assert.throws(() => migrate(db), /changed after/);
});

import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

function dirWith(files: Record<string, string>) {
  const d = mkdtempSync(join(tmpdir(), "odm-"));
  for (const [n, s] of Object.entries(files)) writeFileSync(join(d, n), s);
  return d;
}
test("foreign and non-empty unrecognized databases are refused without mutation", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE x (a)");
  assert.throws(() => migrate(db), /unrecognized/);
  assert.equal((db.prepare("SELECT count(*) n FROM sqlite_schema").get() as { n: number }).n, 1);
  const db2 = new DatabaseSync(":memory:");
  db2.exec("PRAGMA application_id = 42");
  assert.throws(() => migrate(db2), /application_id/);
});
test("unknown, missing, reordered and altered history rejected", () => {
  const d1 = dirWith({ "0001_a.sql": "CREATE TABLE a (x INTEGER) STRICT;", "0002_b.sql": "CREATE TABLE b (x INTEGER) STRICT;" });
  const db = openDatabase(":memory:");
  migrate(db, d1);
  const only1 = dirWith({ "0001_a.sql": "CREATE TABLE a (x INTEGER) STRICT;" });
  assert.throws(() => migrate(db, only1), /unknown to this build/);
  const renamed = dirWith({ "0001_a.sql": "CREATE TABLE a (x INTEGER) STRICT;", "0002_c.sql": "CREATE TABLE b (x INTEGER) STRICT;" });
  assert.throws(() => migrate(db, renamed), /mismatch/);
  const gap = dirWith({ "0001_a.sql": "CREATE TABLE a (x INTEGER) STRICT;", "0002_b.sql": "CREATE TABLE b (x INTEGER) STRICT;", "0000_z.sql": "SELECT 1;" });
  assert.throws(() => migrate(db, gap), /mismatch/);
  const altered = dirWith({ "0001_a.sql": "CREATE TABLE a (x INTEGER, y INTEGER) STRICT;", "0002_b.sql": "CREATE TABLE b (x INTEGER) STRICT;" });
  assert.throws(() => migrate(db, altered), /changed after/);
  for (const d of [d1, only1, renamed, gap, altered]) rmSync(d, { recursive: true });
});
test("failing later migration rolls back everything including identity", () => {
  const d = dirWith({ "0001_a.sql": "CREATE TABLE a (x INTEGER) STRICT;", "0002_bad.sql": "CREATE TABLE a (x INTEGER);" });
  const db = new DatabaseSync(":memory:");
  assert.throws(() => migrate(db, d));
  assert.equal((db.prepare("SELECT count(*) n FROM sqlite_schema").get() as { n: number }).n, 0);
  assert.equal((db.prepare("PRAGMA application_id").get() as { application_id: number }).application_id, 0);
  rmSync(d, { recursive: true });
});
test("concurrent startup: second migrator is locked out, then sees applied state", () => {
  const dir = mkdtempSync(join(tmpdir(), "odf-"));
  const path = join(dir, "t.sqlite");
  const a = new DatabaseSync(path, { timeout: 0 }), b = new DatabaseSync(path, { timeout: 0 });
  a.exec("BEGIN IMMEDIATE");
  assert.throws(() => migrate(b), /locked|busy/i);
  a.exec("ROLLBACK");
  assert.deepEqual(migrate(a), ["0001_documents.sql", "0002_journal.sql", "0003_expense_evidence.sql", "0004_input_bounds.sql", "0005_bank.sql", "0006_reconciliation.sql", "0007_no_advance_payment.sql", "0008_opening_balance.sql", "0009_credit_note.sql", "0010_advance.sql", "0011_advance_check_speed.sql", "0012_opening_payment.sql"]);
  assert.deepEqual(migrate(b), []);
  a.close(); b.close(); rmSync(dir, { recursive: true });
});
test("UPSERT conflicts abort and integrity holds", () => {
  const db = fresh();
  assert.throws(() => db.prepare("INSERT INTO document VALUES ('c1','d1',?, 'image/png', 5, 't') ON CONFLICT DO UPDATE SET size = 5").run(H2), /already exists/);
  assert.throws(() => db.prepare("INSERT INTO document VALUES ('c1','d7',?, 'image/png', 5, 't') ON CONFLICT (company_id, sha256) DO UPDATE SET size = 5").run(H1), /already exists/);
  assert.equal((db.prepare("SELECT size FROM document WHERE id='d1'").get() as { size: number }).size, 10);
  assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
  assert.equal((db.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check, "ok");
});

test("identified DB without metadata, drifted schema, empty set and foreign_keys off are rejected with no mutation", () => {
  const db = openDatabase(":memory:");
  migrate(db);
  db.exec("DROP TRIGGER document_delete");
  const before = schemaFingerprint(db);
  assert.throws(() => migrate(db), /does not match/);
  assert.equal(schemaFingerprint(db), before);

  const db2 = openDatabase(":memory:");
  migrate(db2);
  db2.exec("DROP TABLE schema_migration");
  assert.throws(() => migrate(db2), /missing migration metadata/);
  assert.equal((db2.prepare("SELECT count(*) n FROM sqlite_schema WHERE name='schema_migration'").get() as { n: number }).n, 0);

  const empty = dirWith({});
  assert.throws(() => migrate(openDatabase(":memory:"), empty), /empty/);
  const nofk = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });
  assert.throws(() => migrate(nofk), /foreign_keys/);
  rmSync(empty, { recursive: true });
});
test("extra object in an identified database is detected", () => {
  const db = openDatabase(":memory:");
  migrate(db);
  db.exec("CREATE TABLE rogue (x)");
  assert.throws(() => migrate(db), /does not match/);
});

test("metadata table definition drift is detected", () => {
  const db = openDatabase(":memory:");
  migrate(db);
  db.exec("DROP TABLE schema_migration");
  db.exec("CREATE TABLE schema_migration (seq INTEGER PRIMARY KEY, name TEXT NOT NULL, sha256 TEXT NOT NULL) STRICT");
  assert.throws(() => migrate(db), /does not match|mismatch|unknown/);
  const db2 = openDatabase(":memory:");
  migrate(db2);
  db2.exec("CREATE INDEX rogue_idx ON schema_migration(sha256)");
  assert.throws(() => migrate(db2), /does not match/);
});

test("corrupted history ordinals are rejected without mutation", () => {
  const d = dirWith({ "0001_a.sql": "CREATE TABLE a (x INTEGER) STRICT;", "0002_b.sql": "CREATE TABLE b (x INTEGER) STRICT;" });
  const one = dirWith({ "0001_a.sql": "CREATE TABLE a (x INTEGER) STRICT;" });
  const rows = (db: DatabaseSync) => JSON.stringify(db.prepare("SELECT seq, name FROM schema_migration ORDER BY seq").all());
  for (const bad of ["seq = 5", "seq = 0", "seq = -1"]) {
    const db = openDatabase(":memory:");
    migrate(db, one);
    db.exec(`UPDATE schema_migration SET ${bad}`);
    const before = rows(db), schema = schemaFingerprint(db);
    assert.throws(() => migrate(db, one), /ordinal/, bad);
    assert.throws(() => migrate(db, d), /ordinal/, bad);
    assert.equal(rows(db), before);
    assert.equal(schemaFingerprint(db), schema);
  }
  const gap = openDatabase(":memory:");
  migrate(gap, d);
  gap.exec("UPDATE schema_migration SET seq = 3 WHERE seq = 2");
  assert.throws(() => migrate(gap, d), /ordinal/);
  rmSync(d, { recursive: true }); rmSync(one, { recursive: true });
});
