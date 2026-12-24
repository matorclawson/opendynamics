import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { Books } from "../src/books.ts";
import { createApp } from "../src/server.ts";
import { migrate } from "../../../packages/store/src/index.ts";

const CSV = "ID,Date completed (UTC),State,Description,Amount,Fee,Payment currency\n" +
  "full,2026-01-20,COMPLETED,Acme,-100.00,0.00,EUR\nearly,2026-01-20,COMPLETED,Acme,-70.00,0.00,EUR\n" +
  "rest,2026-02-10,COMPLETED,Acme,-70.00,0.00,EUR\n";

function temp() {
  const dir = mkdtempSync(join(tmpdir(), "odcn-"));
  const books = new Books(dir);
  let n = 0;
  const upload = () => books.addDocument(Buffer.from(`%PDF-1.4\n% synthetic ${++n}\n`)).id;
  const invoice = (number: string, amount = "100.00", vendor = "Acme") => {
    const id = upload();
    books.review(id, { vendor, number, date: "2026-01-10", currency: "EUR", amount, expenseAccount: "software" });
    books.post(id, 1n);
    return id;
  };
  const credit = (of: string, amount: string, date = "2026-02-01", number = `CN-${n + 1}`) => {
    const id = upload();
    books.creditNote(id, { invoice: of, number, date, amount });
    return id;
  };
  const net = () => Object.fromEntries(books.trialBalance().map((r) => [r.code, r.net]));
  const status = (id: string) => books.documents().find((d) => d.id === id)!.status;
  const candidates = (id: string) => books.paymentCandidates(id).map((c) => c.id);
  const pay = (id: string, row: string) => books.match(id, row, BigInt(books.paymentCandidates(id).find((c) => c.id === row)!.revision));
  books.importRevolut(Buffer.from(CSV));
  return { dir, books, upload, invoice, credit, net, status, candidates, pay, done: () => { books.close(); rmSync(dir, { recursive: true }); } };
}

test("a credit on an unpaid invoice reduces what is owed, and only the remainder can be paid", () => {
  const { dir, books, invoice, credit, net, status, candidates, pay, done } = temp();
  const a = invoice("A1");
  assert.deepEqual(candidates(a), ["full"]);
  const note = credit(a, "30.00");
  assert.deepEqual(net(), { "2000": "-70.00", "6100": "70.00" });
  assert.equal(status(note), "credit-note");
  assert.equal(status(a), "posted");
  assert.deepEqual(candidates(a), ["rest"]);
  pay(a, "rest");
  assert.equal(net()["2000"], "0.00");
  // The payment relied on the credit, so the credit cannot go first.
  assert.throws(() => books.reverseCreditNote(note, "2026-02-11"), /undo the payment first/);
  books.unmatch(a, "2026-02-11");
  // Until the undo date the payment still counted, and it was only the whole amount because of this credit.
  assert.throws(() => books.reverseCreditNote(note, "2026-02-10"), /before the payment was undone/);
  const db = new DatabaseSync(join(dir, "books.sqlite"));
  const entry = String(db.prepare("SELECT entry_id AS e FROM credit_note").get()!["e"]);
  db.exec("PRAGMA foreign_keys = ON; BEGIN");
  db.exec(`INSERT INTO journal_line SELECT company_id,'r',line_no,account_id,credit,debit FROM journal_line WHERE entry_id = '${entry}'`);
  assert.throws(() => db.exec(`INSERT INTO journal_entry SELECT 'dreamhuggers','r',max(seq)+1,'EUR','2026-02-10','credit note reversal','${entry}' FROM journal_entry`), /before the payment was undone/);
  db.exec("ROLLBACK"); db.close();
  books.reverseCreditNote(note, "2026-02-12");
  assert.equal(net()["2000"], "-100.00");
  assert.equal(status(note), "received");
  assert.throws(() => books.reverse(a, "2026-02-11"), /before its credit note was reversed/);
  books.reverse(a, "2026-02-12");
  done();
});

