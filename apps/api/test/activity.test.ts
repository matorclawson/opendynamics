import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { Books } from "../src/books.ts";
import { activity } from "../src/activity.ts";
import { Passkeys } from "../src/passkey.ts";
import { createApp } from "../src/server.ts";

function open(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), "od-activity-"));
  const books = new Books(dir);
  t.after(() => { books.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, books };
}
const review = { vendor: "Acme Cloud", number: "INV-1", date: "2026-01-31", currency: "SGD", amount: "120.50", expenseAccount: "software" };

test("what waits is listed with what needs a yes first, without amounts, and the position only grows", (t) => {
  const { books } = open(t);
  const empty = activity(books);
  assert.deepEqual([empty.schema, empty.source, empty.open, empty.truncated], ["zeo.activity/v1", "opendynamics", [], false]);
  const a = books.addDocument(Buffer.from("%PDF-1.4\na")).id, b = books.addDocument(Buffer.from("%PDF-1.4\nb")).id;
  books.importRevolut(Buffer.from("ID,Date completed (UTC),State,Description,Amount,Fee,Payment currency\nr1,2026-01-05,COMPLETED,Shop,-1.00,0.00,SGD\n"));
  books.review(b, review);
  const full = activity(books);
  assert.deepEqual(full.open.map((i) => [i.item_ref, i.kind, i.severity]), [[b, "approval", "action_required"], [a, "draft", "info"], ["bank", "draft", "info"]]);
  assert.equal(full.open[0]!.title, "Invoice waiting to be posted: Acme Cloud INV-1");
  assert.doesNotMatch(JSON.stringify(full.open), /120\.50/);
  assert.ok(full.watermark > empty.watermark);
  assert.equal(full.epoch, empty.epoch);
  books.post(b, books.documents().find((d) => d.id === b)!.review!.version === 1 ? 1n : 0n);
  const after = activity(books);
  assert.ok(after.watermark > full.watermark);
  assert.equal(after.open.some((i) => i.item_ref === b), false);
});

test("a list too long to send drops the oldest invoices, never the bank line", () => {
  const docs = Array.from({ length: 1000 }, (_, i) => ({ id: `00000000-0000-0000-0000-${String(i).padStart(12, "0")}`, status: "reviewed", receivedAt: "2026-01-01T00:00:00.000Z", review: { vendor: "Acme Cloud", number: `INV-${i}` } }));
  const books = { documents: () => docs, bankTransactions: () => [{ category: null, usedAs: null, state: "COMPLETED" }], position: () => ({ epoch: "e", watermark: 1 }) } as unknown as Books;
  const snapshot = activity(books);
  assert.equal(snapshot.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) <= 64 * 1024);
  assert.equal(snapshot.open.at(-1)!.item_ref, "bank");
  assert.equal(snapshot.open[0]!.item_ref, docs[0]!.id);
});

test("a long supplier name is cut by bytes, not through a character", (t) => {
  const { books } = open(t);
  const id = books.addDocument(Buffer.from("%PDF-1.4\na")).id;
  books.review(id, { ...review, vendor: "é".repeat(150) });
  const [item] = activity(books).open;
  assert.ok(Buffer.byteLength(item!.title) <= 200);
  assert.doesNotMatch(item!.title, /\uFFFD/);
});

test("one address: a browser gets the start page, anything else the snapshot, and only signed in", async (t) => {
  const { dir, books } = open(t);
  const get = async (passkeys: Passkeys | undefined, path: string, accept?: string) => {
    const app = createApp(books, () => 1, undefined, undefined, passkeys);
    await new Promise<void>((ok) => app.listen(0, "127.0.0.1", ok));
    const { port } = app.address() as AddressInfo;
    const res = await new Promise<{ status: number; type: string }>((ok, fail) =>
      request({ host: "127.0.0.1", port, path, headers: { host: `localhost:${port}`, ...(accept && { accept }) } }, (r) => { r.resume(); ok({ status: r.statusCode!, type: String(r.headers["content-type"]).split(";")[0]! }); }).on("error", fail).end());
    app.close();
    return res;
  };
  assert.deepEqual(await get(undefined, "/activity", "text/html,*/*"), { status: 200, type: "text/html" });
  assert.deepEqual(await get(undefined, "/activity", "application/json"), { status: 200, type: "application/json" });
  const passkeys = new Passkeys(dir);
  assert.equal((await get(passkeys, "/activity", "application/json")).status, 401);
  assert.equal((await get(passkeys, "/activity")).status, 401);
  assert.equal((await get(passkeys, "/activity", "text/html")).type, "text/html");
});
