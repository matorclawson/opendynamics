import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { archiveName, buildManifest, parseManifest, signedBy } from "../src/release.ts";
import { buildRelease } from "../../../scripts/build-release.ts";

const free = () => new Promise<number>((ok) => {
  const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address() as AddressInfo; s.close(() => ok(port)); });
});
const release = { version: "1.2.3-alpha.4", commit: "a".repeat(40), released_at: "2026-12-27T00:00:00.000Z" };

test("a manifest is exactly version 1 of this product", () => {
  const good = JSON.parse(buildManifest(release, "0".repeat(64)));
  assert.equal(parseManifest(JSON.stringify(good)).artifacts.source.file, "opendynamics-1.2.3-alpha.4.tar.gz");
  const bad: [string, (m: any) => void][] = [
    ["another product", (m) => (m.product = "openpassword")],
    ["another schema", (m) => (m.schema = "zeo.release-manifest/v2")],
    ["an extra member", (m) => (m.url = "https://example.com")],
    ["a path as version", (m) => (m.version = "../1.2.3")],
    ["a short commit", (m) => (m.commit = "abc")],
    ["another file name", (m) => (m.artifacts.source.file = "../x.tar.gz")],
    ["a second artifact", (m) => (m.artifacts.extra = m.artifacts.source)],
    ["a bad digest", (m) => (m.artifacts.source.sha256 = "f".repeat(63))],
    ["a day that does not exist", (m) => (m.released_at = "2026-02-30T00:00:00Z")],
    ["a month that does not exist", (m) => (m.released_at = "2026-13-01T00:00:00Z")],
  ];
  for (const [name, bend] of bad) {
    const m = structuredClone(good);
    bend(m);
    assert.throws(() => parseManifest(JSON.stringify(m)), Error, name);
  }
  assert.throws(() => parseManifest("# Release notes"), /not JSON/);
  assert.throws(() => parseManifest(JSON.stringify(good).replace("{", `{"product":"other",`)), /not JSON/, "a member named twice");
});

test("a built release verifies, and the installed archive says what it is without git", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "od-release-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const built = buildRelease(dir, privateKey);
  const read = (file: string) => readFileSync(join(dir, file));
  const name = archiveName(built.version), manifest = parseManifest(read("MANIFEST.json").toString());
  for (const file of ["MANIFEST.json", name]) assert.ok(signedBy(publicKey, read(file), read(`${file}.sig`).toString()), file);
  assert.equal(signedBy(generateKeyPairSync("ed25519").publicKey, read(name), read(`${name}.sig`).toString()), false);
  assert.equal(manifest.artifacts.source.sha256, createHash("sha256").update(read(name)).digest("hex"));
  assert.equal(manifest.commit, built.commit);

  execFileSync("tar", ["-xzf", join(dir, name), "-C", dir]);
  const port = await free(), preview = await free();
  const child = spawn(process.execPath, [join(dir, `opendynamics-${built.version}`, "apps/api/src/main.ts")],
    { env: { ...process.env, OPENDYNAMICS_DATA: join(dir, "data"), OPENDYNAMICS_PORT: String(port), OPENDYNAMICS_PREVIEW_PORT: String(preview) } });
  t.after(() => void child.kill());
  await new Promise<void>((ok, fail) => {
    child.stdout.on("data", (c) => { if (String(c).includes("OpenDynamics on")) ok(); });
    child.on("exit", (code) => fail(new Error(`the installed app exited ${code}`)));
  });
  const health = (await (await fetch(`http://127.0.0.1:${port}/health`)).json()) as Record<string, string>;
  assert.deepEqual(health, { status: "ok", version: `v${built.version}`, commit: built.commit.slice(0, 12), released_at: built.released_at });
});

test("the build command works from a path that goes through a symlink", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "od-release-link-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const link = join(dir, "repo"), out = join(dir, "out"), key = join(dir, "key.pem");
  symlinkSync(fileURLToPath(new URL("../../..", import.meta.url)), link);
  writeFileSync(key, generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }));
  execFileSync(process.execPath, [join(link, "scripts/build-release.ts"), out, key]);
  assert.ok(existsSync(join(out, "SHA256SUMS")));
});
