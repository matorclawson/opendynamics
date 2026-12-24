import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Books } from "../src/books.ts";
import { backup, restore, verify } from "../src/backup.ts";

test("backup of running books restores to identical ledger, documents and pack", () => {
  const root = mkdtempSync(join(tmpdir(), "odbk-"));
  const data = join(root, "data"), copy = join(root, "backup"), back = join(root, "restored");
  const books = new Books(data);
  const { id } = books.addDocument(Buffer.from("%PDF-1.4\n% keep\n"));
  books.review(id, { vendor: "Acme", number: "1", date: "2026-03-01", currency: "EUR", amount: "10.00", expenseAccount: "software" });
  books.post(id, 1n);
  const pack = books.accountantPack("2026-01-01", "2026-12-31");
  const manifest = backup(data, copy); // books still open
  assert.equal(manifest.originals.length, 1);
  assert.throws(() => backup(data, copy), /not empty/);
  assert.throws(() => restore(copy, data), /not empty/);
  restore(copy, back);
  const again = new Books(back);
  assert.ok(again.accountantPack("2026-01-01", "2026-12-31").equals(pack));
  again.close();
  books.close();
  rmSync(root, { recursive: true });
});

test("damaged, incomplete or forged backups are refused and restore writes nothing", () => {
  const root = mkdtempSync(join(tmpdir(), "odbk-"));
  const data = join(root, "data");
  const books = new Books(data);
  books.addDocument(Buffer.from("%PDF-1.4\n% x\n"));
  books.close();
  const make = (name: string) => { const d = join(root, name); return [d, backup(data, d)] as const; };
  const [a, m] = make("a");
  writeFileSync(join(a, "objects", m.originals[0]!), "changed");
  assert.throws(() => verify(a), /damaged/);
  assert.throws(() => restore(a, join(root, "out")), /damaged/);
  assert.throws(() => readFileSync(join(root, "out", "books.sqlite")));
  const [b] = make("b");
  unlinkSync(join(b, "manifest.json"));
  assert.throws(() => verify(b), /incomplete/);
  const [c] = make("c");
  writeFileSync(join(c, "books.sqlite"), Buffer.concat([readFileSync(join(c, "books.sqlite")), Buffer.from("x")]));
  assert.throws(() => verify(c), /does not match/);
  const [d, md] = make("d");
  writeFileSync(join(d, "manifest.json"), JSON.stringify({ ...md, originals: [] }));
  assert.throws(() => verify(d), /does not list/);
  assert.throws(() => backup(join(root, "nothing"), join(root, "e")), /no books/);
  const cli = fileURLToPath(new URL("../src/backup-cli.ts", import.meta.url));
  const out = execFileSync(process.execPath, [cli, "backup", join(root, "cli")], { env: { ...process.env, OPENDYNAMICS_DATA: data } }).toString();
  assert.match(out, /Verified/);
  rmSync(root, { recursive: true });
});
