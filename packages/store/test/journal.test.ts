import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { openDatabase, migrate } from "../src/index.ts";

function fresh(): DatabaseSync {
  const db = openDatabase(":memory:");
  migrate(db);
  db.exec("PRAGMA recursive_triggers = OFF");
  db.exec(`INSERT INTO company VALUES ('c1','SGD'),('c2','SGD');
    INSERT INTO account VALUES ('c1','cash','1000','Cash','asset'),('c1','exp','5000','Expense','expense'),('c2','cash','1000','Cash','asset')`);
  return db;
}
type Line = [string, bigint, bigint];
function post(db: DatabaseSync, id: string, seq: number, lines: Line[], opts: { co?: string; cur?: string; rev?: string | null; date?: string } = {}) {
  const co = opts.co ?? "c1";
  db.exec("BEGIN");
  try {
    lines.forEach(([acct, d, c], i) => db.prepare("INSERT INTO journal_line VALUES (?,?,?,?,?,?)").run(co, id, i + 1, acct, d, c));
    db.prepare("INSERT INTO journal_entry VALUES (?,?,?,?,?,?,?)").run(co, id, seq, opts.cur ?? "SGD", opts.date ?? "2026-01-31", "m", opts.rev ?? null);
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
}
const count = (db: DatabaseSync, t: string) => (db.prepare(`SELECT count(*) n FROM ${t}`).get() as { n: number }).n;
const BASE: Line[] = [["exp", 100n, 0n], ["cash", 0n, 100n]];

test("balanced entry posts; unbalanced / one-line / gap / bad date / bad currency leave no residue", () => {
  const db = fresh();
  post(db, "e1", 1, BASE);
  assert.throws(() => post(db, "e2", 2, [["exp", 100n, 0n], ["cash", 0n, 99n]]), /not balanced/);
  assert.throws(() => post(db, "e2", 2, [["exp", 100n, 0n]]), /two lines/);
  assert.throws(() => post(db, "e2", 3, BASE), /sequence/);
  assert.throws(() => post(db, "e2", 2, BASE, { date: "2026-02-30" }), /CHECK|constraint/i);
  assert.throws(() => post(db, "e2", 2, BASE, { cur: "sgd" }), /CHECK|constraint/i);
  assert.equal(count(db, "journal_entry"), 1);
  assert.equal(count(db, "journal_line"), 2);
});
test("orphan lines cannot commit (deferred FK); lines for a posted header rejected", () => {
  const db = fresh();
  db.exec("BEGIN");
  db.prepare("INSERT INTO journal_line VALUES ('c1','ghost',1,'exp',5,0)").run();
  assert.throws(() => db.exec("COMMIT"));
  db.exec("ROLLBACK");
  assert.equal(count(db, "journal_line"), 0);
  post(db, "e1", 1, BASE);
  assert.throws(() => db.prepare("INSERT INTO journal_line VALUES ('c1','e1',3,'exp',5,0)").run(), /already posted/);
  assert.equal(count(db, "journal_line"), 2);
});
test("exact balance beyond int64 totals; near-miss rejected", () => {
  const db = fresh();
  const M = 2n ** 63n - 1n;
  post(db, "e1", 1, [["exp", M, 0n], ["exp", M, 0n], ["cash", 0n, M], ["cash", 0n, M]]);
  post(db, "e2", 2, [["exp", M, 0n], ["exp", 1n, 0n], ["cash", 0n, M], ["cash", 0n, 1n]]);
  assert.throws(() => post(db, "e3", 3, [["exp", M, 0n], ["exp", M, 0n], ["cash", 0n, M], ["cash", 0n, M - 1n]]), /not balanced/);
  assert.throws(() => post(db, "e3", 3, [["exp", 2n ** 32n, 0n], ["cash", 0n, 2n ** 32n - 1n]]), /not balanced/);
  assert.throws(() => post(db, "e3", 3, [["exp", 4294967295n, 0n], ["exp", 1n, 0n], ["cash", 0n, 4294967296n - 1n], ["cash", 0n, 2n]]), /not balanced/);
  post(db, "e3", 3, [["exp", 4294967295n, 0n], ["exp", 1n, 0n], ["cash", 0n, 2n ** 32n - 1n], ["cash", 0n, 1n]]);
  assert.equal(count(db, "journal_entry"), 3);
});
test("invalid and year-0000 dates rejected", () => {
  const db = fresh();
  for (const d of ["2026-02-30", "0000-01-01", "2026-13-01", "2026-1-01", "abcd-ef-gh", "2026-02-29"]) {
    assert.throws(() => post(db, "e1", 1, BASE, { date: d }), /CHECK|constraint/i, d);
  }
  post(db, "e1", 1, BASE, { date: "2028-02-29" });
});
test("lines are one-sided, non-negative and company-scoped", () => {
  const db = fresh();
  assert.throws(() => post(db, "e1", 1, [["exp", 5n, 5n], ["cash", 0n, 0n]]));
  assert.throws(() => post(db, "e1", 1, [["exp", -5n, 0n], ["cash", 0n, -5n]]));
  assert.throws(() => post(db, "e1", 1, [["exp", 5n, 0n], ["cash", 0n, 5n]], { co: "c2" }));
  assert.equal(count(db, "journal_entry"), 0);
});
test("REPLACE/IGNORE/UPDATE/DELETE cannot alter posted history (recursive triggers off)", () => {
  const db = fresh();
  post(db, "e1", 1, BASE);
  const hdr = (v: string) => `${v} INTO journal_entry VALUES ('c1','e1',1,'EUR','2026-02-01','x',NULL)`;
  assert.throws(() => db.exec(hdr("INSERT OR REPLACE")), /already exists/);
  assert.throws(() => db.exec(hdr("INSERT OR IGNORE")), /already exists/);
  assert.throws(() => db.exec("INSERT OR REPLACE INTO journal_entry VALUES ('c1','zz',1,'SGD','2026-02-01','x',NULL)"), /already exists/);
  assert.throws(() => db.exec("INSERT OR REPLACE INTO journal_line VALUES ('c1','e1',1,'cash',0,100)"), /already exists|posted/);
  assert.throws(() => db.exec("INSERT OR REPLACE INTO account VALUES ('c1','zz','1000','x','asset')"), /already exists/);
  assert.throws(() => db.exec("UPDATE OR REPLACE journal_line SET debit = 1"), /immutable/);
  assert.throws(() => db.exec("DELETE FROM journal_entry"), /immutable/);
  assert.equal(Number((db.prepare("SELECT debit FROM journal_line WHERE line_no=1").get() as { debit: number }).debit), 100);
});
test("reversal must mirror, match currency, and happen once", () => {
  const db = fresh();
  post(db, "e1", 1, BASE);
  const mirror: Line[] = [["exp", 0n, 100n], ["cash", 100n, 0n]];
  assert.throws(() => post(db, "r1", 2, BASE, { rev: "e1" }), /mirror/);
  assert.throws(() => post(db, "r1", 2, mirror, { rev: "e1", date: "2026-01-30" }), /before the original/);
  assert.throws(() => post(db, "r1", 2, mirror, { rev: "e1", cur: "EUR" }), /currency/);
  assert.throws(() => post(db, "r1", 2, [["cash", 100n, 0n], ["exp", 0n, 99n]], { rev: "e1" }));
  assert.throws(() => post(db, "r1", 2, mirror, { rev: "nope" }));
  post(db, "r1", 2, mirror, { rev: "e1" });
  assert.throws(() => post(db, "r2", 3, mirror, { rev: "e1" }), /already exists/);
  assert.equal(count(db, "journal_entry"), 2);
});
test("per-company sequences and integrity checks", () => {
  const db = fresh();
  post(db, "e1", 1, BASE);
  post(db, "e1", 1, [["cash", 7n, 0n], ["cash", 0n, 7n]], { co: "c2" });
  assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
  assert.equal((db.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check, "ok");
});
test("reversal with repeated identical lines is compared line by line", () => {
  const db = fresh();
  post(db, "e1", 1, [["exp", 10n, 0n], ["exp", 5n, 0n], ["exp", 10n, 0n], ["cash", 0n, 25n]]);
  // same multiset of mirrored lines, wrong positions
  assert.throws(() => post(db, "r1", 2, [["exp", 0n, 10n], ["exp", 0n, 10n], ["exp", 0n, 5n], ["cash", 25n, 0n]], { rev: "e1" }), /mirror/);
  // balanced (20 = 20) but wrong multiplicity: must fail on mirror, not balance
  assert.throws(() => post(db, "r1", 2, [["exp", 0n, 10n], ["exp", 0n, 5n], ["exp", 0n, 5n], ["cash", 20n, 0n]], { rev: "e1" }), /mirror/);
  assert.throws(() => post(db, "r9", 2, BASE.concat(Array.from({ length: 1000 }, () => ["exp", 1n, 0n] as Line)).concat([["cash", 0n, 1000n]]), {}), /CHECK|constraint/i);
  post(db, "r1", 2, [["exp", 0n, 10n], ["exp", 0n, 5n], ["exp", 0n, 10n], ["cash", 25n, 0n]], { rev: "e1" });
});
