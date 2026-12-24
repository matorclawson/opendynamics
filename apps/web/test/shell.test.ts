import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { Books } from "../../api/src/books.ts";
import { createApp } from "../../api/src/server.ts";
import { matchRoute, ROUTES } from "../public/shell/routes.js";
import { search } from "../public/shell/search.js";
import { createRouter } from "../public/shell/router.js";

test("search ranks word starts first and forgives one slip", () => {
  const items = ["Hetzner Online HZ-1001", "Ryanair FR1234", "Trial balance"].map((text) => ({ text }));
  assert.equal(search("hetz", items)[0]!.text, "Hetzner Online HZ-1001");
  assert.equal(search("ryanar", items)[0]!.text, "Ryanair FR1234");
  assert.equal(search("trl bal", items)[0]!.text, "Trial balance");
  assert.equal(search("zzz", items).length, 0);
});

test("the server answers each page route with the app, unknown pages with 404, and never guesses at files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "odsh-"));
  const books = new Books(dir);
  const server = createApp(books, () => 1);
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const port = (server.address() as AddressInfo).port;
  const get = (path: string, accept = "text/html") => new Promise<{ status: number; type: string }>((ok, fail) => {
    request({ host: "127.0.0.1", port, path, headers: { accept } }, (res) => { res.resume(); ok({ status: res.statusCode!, type: String(res.headers["content-type"]).split(";")[0]! }); }).on("error", fail).end();
  });
  try {
    const id = "00000000-0000-0000-0000-000000000000";
    for (const r of ROUTES) assert.deepEqual(await get(r.path.replace(":documentId", id)), { status: 200, type: "text/html" }, r.path);
    assert.equal(matchRoute("/inbox/not-an-id"), null);
    assert.deepEqual(await get("/invoices"), { status: 404, type: "text/html" });
    for (const path of ["/api/nothing", "/inbox/..%2fapp.js", "/shell/nothing.js", "/fonts/other.woff2"]) assert.deepEqual(await get(path), { status: 404, type: "application/json" }, path);
    assert.deepEqual(await get("/invoices", "*/*"), { status: 404, type: "application/json" });
    assert.deepEqual(await get("/fonts/spacegrotesk-latin.woff2"), { status: 200, type: "font/woff2" });
    assert.deepEqual(await get("/shell/routes.js"), { status: 200, type: "text/javascript" });
  } finally {
    server.closeAllConnections(); server.close(); books.close(); rmSync(dir, { recursive: true });
  }
});

test("a document's journal shows both legs of its posting and of the reversal", () => {
  const dir = mkdtempSync(join(tmpdir(), "odj-"));
  const books = new Books(dir);
  try {
    const { id } = books.addDocument(Buffer.from("%PDF-1.4\n% synthetic journal\n"));
    assert.deepEqual(books.documentJournal(id), []);
    const { version } = books.review(id, { vendor: "Acme", number: "1", date: "2026-01-31", currency: "SGD", amount: "12.50", expenseAccount: "software" });
    books.post(id, BigInt(version));
    books.reverse(id, "2026-02-01");
    const legs = books.documentJournal(id);
    assert.deepEqual(legs.map((l) => [l.date, l.debit, l.credit]), [
      ["2026-01-31", "12.50", ""], ["2026-01-31", "", "12.50"], ["2026-02-01", "", "12.50"], ["2026-02-01", "12.50", ""]]);
  } finally { books.close(); rmSync(dir, { recursive: true }); }
});

test("refusing Back onto an entry this app did not make keeps every entry and the forward branch", () => {
  const entries: { url: string; state: any }[] = [{ url: "/elsewhere", state: null }, { url: "/inbox/a", state: { i: 0 } }, { url: "/bank", state: { i: 1 } }];
  let at = 1;
  const location = { get pathname() { return entries[at]!.url; }, search: "" };
  const history = {
    get state() { return entries[at]!.state; },
    replaceState(state: any, _: string, url: string) { entries[at] = { url, state }; },
    pushState(state: any, _: string, url: string) { entries.splice(++at, entries.length, { url, state }); },
    go(delta: number) { at += delta; },
  };
  const router = createRouter({ history, location, hasDraft: () => true, isBusy: () => false, confirmDiscard: () => false, discard: () => assert.fail("kept"), render: () => {} });
  at = 0;
  router.popstate(null);
  assert.deepEqual(entries.map((e) => e.url), ["/inbox/a", "/inbox/a", "/bank"]);
});
