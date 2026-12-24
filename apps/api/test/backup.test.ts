import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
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
  assert.match(out, /Backed up and verified/);
  rmSync(root, { recursive: true });
});

test("empty, foreign or malformed backups are refused", () => {
  const root = mkdtempSync(join(tmpdir(), "odbk-"));
  const fake = (name: string, database: Buffer, manifest?: string) => {
    const d = join(root, name);
    mkdirSync(join(d, "objects"), { recursive: true });
    writeFileSync(join(d, "books.sqlite"), database);
    writeFileSync(join(d, "manifest.json"), manifest ?? JSON.stringify({ database: createHash("sha256").update(database).digest("hex"), originals: [] }));
    return d;
  };
  assert.throws(() => verify(fake("empty", Buffer.alloc(0))), /not an OpenDynamics ledger/);
  assert.throws(() => restore(join(root, "empty"), join(root, "out")), /not an OpenDynamics ledger/);
  const other = join(root, "other.sqlite");
  const db = new DatabaseSync(other); db.exec("CREATE TABLE t (x)"); db.close();
  assert.throws(() => verify(fake("foreign", readFileSync(other))), /not an OpenDynamics ledger/);
  for (const bad of ["null", "{}", "[]", '{"database":1,"originals":[]}']) assert.throws(() => verify(fake(`m${bad.length}`, Buffer.alloc(0), bad)), /malformed/, bad);
  rmSync(root, { recursive: true });
});

test("copies are owner-only, a failed backup leaves a reusable target, and a busy writer is waited for", async () => {
  const root = mkdtempSync(join(tmpdir(), "odbk-"));
  const data = join(root, "data"), target = join(root, "open");
  const books = new Books(data);
  const { id } = books.addDocument(Buffer.from("%PDF-1.4\n% y\n"));
  books.close();
  const sha = readdirSync(join(data, "objects"))[0]!;
  const original = readFileSync(join(data, "objects", sha));
  mkdirSync(target); chmodSync(target, 0o755);
  writeFileSync(join(data, "objects", sha), "damaged");
  assert.throws(() => backup(data, target), /recorded hash/);
  assert.deepEqual(readdirSync(target), []);
  writeFileSync(join(data, "objects", sha), original);
  // another process holds the write lock briefly
  const writer = spawn(process.execPath, ["-e", `const{DatabaseSync}=require("node:sqlite");const d=new DatabaseSync(process.argv[1]);d.exec("BEGIN EXCLUSIVE");console.log("locked");setTimeout(()=>d.exec("COMMIT"),600)`, join(data, "books.sqlite")]);
  await new Promise((ok) => writer.stdout.once("data", ok));
  backup(data, target);
  const mode = (p: string) => statSync(p).mode & 0o777;
  assert.deepEqual([mode(target), mode(join(target, "books.sqlite")), mode(join(target, "objects", sha)), mode(join(target, "manifest.json"))], [0o700, 0o600, 0o600, 0o600]);
  const back = join(root, "back");
  restore(target, back);
  assert.deepEqual([mode(back), mode(join(back, "books.sqlite")), mode(join(back, "objects", sha))], [0o700, 0o600, 0o600]);
  assert.ok(id);
  rmSync(root, { recursive: true });
});

test("a backup that fails verification reports no success and leaves a reusable target", () => {
  const root = mkdtempSync(join(tmpdir(), "odbk-"));
  const data = join(root, "data"), target = join(root, "backup");
  new Books(data).close();
  const alter = (sql: string) => { const db = new DatabaseSync(join(data, "books.sqlite")); db.exec(sql); db.close(); };
  const cli = fileURLToPath(new URL("../src/backup-cli.ts", import.meta.url));
  const run = () => spawnSync(process.execPath, [cli, "backup", target], { env: { ...process.env, OPENDYNAMICS_DATA: data }, encoding: "utf8" });
  alter("CREATE TABLE drift (x)");
  const failed = run();
  assert.equal(failed.status, 1);
  assert.doesNotMatch(failed.stdout, /Backed up/);
  assert.deepEqual(readdirSync(target), []);
  alter("DROP TABLE drift");
  const retried = run();
  assert.equal(retried.status, 0, retried.stderr);
  assert.match(retried.stdout, /Backed up and verified/);
  rmSync(root, { recursive: true });
});
