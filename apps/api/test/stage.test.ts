import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { archiveName } from "../src/release.ts";
import { stageUpdate } from "../src/stage.ts";
import { buildRelease } from "../../../scripts/build-release.ts";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");

test("the newest release is unpacked beside the others only when every check passes", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "od-stage-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const out = join(dir, "built"), releases = join(dir, "releases");
  const built = buildRelease(out, privateKey), tag = `v${built.version}`, name = archiveName(built.version);
  const assets = built.files.map((file) => ({ name: file, browser_download_url: `https://github.com/rodriveracom/opendynamics/releases/download/${tag}/${file}` }));
  const get = (async (u: string) => new Response(u.startsWith("https://api.github.com/")
    ? JSON.stringify([{ tag_name: tag, draft: false, assets }])
    : new Uint8Array(readFileSync(join(out, u.split("/").at(-1)!))))) as unknown as typeof fetch;

  await assert.rejects(stageUpdate(publicKey, built.version, releases, get), /not newer/);
  await assert.rejects(stageUpdate(generateKeyPairSync("ed25519").publicKey, "0.0.1", releases, get), /not signed by the release key/);

  const archive = readFileSync(join(out, name));
  writeFileSync(join(out, name), Buffer.concat([archive, Buffer.from("x")]));
  await assert.rejects(stageUpdate(publicKey, "0.0.1", releases, get), /not what the manifest describes/);
  assert.equal(existsSync(releases), false, "nothing is written before the bytes are checked");

  writeFileSync(join(out, name), archive);
  const empty = join(releases, built.version);
  mkdirSync(empty, { recursive: true });
  await assert.rejects(stageUpdate(publicKey, "0.0.1", releases, get), /holds something else/, "an empty directory is not replaced");
  assert.deepEqual(readdirSync(empty), []);
  rmSync(empty, { recursive: true });
  symlinkSync("nowhere", empty);
  await assert.rejects(stageUpdate(publicKey, "0.0.1", releases, get), /holds something else/, "a link to nothing is not replaced");
  rmSync(empty);
  assert.deepEqual(readdirSync(releases), []); // a refusal leaves nothing behind
  const [staged, beside] = await Promise.all([stageUpdate(publicKey, "0.0.1", releases, get), stageUpdate(publicKey, "0.0.1", releases, get)]);
  assert.deepEqual(beside, staged);
  assert.equal(staged.commit, built.commit);
  assert.ok(existsSync(join(staged.directory, "apps/api/src/main.ts")));
  const left = readdirSync(releases).sort(); // one tree and the link to it, also after two runs at once
  assert.equal(left.length, 2);
  assert.ok(left[0]!.startsWith(".tree-"));
  assert.equal(left[1], built.version);

  assert.deepEqual(await stageUpdate(publicKey, "0.0.1", releases, get), staged);
  const module = join(staged.directory, "apps/api/src/server.ts"), intact = readFileSync(module);
  rmSync(module);
  await assert.rejects(stageUpdate(publicKey, "0.0.1", releases, get), /holds something else/, "a file gone missing");
  writeFileSync(module, intact);
  chmodSync(module, 0o644);
  assert.deepEqual(await stageUpdate(publicKey, "0.0.1", releases, get), staged);
  chmodSync(staged.directory, 0o700);
  await assert.rejects(stageUpdate(publicKey, "0.0.1", releases, get), /holds something else/, "the release folder itself");
  chmodSync(staged.directory, 0o755);
  const script = join(staged.directory, "scripts/check-zeo-tokens.mjs");
  chmodSync(script, 0o644);
  await assert.rejects(stageUpdate(publicKey, "0.0.1", releases, get), /holds something else/, "a script no longer runnable");
  chmodSync(script, 0o744);
  await assert.rejects(stageUpdate(publicKey, "0.0.1", releases, get), /holds something else/, "no longer runnable by others");
  chmodSync(script, 0o755);
  const umask = process.umask(0o077); // a stricter shell must not make an intact release look changed
  t.after(() => void process.umask(umask));
  assert.deepEqual(await stageUpdate(publicKey, "0.0.1", releases, get), staged);
  writeFileSync(join(staged.directory, "RELEASE.json"), JSON.stringify({ version: built.version, commit: "b".repeat(40), released_at: built.released_at }));
  await assert.rejects(stageUpdate(publicKey, "0.0.1", releases, get), /holds something else/);
});
