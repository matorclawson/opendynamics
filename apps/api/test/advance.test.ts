import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { Books } from "../src/books.ts";
import { createApp } from "../src/server.ts";

const CSV = "ID,Date completed (UTC),State,Description,Amount,Fee,Payment currency\n" +
  "dep,2026-01-05,COMPLETED,Acme deposit,-60.00,0.00,EUR\nrest,2026-01-20,COMPLETED,Acme,-40.00,0.00,EUR\n" +
  "full,2026-01-20,COMPLETED,Acme,-100.00,0.00,EUR\nin,2026-01-05,COMPLETED,Client,60.00,0.00,EUR\n";

function temp() {
  const dir = mkdtempSync(join(tmpdir(), "odadv-"));
  const books = new Books(dir);
  let n = 0;
  const upload = () => books.addDocument(Buffer.from(`%PDF-1.4\n% synthetic ${++n}\n`)).id;
  const invoice = (number: string, amount = "100.00", vendor = "Acme", currency = "EUR") => {
    const id = upload();
    books.review(id, { vendor, number, date: "2026-01-10", currency, amount, expenseAccount: "software" });
    books.post(id, 1n);
    return id;
  };
  books.importRevolut(Buffer.from(CSV));
  const row = (id: string) => ({ bankId: id, currency: "EUR", revision: BigInt(books.bankTransactions().find((t) => t.id === id)!.revision), vendor: "Acme" });
  const advance = (id = "dep") => books.recordAdvance(row(id)).advanceId;
  const apply = (a: string, of: string, amount: string, date = "2026-01-10") => books.applyAdvance(a, { invoice: of, amount, date }).applicationId;
  const net = () => Object.fromEntries(books.trialBalance().map((r) => [r.code, r.net]));
  const status = (id: string) => books.documents().find((d) => d.id === id)!.status;
  const candidates = (id: string) => books.paymentCandidates(id).map((c) => c.id);
  const unresolved = (to: string) => books.accountantPack("2026-01-01", to).toString("latin1");
  return { dir, books, upload, invoice, row, advance, apply, net, status, candidates, unresolved, done: () => { books.close(); rmSync(dir, { recursive: true }); } };
}