test("credits never exceed the invoice, and a fully credited invoice needs no payment", () => {
  const { books, invoice, upload, credit, net, status, candidates, done } = temp();
  const a = invoice("A1");
  credit(a, "60.00", "2026-02-01", "CN-A");
  assert.throws(() => credit(a, "40.01"), /only 40.00/);
  assert.throws(() => credit(a, "0"), /positive|amount/);
  assert.throws(() => credit(a, "10.00", "2026-02-01", "cn-a"), /already recorded/);
  assert.throws(() => credit(a, "10.00", "2026-01-09"), /before 2026-01-10/);
  const rest = credit(a, "40.00");
  assert.equal(status(a), "credited");
  assert.deepEqual(candidates(a), []);
  assert.equal(net()["2000"], "0.00");
  assert.throws(() => books.reverse(a, "2026-03-01"), /reverse the credit note first/);
  assert.throws(() => books.review(rest, { vendor: "Acme", number: "Z", date: "2026-01-10", currency: "EUR", amount: "1.00", expenseAccount: "software" }), /credit note/);
  assert.throws(() => books.creditNote(a, { invoice: a, number: "Z", date: "2026-02-01", amount: "1.00" }), /posted as an invoice/);
  assert.throws(() => books.creditNote(upload(), { invoice: upload(), number: "Z", date: "2026-02-01", amount: "1.00" }), /not posted/);
  // A replacement may not be dated where the reversed credit still counted.
  books.reverseCreditNote(rest, "2026-03-05");
  assert.throws(() => books.creditNote(rest, { invoice: a, number: "CN-R", date: "2026-03-04", amount: "40.00" }), /before 2026-03-05/);
  books.creditNote(rest, { invoice: a, number: "CN-R", date: "2026-03-05", amount: "40.00" });
  done();
});

test("a credit after payment is a claim on the supplier and holds the payment in place", () => {
  const { books, invoice, credit, net, status, pay, done } = temp();
  const a = invoice("A1");
  pay(a, "full");
  assert.throws(() => credit(a, "30.00", "2026-01-19"), /before 2026-01-20/);
  const note = credit(a, "30.00");
  assert.deepEqual(net(), { "1000": "-100.00", "1200": "30.00", "2000": "0.00", "6100": "70.00" });
  assert.equal(status(a), "paid");
  assert.throws(() => books.unmatch(a, "2026-02-05"), /reverse the credit note first/);
  books.reverseCreditNote(note, "2026-02-05");
  assert.throws(() => books.unmatch(a, "2026-02-04"), /before its credit note was reversed/);
  books.unmatch(a, "2026-02-05");
  assert.equal(net()["2000"], "-100.00");
  done();
});

