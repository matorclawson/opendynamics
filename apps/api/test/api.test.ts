import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { Books } from "../src/books.ts";
import { createApp } from "../src/server.ts";
import { businessKey, formatAmount, parseAmount } from "../src/money.ts";

const PDF = (tag: string) => Buffer.from(`%PDF-1.4\n% synthetic ${tag}\n`);
const fields = { vendor: "Acme Cloud", number: "INV-1", date: "2026-01-31", currency: "SGD", amount: "120.50", expenseAccount: "software" };

async function withApp(fn: (c: { call: (method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<{ status: number; data: any }>; dir: string }) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "odapi-"));
  const books = new Books(dir);
  const server = createApp(books);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; data: any }>((resolve, reject) => {
      const raw = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
      const req = request({ host: "127.0.0.1", port, method, path, headers: { "x-opendynamics": "1", ...(raw && !Buffer.isBuffer(body) ? { "content-type": "application/json" } : {}), ...headers } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString();
          resolve({ status: res.statusCode!, data: String(res.headers["content-type"]).startsWith("application/json") ? JSON.parse(text) : text });
        });
      });
      req.on("error", reject);
      req.end(raw);
    });
  try { await fn({ call, dir }); }
  finally { server.closeAllConnections(); server.close(); books.close(); rmSync(dir, { recursive: true }); }
}

test("amounts are exact and business keys fold case, width and spacing", () => {
  assert.equal(parseAmount("92233720368547758.07", "SGD"), 2n ** 63n - 1n);
  assert.equal(formatAmount(-5n), "-0.05");
  for (const bad of ["0", "1.234", "-1", "1e3", "92233720368547758.08", " 1"]) assert.throws(() => parseAmount(bad, "SGD"), RangeError, bad);
  assert.throws(() => parseAmount("1", "JPY"), RangeError);
  assert.equal(businessKey("  ＩＮＶ\u200b-1 "), businessKey("inv-1"));
  assert.equal(businessKey("inv\u0001-1"), "inv-1");
  assert.equal(businessKey("acme\t\ncloud"), "acme cloud");
});

test("upload, review, post, reverse; the invoice number stays blocked", () => withApp(async ({ call, dir }) => {
  const a = (await call("POST", "/api/documents", PDF("a"))).data;
  assert.equal((await call("POST", "/api/documents", PDF("a"))).data.duplicate, true);
  assert.equal((await call("GET", `/api/documents/${a.id}/content`)).data, PDF("a").toString());
  const v = (await call("POST", `/api/documents/${a.id}/review`, fields)).data.version;
  assert.equal((await call("POST", `/api/documents/${a.id}/post`, { reviewVersion: v })).status, 201);
  assert.deepEqual((await call("GET", "/api/trial-balance")).data.map((r: any) => [r.code, r.net]), [["2000", "-120.50"], ["6100", "120.50"]]);
  assert.equal((await call("POST", `/api/documents/${a.id}/reverse`, { date: "2026-01-30" })).status, 400);
  assert.equal((await call("POST", `/api/documents/${a.id}/reverse`, { date: "2026-02-01" })).status, 201);
  assert.equal((await call("POST", `/api/documents/${a.id}/reverse`, { date: "2026-02-01" })).status, 409);
  assert.deepEqual((await call("GET", "/api/trial-balance")).data.map((r: any) => r.net), ["0.00", "0.00"]);
  const b = (await call("POST", "/api/documents", PDF("b"))).data;
  const again = await call("POST", `/api/documents/${b.id}/review`, { ...fields, vendor: "ACME  cloud", number: " inv-1" });
  assert.equal(again.status, 409);
  assert.match(again.data.error, /already been posted/);
  assert.equal((await call("POST", `/api/documents/${a.id}/review`, { ...fields, number: "INV-2" })).status, 409);
  const listed = (await call("GET", "/api/documents")).data.find((d: any) => d.id === a.id);
  assert.equal(listed.status, "reversed");
  assert.deepEqual([listed.review.vendor, listed.review.number], ["Acme Cloud", "INV-1"]);
  const reopened = new Books(dir);
  assert.equal(reopened.documents().length, 2);
  reopened.close();
}));

test("a number posted after another document was reviewed still cannot be posted twice", () => withApp(async ({ call }) => {
  const a = (await call("POST", "/api/documents", PDF("a"))).data, b = (await call("POST", "/api/documents", PDF("b"))).data;
  for (const d of [a, b]) await call("POST", `/api/documents/${d.id}/review`, fields);
  assert.equal((await call("POST", `/api/documents/${a.id}/post`, { reviewVersion: 1 })).status, 201);
  assert.equal((await call("POST", `/api/documents/${b.id}/post`, { reviewVersion: 1 })).status, 409);
}));

test("stale review version, bad input and hostile requests are refused without posting", () => withApp(async ({ call }) => {
  const { id } = (await call("POST", "/api/documents", PDF("a"))).data;
  await call("POST", `/api/documents/${id}/review`, fields);
  await call("POST", `/api/documents/${id}/review`, { ...fields, amount: "1" });
  const post = `/api/documents/${id}/post`;
  assert.equal((await call("POST", post, { reviewVersion: 1 }, { "content-type": "application/json; charset=utf-8" })).status, 409);
  assert.equal((await call("POST", post, '{"reviewVersion":1,"reviewVersion":2}')).status, 400);
  assert.equal((await call("POST", post, { reviewVersion: 2 }, { "x-opendynamics": "0" })).status, 403);
  assert.equal((await call("POST", post, { reviewVersion: 2 }, { origin: "http://evil.example" })).status, 403);
  assert.equal((await call("GET", "/api/documents", undefined, { host: "evil.example" })).status, 403);
  assert.equal((await call("POST", "/api/documents", Buffer.from("<html>"))).status, 415);
  for (const bad of [{ date: "2026-02-30" }, { expenseAccount: "payables" }, { expenseAccount: "nope" }]) {
    assert.equal((await call("POST", `/api/documents/${id}/review`, { ...fields, ...bad })).status, 409, JSON.stringify(bad));
  }
  assert.equal((await call("GET", "/api/documents")).data[0].status, "reviewed");
  assert.deepEqual((await call("GET", "/api/trial-balance")).data, []);
  assert.match((await call("GET", "/")).data, /Trial balance/);
}));