test("a deposit is held as an advance, applied to the invoice, and only the rest is paid", () => {
  const { books, invoice, advance, apply, net, status, candidates, unresolved, done } = temp();
  const a = advance();
  assert.deepEqual(net(), { "1000": "-60.00", "1300": "60.00" });
  assert.match(unresolved("2026-01-31"), /advance_unapplied","dep"/);
  assert.doesNotMatch(unresolved("2026-01-31"), /bank_unreconciled","dep"/);
  const inv = invoice("A1");
  const used = apply(a, inv, "60.00");
  assert.deepEqual(net(), { "1000": "-60.00", "1300": "0.00", "2000": "-40.00", "6100": "100.00" });
  assert.deepEqual(candidates(inv), ["rest"]);
  books.match(inv, "rest", BigInt(books.paymentCandidates(inv)[0]!.revision));
  assert.equal(net()["2000"], "0.00");
  // Undoing what the payment relied on would leave the invoice paid and still owing.
  assert.throws(() => books.reverseApplication(used, "2026-02-01"), /over-settled, or shown as paid/);
  assert.throws(() => books.reverseAdvance(a, "2026-02-01"), /reverse the application first/);
  assert.throws(() => books.reverse(inv, "2026-02-01"), /payment/);
  books.unmatch(inv, "2026-02-01");
  assert.throws(() => books.reverse(inv, "2026-02-01"), /advance is applied/);
  assert.throws(() => books.reverseApplication(used, "2026-01-31"), /over-settled, or shown as paid/);
  books.reverseApplication(used, "2026-02-01");
  books.reverseAdvance(a, "2026-02-01");
  assert.equal(net()["2000"], "-100.00");
  assert.equal(status(inv), "posted");
  done();
});

test("an advance is never over-used, on any date, and only for its own supplier and currency", () => {
  const { books, invoice, row, advance, apply, status, done } = temp();
  assert.throws(() => books.recordAdvance(row("in")), /payment out/);
  const a = advance();
  assert.throws(() => books.recordAdvance(row("dep")), /already a payment or an advance/);
  const one = invoice("A1"), two = invoice("A2", "25.00"), other = invoice("B1", "100.00", "Other"), sgd = invoice("A3", "100.00", "Acme", "SGD");
  assert.throws(() => apply(a, other, "1.00"), /same supplier and currency/);
  assert.throws(() => apply(a, sgd, "1.00"), /same supplier and currency/);
  assert.throws(() => apply(a, one, "60.01"), /more of the advance/);
  assert.throws(() => apply(a, two, "25.01"), /over-settled/);
  assert.throws(() => apply(a, one, "1.00", "2026-01-09"), /over-settled/);
  const first = apply(a, one, "40.00", "2026-02-01");
  // Backdating may not borrow what a later application already uses.
  assert.throws(() => apply(a, two, "25.00", "2026-01-15"), /more of the advance/);
  const second = apply(a, two, "20.00", "2026-01-15");
  assert.deepEqual(books.advances().map((x) => [x.remaining, x.applications.map((p) => p.amount)]), [["0.00", ["20.00", "40.00"]]]);
  books.reverseApplication(first, "2026-03-01");
  assert.throws(() => apply(a, two, "5.00", "2026-02-15"), /more of the advance/);
  apply(a, two, "5.00", "2026-03-01");
  assert.equal(status(two), "settled");
  books.reverseApplication(second, "2026-03-01");
  done();
});

test("a bank row is one thing at a time, and no payment is dated before the application it relies on", () => {
  const { books, invoice, advance, apply, candidates, done } = temp();
  const inv = invoice("A1");
  books.match(inv, "full", BigInt(books.paymentCandidates(inv).find((c) => c.id === "full")!.revision));
  assert.throws(() => advance("full"), /already a payment or an advance/);
  books.unmatch(inv, "2026-02-01");
  assert.throws(() => advance("full"), /still in use on that date/);
  const a = advance();
  apply(a, inv, "60.00", "2026-02-01"); // the 40.00 row of 20 January is too early to finish the job
  assert.deepEqual(candidates(inv), []);
  const credit = () => books.creditNote(books.addDocument(Buffer.from("%PDF-1.4\n% note\n")).id, { invoice: inv, number: "CN-1", date: "2026-02-01", amount: "1.00" });
  assert.throws(credit, /reverse the application first/);
  done();
});

test("the database alone refuses an over-used advance and a row slipped ahead of its journal", () => {
  const { dir, books, invoice, advance, done } = temp();
  const a = advance(), inv = invoice("A1");
  const db = new DatabaseSync(join(dir, "books.sqlite"));
  db.exec("PRAGMA foreign_keys = ON; BEGIN");
  const row = (entry: string, cents: number) => db.exec(`INSERT INTO journal_line VALUES ('dreamhuggers','${entry}',1,'payables',${cents},0), ('dreamhuggers','${entry}',2,'supplier-advances',0,${cents});
    INSERT INTO advance_application VALUES ('dreamhuggers','${entry}','${a}','${inv}',${cents},'me','now')`);
  const header = (entry: string) => db.exec(`INSERT INTO journal_entry SELECT 'dreamhuggers','${entry}',max(seq)+1,'EUR','2026-01-10','advance applied',NULL FROM journal_entry`);
  row("x", 6001);
  assert.throws(() => row("y", 1), /no posted journal yet/);
  assert.throws(() => header("x"), /more of the advance/);
  assert.throws(() => db.exec("UPDATE advance SET amount = 1"), /immutable/);
  db.exec("ROLLBACK"); db.close();
  assert.equal(books.advances()[0]!.remaining, "60.00");
  done();
});

test("the API records, applies and reverses an advance", async () => {
  const { books, invoice, row, net, done } = temp();
  const inv = invoice("A1");
  const server = createApp(books, () => 1);
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (path: string, body: string) => fetch(base + path, { method: "POST", headers: { "content-type": "application/json", "x-opendynamics": "1" }, body });
  try {
    const r = row("dep");
    const made = await post("/api/advances", `{"bankId":"dep","currency":"EUR","revision":${r.revision},"vendor":"Acme"}`);
    assert.equal(made.status, 201);
    const { advanceId } = await made.json() as { advanceId: string };
    const used = await post(`/api/advances/${advanceId}/apply`, JSON.stringify({ invoice: inv, amount: "60.00", date: "2026-01-10" }));
    const { applicationId } = await used.json() as { applicationId: string };
    assert.equal((await post(`/api/advances/${advanceId}/apply`, JSON.stringify({ invoice: inv, amount: "1.00", date: "2026-01-10" }))).status, 409);
    assert.equal((await fetch(base + "/api/advances")).status, 200);
    assert.equal((await post(`/api/advance-applications/${applicationId}/reverse`, `{"date":"2026-01-11"}`)).status, 201);
    assert.equal((await post(`/api/advances/${advanceId}/reverse`, `{"date":"2026-01-11"}`)).status, 201);
    assert.equal(net()["2000"], "-100.00");
  } finally { server.closeAllConnections(); server.close(); done(); }
});

test("a bank row revised after it was advanced is listed, even when the advance is used up", () => {
  const { books, invoice, advance, apply, unresolved, done } = temp();
  apply(advance(), invoice("A1"), "60.00");
  assert.doesNotMatch(unresolved("2026-01-31"), /bank_changed_after_advance/);
  books.importRevolut(Buffer.from("ID,Date completed (UTC),State,Description,Amount,Fee,Payment currency\ndep,2026-01-05,COMPLETED,Acme deposit,-75.00,0.00,EUR\n"));
  assert.match(unresolved("2026-01-31"), /bank_changed_after_advance","dep","[^"]*-75\.00/);
  done();
});

test("the advance header refuses a bank row superseded since the advance row was written", () => {
  const { dir, done } = temp();
  const db = new DatabaseSync(join(dir, "books.sqlite"));
  db.exec("PRAGMA foreign_keys = ON; BEGIN");
  db.exec(`INSERT INTO journal_line VALUES ('dreamhuggers','x',1,'supplier-advances',6000,0), ('dreamhuggers','x',2,'bank',0,6000);
    INSERT INTO advance SELECT 'dreamhuggers','x','acme',provider,upstream_id,currency,revision,6000,'me','now' FROM bank_transaction WHERE upstream_id = 'dep';
    INSERT INTO bank_transaction SELECT company_id,provider,upstream_id,currency,revision+1,import_sha256,replace(hex(zeroblob(32)),'0','a'),state,booked_date,-7500,fee,description FROM bank_transaction WHERE upstream_id = 'dep'`);
  assert.throws(() => db.exec("INSERT INTO journal_entry SELECT 'dreamhuggers','x',max(seq)+1,'EUR','2026-01-05','supplier advance',NULL FROM journal_entry"), /does not match the bank row/);
  db.exec("ROLLBACK"); db.close();
  done();
});

test("a dating refusal from the database reaches the API as a conflict", async () => {
  const { books, invoice, advance, apply, done } = temp();
  const inv = invoice("A1");
  books.reverseApplication(apply(advance(), inv, "60.00", "2026-02-01"), "2026-03-01");
  assert.throws(() => books.reverse(inv, "2026-02-15"), { name: "Error", status: 409 } as object);
  const server = createApp(books, () => 1);
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/documents/${inv}/reverse`,
    { method: "POST", headers: { "content-type": "application/json", "x-opendynamics": "1" }, body: `{"date":"2026-02-15"}` });
  assert.equal(res.status, 409);
  server.closeAllConnections(); server.close(); done();
});
