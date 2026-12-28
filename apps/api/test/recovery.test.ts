import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { checkRequest, confirmRequest, consumeRequest, forgetRequests, openRequest } from "../src/recovery.ts";
import { Passkeys } from "../src/passkey.ts";

const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const dir = (t: { after(fn: () => void): void }) => {
  const d = mkdtempSync(join(tmpdir(), "od-recovery-"));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
};

test("a reset needs the browser's secret and the token the machine gave for that very request", (t) => {
  const data = dir(t), mine = openRequest(data, "a", 1000), theirs = openRequest(data, "b", 1000);
  assert.throws(() => checkRequest(data, mine.secret, "", 1000), /does not match/, "not yet confirmed");
  const { token, from } = confirmRequest(data, mine.challenge.toUpperCase(), 1000);
  assert.equal(from, "a");
  checkRequest(data, mine.secret, ` ${token} `, 1000);
  assert.throws(() => checkRequest(data, theirs.secret, token, 1000), /does not match/, "a token serves one browser only");
  assert.throws(() => checkRequest(data, mine.secret, token, 1000 + 10 * 60_000), /does not match/, "ten minutes");
  assert.throws(() => confirmRequest(data, "000000000000", 1000), /no reset is waiting/);
  const again = confirmRequest(data, mine.challenge, 1000).token;
  assert.throws(() => checkRequest(data, mine.secret, token, 1000), /does not match/);
  checkRequest(data, mine.secret, again, 1000);
  assert.equal(statSync(join(data, "recovery.sqlite")).mode & 0o777, 0o600);
  const stored = readFileSync(join(data, "recovery.sqlite"), "latin1");
  assert.ok(!stored.includes(mine.secret) && !stored.includes(again), "only hashes are kept");
  forgetRequests(data);
  assert.throws(() => checkRequest(data, mine.secret, again, 1000), /does not match/);
});

test("one caller's requests only push out their own", (t) => {
  const data = dir(t), owner = openRequest(data, "owner", 1000);
  for (let i = 0; i < 10; i++) openRequest(data, "stranger", 1000);
  confirmRequest(data, owner.challenge, 1000);
});

test("the command prints a token for a waiting reset and refuses anything else", (t) => {
  const data = dir(t), { challenge, secret } = openRequest(data, "203.0.113.7");
  const run = (...args: string[]) => spawnSync(process.execPath, [main, ...args], { env: { ...process.env, OPENDYNAMICS_DATA: data }, timeout: 20_000 });
  const ok = run("auth", "reset", challenge);
  assert.equal(ok.status, 0, ok.stderr.toString());
  assert.match(ok.stdout.toString(), /from 203\.0\.113\.7/);
  checkRequest(data, secret, /token: (\w+)/.exec(ok.stdout.toString())![1]!);
  assert.equal(run("auth", "reset", "nothing").status, 1);
  assert.equal(run("auth", "reset").status, 1);
});

test("a confirmation that runs while a recovery spends the requests cannot bring them back", async (t) => {
  const data = dir(t), { challenge, secret } = openRequest(data, "");
  const { token } = confirmRequest(data, challenge);
  // Hold the lock as a recovery does, and start the command while it is held.
  const db = new DatabaseSync(join(data, "recovery.sqlite"));
  db.exec("BEGIN IMMEDIATE");
  db.exec("DELETE FROM request");
  const command = spawn(process.execPath, [main, "auth", "reset", challenge], { env: { ...process.env, OPENDYNAMICS_DATA: data }, stdio: "ignore" });
  const ended = new Promise<number | null>((ok) => command.on("exit", ok));
  await new Promise((ok) => setTimeout(ok, 1500));
  assert.equal(command.exitCode, null, "it waits for the lock");
  db.exec("COMMIT");
  db.close();
  assert.equal(await ended, 1, "and then finds nothing to confirm");
  assert.throws(() => checkRequest(data, secret, token), /does not match/);
  assert.throws(() => consumeRequest(data, secret, token), /does not match/);
});

test("a damaged request file is refused by a reset in the browser and cleared by reset-passkeys", (t) => {
  const data = dir(t);
  writeFileSync(join(data, "recovery.sqlite"), "not a database, not a database, not a database");
  assert.throws(() => openRequest(data, ""), /not a database/);
  Passkeys.reset(data);
  assert.equal(existsSync(join(data, "recovery.sqlite")), false);
  openRequest(data, "");
  // A database cut short reports another code (corrupt), and goes too.
  truncateSync(join(data, "recovery.sqlite"), 4096);
  assert.throws(() => openRequest(data, ""), (e: { errcode?: number }) => e.errcode === 11);
  Passkeys.reset(data);
  openRequest(data, "");
});
