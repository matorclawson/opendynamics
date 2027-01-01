import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Books } from "../src/books.ts";
import { dataFolder, migratePaths, moving, openFolder, places } from "../src/paths.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
function home(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), "od-home-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const warnings: string[] = [];
  const where = { home: dir, env: {}, warn: (line: string) => void warnings.push(line) };
  return { dir, where, warnings, ...places(where) };
}
const booksIn = (dir: string) => new Books(dir).close();

test("books are under ac.zeo, and the old folder is read while the only books are there", (t) => {
  const h = home(t);
  assert.equal(places({ home: "/h", platform: "darwin" }).current, "/h/Library/Application Support/ac.zeo.opendynamics");
  assert.equal(places({ home: "/h", platform: "linux" }).current, "/h/.local/share/ac.zeo/opendynamics");
  assert.equal(dataFolder(h.where), h.current);
  booksIn(h.legacy);
  assert.equal(dataFolder(h.where), h.legacy);
  assert.match(h.warnings.join(), /migrate-paths/);
  assert.equal(dataFolder({ ...h.where, env: { OPENDYNAMICS_DATA: "/elsewhere" } }), "/elsewhere");
  booksIn(h.current);
  assert.equal(dataFolder(h.where), h.current);
  assert.throws(() => migratePaths(h.where), /both/);
  assert.ok(existsSync(join(h.legacy, "books.sqlite")));
});

test("migrate-paths backs the books up, moves everything, and does nothing the second time", (t) => {
  const h = home(t);
  booksIn(h.legacy);
  writeFileSync(join(h.legacy, "passkeys.json"), "kept");
  assert.match(migratePaths(h.where), /verified backup/);
  assert.equal(existsSync(h.legacy), false);
  assert.equal(readFileSync(join(h.current, "passkeys.json"), "utf8"), "kept");
  assert.equal(readdirSync(join(h.current, "backups")).length, 1);
  assert.equal(dataFolder(h.where), h.current);
  assert.match(migratePaths(h.where), /Nothing to move/);
});

test("a move that was cut off stops the start until migrate-paths finishes it", (t) => {
  const h = home(t);
  booksIn(h.legacy);
  writeFileSync(join(h.legacy, "passkeys.json"), "kept");
  mkdirSync(h.current, { recursive: true });
  writeFileSync(join(h.current, moving), "");
  renameSync(join(h.legacy, "passkeys.json"), join(h.current, "passkeys.json"));
  assert.throws(() => dataFolder(h.where), /migrate-paths/);
  migratePaths(h.where);
  assert.ok(existsSync(join(h.current, "books.sqlite")) && existsSync(join(h.current, "passkeys.json")));
  assert.equal(existsSync(join(h.current, moving)), false);
});

test("migrate-paths overwrites nothing", (t) => {
  const h = home(t);
  booksIn(h.legacy);
  mkdirSync(h.current, { recursive: true });
  writeFileSync(join(h.current, "passkeys.json"), "theirs");
  writeFileSync(join(h.legacy, "passkeys.json"), "ours");
  assert.throws(() => migratePaths(h.where), /already has passkeys\.json/);
  assert.equal(readFileSync(join(h.current, "passkeys.json"), "utf8"), "theirs");
  assert.ok(existsSync(join(h.legacy, "books.sqlite")));
});

test("books that cannot be looked at are not taken for none", { skip: process.getuid?.() === 0 && "root looks at anything" }, (t) => {
  for (const which of ["legacy", "current"] as const) {
    const h = home(t);
    booksIn(h[which]);
    chmodSync(h[which], 0);
    try {
      assert.throws(() => dataFolder(h.where), /cannot tell/);
      assert.throws(() => migratePaths(h.where), /cannot tell|EACCES/);
    } finally { chmodSync(h[which], 0o700); }
  }
});

test("a link that leads nowhere is not taken for no books, nor written over", (t) => {
  const away = home(t);
  symlinkSync(join(away.dir, "unmounted"), away.legacy);
  assert.throws(() => dataFolder(away.where), /cannot tell/);
  assert.throws(() => migratePaths(away.where), /cannot tell/);

  const file = home(t);
  mkdirSync(file.legacy);
  symlinkSync(join(file.dir, "unmounted", "books.sqlite"), join(file.legacy, "books.sqlite"));
  assert.throws(() => dataFolder(file.where), /cannot tell/);

  const h = home(t);
  booksIn(h.legacy);
  writeFileSync(join(h.legacy, "passkeys.json"), "ours");
  mkdirSync(h.current, { recursive: true });
  symlinkSync(join(h.dir, "unmounted"), join(h.current, "passkeys.json"));
  assert.throws(() => migratePaths(h.where), /already has passkeys\.json/);
  assert.equal(readlinkSync(join(h.current, "passkeys.json")), join(h.dir, "unmounted"));
});

test("a linked old folder is emptied and left, and a link inside it stops the move", (t) => {
  const h = home(t);
  const real = join(h.dir, "real");
  booksIn(real);
  symlinkSync(real, h.legacy);
  symlinkSync("elsewhere", join(real, "note"));
  assert.throws(() => migratePaths(h.where), /links among the books.*\(note\)/);
  assert.equal(dataFolder(h.where), h.legacy);
  rmSync(join(real, "note"));
  assert.match(migratePaths(h.where), /Moved/);
  assert.equal(dataFolder(h.where), h.current);
  assert.equal(readlinkSync(h.legacy), real);
  assert.deepEqual(readdirSync(real).filter((n) => n !== "backups"), []);
});

