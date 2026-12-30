import test from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openDatabase, migrate, schemaFingerprint } from "../src/index.ts";

const HASH = "a".repeat(64);
const seed = (db: ReturnType<typeof openDatabase>, id = "d1") => {
  db.exec("INSERT INTO company VALUES ('c1','SGD')");
  db.prepare("INSERT INTO document VALUES ('c1',?,?,'application/pdf',1,'t')").run(id, HASH);
};

test("oversized extraction is refused before its keys are traversed", () => {
  const db = openDatabase(":memory:");
  migrate(db);
  seed(db);
  const big = `{"a":1,"a":"${"x".repeat(1048576)}"}`;
  assert.throws(() => db.prepare("INSERT INTO expense_extraction VALUES ('c1','d1',1,?,'t')").run(big), /too large/);
});
test("empty and over-long identifiers are rejected", () => {
  const db = openDatabase(":memory:");
  migrate(db);
  db.exec("INSERT INTO company VALUES ('c1','SGD')");
  for (const id of ["", "x".repeat(65), "a\0b", "a\0" + "x".repeat(100), "\0"]) {
    assert.throws(() => db.prepare("INSERT INTO company VALUES (?,'SGD')").run(id), /identifier|CHECK/);
    assert.throws(() => db.prepare("INSERT INTO document VALUES ('c1',?,?,'image/png',1,'t')").run(id, HASH), /identifier/);
    assert.throws(() => db.prepare("INSERT INTO account VALUES ('c1',?,'1','n','asset')").run(id), /identifier/);
    assert.throws(() => db.prepare("INSERT INTO journal_entry VALUES ('c1',?,1,'SGD','2026-01-01','m',NULL)").run(id), /identifier/);
  }
});
test("upgrade refuses existing out-of-bounds identifiers and leaves the database unchanged", () => {
  const src = fileURLToPath(new URL("../migrations/", import.meta.url));
  const old = mkdtempSync(join(tmpdir(), "odb-"));
  for (const f of readdirSync(src).filter((n) => n < "0004")) copyFileSync(join(src, f), join(old, f));
  const long = "a\0" + "x".repeat(100);
  const cases: ((db: ReturnType<typeof openDatabase>) => void)[] = [
    (db) => seed(db, ""),
    (db) => seed(db, long),
    (db) => db.prepare("INSERT INTO company VALUES (?,'SGD')").run(long),
  ];
  for (const bad of cases) {
    const db = openDatabase(":memory:");
    migrate(db, old);
    bad(db);
    const before = schemaFingerprint(db);
    assert.throws(() => migrate(db), /CHECK/);
    assert.equal((db.prepare("SELECT count(*) n FROM schema_migration").get() as { n: number }).n, 3);
    assert.equal(schemaFingerprint(db), before);
  }
  rmSync(old, { recursive: true });
});

test("UTF-8 and UTF-16 databases: valid rows upgrade, NUL ids are refused", () => {
  const src = fileURLToPath(new URL("../migrations/", import.meta.url));
  const old = mkdtempSync(join(tmpdir(), "ode-"));
  for (const f of readdirSync(src).filter((n) => n < "0004")) copyFileSync(join(src, f), join(old, f));
  for (const enc of ["UTF-8", "UTF-16le", "UTF-16be"]) {
    const make = () => {
      const db = openDatabase(":memory:");
      db.exec(`PRAGMA encoding = '${enc}'`);
      migrate(db, old);
      assert.equal((db.prepare("PRAGMA encoding").get() as { encoding: string }).encoding, enc);
      return db;
    };
    const good = make();
    seed(good, "doc-\u00e9\u0100");
    assert.deepEqual(migrate(good), ["0004_input_bounds.sql", "0005_bank.sql", "0006_reconciliation.sql", "0007_no_advance_payment.sql", "0008_opening_balance.sql", "0009_credit_note.sql", "0010_advance.sql", "0011_advance_check_speed.sql", "0012_opening_payment.sql"], enc);
    good.prepare("INSERT INTO account VALUES ('c1','\u0100','1','n','asset')").run();
    assert.throws(() => good.prepare("INSERT INTO account VALUES ('c1',?,'2','n','asset')").run("a\0b"), /identifier/, enc);
    const bad = make();
    seed(bad, "a\0b");
    assert.throws(() => migrate(bad), /CHECK/, enc);
  }
  rmSync(old, { recursive: true });
});
