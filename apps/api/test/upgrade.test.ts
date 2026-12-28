import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Books } from "../src/books.ts";
import { upgrade, type Service } from "../src/upgrade.ts";
import { buildRelease } from "../../../scripts/build-release.ts";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");

test("an upgrade switches only to a release that answers, and otherwise puts code and books back", async (t) => {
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
  const add = (text: string) => { const books = new Books(dataDir); books.addDocument(Buffer.from(`%PDF-1.4\n% ${text}\n`)); books.close(); };
  const count = () => { const books = new Books(dataDir); const n = books.documents().length; books.close(); return n; };
  add("kept");

  const calls: string[] = [];
  const service = (healthy: (version: string) => boolean, onStart = () => {}): Service => ({
    stop: () => calls.push("stop"),
    start: () => { calls.push(`start ${readlinkSync(join(root, "current"))}`); onStart(); },
    answers: async (r) => healthy(r.version),
  });
  const run = (s: Service, more: { publish?: typeof renameSync } = {}) => upgrade({ root, dataDir, key: publicKey, service: s, get, ...more });
  const history = () => readFileSync(join(root, "history.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).event);

  // The new release writes to the books and then does not answer.
  let first = true;
  await assert.rejects(run(service((v) => v === "0.0.1", () => { if (first) { first = false; add("written by the failed release"); } })), /did not answer.*0\.0\.1 is running again/);
  assert.equal(readlinkSync(join(root, "current")), "releases/old");
  assert.equal(count(), 1, "the books are as they were");
  assert.ok(readdirSync(dataDir).some((f) => f.startsWith("books.sqlite.failed-")), "what it left is kept");
  assert.deepEqual(calls, ["stop", `start releases/${built.version}`, "stop", "start releases/old"]);
  assert.deepEqual(history(), ["started", "failed, rolled back"]);
  assert.ok(!readdirSync(dataDir).some((f) => f.includes(".restoring-")));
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
  await assert.rejects(run(service(() => false, () => { for (const f of readdirSync(join(root, "backups"))) rmSync(join(root, "backups", f, "manifest.json"), { force: true }); })), /NOT restored.*restore the books/);
  assert.equal(count(), before);

  const installed = await run(service(() => true, () => add("written by the new release")));
  assert.equal(installed.version, built.version);
  assert.equal(readlinkSync(join(root, "current")), `releases/${built.version}`);
  assert.equal(count(), before + 1);
  assert.equal(history().at(-1), "installed");
  assert.equal(existsSync(join(root, "upgrade.lock")), false);

  writeFileSync(join(root, "upgrade.lock"), "1\n");
  await assert.rejects(run(service(() => true)), /already running/);
});
