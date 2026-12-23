import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { openDatabase, migrate } from "../src/index.ts";

const AMT = 2n ** 62n;
function fresh(): DatabaseSync {
  const db = openDatabase(":memory:");
  migrate(db);
  db.exec("PRAGMA recursive_triggers = OFF");
  db.exec(`INSERT INTO company VALUES ('c1','SGD'),('c2','SGD');
    INSERT INTO account VALUES ('c1','exp','5000','Expense','expense'),('c1','ap','2000','Payables','liability'),
      ('c1','rev','4000','Revenue','revenue'),('c2','exp','5000','Expense','expense'),('c2','ap','2000','Payables','liability')`);
  for (const [co, id, h] of [["c1", "d1", "a"], ["c1", "d2", "b"], ["c2", "d1", "a"]]) {
    db.prepare("INSERT INTO document VALUES (?,?,?,'application/pdf',10,'t')").run(co!, id!, h!.repeat(64));
  }
  return db;
}
const extract = (db: DatabaseSync, v = 1, doc = "d1", json = '{"total":"1"}', verb = "INSERT") =>
  db.prepare(`${verb} INTO expense_extraction VALUES ('c1',?,?,?,'t')`).run(doc, v, json);
interface R { v?: number; ev?: number; doc?: string; number?: string; date?: string; cur?: string; amount?: bigint; exp?: string; counter?: string; verb?: string }
const review = (db: DatabaseSync, o: R = {}) =>
  db.prepare(`${o.verb ?? "INSERT"} INTO expense_review VALUES ('c1',?,?,?,'rod','t','acme',?,?,?,?,?,?)`).run(
    o.doc ?? "d1", o.v ?? 1, o.ev ?? 1, o.number ?? "inv-1", o.date ?? "2026-01-31", o.cur ?? "SGD", o.amount ?? AMT, o.exp ?? "exp", o.counter ?? "ap");

