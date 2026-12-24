import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { Books } from "../src/books.ts";
import { createApp } from "../src/server.ts";

function temp() {
  const dir = mkdtempSync(join(tmpdir(), "odob-"));
  const books = new Books(dir);
  const post = (number: string, date: string, currency = "EUR") => {
    const { id } = books.addDocument(Buffer.from(`%PDF-1.4\n% ${number}\n`));
    books.review(id, { vendor: "Acme", number, date, currency, amount: "10.00", expenseAccount: "software" });
    books.post(id, 1n);
    return id;
  };
  return { dir, books, post, done: () => { books.close(); rmSync(dir, { recursive: true }); } };
}
const net = (books: Books, currency = "EUR") => Object.fromEntries(books.trialBalance().filter((r) => r.currency === currency).map((r) => [r.code, r.net]));
const opening = { date: "2025-12-31", currency: "EUR", balances: { bank: "1000.00", payables: "45.00" } };

test("opening balances balance against equity and add to later activity", () => {
  const { books, post, done } = temp();
  books.setOpeningBalances(opening);
  assert.deepEqual(net(books), { "1000": "1000.00", "2000": "-45.00", "3000": "-955.00" });
  assert.deepEqual(books.openingBalances().map(({ entryId: _, ...o }) => o), [{ currency: "EUR", date: "2025-12-31", balances: { bank: "1000.00", payables: "45.00", "opening-equity": "955.00" } }]);
  post("1", "2026-01-01");
  assert.equal(net(books)["2000"], "-55.00");
  assert.match(books.ledgerCsv("2025-12-31", "2025-12-31"), /Opening balance equity/);
  assert.doesNotMatch(books.ledgerCsv("2026-01-01", "2026-12-31"), /Opening balance equity/);
  assert.deepEqual(books.expenseReport("2025-01-01", "2025-12-31").ledger, []);
  done();
});

test("an overdraft is a credit, zero is ignored, equal sides need no equity line", () => {
  const { books, done } = temp();
  books.setOpeningBalances({ date: "2025-12-31", currency: "SGD", balances: { bank: "-5.00", payables: "0.00" } });
  assert.deepEqual(net(books, "SGD"), { "1000": "-5.00", "3000": "5.00" });
  books.setOpeningBalances({ date: "2025-12-31", currency: "GBP", balances: { bank: "7.00", payables: "7.00" } });
  assert.deepEqual(net(books, "GBP"), { "1000": "7.00", "2000": "-7.00" });
  for (const balances of [{ software: "1.00" }, { "opening-equity": "1.00" }, { nothing: "1.00" }, { bank: "0" }, {}, { bank: "1.234" }])
    assert.throws(() => books.setOpeningBalances({ date: "2025-12-31", currency: "USD", balances }), JSON.stringify(balances));
  assert.deepEqual(net(books, "USD"), {});
  done();
});

test("nothing else in the currency may be dated on or before the opening date", () => {
  const { books, post, done } = temp();
  post("early", "2025-06-01");
  assert.throws(() => books.setOpeningBalances(opening), /already exist on or before/);
  assert.throws(() => books.setOpeningBalances({ ...opening, date: "2025-06-01" }), /already exist on or before/);
  books.setOpeningBalances({ ...opening, date: "2025-05-31" });
  assert.throws(() => post("same-day", "2025-05-31"), /on or before the opening balance date/);
  assert.throws(() => post("before", "2025-01-01"), /on or before the opening balance date/);
  post("other-currency", "2025-01-01", "SGD");
  post("after", "2025-07-01");
  assert.throws(() => books.setOpeningBalances({ ...opening, date: "2025-05-30" }), /reverse them first/);
  done();
});

test("a correction reverses on the same date and enters new balances, once", () => {
  const { dir, books, post, done } = temp();
  const first = books.setOpeningBalances(opening).entryId;
  post("1", "2026-02-01");
  const reversal = books.reverseOpeningBalances(first).entryId;
  assert.deepEqual(books.openingBalances(), []);
  assert.throws(() => books.reverseOpeningBalances(first), /no longer active/);
  books.setOpeningBalances({ ...opening, balances: { bank: "900.00" } });
  assert.throws(() => books.reverseOpeningBalances(first), /no longer active/); // a replayed request
  assert.deepEqual(net(books), { "1000": "900.00", "2000": "-10.00", "3000": "-900.00", "6100": "10.00" });
  // the database holds the rules even without the service
  const db = new DatabaseSync(join(dir, "books.sqlite"));
  const raw = (original: string, date: string) => {
    db.exec("BEGIN");
    try {
      db.prepare("INSERT INTO journal_line SELECT company_id, 'x', line_no, account_id, credit, debit FROM journal_line WHERE entry_id = ?").run(original);
      db.prepare("INSERT INTO journal_entry SELECT company_id, 'x', (SELECT max(seq) + 1 FROM journal_entry), currency, ?, 'raw', id FROM journal_entry WHERE id = ?").run(date, original);
    } finally { db.exec("ROLLBACK"); }
  };
  const active = db.prepare("SELECT entry_id FROM opening_balance o WHERE NOT EXISTS (SELECT 1 FROM journal_entry r WHERE r.reverses_id = o.entry_id)").get() as { entry_id: string };
  assert.throws(() => raw(active.entry_id, "2026-03-01"), /reversed on its own date/);
  assert.throws(() => raw(reversal, "2025-12-31"), /cannot itself be reversed/);
  assert.throws(() => db.prepare("DELETE FROM opening_balance WHERE entry_id = ?").run(first), /immutable/);
  assert.throws(() => db.exec("UPDATE account SET name = 'x'"), /immutable/);
  db.close();
  done();
});

test("the API takes amount strings and refuses anything else", async () => {
  const { books, done } = temp();
  const server = createApp(books, () => 1);
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/opening-balances`;
  const post = (body: unknown, path = "") => fetch(base + path, { method: "POST", headers: { "x-opendynamics": "1", "content-type": "application/json" }, body: JSON.stringify(body) });
  try {
    assert.equal((await post({ ...opening, balances: { bank: 1000 } })).status, 400);
    assert.equal((await post({ ...opening, balances: ["1"] })).status, 400);
    assert.equal((await post(opening)).status, 201);
    assert.equal((await post(opening)).status, 409);
    const [{ entryId }] = await (await fetch(base)).json() as [{ entryId: string }];
    assert.equal((await post({ currency: "EUR" }, "/reverse")).status, 400);
    assert.equal((await post({ entryId }, "/reverse")).status, 201);
    assert.equal((await post(opening)).status, 201);
    assert.equal((await post({ entryId }, "/reverse")).status, 409);
    assert.equal((await (await fetch(base)).json() as unknown[]).length, 1);
  } finally { server.closeAllConnections(); server.close(); done(); }
});
