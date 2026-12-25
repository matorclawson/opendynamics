import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Books } from "../src/books.ts";
import { openDatabase } from "../../../packages/store/src/index.ts";

const H = "ID,Date completed (UTC),State,Description,Amount,Fee,Payment currency";
const csv = (...rows: string[]) => Buffer.from([H, ...rows].join("\n") + "\n");

function temp() {
  const dir = mkdtempSync(join(tmpdir(), "odmt-"));
  const books = new Books(dir);
  const invoice = (n: string, amount = "10.00", currency = "EUR") => {
    const { id } = books.addDocument(Buffer.from(`%PDF-1.4\n% ${n}\n`));
    books.review(id, { vendor: "Acme", number: n, date: "2026-03-10", currency, amount, expenseAccount: "software" });
    books.post(id, 1n);
    return id;
  };
  const net = () => Object.fromEntries(books.trialBalance().map((r) => [r.code, r.net]));
  return { dir, books, invoice, net, done() { books.close(); rmSync(dir, { recursive: true }); } };
}

test("only exact, fee-free, same-currency rows in the window are candidates", () => {
  const t = temp();
  const id = t.invoice("1");
  t.books.importRevolut(csv(
    "ok,2026-03-12,COMPLETED,ACME Cloud,-10.00,0,EUR", "early,2026-03-02,COMPLETED,x,-10.00,0,EUR", "late,2026-05-10,COMPLETED,x,-10.00,0,EUR",
    "amt,2026-03-12,COMPLETED,x,-10.01,0,EUR", "cur,2026-03-12,COMPLETED,x,-10.00,0,SGD", "fee,2026-03-12,COMPLETED,x,-10.00,0.10,EUR",
    "in,2026-03-12,COMPLETED,x,10.00,0,EUR", "pend,,PENDING,x,-10.00,0,EUR"));
  assert.deepEqual(t.books.paymentCandidates(id).map((c) => [c.id, c.namesVendor]), [["ok", true]]);
  for (const other of ["early", "amt", "cur", "fee", "in", "pend"]) assert.throws(() => t.books.match(id, other, 1n), /no longer/, other);
  t.done();
});

test("match pays the invoice once; reversal is blocked until the payment is undone; rematch is possible", () => {
  const t = temp();
  const a = t.invoice("1"), b = t.invoice("2");
  t.books.importRevolut(csv("p,2026-03-12,COMPLETED,Acme,-10.00,0,EUR"));
  t.books.match(a, "p", 1n);
  assert.deepEqual(t.net(), { "1000": "-10.00", "2000": "-10.00", "6100": "20.00" });
  assert.equal(t.books.documents().find((d) => d.id === a)!.status, "paid");
  assert.deepEqual(t.books.paymentCandidates(b), []);
  assert.throws(() => t.books.match(b, "p", 1n), /no longer/);
  assert.throws(() => t.books.reverse(a, "2026-03-20"), /undo the payment/);
  assert.throws(() => t.books.unmatch(a, "2026-03-11"), /before the payment/);
  t.books.unmatch(a, "2026-03-12");
  assert.equal(t.books.bankTransactions()[0]!.canRecordAdvance, true);
  assert.deepEqual(t.net(), { "1000": "0.00", "2000": "-20.00", "6100": "20.00" });
  assert.throws(() => t.books.unmatch(a, "2026-03-12"), /no payment/);
  t.books.match(b, "p", 1n);
  t.books.reverse(a, "2026-03-20");
  t.done();
});

test("the pack keeps matched rows out, flags a row that changed, and carries payment evidence", () => {
  const t = temp();
  const id = t.invoice("1");
  const unpaid = t.invoice("2", "99.00");
  t.books.importRevolut(csv("p,2026-04-02,COMPLETED,Acme,-10.00,0,EUR"));
  t.books.match(id, "p", 1n);
  const april = () => t.books.accountantPack("2026-04-01", "2026-04-30").toString("latin1");
  assert.doesNotMatch(april(), /"bank_unreconciled","p"/);
  assert.match(april(), new RegExp(`"invoice_without_payment","${unpaid}"`));
  assert.match(t.books.ledgerCsv("2026-04-01", "2026-04-30"), /"acme","1","[0-9a-f]{64}"/, "payment rows carry the invoice original");
  assert.match(april(), /originals\/[0-9a-f]{64}\.pdf/);
  t.books.importRevolut(csv("p,,REVERTED,Acme,-10.00,0,EUR"));
  assert.match(april(), /"bank_changed_after_match","p"/);
  t.done();
});

