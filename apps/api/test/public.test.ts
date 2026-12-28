import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { request, type IncomingHttpHeaders } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const free = () => new Promise<number>((ok) => {
  const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address() as AddressInfo; s.close(() => ok(port)); });
});
const APP = "https://books.example.com", ORIGINALS = "https://originals.example.com";

test("behind a proxy the books answer to their public names, and only those", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "od-public-")), port = await free(), preview = await free();
  const env = { ...process.env, OPENDYNAMICS_DATA: dir, OPENDYNAMICS_PORT: String(port), OPENDYNAMICS_PREVIEW_PORT: String(preview), OPENDYNAMICS_URL: APP, OPENDYNAMICS_PREVIEW_URL: ORIGINALS };
  const child = spawn(process.execPath, [main], { env });
  t.after(() => { child.kill(); rmSync(dir, { recursive: true, force: true }); });
  const code = await new Promise<string>((ok, fail) => {
    let out = "";
    child.stdout.on("data", (c) => { out += c; const m = /setup code: (\S+)/.exec(out); if (m) ok(m[1]!); });
    child.on("exit", (n) => fail(new Error(`exited ${n}`)));
  });
  const ask = (at: number, path: string, host: string, headers: Record<string, string> = {}, body?: string, via = "127.0.0.1") =>
    new Promise<{ status: number; headers: IncomingHttpHeaders; text: string }>((ok, fail) => {
      const req = request({ host: via, port: at, path, method: body === undefined ? "GET" : "POST", headers: { host, ...headers } }, (res) => {
        let text = "";
        res.on("data", (c) => (text += c)).on("end", () => ok({ status: res.statusCode!, headers: res.headers, text }));
      }).on("error", fail);
      req.end(body);
    });
  const host = "books.example.com", local = `localhost:${port}`;
  const page = await ask(port, "/activity", host, { accept: "text/html" });
  assert.equal(page.status, 200);
  assert.match(String(page.headers["content-security-policy"]), /frame-src https:\/\/originals\.example\.com;/);
  assert.equal((await ask(port, "/activity", local, { accept: "text/html" })).status, 403);
  assert.equal((await ask(port, "/api/auth", "evil.example")).status, 403);
  assert.equal((await ask(port, "/health", local)).status, 200);

  const options = (origin: string) => ask(port, "/api/auth/enroll-options", host, { "content-type": "application/json", "x-opendynamics": "1", origin }, JSON.stringify({ code }));
  assert.equal((await options(`http://${host}`)).status, 403);
  assert.equal(JSON.parse((await options(APP)).text).rpId, host); // the passkey is made for the public name

  // Sign-in is limited by the caller the proxy saw, which is the last address it wrote.
  const tries = (from: string, via?: string) => ask(port, "/api/auth/sign-in-options", host, { "content-type": "application/json", "x-opendynamics": "1", origin: APP, "x-forwarded-for": from }, "{}", via).then((r) => r.status);
  for (let i = 0; i < 20; i++) assert.equal(await tries(`10.0.0.${i}, 203.0.113.7`), 200, `try ${i}`);
  assert.equal(await tries("203.0.113.7"), 429);
  assert.equal(await tries("203.0.113.7", "::1"), 429, "the other listener counts the same caller");
  assert.equal(await tries("203.0.113.7, 198.51.100.2"), 200, "another caller is not held up");
  for (let i = 0; i < 20; i++) assert.equal(await tries(`2001:db8:1:2::${i + 1}`), 200);
  assert.equal(await tries("2001:0db8:0001:0002:ffff:ffff:ffff:ffff"), 429, "one /64 is one caller");
  assert.equal(await tries("2001:db8:1:3::1"), 200);

  const original = await ask(preview, "/documents/00000000-0000-0000-0000-000000000000", "originals.example.com");
  assert.equal(original.status, 401);
  assert.match(String(original.headers["content-security-policy"]), /frame-ancestors https:\/\/books\.example\.com;/);
  assert.equal((await ask(preview, "/documents/00000000-0000-0000-0000-000000000000", `localhost:${preview}`)).status, 403);
});

test("half a public address, or one that is not an https origin, stops the start", () => {
  for (const [app, originals] of [[APP, undefined], [undefined, ORIGINALS], [APP, APP], ["http://books.example.com", ORIGINALS], [`${APP}/`, ORIGINALS], ["books.example.com", ORIGINALS]]) {
    const env: NodeJS.ProcessEnv = { ...process.env, OPENDYNAMICS_DATA: join(tmpdir(), "od-never") };
    delete env["OPENDYNAMICS_URL"]; delete env["OPENDYNAMICS_PREVIEW_URL"];
    if (app) env["OPENDYNAMICS_URL"] = app;
    if (originals) env["OPENDYNAMICS_PREVIEW_URL"] = originals;
    const run = spawnSync(process.execPath, [main], { env, timeout: 20_000 });
    assert.equal(run.status, 1, `${app} ${originals}`);
    assert.match(run.stderr.toString(), /OPENDYNAMICS_(PREVIEW_)?URL/);
  }
});
