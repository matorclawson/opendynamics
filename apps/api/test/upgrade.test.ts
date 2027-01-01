import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { appendFileSync, chmodSync, chownSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { open } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Books } from "../src/books.ts";
import { verify } from "../src/backup.ts";
import { installation as installedAt, note } from "../src/install.ts";
import { asOwner, upgrade, type Service } from "../src/upgrade.ts";
import { buildRelease } from "../../../scripts/build-release.ts";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");

/** An installation on version 0.0.1 with one document in its books, and a newer signed release to be had. */
function installation(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "od-upgrade-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const out = join(dir, "built"), root = join(dir, "root"), dataDir = join(dir, "data");
  const built = buildRelease(out, privateKey), tag = `v${built.version}`;
  const assets = built.files.map((file) => ({ name: file, browser_download_url: `https://github.com/rodriveracom/opendynamics/releases/download/${tag}/${file}` }));
  const get = (async (u: string) => new Response(u.startsWith("https://api.github.com/")
    ? JSON.stringify([{ tag_name: tag, draft: false, assets }])
    : new Uint8Array(readFileSync(join(out, u.split("/").at(-1)!))))) as unknown as typeof fetch;
  mkdirSync(join(root, "releases", "old"), { recursive: true });
  writeFileSync(join(root, "releases", "old", "RELEASE.json"), JSON.stringify({ version: "0.0.1", commit: "c".repeat(40), released_at: "2026-01-01T00:00:00Z" }));
  symlinkSync("releases/old", join(root, "current"));
  mkdirSync(dataDir);
  if (process.getuid?.() === 0) {
    // The books belong to the service's user (nobody), who must be able to reach them.
    for (const path of [dir, root]) chmodSync(path, 0o755);
    chownSync(dataDir, 65534, 65534);
  }
  const add = (text: string) => asOwner(dataDir, () => { const books = new Books(dataDir); books.addDocument(Buffer.from(`%PDF-1.4\n% ${text}\n`)); books.close(); });
  const count = () => asOwner(dataDir, () => { const books = new Books(dataDir); const n = books.documents().length; books.close(); return n; });
  add("kept");
  return { built, root, dataDir, get, add, count };
}

