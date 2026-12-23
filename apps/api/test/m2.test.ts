import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { Books } from "../src/books.ts";
import { createApp } from "../src/server.ts";
import { localConfirm } from "../src/approval.ts";
import { MockRunner, type ExtractionRunner } from "../../../packages/extractor/src/index.ts";
import { openDatabase } from "../../../packages/store/src/index.ts";

const H = "ID,Date completed (UTC),State,Description,Amount,Fee,Payment currency";
const csv = (...rows: string[]) => Buffer.from([H, ...rows].join("\n") + "\n");
const PDF = Buffer.from("%PDF-1.4\n% synthetic\n");

function temp() {
  const dir = mkdtempSync(join(tmpdir(), "odm2-"));
  return { dir, books: new Books(dir), done() { this.books.close(); rmSync(dir, { recursive: true }); } };
}

test("import is idempotent and keeps revisions; categories are confirmed, not assumed", () => {
  const t = temp();
  const first = csv("a,2026-03-01,COMPLETED,Hetzner Online,-10.00,0,EUR", "b,,PENDING,Unknown shop,-5.00,0,EUR");
  assert.deepEqual(t.books.importRevolut(first), { added: 2, unchanged: 0 });
  assert.deepEqual(t.books.importRevolut(first), { added: 0, unchanged: 2 });
  assert.deepEqual(t.books.importRevolut(csv("a,2026-03-01,COMPLETED,Hetzner Online,-10.00,0,EUR", "b,2026-03-02,COMPLETED,Unknown shop,-5.00,0,EUR")), { added: 1, unchanged: 1 });
  let rows = t.books.bankTransactions();
  assert.equal(rows.length, 2);
  assert.deepEqual([rows.find((r) => r.id === "a")!.category, rows.find((r) => r.id === "a")!.suggestion], [null, "software"]);
  assert.throws(() => t.books.categorize("a", "EUR", 1n, "payables"), /expense account/);
  assert.throws(() => t.books.categorize("zz", "EUR", 1n, "software"), /unknown or outdated/);
  t.books.categorize("a", "EUR", 1n, "office");
  t.books.categorize("a", "EUR", 1n, "software");
  rows = t.books.bankTransactions();
  assert.equal(rows.find((r) => r.id === "a")!.category, "software");
  assert.throws(() => t.books.importRevolut(csv("c,2026-03-01,COMPLETED,x,-1,0,EUR", "d,2026-03-01,COMPLETED,x,oops,0,EUR")));
  assert.equal(t.books.bankTransactions().length, 2, "a bad row imports nothing");
  const db = openDatabase(join(t.dir, "books.sqlite"));
  db.exec("PRAGMA recursive_triggers = OFF");
  for (const tb of ["bank_import", "bank_transaction", "bank_category"]) {
    assert.throws(() => db.exec(`INSERT OR REPLACE INTO ${tb} SELECT * FROM ${tb}`), /already exists|must be next/, tb);
    assert.throws(() => db.exec(`DELETE FROM ${tb}`), /immutable/, tb);
  }
  db.close();
  t.done();
});

test("report nets reversals, keeps bank and ledger apart, and escapes formulas in the export", () => {
  const t = temp();
  const { id } = t.books.addDocument(PDF);
  t.books.review(id, { vendor: "=cmd()", number: "1", date: "2026-03-01", currency: "EUR", amount: "10.00", expenseAccount: "software" });
  t.books.post(id, 1n);
  t.books.importRevolut(csv("a,2026-03-02,COMPLETED,Hetzner,-10.00,0,EUR", "r,2026-03-02,REVERTED,Hetzner,-99.00,0,EUR", "i,2026-03-02,COMPLETED,income,50.00,0,EUR"));
  const q = t.books.expenseReport("2026-01-01", "2026-12-31");
  assert.deepEqual(q.ledger, [{ currency: "EUR", account: "6100 Software & cloud", total: "10.00" }]);
  assert.deepEqual(q.bankOutflows, [{ currency: "EUR", account: "Uncategorized", total: "10.00" }]);
  t.books.reverse(id, "2026-04-01");
  assert.equal(t.books.expenseReport("2026-01-01", "2026-12-31").ledger[0]!.total, "0.00");
  assert.equal(t.books.expenseReport("2026-04-01", "2026-04-30").ledger[0]!.total, "-10.00");
  const out = t.books.ledgerCsv("2026-01-01", "2026-12-31").trim().split("\r\n");
  assert.equal(out.length, 5);
  assert.ok(out.slice(1).every((l) => l.includes(`"'=cmd()"`) && /"[0-9a-f]{64}"$/.test(l)), "reversal lines keep their evidence");
  assert.throws(() => t.books.expenseReport("2026-02-01", "2026-01-01"), /after/);
  for (const bad of ["2026-02-30", "2026-13-01", "2026-02-29"]) {
    assert.throws(() => t.books.expenseReport(bad, "2026-12-31"), /real dates/, bad);
    assert.throws(() => t.books.ledgerCsv("2026-01-01", bad), /real dates/, bad);
  }
  t.done();
});