test("database refuses a forged or mutated match", () => {
  const t = temp();
  const id = t.invoice("1");
  t.books.importRevolut(csv("p,2026-03-12,COMPLETED,Acme,-10.00,0,EUR", "q,2026-03-12,COMPLETED,x,-9.00,0,EUR"));
  const db = openDatabase(join(t.dir, "books.sqlite"));
  db.exec("PRAGMA recursive_triggers = OFF");
  const forge = (row: string, amount: number) => `BEGIN;
    INSERT INTO journal_line VALUES ('dreamhuggers','f',1,'payables',${amount},0),('dreamhuggers','f',2,'bank',0,${amount});
    INSERT INTO bank_match VALUES ('dreamhuggers','f','${id}','revolut-csv','${row}','EUR',1,'bank','x','t');
    INSERT INTO journal_entry VALUES ('dreamhuggers','f',2,'EUR','2026-03-12','m',NULL); COMMIT`;
  for (const [row, amount] of [["q", 900], ["q", 1000], ["p", 900]] as const) {
    assert.throws(() => db.exec(forge(row, amount)), /does not match/, `${row} ${amount}`);
    db.exec("ROLLBACK");
  }
  t.books.match(id, "p", 1n);
  assert.throws(() => db.exec("INSERT OR REPLACE INTO bank_match SELECT * FROM bank_match"), /already/);
  assert.throws(() => db.exec("DELETE FROM bank_match"), /immutable/);
  t.books.unmatch(id, "2026-03-13");
  const undo = (db.prepare("SELECT r.id AS id FROM journal_entry r JOIN bank_match m ON m.entry_id = r.reverses_id").get() as { id: string }).id;
  assert.throws(() => db.exec(`BEGIN; INSERT INTO journal_line VALUES ('dreamhuggers','g',1,'payables',1000,0),('dreamhuggers','g',2,'bank',0,1000);
    INSERT INTO journal_entry VALUES ('dreamhuggers','g',4,'EUR','2026-03-14','m','${undo}'); COMMIT`), /cannot itself be reversed/);
  db.exec("ROLLBACK");
  assert.throws(() => db.exec("UPDATE OR REPLACE bank_match SET revision = 1"), /immutable/);
  db.close();
  t.done();
});