interface P { doc?: string; rv?: number; number?: string; entry?: string; seq?: number; date?: string; cur?: string; debit?: bigint; debitAcct?: string; creditAcct?: string }
function post(db: DatabaseSync, o: P = {}) {
  const entry = o.entry ?? "e1", amt = o.debit ?? AMT;
  db.exec("BEGIN");
  try {
    const line = db.prepare("INSERT INTO journal_line VALUES ('c1',?,?,?,?,?)");
    line.run(entry, 1, o.debitAcct ?? "exp", amt, 0n);
    line.run(entry, 2, o.creditAcct ?? "ap", 0n, amt);
    db.prepare("INSERT INTO expense_link VALUES ('c1',?,?,?,'acme',?)").run(o.doc ?? "d1", o.rv ?? 1, entry, o.number ?? "inv-1");
    db.prepare("INSERT INTO journal_entry VALUES ('c1',?,?,?,?,'m',NULL)").run(entry, o.seq ?? 1, o.cur ?? "SGD", o.date ?? "2026-01-31");
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
}
const count = (db: DatabaseSync, t: string) => (db.prepare(`SELECT count(*) n FROM ${t}`).get() as { n: number }).n;
const nothingPosted = (db: DatabaseSync) => {
  for (const t of ["journal_entry", "journal_line", "expense_link"]) assert.equal(count(db, t), 0, t);
};

test("matching review posts journal and link atomically", () => {
  const db = fresh();
  extract(db); review(db); post(db);
  assert.equal(count(db, "expense_link"), 1);
  assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
});
test("journal that disagrees with the review is rolled back completely", () => {
  const db = fresh();
  extract(db); review(db);
  for (const bad of [{ debit: AMT - 1n }, { cur: "EUR" }, { date: "2026-02-01" }, { debitAcct: "ap", creditAcct: "exp" }, { creditAcct: "rev" }] as P[]) {
    assert.throws(() => post(db, bad), /does not match/);
    nothingPosted(db);
  }
});
test("orphan link cannot commit; link cannot be attached to a posted journal", () => {
  const db = fresh();
  extract(db); review(db);
  db.exec("BEGIN");
  db.exec("INSERT INTO expense_link VALUES ('c1','d1',1,'ghost','acme','inv-1')");
  assert.throws(() => db.exec("COMMIT"), /FOREIGN KEY/);
  db.exec("ROLLBACK");
  db.exec(`BEGIN; INSERT INTO journal_line VALUES ('c1','plain',1,'exp',1,0),('c1','plain',2,'ap',0,1);
    INSERT INTO journal_entry VALUES ('c1','plain',1,'SGD','2026-01-31','m',NULL); COMMIT`);
  assert.throws(() => db.exec("INSERT INTO expense_link VALUES ('c1','d1',1,'plain','acme','inv-1')"), /already posted/);
});
test("stale review or stale extraction cannot post", () => {
  const db = fresh();
  extract(db); review(db);
  extract(db, 2);
  assert.throws(() => post(db), /latest/);
  assert.throws(() => review(db, { v: 2, ev: 1 }), /latest extraction/);
  review(db, { v: 2, ev: 2 });
  assert.throws(() => post(db, { rv: 1 }), /latest/);
  nothingPosted(db);
  post(db, { rv: 2 });
});
test("one posting per document, journal and vendor invoice number; posted evidence is sealed", () => {
  const db = fresh();
  extract(db); review(db); post(db);
  extract(db, 1, "d2"); review(db, { doc: "d2" });
  assert.throws(() => post(db, { doc: "d2", entry: "e2", seq: 2 }), /already exists/);
  assert.throws(() => extract(db, 2), /already posted/);
  assert.throws(() => review(db, { v: 2 }), /already posted/);
  assert.equal(count(db, "journal_entry"), 1);
});
test("REPLACE/IGNORE/UPDATE/DELETE cannot alter evidence with recursive triggers off", () => {
  const db = fresh();
  extract(db); review(db);
  for (const verb of ["INSERT OR REPLACE", "INSERT OR IGNORE"]) {
    assert.throws(() => extract(db, 1, "d1", '{"total":"2"}', verb), /must be next/);
    assert.throws(() => review(db, { verb, amount: 1n }), /must be next/);
  }
  post(db);
  extract(db, 1, "d2"); review(db, { doc: "d2", number: "inv-2" });
  for (const [doc, entry, num] of [["d1", "x", "n"], ["d2", "e1", "inv-2"], ["d2", "x", "inv-1"]]) {
    assert.throws(() => db.prepare("INSERT OR REPLACE INTO expense_link VALUES ('c1',?,1,?,'acme',?)").run(doc!, entry!, num!), /already exists/);
  }
  for (const t of ["expense_extraction", "expense_review", "expense_link"]) {
    assert.throws(() => db.exec(`UPDATE OR REPLACE ${t} SET company_id = company_id`), /immutable/);
    assert.throws(() => db.exec(`DELETE FROM ${t}`), /immutable/);
  }
});
test("ambiguous or non-object extraction JSON and wrong account roles are rejected", () => {
  const db = fresh();
  for (const bad of ['{"a":1,"a":2}', '{"x":{"a":1,"a":2}}', '{"total":1,"tot\\u0061l":2}']) {
    assert.throws(() => extract(db, 1, "d1", bad), /duplicate/, bad);
  }
  for (const bad of ["[1]", "1", "{bad", "{a:1}"]) assert.throws(() => extract(db, 1, "d1", bad), undefined, bad);
  assert.equal(count(db, "expense_extraction"), 0);
  extract(db, 1, "d1", '{"l":[{"a":1},{"a":2}]}');
  for (const bad of [{ exp: "ap" }, { counter: "exp" }, { counter: "rev" }] as R[]) assert.throws(() => review(db, bad), /accounts must be/);
  assert.throws(() => review(db, { amount: 0n }), /CHECK/);
});