test("suggest is off without a runner; with one it only proposes and cleans up", async () => {
  const t = temp();
  const { id } = t.books.addDocument(PDF);
  let staged = "";
  const mock = new MockRunner({ "document.pdf": { file: "document.pdf", confidence: 1, evidence: { vendor: "Acme", date: "2026-02-30", currency: "EUR", amount: "1e9", extra: "x" } } });
  const runner: ExtractionRunner = { extract: (r) => { staged = r.batchDir; return mock.extract(r); } };
  for (const [r, status] of [[undefined, 501], [runner, 200]] as const) {
    const server = createApp(t.books, () => 1, localConfirm, r);
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/documents/${id}/suggest`, { method: "POST", headers: { "x-opendynamics": "1" } });
    assert.equal(res.status, status);
    if (r) assert.deepEqual(await res.json(), { verified: false, proposal: { vendor: "Acme", currency: "EUR" } });
    server.closeAllConnections(); server.close();
  }
  assert.ok(staged && !existsSync(staged));
  assert.equal(t.books.documents()[0]!.status, "received");
  t.done();
});

test("a change back to an earlier version is refused, and a changed row needs its category confirmed again", () => {
  const t = temp();
  const a = csv("a,2026-03-01,COMPLETED,Hetzner,-10.00,0,EUR");
  const b = csv("a,2026-03-01,COMPLETED,Hetzner,-12.00,0,EUR");
  t.books.importRevolut(a);
  t.books.categorize("a", "EUR", 1n, "software");
  t.books.importRevolut(b);
  let row = t.books.bankTransactions()[0]!;
  assert.deepEqual([row.category, row.suggestion, row.changed, row.revision], [null, "software", true, 2]);
  assert.throws(() => t.books.categorize("a", "EUR", 1n, "software"), /outdated/);
  t.books.categorize("a", "EUR", 2n, "software");
  // the exact first file again
  assert.throws(() => t.books.importRevolut(a), /older version.*nothing was imported/);
  assert.deepEqual(t.books.importRevolut(b), { added: 0, unchanged: 1 });
  // the same rows in a different file, plus a new one
  const back = csv("n,2026-03-04,COMPLETED,new,-1.00,0,EUR", "a,2026-03-01,COMPLETED,Hetzner,-10.00,0,EUR");
  assert.throws(() => t.books.importRevolut(back), /older version.*nothing was imported/);
  row = t.books.bankTransactions()[0]!;
  assert.equal(t.books.bankTransactions().length, 1);
  assert.deepEqual([row.amount, row.category], ["-12.00", "software"]);
  t.done();
});

test("stale or invalid categorization over HTTP is a client error", async () => {
  const t = temp();
  t.books.importRevolut(csv("a,2026-03-01,COMPLETED,x,-1.00,0,EUR"));
  const server = createApp(t.books, () => 1);
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  for (const body of [{ id: "a", currency: "EUR", revision: 2, account: "software" }, { id: "a", currency: "EUR", revision: 1, account: "payables" }]) {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/bank/category`,
      { method: "POST", headers: { "x-opendynamics": "1", "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.equal(res.status, 409);
  }
  server.closeAllConnections(); server.close();
  t.done();
});