test("books reached through a link are not moved out from under it, and still open", (t) => {
  for (const at of ["books.sqlite", join("objects", "scan")]) {
    const h = home(t);
    booksIn(h.legacy);
    const actual = join(h.legacy, "actual");
    if (at === "books.sqlite") renameSync(join(h.legacy, at), actual);
    else writeFileSync(actual, "scan");
    symlinkSync(actual, join(h.legacy, at));
    assert.throws(() => migratePaths(h.where), /links among the books/);
    assert.equal(existsSync(h.current) && readdirSync(h.current).includes("backups"), false);
    assert.equal(dataFolder(h.where), h.legacy);
    booksIn(h.legacy);
    assert.ok(existsSync(join(h.legacy, at)));
  }
});

test("books in use are not moved, and books on the move are not opened", (t) => {
  const h = home(t);
  booksIn(h.legacy);
  const one = openFolder(h.where), two = openFolder(h.where);
  assert.equal(one.folder, h.legacy);
  one.release();
  assert.throws(() => migratePaths(h.where), /in use/);
  assert.ok(existsSync(join(h.legacy, "books.sqlite")));
  two.release();
  migratePaths(h.where);
  assert.equal(existsSync(h.legacy), false);
  const after = openFolder(h.where);
  assert.equal(after.folder, h.current);
  after.release();
});

test("automatic legacy discovery cannot open a writable server", async t=>{
  const h=home(t);
  booksIn(h.legacy);
  const before=readdirSync(h.legacy);
  const book=readFileSync(join(h.legacy,"books.sqlite"));
  const result=await run(["server"],{HOME:h.dir});
  assert.equal(result.code,1);
  assert.match(result.out,/read-only.*migrate-paths/);
  assert.deepEqual(before,readdirSync(h.legacy));
  assert.deepEqual(book,readFileSync(join(h.legacy,"books.sqlite")));
});

test("a server on any port keeps migrate-paths from its books", async (t) => {
  const h = home(t);
  booksIn(h.legacy);
  const free = async () => {
    const s = createServer().listen(0, "127.0.0.1");
    await new Promise((r) => s.once("listening", r));
    const { port } = s.address() as AddressInfo;
    await new Promise((r) => s.close(r));
    return String(port);
  };
  const server = spawn(process.execPath, ["--expose-gc", "--import", `data:text/javascript,setInterval(gc, 20)`, cli, "server"], { env: { HOME: h.dir, OPENDYNAMICS_DATA:h.legacy, OPENDYNAMICS_PORT: await free(), OPENDYNAMICS_PREVIEW_PORT: await free() } });
  t.after(() => server.kill());
  await new Promise<void>((ok, fail) => {
    server.stdout.on("data", (c) => { if (String(c).includes("OpenDynamics on")) ok(); });
    server.on("exit", (code) => fail(new Error(`server exited ${code}`)));
  });
  await new Promise((r) => setTimeout(r, 200)); // long enough for a lock nothing holds on to to be collected
  const refused = await run(["migrate-paths"], { HOME: h.dir, OPENDYNAMICS_PORT: await free() });
  assert.equal(refused.code, 1, refused.out);
  assert.match(refused.out, /in use/);
  server.kill("SIGKILL");
  await new Promise((r) => server.on("close", r));
  // A killed server leaves nothing held.
  const moved = await run(["migrate-paths"], { HOME: h.dir, OPENDYNAMICS_PORT: await free() });
  assert.equal(moved.code, 0, moved.out);
});

// Not spawnSync: the listener in this process has to be able to answer.
const run = (args: string[], env: Record<string, string>) => new Promise<{ code: number | null; out: string }>((ok) => {
  const child = spawn(process.execPath, [cli, ...args], { env: { PATH: process.env["PATH"], ...env } });
  let out = "";
  child.stdout.on("data", (c) => (out += c));
  child.stderr.on("data", (c) => (out += c));
  child.on("close", (code) => ok({ code, out }));
});

test("the command refuses to move books while something listens, then moves them", async (t) => {
  const h = home(t);
  booksIn(h.legacy);
  const server = createServer((s) => s.destroy()).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const env = { HOME: h.dir, OPENDYNAMICS_PORT: String((server.address() as AddressInfo).port) };
  const refused = await run(["migrate-paths"], env);
  assert.equal(refused.code, 1, refused.out);
  assert.match(refused.out, /stop OpenDynamics first/);
  assert.ok(existsSync(join(h.legacy, "books.sqlite")));
  await new Promise((r) => server.close(r));
  const moved = await run(["migrate-paths"], env);
  assert.equal(moved.code, 0, moved.out);
  assert.equal(existsSync(h.legacy), false);
});

test("the command runs through a link on the path, and refuses what it does not know", async (t) => {
  const h = home(t);
  const link = join(h.dir, "opendynamics");
  symlinkSync(cli, link);
  const help = spawnSync(link, ["help"], { encoding: "utf8", env: { PATH: `${join(process.execPath, "..")}:/usr/bin:/bin` } });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /migrate-paths/);
  for (const args of [[], ["serve"], ["server", "extra"], ["auth", "reset"]]) {
    const r = await run(args, { HOME: h.dir });
    assert.equal(r.code, 1, args.join(" "));
    assert.match(r.out, /usage: opendynamics/);
  }
  assert.deepEqual(readdirSync(h.dir), ["opendynamics"]);
});