test("an undo takes effect on its date: no double count, early reversal or rewritten history", () => {
  const t = temp();
  const a = t.invoice("1"), b = t.invoice("2");
  t.books.importRevolut(csv("p,2026-03-12,COMPLETED,Acme,-10.00,0,EUR", "q,2026-03-20,COMPLETED,Acme,-10.00,0,EUR"));
  t.books.match(a, "p", 1n);
  const march = () => t.books.accountantPack("2026-03-01", "2026-03-31").toString("latin1");
  const before = march();
  t.books.unmatch(a, "2026-04-01");
  assert.equal(t.books.bankTransactions().find((row) => row.id === "p")!.canRecordAdvance, false);
  assert.ok(march() === before, "a later undo leaves the March pack byte-identical");
  assert.match(t.books.accountantPack("2026-04-01", "2026-04-30").toString("latin1"), new RegExp(`"invoice_without_payment","${a}"`));
  assert.throws(() => t.books.match(b, "p", 1n), /no longer/, "same row cannot pay twice in March");
  assert.throws(() => t.books.match(a, "q", 1n), /no longer/, "same invoice cannot be paid twice in March");
  assert.throws(() => t.books.reverse(a, "2026-03-15"), /before the payment was undone/);
  const db = openDatabase(join(t.dir, "books.sqlite"));
  const forge = (doc: string, row: string, date: string) => `BEGIN;
    INSERT INTO journal_line VALUES ('dreamhuggers','f',1,'payables',1000,0),('dreamhuggers','f',2,'bank',0,1000);
    INSERT INTO bank_match VALUES ('dreamhuggers','f','${doc}','revolut-csv','${row}','EUR',1,'bank','x','t');
    INSERT INTO journal_entry VALUES ('dreamhuggers','f',5,'EUR','${date}','m',NULL); COMMIT`;
  for (const [doc, row, date] of [[b, "p", "2026-03-12"], [a, "q", "2026-03-20"]] as const) {
    assert.throws(() => db.exec(forge(doc, row, date)), /before an earlier payment/);
    db.exec("ROLLBACK");
  }
  const original = (db.prepare("SELECT entry_id AS id FROM expense_link WHERE document_id = ?").get(a) as { id: string }).id;
  assert.throws(() => db.exec(`BEGIN; INSERT INTO journal_line VALUES ('dreamhuggers','r',1,'software',0,1000),('dreamhuggers','r',2,'payables',1000,0);
    INSERT INTO journal_entry VALUES ('dreamhuggers','r',5,'EUR','2026-03-15','m','${original}'); COMMIT`), /before its payment was undone/);
  db.exec("ROLLBACK");
  db.close();
  t.books.reverse(a, "2026-04-01");
  // undone on the payment date, the row is free again
  const c = t.invoice("3");
  t.books.match(b, "q", 1n);
  t.books.unmatch(b, "2026-03-20");
  t.books.match(c, "q", 1n);
  t.done();
});

test("a matched row redated outside the period is still flagged", () => {
  const t = temp();
  const id = t.invoice("1");
  t.books.importRevolut(csv("p,2026-03-12,COMPLETED,Acme,-10.00,0,EUR"));
  t.books.match(id, "p", 1n);
  t.books.importRevolut(csv("p,2026-05-01,COMPLETED,Acme,-10.00,0,EUR"));
  assert.match(t.books.accountantPack("2026-03-01", "2026-03-31").toString("latin1"), /"bank_changed_after_match","p"/);
  t.done();
});

test("a payment booked before the invoice is neither offered nor accepted by the database", () => {
  const t = temp();
  const id = t.invoice("1"); // dated 2026-03-10
  t.books.importRevolut(csv("p,2026-03-09,COMPLETED,Acme,-10.00,0,EUR", "s,2026-03-10,COMPLETED,Acme,-10.00,0,EUR"));
  assert.deepEqual(t.books.paymentCandidates(id).map((c) => c.id), ["s"]);
  assert.throws(() => t.books.match(id, "p", 1n), /no longer/);
  const db = openDatabase(join(t.dir, "books.sqlite"));
  assert.throws(() => db.exec(`BEGIN;
    INSERT INTO journal_line VALUES ('dreamhuggers','f',1,'payables',1000,0),('dreamhuggers','f',2,'bank',0,1000);
    INSERT INTO bank_match VALUES ('dreamhuggers','f','${id}','revolut-csv','p','EUR',1,'bank','x','t');
    INSERT INTO journal_entry VALUES ('dreamhuggers','f',2,'EUR','2026-03-09','m',NULL); COMMIT`), /before the invoice/);
  db.exec("ROLLBACK");
  db.close();
  t.done();
});

test("cross-period: a late-March outflow cannot settle an April invoice", () => {
  const t = temp();
  const { id } = t.books.addDocument(Buffer.from("%PDF-1.4\n% april\n"));
  t.books.review(id, { vendor: "Acme", number: "A", date: "2026-04-03", currency: "EUR", amount: "10.00", expenseAccount: "software" });
  t.books.post(id, 1n);
  t.books.importRevolut(csv("p,2026-03-31,COMPLETED,Acme,-10.00,0,EUR"));
  assert.deepEqual(t.books.paymentCandidates(id), []);
  assert.match(t.books.accountantPack("2026-03-01", "2026-03-31").toString("latin1"), /"bank_unreconciled","p"/);
  t.done();
});
