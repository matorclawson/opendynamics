import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { Books } from "../src/books.ts";

function unzip(buf: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  let at = 0;
  while (buf.readUInt32LE(at) === 0x04034b50) {
    const size = buf.readUInt32LE(at + 18), n = buf.readUInt16LE(at + 26);
    const data = buf.subarray(at + 30 + n, at + 30 + n + size);
    assert.equal(crc32(data), buf.readUInt32LE(at + 14));
    out.set(buf.toString("ascii", at + 30, at + 30 + n), data);
    at += 30 + n + size;
  }
  return out;
}

const HEAD = "Date started (UTC),Date completed (UTC),ID,Type,Description,Amount,Fee,Payment currency,State";
const csv = (rows: [id: string, date: string, amount: string][]) =>
  Buffer.from([HEAD, ...rows.map(([id, d, a]) => `${d},${d},${id},TRANSFER,To Acme ${id},${a},0.00,EUR,COMPLETED`)].join("\n") + "\n");

function temp(rows: [string, string, string][]) {
  const dir = mkdtempSync(join(tmpdir(), "odop-"));
  const books = new Books(dir);
  const { entryId } = books.setOpeningBalances({ date: "2025-12-31", currency: "EUR", balances: { bank: "1000.00", payables: "100.00" } });
  books.importRevolut(csv(rows));
  const row = (id: string) => books.bankTransactions().find((t) => t.id === id)!;
  const pay = (id: string) => books.payOpening({ bankId: id, currency: "EUR", revision: BigInt(row(id).revision) }).paymentId;
  const net = () => Object.fromEntries(books.trialBalance().filter((r) => r.currency === "EUR").map((r) => [r.code, r.net]));
  return { books, opening: entryId, row, pay, net, done: () => { books.close(); rmSync(dir, { recursive: true }); } };
}

test("bank rows pay down the opening amount owed, never past it", () => {
  const { books, row, pay, net, done } = temp([["a", "2026-01-10", "-60.00"], ["b", "2026-02-10", "-50.00"], ["c", "2026-03-10", "-40.00"], ["in", "2026-01-11", "5.00"]]);
  assert.equal(row("a").paysOpening, true);
  assert.equal(row("in").paysOpening, false);
  pay("a");
  assert.equal(net()["2000"], "-40.00");
  assert.equal(net()["1000"], "940.00");
  assert.equal(row("a").usedAs, "opening payment");
  assert.equal(row("a").canRecordAdvance, false);
  assert.equal(row("b").paysOpening, false);
  assert.throws(() => pay("b"), /cannot pay the opening amount/);
  assert.throws(() => pay("a"), /cannot pay the opening amount/);
  assert.throws(() => books.recordAdvance({ bankId: "a", currency: "EUR", revision: 1n, vendor: "Acme" }), /already a payment/);
  pay("c");
  assert.equal(net()["2000"], "0.00");
  done();
});

test("undoing frees the row and the amount from the undo date only", () => {
  const { books, pay, row, net, done } = temp([["a", "2026-01-10", "-100.00"], ["early", "2026-02-10", "-100.00"], ["late", "2026-04-10", "-100.00"]]);
  const id = pay("a");
  assert.throws(() => books.reverseOpeningPayment(id, "2026-01-09"), /before the payment/);
  books.reverseOpeningPayment(id, "2026-03-01");
  assert.equal(net()["2000"], "-100.00");
  assert.throws(() => books.reverseOpeningPayment(id, "2026-03-01"), /no such active payment/);
  assert.equal(row("early").paysOpening, false);
  assert.throws(() => pay("early"), /cannot pay the opening amount/);
  assert.equal(row("a").paysOpening, false, "the row was still in use on its own date");
  pay("late");
  assert.equal(net()["2000"], "0.00");
  done();
});

test("opening balances with a payment against them are not reversed until it is undone", () => {
  const { books, opening, pay, done } = temp([["a", "2026-01-10", "-30.00"]]);
  const id = pay("a");
  assert.throws(() => books.reverseOpeningBalances(opening), /undo them first/);
  books.reverseOpeningPayment(id, "2026-01-10");
  books.reverseOpeningBalances(opening);
  done();
});

test("the pack counts an opening payment as reconciled as of the period end", () => {
  const { books, pay, done } = temp([["a", "2026-01-10", "-30.00"]]);
  const unresolved = () => unzip(books.accountantPack("2026-01-01", "2026-12-31")).get("unresolved.csv")!.toString();
  assert.match(unresolved(), /"bank_unreconciled","a",/);
  pay("a");
  assert.doesNotMatch(unresolved(), /"bank_unreconciled","a",/);
  done();
});

test("the database refuses on its own when the app's check is skipped", () => {
  const { books, pay, net, done } = temp([["a", "2026-01-10", "-100.00"], ["b", "2026-02-10", "-100.00"], ["late", "2026-04-10", "-100.00"], ["before", "2025-12-30", "-1.00"]]);
  (books as unknown as { paysOpening: () => boolean }).paysOpening = () => true;
  assert.throws(() => pay("before"), /on or before the opening balance date/);
  const id = pay("a");
  assert.throws(() => pay("a"), /already a payment/);
  assert.throws(() => pay("b"), /more than is still owed/);
  books.reverseOpeningPayment(id, "2026-03-01");
  // Free today, but on 10 February the first payment still counted, and the row "a" was still in use.
  assert.throws(() => pay("b"), /more than is still owed/);
  assert.throws(() => pay("a"), /still in use/);
  assert.equal(net()["2000"], "-100.00");
  pay("late");
  done();
});

test("undo names the amount that was recorded, not what a later import says", () => {
  const { books, pay, row, net, done } = temp([["a", "2026-01-10", "-30.00"]]);
  const id = pay("a");
  books.importRevolut(csv([["a", "2026-01-10", "-50.00"]]));
  assert.equal(row("a").amount, "-50.00");
  assert.equal(row("a").openingPayment!.amount, "30.00");
  books.reverseOpeningPayment(id, "2026-01-10");
  assert.equal(net()["2000"], "-100.00");
  done();
});
