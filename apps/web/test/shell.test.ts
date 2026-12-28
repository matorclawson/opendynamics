import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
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

test("refusing to go back past entries this app did not stamp rewrites none of them", () => {
  for (const back of [1, 2]) {
    const entries: { url: string; state: any }[] = [{ url: "/reports", state: null }, { url: "/elsewhere", state: null }, { url: "/inbox/a", state: { i: 0 } }, { url: "/bank", state: { i: 1 } }];
    const before = structuredClone(entries);
    let at = 2;
    const location = { get pathname() { return entries[at]!.url; }, search: "" };
    let router: ReturnType<typeof createRouter>;
    const history = {
      get state() { return entries[at]!.state; },
      replaceState(state: any, _: string, url: string) { entries[at] = { url, state }; },
      pushState: () => assert.fail("a push would drop the forward entries"),
      go(delta: number) { at += delta; router.popstate(entries[at]!.state); },
    };
    router = createRouter({ history, location, hasDraft: () => true, isBusy: () => false, confirmDiscard: () => false, discard: () => assert.fail("kept"), render: () => {} });
    history.go(-back);
    assert.equal(at, 2, `after ${back}`);
    assert.deepEqual(entries, before);
  }
});

test("nothing that ships names a particular server", () => {
  const top = new URL("../../../", import.meta.url);
  const shipped = ["README.md", "deploy", "scripts", "apps/api/src", "apps/web/public", "packages"];
  const files = shipped.flatMap((at) => (statSync(new URL(at, top)).isDirectory()
    ? (readdirSync(new URL(`${at}/`, top), { recursive: true }) as string[]).map((f) => `${at}/${f}`)
    : [at])).filter((f) => !f.includes("node_modules") && statSync(new URL(f, top)).isFile());
  assert.ok(files.includes("deploy/site.caddy") && files.length > 30);
  // The vendor's own domains; `zeo.activity` is a schema name, not one of them.
  assert.deepEqual(files.filter((f) => /(zeo\.ac|aistartup\.dev)(?![a-z])/.test(readFileSync(new URL(f, top), "utf8"))), []);
});
