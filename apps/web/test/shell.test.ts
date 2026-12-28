import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import { execFileSync } from "node:child_process";
import type { AddressInfo } from "node:net";
import { Books } from "../../api/src/books.ts";
import { createApp } from "../../api/src/server.ts";
import { matchRoute, ROUTES } from "../public/shell/routes.js";
import { search } from "../public/shell/search.js";
import { createRouter } from "../public/shell/router.js";
import { resetCommand } from "../public/shell/signin.js";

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

test("nothing in the repository names a particular server", () => {
  const top = new URL("../../../", import.meta.url);
  // Every tracked file but the retired Python app.
  const files = execFileSync("git", ["ls-files", "-z"], { cwd: top, encoding: "utf8" }).split("\0").filter((f) => f && !f.startsWith("legacy/"));
  assert.ok(files.includes("deploy/site.caddy") && files.length > 30);
  // The vendor's own domains; `zeo.activity` is a schema name, not one of them.
  assert.deepEqual(files.filter((f) => /(zeo\.ac|aistartup\.dev)(?![a-z])/.test(readFileSync(new URL(f, top), "utf8"))), []);
});

test("the reset page gives the command for where the books are", () => {
  assert.equal(resetCommand("localhost", "abc").command, "npm run opendynamics -- auth reset abc");
  // On a server it is the line the install guide gives, so the two cannot drift.
  const guide = readFileSync(new URL("../../../deploy/README.md", import.meta.url), "utf8").split("\n");
  assert.ok(guide.includes(resetCommand("books.example.com", "CODE").command));
});

test("the units, the updater and the guide agree on where everything is", () => {
  const top = new URL("../../../", import.meta.url);
  const read = (path: string) => readFileSync(new URL(path, top), "utf8");
  const id = "ac.zeo.opendynamics", service = read(`deploy/${id}.service`), updater = read("apps/api/src/upgrade-cli.ts");
  const set = (name: string) => new RegExp(`^Environment=${name}=(.+)$`, "m").exec(service)![1]!;
  assert.deepEqual([set("OPENDYNAMICS_INSTALL"), set("OPENDYNAMICS_DATA")], [`/opt/ac.zeo/apps/${id}`, `/var/lib/ac.zeo/${id}`]);
  // The updater runs with none of these set.
  for (const name of ["OPENDYNAMICS_INSTALL", "OPENDYNAMICS_DATA", "OPENDYNAMICS_LOGS", "OPENDYNAMICS_RELEASE_KEY"]) assert.ok(updater.includes(`"${set(name)}"`), name);
  assert.ok(updater.includes(`[verb, "${id}"]`));
  assert.ok(service.includes(`\nStateDirectory=ac.zeo/${id}\n`));
  assert.ok(read(`deploy/${id}-upgrade.path`).includes(`PathExists=${set("OPENDYNAMICS_DATA")}/upgrade.request`));
  for (const [unit] of read("deploy/README.md").matchAll(/deploy\/ac\.zeo[\w.-]*\.(service|path)/g)) read(unit);
});