test("an upgrade switches only to a release that answers, and otherwise puts code and books back", async (t) => {
  const { built, root, dataDir, get, add, count } = installation(t);

  const calls: string[] = [];
  const service = (healthy: (version: string) => boolean, onStart = () => {}): Service => ({
    stop: () => calls.push("stop"),
    start: () => { calls.push(`start ${readlinkSync(join(root, "current"))}`); onStart(); },
    answers: async (r) => healthy(r.version),
  });
  const run = (s: Service, more: { publish?: typeof renameSync; now?: () => number } = {}) => upgrade({ root, dataDir, key: publicKey, service: s, get, ...more });
  const history = () => readFileSync(join(root, "history.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).event);

  // The new release writes to the books and then does not answer.
  let first = true;
  await assert.rejects(run(service((v) => v === "0.0.1", () => { if (first) { first = false; add("written by the failed release"); } })), /did not answer.*0\.0\.1 is running again/);
  assert.equal(readlinkSync(join(root, "current")), "releases/old");
  assert.equal(count(), 1, "the books are as they were");
  assert.ok(readdirSync(dataDir).some((f) => f.startsWith("books.sqlite.failed-")), "what it left is kept");
  assert.deepEqual(calls, ["stop", `start releases/${built.version}`, "stop", "start releases/old"]);
  assert.deepEqual(history(), ["checking for a newer release", "started", "failed, rolled back"]);
  assert.ok(!readdirSync(dataDir).some((f) => f.includes(".restoring-") || f.startsWith(".upgrade-")));
  const [saved] = readdirSync(join(root, "backups"));
  const backupAt = join(root, "backups", saved!);
  assert.equal(verify(backupAt).originals.length, 1, "what is kept is a whole backup");
  assert.deepEqual([backupAt, join(backupAt, "books.sqlite")].map((p) => statSync(p).mode & 0o777), [0o700, 0o600]);
  assert.equal(statSync(join(root, "releases")).mode & 0o777, 0o755);
  assert.equal(statSync(join(root, "releases", built.version)).mode & 0o777, 0o755);

  await assert.rejects(run(service(() => false)), /DOES NOT ANSWER/);
  assert.equal(history().at(-1), "failed, and the old version does not answer");

  // A failure while the books are saved: nothing was switched, and the old version is started again.
  renameSync(join(root, "backups"), join(root, "backups.old"));
  writeFileSync(join(root, "backups"), "not a folder");
  calls.length = 0;
  await assert.rejects(run(service(() => true)), /0\.0\.1 is running again/);
  assert.deepEqual(calls, ["stop", "start releases/old"]);
  rmSync(join(root, "backups"));

  // A service that will not stop may still be running: nothing is changed under it.
  let stops = 0;
  calls.length = 0;
  await assert.rejects(run({ ...service(() => false), stop: () => { if (++stops > 1) throw new Error("stop refused"); } }), /could not be confirmed stopped.*stop: stop refused/);
  assert.equal(history().at(-1), "failed, stop not confirmed, nothing put back");
  assert.equal(readlinkSync(join(root, "current")), `releases/${built.version}`);
  assert.deepEqual(calls, [`start releases/${built.version}`], "nothing is started again");
  rmSync(join(root, "current"));
  symlinkSync("releases/old", join(root, "current"));

  // The last rename fails, after the sidecars are gone: the database is whole and what was there is kept beside it.
  const kept = count(), failedBefore = readdirSync(dataDir).filter((f) => f.includes(".failed-")).length;
  calls.length = 0;
  await assert.rejects(run(service(() => false), { publish: () => { throw new Error("rename refused"); } }), /NOT restored.*rename refused/);
  assert.equal(history().at(-1), "failed, books not restored, left stopped");
  assert.deepEqual(calls, ["stop", `start releases/${built.version}`, "stop"]);
  assert.equal(count(), kept);
  assert.ok(readdirSync(dataDir).filter((f) => f.includes(".failed-")).length > failedBefore);
  assert.ok(!readdirSync(dataDir).some((f) => f.includes(".restoring-")));
  rmSync(join(root, "current"));
  symlinkSync("releases/old", join(root, "current"));

  // So is a restore that fails: the database is left whole, not half written.
  const before = count();
  await assert.rejects(run(service(() => false, () => { for (const f of readdirSync(join(root, "backups"))) writeFileSync(join(root, "backups", f, "books.sqlite"), "altered"); })), /NOT restored.*does not match what was saved/);
  assert.equal(count(), before);

  // While a release is still on its way down, the app can say one is running.
  const seen: boolean[] = [];
  const app = installedAt(root, dataDir);
  asOwner(dataDir, () => app.ask());
  const installed = await upgrade({
    // The request is still there when the lock appears, so there is no moment with neither.
    locked: () => { assert.deepEqual(app.busy(), { waiting: true, running: true }); asOwner(dataDir, () => rmSync(join(dataDir, "upgrade.request"))); }, root, dataDir, key: publicKey, service: service(() => true, () => add("written by the new release")),
    get: (async (u: string) => { seen.push(installedAt(root, dataDir).busy().running); return get(u); }) as unknown as typeof fetch });
  assert.ok(seen.length > 0 && seen.every(Boolean));
  assert.equal(installed.version, built.version);
  assert.equal(readlinkSync(join(root, "current")), `releases/${built.version}`);
  assert.equal(count(), before + 1);
  assert.equal(history().at(-1), "installed");
  assert.equal(existsSync(join(root, "upgrade.lock")), false);

  // The history stops taking lines once the run is under way: what began stays on record, and nothing is switched.
  rmSync(join(root, "current"));
  symlinkSync("releases/old", join(root, "current"));
  calls.length = 0;
  const file = join(root, "history.jsonl");
  await assert.rejects(upgrade({ root, dataDir, key: publicKey, service: service(() => true),
    locked: () => { renameSync(file, `${file}.kept`); mkdirSync(file); }, get }), /EISDIR/);
  rmSync(file, { recursive: true });
  renameSync(`${file}.kept`, file);
  assert.equal(history().at(-1), "checking for a newer release");
  assert.equal(readlinkSync(join(root, "current")), "releases/old");
  assert.deepEqual(calls, []);
  assert.equal(existsSync(join(root, "upgrade.lock")), false);

  // What is already at a name this run would use is neither overwritten nor removed.
  rmSync(join(root, "current"));
  symlinkSync("releases/old", join(root, "current"));
  const at = Date.parse("2026-01-02T03:04:05.000Z"), stamp = "2026-01-02T03-04-05-000Z";
  const theirs = (path: string) => asOwner(dataDir, () => writeFileSync(path, "not this run's"));
  const staging = join(dataDir, `.upgrade-${stamp}`);
  asOwner(dataDir, () => mkdirSync(staging));
  theirs(join(staging, "file"));
  await assert.rejects(run(service(() => true), { now: () => at }), /EEXIST.*0\.0\.1 is running again/);
  assert.equal(readFileSync(join(staging, "file"), "utf8"), "not this run's");
  rmSync(staging, { recursive: true });

  for (const name of [`books.sqlite.restoring-${stamp}`, `books.sqlite.failed-${stamp}`]) {
    theirs(join(dataDir, name));
    await assert.rejects(run(service(() => false), { now: () => at }), /NOT restored.*EEXIST/);
    assert.equal(readFileSync(join(dataDir, name), "utf8"), "not this run's", name);
    rmSync(join(dataDir, name));
    rmSync(join(root, "backups", stamp), { recursive: true });
    rmSync(join(root, "current"));
    symlinkSync("releases/old", join(root, "current"));
  }

  // What stops before anything is switched is in the history too.
  rmSync(join(root, "current"));
  symlinkSync(`releases/${built.version}`, join(root, "current"));
  await assert.rejects(run(service(() => true)), /is not newer/);
  assert.equal(history().at(-1), "not installed");

  writeFileSync(join(root, "upgrade.lock"), "1\n");
  await assert.rejects(run(service(() => true)), /already running/);
  assert.equal(history().at(-1), "not installed");
});

test("root works among the books as their owner, and is root again afterwards", (t) => {
  const calls: unknown[][] = [];
  const self = {
    getuid: () => 0, geteuid: () => 0, getegid: () => 0, getgroups: () => [0, 4],
    seteuid: (id: number | string) => void calls.push(["uid", id]),
    setegid: (id: number | string) => void calls.push(["gid", id]),
    setgroups: (ids: readonly (number | string)[]) => void calls.push(["groups", ids]),
  };
  const dir = mkdtempSync(join(tmpdir(), "od-owner-"));
  try {
    if (process.getuid?.() === 0) chownSync(dir, 65534, 65534);
    const { uid, gid } = statSync(dir);
    assert.throws(() => asOwner(dir, () => { calls.push(["work"]); throw new Error("work failed"); }, self), /work failed/);
    assert.deepEqual(calls, [["groups", [gid]], ["gid", gid], ["uid", uid], ["work"], ["uid", 0], ["gid", 0], ["groups", [0, 4]]]);
    calls.length = 0;
    // A user namespace can map / to a non-root UID. Keep testing the refusal there too.
    if (statSync("/").uid !== 0) {
      const original = fs.statSync;
      const mock = t.mock.method(fs, "statSync", (path: string) => path === "/" ? { uid: 0, gid: 0 } : original(path));
      syncBuiltinESMExports();
      t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
    }
    assert.throws(() => asOwner("/", () => calls.push(["work"]), self), /belongs to root/);
    assert.deepEqual(calls, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a link planted among the books gets the app nothing of root's", { skip: process.getuid?.() !== 0 && "needs root" }, async (t) => {
  const { root, dataDir, get } = installation(t);
  const victim = join(root, "of-root");
  writeFileSync(victim, "only root's", { mode: 0o600 });
  const at = Date.parse("2026-01-02T03:04:05.000Z"), stamp = "2026-01-02T03-04-05-000Z";
  // What the app's user can do: links at every name root is known to touch.
  const planted = ["-shm", `.failed-${stamp}`, `.restoring-${stamp}`].map((suffix) => join(dataDir, `books.sqlite${suffix}`));
  asOwner(dataDir, () => { for (const link of planted) { rmSync(link, { force: true }); symlinkSync(victim, link); } });
  const service: Service = { stop() {}, start() {}, answers: async () => false };
  await assert.rejects(upgrade({ root, dataDir, key: publicKey, service, get, now: () => at }), /failed/);
  assert.equal(readFileSync(victim, "utf8"), "only root's");
  assert.deepEqual([lstatSync(victim).uid, lstatSync(victim).mode & 0o777], [0, 0o600]);
  assert.equal(statSync(join(root, "history.jsonl")).mode & 0o777, 0o640);
});

test("the app cannot change the backup its books are restored from", { skip: process.getuid?.() !== 0 && "needs root" }, async (t) => {
  const { root, dataDir, get, add, count } = installation(t);
  const refused: string[] = [];
  let first = true;
  const service: Service = {
    stop() {}, answers: async (r) => r.version === "0.0.1",
    // The new release starts, writes, and goes after the backup as the service's user.
    start() {
      if (!first) return;
      first = false;
      add("written by the new release");
      const [name] = readdirSync(join(root, "backups")), at = join(root, "backups", name!);
      for (const change of [() => writeFileSync(join(at, "books.sqlite"), ""), () => rmSync(join(at, "books.sqlite")), () => readFileSync(join(at, "books.sqlite"))])
        try { asOwner(dataDir, change); } catch (e) { refused.push((e as NodeJS.ErrnoException).code!); }
    },
  };
  await assert.rejects(upgrade({ root, dataDir, key: publicKey, service, get }), /0\.0\.1 is running again/);
  assert.deepEqual(refused, ["EACCES", "EACCES", "EACCES"]);
  assert.equal(count(), 1);
});

test("the updater takes the request once the run is on record, without following it", async (t) => {
  const { root, dataDir } = installation(t);
  const victim = join(root, "of-root"), request = join(dataDir, "upgrade.request");
  writeFileSync(victim, "untouched", { mode: 0o600 });
  asOwner(dataDir, () => symlinkSync(victim, request));
  // With no release key it goes no further, and says so in the history.
  const cli = fileURLToPath(new URL("../src/upgrade-cli.ts", import.meta.url));
  const run = spawnSync(process.execPath, [cli], { env: { ...process.env, OPENDYNAMICS_INSTALL: root, OPENDYNAMICS_DATA: dataDir, OPENDYNAMICS_RELEASE_KEY: join(root, "release-public.pem"), OPENDYNAMICS_LOGS: root, OPENDYNAMICS_BACKUPS: join(root, "backups") }, timeout: 20_000 });
  assert.equal(run.status, 1);
  assert.throws(() => lstatSync(request), /ENOENT/);
  assert.equal(readFileSync(victim, "utf8"), "untouched");
  assert.match(readFileSync(join(root, "history.jsonl"), "utf8"), /not installed.*no release key/);

  // A run refused for a lock still takes its request away, or it would be started again and again.
  writeFileSync(join(root, "release-public.pem"), publicKey.export({ type: "spki", format: "pem" }));
  writeFileSync(join(root, "upgrade.lock"), "1\n");
  asOwner(dataDir, () => writeFileSync(request, ""));
  assert.equal(spawnSync(process.execPath, [cli], { env: { ...process.env, OPENDYNAMICS_INSTALL: root, OPENDYNAMICS_DATA: dataDir, OPENDYNAMICS_RELEASE_KEY: join(root, "release-public.pem"), OPENDYNAMICS_LOGS: root, OPENDYNAMICS_BACKUPS: join(root, "backups") }, timeout: 20_000 }).status, 1);
  assert.equal(existsSync(request), false);
  assert.match(readFileSync(join(root, "history.jsonl"), "utf8"), /already running/);
  rmSync(join(root, "upgrade.lock"));

  // Whatever stops a run is written once, and the request is taken: a key that is none, then no installed release.
  const lines = () => readFileSync(join(root, "history.jsonl"), "utf8").trim().split("\n");
  const stopped = (why: RegExp, added = 1) => {
    asOwner(dataDir, () => writeFileSync(request, ""));
    const count = lines().length;
    assert.equal(spawnSync(process.execPath, [cli], { env: { ...process.env, OPENDYNAMICS_INSTALL: root, OPENDYNAMICS_DATA: dataDir, OPENDYNAMICS_RELEASE_KEY: join(root, "release-public.pem"), OPENDYNAMICS_LOGS: root, OPENDYNAMICS_BACKUPS: join(root, "backups") }, timeout: 20_000 }).status, 1);
    assert.equal(existsSync(request), false);
    assert.equal(lines().length, count + added, lines().slice(count).join());
    assert.match(lines().at(-1)!, why);
  };
  writeFileSync(join(root, "release-public.pem"), "not a key");
  stopped(/not installed/);
  writeFileSync(join(root, "release-public.pem"), publicKey.export({ type: "spki", format: "pem" }));
  rmSync(join(root, "current"));
  stopped(/not installed.*current/, 2); // the run had begun

  // Another run writing to the history meanwhile does not stand in for this one's line. The key is a pipe, so the run
  // waits at it while the other line is written.
  const key = join(root, "release-public.pem");
  symlinkSync("releases/old", join(root, "current"));
  rmSync(key);
  assert.equal(spawnSync("mkfifo", [key]).status, 0);
  asOwner(dataDir, () => writeFileSync(request, ""));
  const count = lines().length;
  const held = spawn(process.execPath, [cli], { env: { ...process.env, OPENDYNAMICS_INSTALL: root, OPENDYNAMICS_DATA: dataDir, OPENDYNAMICS_RELEASE_KEY: join(root, "release-public.pem"), OPENDYNAMICS_LOGS: root, OPENDYNAMICS_BACKUPS: join(root, "backups") }, stdio: "ignore", timeout: 20_000 });
  const ended = new Promise((ok) => held.on("exit", ok));
  const pipe = await open(key, "w"); // returns once the run is reading
  appendFileSync(join(root, "history.jsonl"), `${JSON.stringify({ at: "x", event: "another run's" })}\n`);
  await pipe.writeFile("not a key");
  await pipe.close();
  assert.equal(await ended, 1);
  assert.equal(lines().length, count + 2);
  assert.match(lines().at(-1)!, /not installed/);
  rmSync(key);

  // A history that cannot be written keeps the request.
  renameSync(join(root, "history.jsonl"), join(root, "history.kept"));
  mkdirSync(join(root, "history.jsonl"));
  asOwner(dataDir, () => writeFileSync(request, ""));
  assert.equal(spawnSync(process.execPath, [cli], { env: { ...process.env, OPENDYNAMICS_INSTALL: root, OPENDYNAMICS_DATA: dataDir, OPENDYNAMICS_RELEASE_KEY: join(root, "release-public.pem"), OPENDYNAMICS_LOGS: root, OPENDYNAMICS_BACKUPS: join(root, "backups") }, timeout: 20_000 }).status, 1);
  assert.equal(existsSync(request), true);
  rmSync(join(root, "history.jsonl"), { recursive: true });
  renameSync(join(root, "history.kept"), join(root, "history.jsonl"));
  rmSync(request);

  asOwner(dataDir, () => { mkdirSync(request); writeFileSync(join(request, "theirs"), "kept"); });
  const again = spawnSync(process.execPath, [cli], { env: { ...process.env, OPENDYNAMICS_INSTALL: root, OPENDYNAMICS_DATA: dataDir, OPENDYNAMICS_RELEASE_KEY: join(root, "release-public.pem"), OPENDYNAMICS_LOGS: root, OPENDYNAMICS_BACKUPS: join(root, "backups") }, timeout: 20_000 });
  assert.equal(again.status, 1);
  assert.equal(readFileSync(join(request, "theirs"), "utf8"), "kept");
});

test("on a server the history and the backups are in folders of their own, and the app reads the history there", async (t) => {
  const { root, dataDir, get } = installation(t);
  const logs = join(root, "..", "log", "opendynamics"), backups = join(root, "..", "state", "backups");
  const service: Service = { stop() {}, start() {}, answers: async () => true };
  await upgrade({ root, dataDir, key: publicKey, service, get, logs, backups });
  assert.equal(installedAt(root, dataDir, logs).state().runs[0]!.event, "installed");
  assert.equal(verify(join(backups, readdirSync(backups)[0]!)).originals.length, 1);
  assert.deepEqual([logs, join(logs, "history.jsonl")].map((p) => statSync(p).mode & 0o777), [0o750, 0o640]);
  assert.equal(existsSync(join(root, "backups")) || existsSync(join(root, "history.jsonl")), false);

  chmodSync(logs, 0o700);
  note(logs, { at: "2026-01-01T00:00:00Z", event: "installed" });
  assert.equal(statSync(logs).mode & 0o777, 0o700, "an existing folder keeps its mode");
});
