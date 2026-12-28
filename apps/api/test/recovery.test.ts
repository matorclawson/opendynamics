import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkRequest, confirmRequest, forgetRequests, openRequest } from "../src/recovery.ts";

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
  assert.equal(statSync(join(data, "recovery.json")).mode & 0o777, 0o600);
  const stored = readFileSync(join(data, "recovery.json"), "utf8");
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
