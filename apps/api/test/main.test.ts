import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const hold = (port: number, host: string) => new Promise<ReturnType<typeof createServer>>((ok, fail) => {
  const s = createServer().once("error", fail).listen(port, host, () => ok(s));
});
const free = async () => {
  const s = await hold(0, "127.0.0.1"), { port } = s.address() as AddressInfo;
  await new Promise((r) => s.close(r));
  return port;
};
function start(t: { after(fn: () => void): void }, port: number, previewPort: number) {
  const dir = mkdtempSync(join(tmpdir(), "od-main-"));
  const child = spawn(process.execPath, [main], { env: { ...process.env, OPENDYNAMICS_DATA: dir, OPENDYNAMICS_PORT: String(port), OPENDYNAMICS_PREVIEW_PORT: String(previewPort) } });
  t.after(() => { child.kill(); rmSync(dir, { recursive: true, force: true }); });
  let out = "";
  return new Promise<{ code: number | null; out: string }>((ok) => {
    child.stdout.on("data", (c) => { out += c; if (/setup code: \S+/.test(out)) ok({ code: null, out }); });
    child.stderr.on("data", (c) => (out += c));
    child.on("exit", (code) => ok({ code, out }));
  });
}

test("the app and the preview answer on both loopback addresses", async (t) => {
  const port = await free(), previewPort = await free();
  const { code, out } = await start(t, port, previewPort);
  assert.equal(code, null, out);
  const health = (host: string, at: number) => new Promise<number>((ok, fail) =>
    request({ host, port: at, path: "/health", headers: { host: `localhost:${at}` } }, (res) => { res.resume(); ok(res.statusCode!); }).on("error", fail).end());
  for (const host of ["127.0.0.1", "::1"])
    for (const at of [port, previewPort]) assert.equal(await health(host, at), 200, `${host} ${at}`);
});

test("another program holding [::1] on the port stops the start", async (t) => {
  const port = await free(), squatter = await hold(port, "::1");
  t.after(() => squatter.close());
  const { code, out } = await start(t, port, await free());
  assert.notEqual(code, null, out);
  assert.match(out, /EADDRINUSE/);
  assert.doesNotMatch(out, /setup code/);
});

test("reset-passkeys removes the passkeys and starts nothing", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "od-main-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "passkeys.json"), "{}");
  const child = spawn(process.execPath, [main, "reset-passkeys"], { env: { ...process.env, OPENDYNAMICS_DATA: dir } });
  assert.equal(await new Promise((ok) => child.on("exit", ok)), 0);
  assert.equal(existsSync(join(dir, "passkeys.json")), false);
});
