import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { Books } from "../src/books.ts";
import { zip } from "../src/zip.ts";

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
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

test("pack holds period ledger, cumulative balance, linked originals, exceptions and a true manifest", () => {
  const dir = mkdtempSync(join(tmpdir(), "odpk-"));
  const books = new Books(dir);
  const add = (tag: string, number: string, date: string) => {
    const bytes = Buffer.from(`%PDF-1.4\n% ${tag}\n`);
    const { id } = books.addDocument(bytes);
    books.review(id, { vendor: "Acme", number, date, currency: "EUR", amount: "10.00", expenseAccount: "software" });
    books.post(id, 1n);
    return bytes;
  };
  const before = add("before", "1", "2025-12-01"), inside = add("inside", "2", "2026-02-01");
  const loose = books.addDocument(Buffer.from("%PDF-1.4\n% loose\n")).id;
  books.importRevolut(Buffer.from("ID,Date completed (UTC),State,Description,Amount,Fee,Payment currency\nz,2026-02-02,COMPLETED,=evil,-3.00,0,EUR\n"));
  const pack = books.accountantPack("2026-01-01", "2026-12-31");
  assert.ok(pack.equals(books.accountantPack("2026-01-01", "2026-12-31")), "reproducible");
  const files = unzip(pack);
  const manifest = JSON.parse(files.get("manifest.json")!.toString());
  assert.deepEqual(manifest.files.map((f: any) => f.name), [...files.keys()].filter((n) => n !== "manifest.json"));
  for (const f of manifest.files) assert.equal(sha(files.get(f.name)!), f.sha256, f.name);
  assert.ok(files.get(`originals/${sha(inside)}.pdf`)!.equals(inside));
  assert.equal(files.has(`originals/${sha(before)}.pdf`), false);
  assert.match(files.get("trial-balance.csv")!.toString(), /"EUR","6100","Software & cloud","20.00"/);
  assert.match(files.get("unresolved.csv")!.toString(), new RegExp(`"document_not_posted","${loose}"`));
  assert.match(files.get("unresolved.csv")!.toString(), /"bank_unreconciled","z","2026-02-02 COMPLETED EUR -3.00 fee 0.00 category none"/);
  books.categorize("z", "EUR", 1n, "software");
  assert.match(unzip(books.accountantPack("2026-01-01", "2026-12-31")).get("unresolved.csv")!.toString(), /"bank_unreconciled","z",.*category software/);
  assert.match(files.get("README.txt")!.toString(), /only the one-to-one payment matches you confirmed/);
  assert.match(files.get("README.txt")!.toString(), /Other rows dated outside the period are not listed/);
  const other = unzip(books.accountantPack("2027-01-01", "2027-12-31"));
  assert.doesNotMatch(other.get("unresolved.csv")!.toString(), /"bank_unreconciled","z"/);
  assert.match(files.get("trial-balance.csv")!.toString(), /"EUR","2000","Accounts payable","-20.00"/);
  // Balance sheet: cumulative to the period end, both sides equal.
  assert.equal(files.get("balance-sheet.csv")!.toString(), [
    "currency,section,account_code,account_name,amount_as_of_end",
    '"EUR","total_assets","","","0.00"',
    '"EUR","liability","2000","Accounts payable","20.00"',
    '"EUR","equity","","Result to date","-20.00"',
    '"EUR","total_liabilities_and_equity","","","0.00"', ""].join("\r\n"));
  books.setOpeningBalances({ date: "2025-11-30", currency: "EUR", balances: { bank: "100.00", payables: "7.50" } });
  assert.equal(unzip(books.accountantPack("2026-01-01", "2026-12-31")).get("balance-sheet.csv")!.toString(), [
    "currency,section,account_code,account_name,amount_as_of_end",
    '"EUR","asset","1000","Bank","100.00"',
    '"EUR","total_assets","","","100.00"',
    '"EUR","liability","2000","Accounts payable","27.50"',
    '"EUR","equity","3000","Opening balance equity","92.50"',
    '"EUR","equity","","Result to date","-20.00"',
    '"EUR","total_liabilities_and_equity","","","100.00"', ""].join("\r\n"));
  // General ledger: brought forward, then each line with a running balance ending at the trial balance.
  const general = unzip(books.accountantPack("2026-01-01", "2026-12-31")).get("general-ledger.csv")!.toString().split("\r\n");
  assert.deepEqual(general.filter((l) => l.startsWith('"EUR","2000"')).map((l) => l.replace(/,"[0-9a-f-]{36}",/, ",ID,").replace(/"\d+",ID/, "SEQ,ID")), [
    '"EUR","2000","Accounts payable","2026-01-01","","Brought forward","","","-17.50"',
    '"EUR","2000","Accounts payable","2026-02-01",SEQ,ID,"0.00","10.00","-27.50"']);
  // reversal-only period: the net is a negative number, not text
  const old = books.documents().find((d) => d.review?.number === "1")!;
  books.reverse(old.id, "2027-01-05");
  const later = unzip(books.accountantPack("2027-01-01", "2027-12-31"));
  assert.match(later.get("expense-report.csv")!.toString(), /"ledger","EUR","6100 Software & cloud","-10.00"/);
  for (const bad of ["-1+cmd", "-1.00+1", "=1", "-0001", "-001.00"]) {
    books.importRevolut(Buffer.from(`ID,Date completed (UTC),State,Description,Amount,Fee,Payment currency\n${bad},2027-02-02,COMPLETED,x,-1.00,0,EUR\n`));
    assert.ok(books.accountantPack("2027-01-01", "2027-12-31").includes(`"'${bad}"`), `text stays neutralized: ${bad}`);
  }
  writeFileSync(join(dir, "objects", sha(inside)), "tampered");
  assert.throws(() => books.accountantPack("2026-01-01", "2026-12-31"), /corrupt/);
  assert.throws(() => books.accountantPack("2026-02-30", "2026-12-31"), /real dates/);
  books.close();
  rmSync(dir, { recursive: true });
});

test("archive names cannot escape or repeat", () => {
  for (const name of ["../x", "a/../b", "/abs", "a/b/c", ".hidden", "a\\b"]) assert.throws(() => zip([{ name, data: Buffer.alloc(0) }]), RangeError, name);
  assert.throws(() => zip([{ name: "a", data: Buffer.alloc(0) }, { name: "a", data: Buffer.alloc(0) }]), RangeError);
});