test("reports and the accountant pack follow the dates and carry the note's own evidence", () => {
  const { books, invoice, credit, done } = temp();
  const a = invoice("A1");
  credit(a, "100.00", "2026-02-01", "CN-9");
  assert.deepEqual(books.expenseReport("2026-01-01", "2026-01-31").ledger, [{ currency: "EUR", account: "6100 Software & cloud", total: "100.00" }]);
  assert.deepEqual(books.expenseReport("2026-01-01", "2026-12-31").ledger, [{ currency: "EUR", account: "6100 Software & cloud", total: "0.00" }]);
  assert.match(books.ledgerCsv("2026-02-01", "2026-02-01"), /"cn-9",?"?[0-9a-f]{64}|cn-9/i);
  const unresolved = (to: string) => {
    const pack = books.accountantPack("2026-01-01", to).toString("latin1");
    return pack.includes(`invoice_without_payment","${a}`);
  };
  assert.equal(unresolved("2026-01-31"), true);
  assert.equal(unresolved("2026-02-28"), false);
  done();
});

test("the database refuses direct writes that the service would refuse", () => {
  const { dir, books, invoice, credit, upload, done } = temp();
  const a = invoice("A1");
  credit(a, "30.00");
  const spare = upload();
  const db = new DatabaseSync(join(dir, "books.sqlite"));
  db.exec("PRAGMA foreign_keys = ON");
  const insert = (amount: number, relieves = "payables", vendor = "acme") => () =>
    db.prepare("INSERT INTO credit_note VALUES ('dreamhuggers','x',?,?,?,'n2',?,?,'me','now')").run(spare, a, vendor, amount, relieves);
  assert.throws(insert(7001), /exceed the invoice/);
  assert.throws(insert(100, "supplier-credits"), /wrong account/);
  assert.throws(insert(100, "payables", "other"), /vendor/);
  assert.throws(() => db.exec("UPDATE credit_note SET amount = 1"), /immutable/);
  assert.throws(() => db.exec("INSERT OR REPLACE INTO credit_note SELECT * FROM credit_note"), /already exists/);
  db.close();
  done();
});

test("the API records and reverses a credit note", async () => {
  const { books, invoice, upload, net, done } = temp();
  const a = invoice("A1"), note = upload();
  const server = createApp(books, () => 1);
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const post = async (path: string, body: unknown) => (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`,
    { method: "POST", headers: { "content-type": "application/json", "x-opendynamics": "1" }, body: JSON.stringify(body) })).status;
  try {
    assert.equal(await post(`/api/documents/${note}/credit-note`, { invoice: a, number: "CN-1", date: "2026-02-01", amount: 30 }), 400);
    assert.equal(await post(`/api/documents/${note}/credit-note`, { invoice: a, number: "CN-1", date: "2026-02-01", amount: "30.00" }), 201);
    assert.equal(net()["2000"], "-70.00");
    assert.equal(await post(`/api/documents/${note}/credit-note/reverse`, { date: "2026-02-02" }), 201);
    assert.equal(net()["2000"], "-100.00");
  } finally { server.closeAllConnections(); server.close(); done(); }
});

test("a payment never relies on a credit that did not yet count on its date", () => {
  const { dir, books, invoice, credit, candidates, done } = temp();
  const a = invoice("A1");
  const note = credit(a, "30.00"); // 1 February; the 70.00 row of 20 January would leave 30.00 owed that month
  assert.deepEqual(candidates(a), ["rest"]);
  const db = new DatabaseSync(join(dir, "books.sqlite"));
  db.exec("PRAGMA foreign_keys = ON; BEGIN");
  db.exec(`INSERT INTO journal_line VALUES ('dreamhuggers','p',1,'payables',7000,0), ('dreamhuggers','p',2,'bank',0,7000);
    INSERT INTO bank_match SELECT 'dreamhuggers','p','${a}','revolut-csv',upstream_id,currency,revision,'bank','me','now' FROM bank_transaction WHERE upstream_id = 'early'`);
  assert.throws(() => db.exec("INSERT INTO journal_entry SELECT 'dreamhuggers','p',max(seq)+1,'EUR','2026-01-20','invoice payment',NULL FROM journal_entry"), /before a credit note/);
  db.exec("ROLLBACK"); db.close();
  assert.match(books.accountantPack("2026-01-01", "2026-01-31").toString("latin1"), new RegExp(`invoice_without_payment","${a}`));
  // Reversed later: the full payment of 20 January would have overpaid while the credit stood.
  books.reverseCreditNote(note, "2026-03-01");
  assert.deepEqual(candidates(a), []);
  done();
});

test("a mistaken credit reversed on its own date does not block the real payment", () => {
  const { books, invoice, credit, candidates, done } = temp();
  const a = invoice("A1");
  books.reverseCreditNote(credit(a, "30.00"), "2026-02-01");
  assert.deepEqual(candidates(a), ["full"]);
  done();
});

test("the same evidence or supplier number never counts twice on one day", () => {
  const { dir, books, invoice, upload, done } = temp();
  const a = invoice("A1"), b = invoice("B1"), note = upload(), other = upload();
  const record = (document: string, of: string, date: string, number = "CN-X") => books.creditNote(document, { invoice: of, number, date, amount: "30.00" });
  record(note, a, "2026-02-01");
  books.reverseCreditNote(note, "2026-03-01");
  assert.throws(() => record(note, b, "2026-02-15"), /still counted until 2026-03-01/);
  assert.throws(() => record(note, b, "2026-02-15", "CN-Y"), /still counted/);
  assert.throws(() => record(other, b, "2026-02-15"), /still counted/);
  books.review(note, { vendor: "Acme", number: "INV-9", date: "2026-02-15", currency: "EUR", amount: "5.00", expenseAccount: "software" });
  assert.throws(() => books.post(note, 1n), /counted as a credit note until/);
  const db = new DatabaseSync(join(dir, "books.sqlite"));
  db.exec("PRAGMA foreign_keys = ON; BEGIN");
  db.exec(`INSERT INTO journal_line VALUES ('dreamhuggers','d',1,'payables',3000,0), ('dreamhuggers','d',2,'software',0,3000);
    INSERT INTO credit_note VALUES ('dreamhuggers','d','${other}','${b}','acme','cn-x',3000,'payables','me','now')`);
  assert.throws(() => db.exec("INSERT INTO journal_entry SELECT 'dreamhuggers','d',max(seq)+1,'EUR','2026-02-15','supplier credit note',NULL FROM journal_entry"), /still counted/);
  db.exec("ROLLBACK"); db.close();
  record(note, b, "2026-03-01");
  done();
});

/** A direct writer: one transaction, rows before their journal headers, as the deferred foreign keys allow. */
function direct(dir: string) {
  const db = new DatabaseSync(join(dir, "books.sqlite"));
  db.exec("PRAGMA foreign_keys = ON; BEGIN");
  const lines = (entry: string, debit: string, credit: string, cents: number) =>
    db.exec(`INSERT INTO journal_line VALUES ('dreamhuggers','${entry}',1,'${debit}',${cents},0), ('dreamhuggers','${entry}',2,'${credit}',0,${cents})`);
  return {
    db,
    credit(entry: string, document: string, invoice: string, relieves: string, number = "cn-1") {
      lines(entry, relieves, "software", 3000);
      db.exec(`INSERT INTO credit_note VALUES ('dreamhuggers','${entry}','${document}','${invoice}','acme','${number}',3000,'${relieves}','me','now')`);
    },
    payment(entry: string, invoice: string, row: string, cents: number) {
      lines(entry, "payables", "bank", cents);
      db.exec(`INSERT INTO bank_match SELECT 'dreamhuggers','${entry}','${invoice}','revolut-csv',upstream_id,currency,revision,'bank','me','now' FROM bank_transaction WHERE upstream_id = '${row}'`);
    },
    close() { db.exec("ROLLBACK"); db.close(); },
  };
}

test("no row can be slipped in ahead of another one's journal", () => {
  const { dir, invoice, upload, done } = temp();
  const a = invoice("A1"), note = upload(), pending = /has no posted journal yet/;
  let w = direct(dir); // a payment that would rely on a credit not yet dated
  w.credit("c", note, a, "payables");
  assert.throws(() => w.payment("p", a, "early", 7000), pending);
  w.close();
  w = direct(dir); // a claim dated before the payment it rests on
  w.payment("p", a, "full", 10000);
  assert.throws(() => w.credit("c", note, a, "supplier-credits"), pending);
  w.close();
  w = direct(dir); // a credit dated before an invoice whose header is still to come
  const fresh = upload();
  w.db.exec(`INSERT INTO journal_line VALUES ('dreamhuggers','i',1,'software',100,0), ('dreamhuggers','i',2,'payables',0,100);
    INSERT INTO expense_extraction VALUES ('dreamhuggers','${fresh}',1,'{}','now');
    INSERT INTO expense_review VALUES ('dreamhuggers','${fresh}',1,1,'me','now','acme','late','2026-01-10','EUR',100,'software','payables');
    INSERT INTO expense_link VALUES ('dreamhuggers','${fresh}',1,'i','acme','late')`);
  assert.throws(() => w.credit("c", note, fresh, "payables"), pending);
  w.close();
  done();
});

test("only a payable invoice can be credited, and numbers have one spelling", () => {
  const { dir, books, invoice, upload, credit, net, done } = temp();
  const paidDirectly = upload();
  const raw = new DatabaseSync(join(dir, "books.sqlite"));
  raw.exec(`INSERT INTO expense_extraction VALUES ('dreamhuggers','${paidDirectly}',1,'{"vendor":"Acme","number":"B1"}','now');
    INSERT INTO expense_review VALUES ('dreamhuggers','${paidDirectly}',1,1,'me','now','acme','b1','2026-01-10','EUR',10000,'software','bank')`);
  raw.close();
  books.post(paidDirectly, 1n);
  assert.throws(() => credit(paidDirectly, "30.00"), /nothing to credit/);
  const a = invoice("A1");
  assert.equal(net()["2000"], "-100.00");
  const w = direct(dir), note = upload();
  assert.throws(() => w.credit("c", note, paidDirectly, "payables"), /accounts payable/);
  for (const number of ["CN-9", " cn-9", "cn  9", "cn-é"]) assert.throws(() => w.credit(`c${number}`, note, a, "payables", number), /CHECK constraint/, number);
  for (const number of ["'cn-9' || char(0) || 'x'", "'cn-9' || char(0)"])
    assert.throws(() => w.db.exec(`INSERT INTO credit_note VALUES ('dreamhuggers','z','${note}','${a}','acme',${number},3000,'payables','me','now')`), /CHECK constraint/, number);
  w.close();
  assert.throws(() => credit(a, "30.00", "2026-02-01", "NC-É"), /plain letters/);
  done();
});

test("credit notes work in UTF-16 books, and a NUL is still refused there", () => {
  for (const encoding of ["UTF-16le", "UTF-16be"]) {
    const dir = mkdtempSync(join(tmpdir(), "odcn16-"));
    const empty = new DatabaseSync(join(dir, "books.sqlite"));
    empty.exec(`PRAGMA encoding = '${encoding}'`);
    migrate(empty);
    empty.close();
    const books = new Books(dir);
    const upload = (s: string) => books.addDocument(Buffer.from(`%PDF-1.4\n% ${s}\n`)).id;
    const a = upload("invoice"), note = upload("note"), spare = upload("spare");
    books.review(a, { vendor: "Acme", number: "A1", date: "2026-01-10", currency: "EUR", amount: "100.00", expenseAccount: "software" });
    books.post(a, 1n);
    books.creditNote(note, { invoice: a, number: "CN-1", date: "2026-02-01", amount: "30.00" });
    const db = new DatabaseSync(join(dir, "books.sqlite"));
    assert.equal(db.prepare("PRAGMA encoding").get()!["encoding"], encoding);
    assert.throws(() => db.exec(`INSERT INTO credit_note VALUES ('dreamhuggers','z','${spare}','${a}','acme','cn-2' || char(0) || 'x',1,'payables','me','now')`), /CHECK constraint/);
    db.close(); books.close(); rmSync(dir, { recursive: true });
  }
});
