import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildManifest } from "../src/release.ts";
import { checkForUpdate, compare, releaseKey } from "../src/updates.ts";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const url = (tag: string, name: string) => `https://github.com/rodriveracom/opendynamics/releases/download/${tag}/${name}`;

/** A stand-in GitHub: releases by tag, each with a manifest for `version` signed by `key`. */
function github(releases: { tag: string; version?: string; key?: typeof privateKey; draft?: boolean; bare?: boolean; elsewhere?: boolean }[]) {
  const files = new Map<string, string>();
  const list = releases.map(({ tag, version = tag.slice(1), key = privateKey, draft = false, bare, elsewhere }) => {
    const text = buildManifest({ version, commit: "a".repeat(40), released_at: "2026-12-27T00:00:00.000Z" }, "0".repeat(64));
    const at = (name: string) => (elsewhere ? `https://example.com/${name}` : url(tag, name));
    files.set(at("MANIFEST.json"), text);
    files.set(at("MANIFEST.json.sig"), sign(null, Buffer.from(text), key).toString("base64"));
    return { tag_name: tag, draft, assets: bare ? [] : ["MANIFEST.json", "MANIFEST.json.sig"].map((name) => ({ name, browser_download_url: at(name) })) };
  });
  const asked: string[] = [];
  const get = (async (u: string) => {
    asked.push(u);
    const api = u.startsWith("https://api.github.com/") ? new URL(u).searchParams : null;
    const size = Number(api?.get("per_page")), from = (Number(api?.get("page")) - 1) * size;
    const body = api ? JSON.stringify(list.slice(from, from + size)) : files.get(u);
    return new Response(body ?? "", { status: body === undefined ? 404 : 200 });
  }) as unknown as typeof fetch;
  return { get, asked };
}

test("versions are ordered as semantic versions", () => {
  const ordered = ["0.1.0-alpha.2", "0.1.0-alpha.10", "0.1.0-beta", "0.1.0", "0.1.1", "0.2.0", "0.10.0"];
  for (let i = 1; i < ordered.length; i++) {
    assert.ok(compare(ordered[i - 1]!, ordered[i]!) < 0, `${ordered[i - 1]} < ${ordered[i]}`);
    assert.ok(compare(ordered[i]!, ordered[i - 1]!) > 0);
  }
  assert.equal(compare("1.0.0", "1.0.0"), 0);
});

test("the newest signed release is told apart from the running one", async () => {
  const { get } = github([{ tag: "v0.1.0-alpha.2" }, { tag: "v0.2.0" }, { tag: "v0.3.0", draft: true }]);
  const newer = await checkForUpdate(publicKey, "0.1.0-alpha.2", get);
  assert.equal(newer.state === "newer" && newer.latest.version, "0.2.0");
  assert.equal((await checkForUpdate(publicKey, "0.2.0", get)).state, "current");
  assert.equal((await checkForUpdate(publicKey, "0.2.0", github([]).get)).state, "none");
});

test("nothing unsigned, mis-signed, moved or borrowed from an older release is believed", async () => {
  const stranger = generateKeyPairSync("ed25519").privateKey;
  for (const release of [{ tag: "v0.2.0", bare: true }, { tag: "v0.2.0", key: stranger }, { tag: "v0.2.0", elsewhere: true }, { tag: "v0.2.0", version: "0.1.0" }]) {
    const result = await checkForUpdate(publicKey, "0.1.0", github([release]).get);
    assert.equal(result.state, "unverified", JSON.stringify(Object.keys(release)));
  }
  await assert.rejects(checkForUpdate(publicKey, "0.1.0", (async () => new Response("", { status: 403 })) as unknown as typeof fetch), /403/);
});

test("with no pinned key nothing is asked of anyone", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "od-updates-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(releaseKey(join(dir, "release-public.pem")), null);
  const { get, asked } = github([{ tag: "v9.0.0" }]);
  assert.deepEqual(await checkForUpdate(null, "0.1.0", get), { state: "no-key" });
  assert.deepEqual(asked, []);
  writeFileSync(join(dir, "k.pem"), publicKey.export({ type: "spki", format: "pem" }));
  assert.equal(releaseKey(join(dir, "k.pem"))!.asymmetricKeyType, "ed25519");
});

test("an answer past the limit is cancelled while it arrives", async () => {
  let pulled = 0, cancelled = false;
  const endless = new ReadableStream<Uint8Array>({
    pull(c) { pulled++; c.enqueue(new Uint8Array(100_000)); },
    cancel() { cancelled = true; },
  });
  await assert.rejects(checkForUpdate(publicKey, "0.1.0", (async () => new Response(endless)) as unknown as typeof fetch), /too large/);
  assert.equal(cancelled, true);
  assert.ok(pulled < 20, `${pulled} chunks were read`);
});

test("a higher version behind many later releases is still found", async () => {
  const later = Array.from({ length: 65 }, (_, i) => ({ tag: `v0.1.${i}`, bare: true }));
  const result = await checkForUpdate(publicKey, "0.1.64", github([...later, { tag: "v0.2.0" }]).get);
  assert.equal(result.state === "newer" && result.latest.version, "0.2.0");
  const full = Array.from({ length: 600 }, (_, i) => ({ tag: `v0.1.${i}`, bare: true }));
  const last = await checkForUpdate(publicKey, "0.1.0", github(full).get);
  assert.equal(last.state === "unverified" && last.tag, "v0.1.599");
  const endless = Array.from({ length: 601 }, (_, i) => ({ tag: `v0.1.${i}`, bare: true }));
  await assert.rejects(checkForUpdate(publicKey, "0.1.0", github(endless).get), /too many releases/);
});
