// Runs the real app.js against the real server. The DOM below is a stand-in for the few features the
// script uses, so this checks its behaviour, not layout or browser compatibility.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { Books } from "../../api/src/books.ts";
import { createApp } from "../../api/src/server.ts";
import { Passkeys } from "../../api/src/passkey.ts";
import { authenticator, b64 } from "../../api/test/authenticator.ts";
import { keepSession } from "../public/shell/dom.js";

class El {
  tagName: string; children: El[] = []; own = ""; value = ""; initial = ""; disabled = false; hidden = false;
  files: unknown[] = []; elements: any = []; attributes: Record<string, string> = {}; [key: string]: any;
  constructor(tag: string) { this.tagName = tag.toUpperCase(); }
  get textContent(): string { return this.own + this.children.map((c) => c.textContent).join(""); }
  set textContent(t: string) { this.own = String(t); this.children = []; }
  append(...c: El[]) { this.children.push(...c); if (this.tagName === "SELECT" && !this.value) this.value = c[0]?.value ?? ""; }
  replaceChildren(...c: El[]) { this.children = []; this.own = ""; this.append(...c); }
  setAttribute(k: string, v: string) { this.attributes[k] = v; }
  getAttribute(k: string) { return this.attributes[k] ?? null; }
  focus() { El.focused = this; }
  static focused: El | null = null;
  contains(other: El) { return Boolean(this.find((e) => e === other)); }
  querySelector(tag: string) { return this.find((e) => e.tagName === tag.toUpperCase()) ?? null; }
  showModal() { this.open = true; }
  close() { this.open = false; }
  reset() { for (const f of this.elements) f.value = f.tagName === "SELECT" ? f.initial || f.children[0]?.value || "" : f.initial; }
  find(match: (e: El) => boolean): El | undefined { return match(this) ? this : this.children.map((c) => c.find(match)).find(Boolean); }
}

/** Builds one element per id in index.html, with the named controls of its forms. */
function page(): Map<string, El> {
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const ids = new Map<string, El>();
  for (const [, tag, rest] of html.matchAll(/<(\w+)([^>]*\bid="[^"]+"[^>]*)>/g)) {
    const el = new El(tag!);
    el.hidden = /\shidden\b/.test(rest!);
    ids.set(/\bid="([^"]+)"/.exec(rest!)![1]!, el);
  }
  for (const [, id, inner] of html.matchAll(/<form id="([^"]+)">([\s\S]*?)<\/form>/g)) {
    const controls: any = [];
    for (const [, tag, attrs, body] of inner!.matchAll(/<(input|select|button)\b([^>]*)>(?:(?<=<select\b[^>]*>)([\s\S]*?)<\/select>)?/g)) {
      const known = /\bid="([^"]+)"/.exec(attrs!)?.[1];
      const el = known ? ids.get(known)! : new El(tag!);
      const name = /\bname="([^"]+)"/.exec(attrs!)?.[1];
      if (name) { el.name = name; controls[name] = el; }
      el.initial = el.value = /<option>([^<]*)/.exec(body ?? "")?.[1] ?? "";
      controls.push(el);
    }
    ids.get(id!)!.elements = controls;
  }
  return ids;
}

let instance = 0;
/** Session history with real positions, so a refused Back can be checked entry by entry. */
function browser(url: string, popped: (state: unknown) => void) {
  const entries: { url: string; state: unknown }[] = [{ url, state: null }];
  let at = 0;
  const location = { protocol: "http:", hostname: "127.0.0.1", get pathname() { return entries[at]!.url.split("?")[0]!; }, get search() { const q = entries[at]!.url.split("?")[1]; return q ? `?${q}` : ""; } };
  const history = {
    get state() { return entries[at]!.state; },
    replaceState(state: unknown, _: string, to: string) { entries[at] = { url: to, state }; },
    pushState(state: unknown, _: string, to: string) { entries.splice(++at, entries.length, { url: to, state }); },
    go(delta: number) { if (entries[at + delta]) { at += delta; popped(entries[at]!.state); } },
  };
  return { location, history, url: () => entries[at]!.url, length: () => entries.length };
}

async function withUi(fn: (ui: Ui) => Promise<void>, failing: { path?: string } = {}, start: { url?: string; signedIn?: boolean } = {}) {
  // Anything that can fail comes before the listener or inside the try: an open server hangs the run.
  const ids = page(), $ = (id: string) => ids.get(id) ?? assert.fail(`no element #${id}`);
  const dir = mkdtempSync(join(tmpdir(), "odui-"));
  const books = new Books(dir);
  const passkeys = start.signedIn ? new Passkeys(dir) : undefined;
  const server = createApp(books, () => 1, undefined, undefined, passkeys);
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const realFetch = globalThis.fetch;
  const before: (readonly [string, PropertyDescriptor | undefined])[] = [];
  try {
    const device = start.signedIn ? await enrol(base, passkeys!) : undefined;
    const confirms = { answer: true, asked: 0 };
    const pending = new Set<Promise<Response>>();
    const listeners: Record<string, ((e: any) => void)[]> = {};
    const nav = browser(start.url ?? "/", (state) => { for (const fn of listeners["popstate"] ?? []) fn({ state }); });
    const stubs = {
      fetch: (path: string, options?: RequestInit) => {
        const res = path === failing.path ? Promise.reject(new Error("Failed to fetch")) : realFetch(base + path, options);
        pending.add(res);
        return res;
      },
      document: { getElementById: $, createElement: (tag: string) => new El(tag), body: new El("body"), documentElement: new El("html"), title: "" },
      history: nav.history,
      addEventListener: (type: string, fn: (e: any) => void) => { (listeners[type] ??= []).push(fn); },
      localStorage: { getItem: () => null, setItem: () => {} },
      Option: class { constructor(text: string, value: string) { return Object.assign(new El("option"), { own: text, value }); } },
      FormData: class { constructor(form: El) { return form.elements.filter((f: El) => f.name && !f.disabled).map((f: El) => [f.name, f.value]); } },
      location: nav.location,
      confirm: () => { confirms.asked++; return confirms.answer; },
      ...(device && { navigator: device.navigator }),
    };
    before.push(...Object.keys(stubs).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const));
    for (const [k, value] of Object.entries(stubs)) Object.defineProperty(globalThis, k, { value, configurable: true, writable: true }); // navigator has no setter
    await import(`../public/app.js?${++instance}`);
    const fields = $("form").elements;
    const ui: Ui = {
      $, books, confirms, nav, passkeys: passkeys!, device: device!,
      click(href) { let stopped = false; for (const fn of listeners["click"] ?? []) fn({ button: 0, preventDefault: () => { stopped = true; }, target: { closest: () => ({ getAttribute: () => href }) } }); return stopped; },
      key(key, more = {}) { for (const fn of listeners["keydown"] ?? []) fn({ key, preventDefault() {}, target: new El("body"), ...more }); },
      unload() { let held = false; for (const fn of listeners["beforeunload"] ?? []) fn({ preventDefault: () => { held = true; } }); return held; },
      async upload(tag) { $("file").files = [Buffer.from(`%PDF-1.4\n% synthetic ${tag}\n`)]; await $("file").onchange(); },
      type(values) { for (const [k, v] of Object.entries(values)) fields[k].value = v; $("form").oninput(); },
      save: () => $("form").onsubmit(),
    };
    await fn(ui);
    // Panels reload in the background; let them finish while the stand-in page still exists.
    for (let seen = -1; seen !== pending.size; ) {
      seen = pending.size;
      await Promise.allSettled(pending);
      await new Promise((ok) => setTimeout(ok, 10));
    }
  } finally {
    keepSession("");
    for (const [k, d] of before) d ? Object.defineProperty(globalThis, k, d) : delete (globalThis as any)[k];
    server.closeAllConnections(); server.close(); books.close(); rmSync(dir, { recursive: true });
  }
}
interface Ui { nav: ReturnType<typeof browser>; click(href: string): boolean; key(k: string, more?: object): void; unload(): boolean; $: (id: string) => El; books: Books; confirms: { answer: boolean; asked: number }; upload(tag: string): Promise<void>; type(v: Record<string, string>): void; save(): Promise<void>; passkeys: Passkeys; device: Device }

/** The browser's side of WebAuthn, answered by software authenticators. `dismiss` is the person closing the prompt. */
type Device = Awaited<ReturnType<typeof enrol>>;
async function enrol(base: string, passkeys: Passkeys) {
  const origin = base.replace("127.0.0.1", "localhost");
  const post = async (path: string, body: unknown) => {
    const res = await fetch(base + path, { method: "POST", headers: { "x-opendynamics": "1", "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.ok(res.ok, `${path}: ${res.status}`);
    return res.json() as Promise<any>;
  };
  const owner = authenticator(), code = passkeys.setupCode;
  const { challenge } = await post("/api/auth/enroll-options", { code });
  keepSession((await post("/api/auth/enroll", { code, name: "Laptop", ...owner.create(challenge, origin) })).token);
  const bytes = (v: string) => Buffer.from(v, "base64url");
  const device = {
    dismiss: false,
    navigator: { credentials: {
      async get({ publicKey }: any) {
        if (device.dismiss) throw Object.assign(new Error("dismissed"), { name: "NotAllowedError" });
        const a = owner.get(b64(publicKey.challenge), origin);
        return { rawId: bytes(a.id), response: { clientDataJSON: bytes(a.clientDataJSON), authenticatorData: bytes(a.authenticatorData), signature: bytes(a.signature) } };
      },
      async create({ publicKey }: any) {
        const made = authenticator().create(b64(publicKey.challenge), origin);
        return { rawId: bytes(made.id), response: { clientDataJSON: bytes(made.clientDataJSON), getAuthenticatorData: () => bytes(made.authenticatorData), getPublicKey: () => bytes(made.publicKey) } };
      },
    } },
  };
  return device;
}
const signedIn = { url: "/settings/security", signedIn: true };
const until = async (ready: () => boolean) => { for (let i = 0; i < 200 && !ready(); i++) await new Promise((ok) => setTimeout(ok, 5)); assert.ok(ready(), "the page did not get there"); };
const rows = ($: (id: string) => El) => $("passkeys").children.map((li) => li.children[0]!.textContent);

/** "Paid in advance" on a bank row: name the supplier, record. */
async function payInAdvance($: (id: string) => El, rowIndex: number, vendor: string) {
  const tr = () => $("bank").children[rowIndex]!;
  const button = (text: string) => tr().find((e) => e.tagName === "BUTTON" && e.textContent === text)!;
  button("Paid in advance").onclick();
  const input = tr().find((e) => e.tagName === "INPUT")!;
  input.value = vendor; input.oninput();
  await button("Record advance").onclick();
}

const pillOf = ($: (id: string) => El, row: number) => $("bank").children[row]!.find((e) => e.tagName === "BUTTON" && e.getAttribute("aria-haspopup") === "dialog")!;
const option = ($: (id: string) => El, text: string) => $("picker-options").find((e) => e.tagName === "BUTTON" && e.textContent === text)!;
async function choose($: (id: string) => El, row: number, category: string) {
  pillOf($, row).onclick();
  await option($, category).onclick();
}

const invoice = { vendor: "Acme Cloud", number: "INV-1", date: "2026-01-31", amount: "120.50", expenseAccount: "software" };

test("posting saves what is on screen first, and needs confirmation", () => withUi(async ({ $, books, confirms, upload, type }) => {
  await upload("a");
  type(invoice);
  confirms.answer = false;
  await $("post").onclick();
  assert.equal(books.documents()[0]!.status, "reviewed"); // saved, not posted
  type({ amount: "99.00" });
  confirms.answer = true;
  await $("post").onclick();
  assert.equal(books.documents()[0]!.status, "posted");
  assert.match($("tb").textContent, /99\.00/);
  assert.equal($("form").elements.vendor.disabled, true);
  assert.equal($("reverse").disabled, false);
}));

test("a reload keeps what was typed; switching documents drops it", () => withUi(async ({ $, upload, type }) => {
  await upload("a");
  type({ vendor: "Half typed" });
  $("csv").files = [Buffer.from("ID,Date completed (UTC),State,Description,Amount,Fee,Payment currency\nt1,2026-02-01,COMPLETED,Synthetic,-1.00,0.00,SGD\n")];
  await $("csv").onchange(); // a successful import reloads everything
  assert.match($("bank").textContent, /Synthetic/);
  assert.equal($("form").elements.vendor.value, "Half typed");
  await upload("b");
  assert.equal($("form").elements.vendor.value, "");
}));

test("a failed report does not leave earlier totals or downloads on screen", () => withUi(async ({ $, upload, type, save }) => {
  await upload("a");
  type(invoice);
  await save();
  await $("post").onclick();
  const { from, to } = $("range").elements; // not the current-year defaults: the invoice date is fixed
  from.value = "2026-01-01"; to.value = "2026-12-31";
  await $("range").onsubmit();
  assert.match($("report").textContent, /120\.50/);
  assert.equal($("pack").hidden, false);
  from.value = "2026-12-31"; to.value = "2026-01-01"; // two valid dates, reversed
  await $("range").onsubmit();
  assert.equal($("report").textContent, "");
  assert.equal($("export").hidden, true);
  assert.equal($("pack").hidden, true);
  assert.notEqual($("msg").textContent, "");
}));

const outage = { path: "/api/trial-balance" as string | undefined };
test("the username can still be edited when the passkeys cannot be listed", () => withUi(async ({ $ }) => {
  for (let i = 0; i < 100 && $("passkey-retry").hidden !== false; i++) await new Promise((ok) => setTimeout(ok, 10));
  assert.match($("passkey-note").textContent, /could not be loaded/);
  assert.equal($("username-row").hidden, false);
  assert.ok($("who-name").textContent);
  assert.equal($("username-value").textContent, $("who-name").textContent);
  $("username-edit").onclick();
  assert.equal($("username-form").elements.username.value, $("who-name").textContent);
}, { path: "/api/auth/passkeys" }, { url: "/settings/security" }));

test("a failed load says so and shows no empty books until a retry succeeds", () => withUi(async ({ $ }) => {
  assert.equal($("load-error").hidden, false);
  assert.equal($("books").hidden, true);
  assert.equal($("file").disabled, true);
  delete outage.path;
  await $("retry").onclick();
  assert.equal($("load-error").hidden, true);
  assert.equal($("books").hidden, false);
  assert.equal($("file").disabled, false);
  assert.equal($("msg").textContent, "");
  assert.deepEqual($("form").elements.expenseAccount.children.length > 0, true);
}, outage));

test("unreviewed documents are told apart, link to their original, and old messages clear", () => withUi(async ({ $, upload, type }) => {
  await upload("a");
  await upload("b");
  const rows = $("inbox").children.map((li) => li.textContent);
  assert.equal(new Set(rows).size, 2);
  assert.match($("original").href, /:1\/documents\/[0-9a-f-]{36}$/);
  assert.notEqual($("msg").textContent, "");
  type({ vendor: "Typing" });
  assert.equal($("msg").textContent, "");
}));

test("editing the period withdraws the totals and downloads of the previous one", () => withUi(async ({ $, upload, type, save }) => {
  await upload("a");
  type(invoice);
  await save();
  await $("post").onclick();
  const { from, to } = $("range").elements;
  from.value = "2026-01-01"; to.value = "2026-01-31";
  await $("range").onsubmit();
  assert.equal($("pack").hidden, false);
  to.value = "2026-02-28";
  $("range").oninput();
  assert.equal($("report").textContent, "");
  assert.equal($("export").hidden, true);
  assert.equal($("pack").hidden, true);
  await upload("b"); // a reload must not bring the old period back
  assert.equal($("pack").hidden, true);
}));

test("a report that arrives after the period was edited is not shown", () => withUi(async ({ $ }) => {
  const answer = globalThis.fetch;
  let release = () => {};
  const held = new Promise<void>((ok) => { release = ok; });
  globalThis.fetch = async (...args) => { const res = await answer(...args); await held; return res; };
  const pending = $("range").onsubmit();
  $("range").oninput(); // the page is inert while waiting, so only code can do this today
  release();
  await pending;
  assert.equal($("export").hidden, true);
  assert.equal($("pack").hidden, true);
}));

test("editing the report period or a bank category clears the last message", () => withUi(async ({ $ }) => {
  $("csv").files = [Buffer.from("ID,Date completed (UTC),State,Description,Amount,Fee,Payment currency\nt1,2026-02-01,COMPLETED,Synthetic,-1.00,0.00,SGD\n")];
  await $("csv").onchange();
  assert.notEqual($("msg").textContent, "");
  $("range").oninput();
  assert.equal($("msg").textContent, "");
  $("msg").textContent = "Imported.";
  pillOf($, 0).onclick();
  assert.equal($("msg").textContent, "");
}));

test("every in-app exit asks before dropping an unsaved edit, and Stay leaves history as it was", () => withUi(async ({ $, nav, confirms, upload, type, click, key, unload }) => {
  await upload("a");
  const a = nav.url();
  await upload("b");
  const b = nav.url(), length = nav.length();
  assert.equal(unload(), false);
  type({ vendor: "Half typed" });
  assert.equal(unload(), true);
  confirms.answer = false;
  assert.equal(click("/bank"), true);
  key("Escape");
  nav.history.go(-1); // Back
  assert.equal(confirms.asked, 3);
  assert.equal(nav.url(), b);
  assert.equal(nav.length(), length);
  assert.equal($("form").elements.vendor.value, "Half typed");
  confirms.answer = true;
  nav.history.go(-1);
  assert.equal(nav.url(), a);
  assert.equal($("form").elements.vendor.value, "");
  assert.equal(unload(), false);
  nav.history.go(1);
  assert.equal(nav.url(), b);
  assert.equal($("form").elements.vendor.value, "");
  assert.equal(confirms.asked, 4);
}));

test("typing and then undoing it is not an unsaved edit", () => withUi(async ({ confirms, upload, type, click }) => {
  await upload("a");
  type({ vendor: "x" });
  type({ vendor: "" });
  click("/bank");
  assert.equal(confirms.asked, 0);
}));

test("the address restores the page: a document, a report period, and a missing document", () => withUi(async ({ $, nav, upload, click }) => {
  await upload("a");
  const doc = nav.url();
  assert.match(doc, /^\/inbox\/[0-9a-f-]{36}$/);
  click("/bank");
  assert.equal($("page-bank").hidden, false);
  assert.equal($("page-inbox").hidden, true);
  nav.history.go(-1);
  assert.equal($("detail").hidden, false);
  click("/inbox/00000000-0000-0000-0000-000000000000");
  assert.equal($("missing").hidden, false);
  assert.equal($("detail").hidden, true);
  click("/nowhere");
  assert.equal($("page-notfound").hidden, false);
  click("/reports/expenses");
  const { from, to } = $("range").elements;
  from.value = "2026-01-01"; to.value = "2026-01-31";
  await $("range").onsubmit();
  assert.equal(nav.url(), "/reports/expenses?from=2026-01-01&to=2026-01-31");
  assert.equal($("pack").hidden, false);
}));

test("Cmd+K searches documents and jumps to the chosen one", () => withUi(async ({ $, nav, upload, type, save, click, key }) => {
  await upload("a");
  type(invoice);
  await save();
  const doc = nav.url();
  assert.match($("crumbs").textContent, /Acme Cloud INV-1/);
  click("/bank");
  key("k", { metaKey: true });
  assert.equal($("palette").open, true);
  $("palette-q").value = "go to";
  $("palette-q").oninput();
  $("palette-q").onkeydown({ key: "ArrowDown", preventDefault() {} });
  const options = $("palette-list").children.map((li) => li.children[0]!);
  assert.equal($("palette-q").getAttribute("aria-activedescendant"), options[1]!.id);
  assert.deepEqual(options.slice(0, 3).map((o) => o.getAttribute("aria-selected")), ["false", "true", "false"]);
  $("palette-q").value = "acme inv";
  $("palette-q").oninput();
  $("palette-q").onkeydown({ key: "Enter", preventDefault() {} });
  assert.equal($("palette").open, false);
  assert.equal(nav.url(), doc);
}));

test("an uploaded document can be recorded as a credit note and reversed from the screen", () => withUi(async ({ $, books, confirms, upload, type, save, click, nav }) => {
  await upload("a");
  type(invoice);
  await save();
  await $("post").onclick();
  const posted = nav.url();
  await upload("note");
  assert.equal($("as-credit").hidden, false);
  const fields = $("credit-form").elements;
  const target = $("credit-targets").children[0]!;
  assert.match(target.textContent, /120\.50 left · Acme Cloud INV-1/);
  target.onclick(); fields.number.value = "CN-1"; fields.date.value = "2026-02-01"; fields.amount.value = "20.50";
  confirms.answer = false;
  click("/bank"); // a half-entered credit note is an unsaved edit
  assert.equal(confirms.asked, 2);
  await $("credit-form").onsubmit();
  assert.equal(books.trialBalance().find((r) => r.code === "2000")!.net, "-120.50");
  confirms.answer = true;
  await $("credit-form").onsubmit();
  assert.equal(books.trialBalance().find((r) => r.code === "2000")!.net, "-100.00");
  assert.equal($("form").hidden, true);
  assert.equal($("credit-view").hidden, false);
  assert.match($("doc-title").textContent, /Credit note cn-1 · SGD 20\.50/);
  assert.match($("credit-text").textContent, /Acme Cloud INV-1/);
  const note = nav.url();
  click(posted);
  assert.match($("credited").textContent, /Credited SGD 20\.50/);
  assert.equal($("credit-view").hidden, true);
  assert.equal($("reversal").hidden, true);
  click(note);
  await $("credit-reverse").onclick();
  assert.equal(books.trialBalance().find((r) => r.code === "2000")!.net, "-120.50");
  assert.equal($("form").hidden, false);
  assert.equal($("credit-view").hidden, true);
}));

test("only a credit given after payment is shown as held by the supplier", () => withUi(async ({ $, books, upload, type, save, click, nav }) => {
  await upload("a");
  type(invoice);
  await save();
  await $("post").onclick();
  const posted = nav.url(), id = posted.split("/").at(-1)!;
  await upload("note");
  const fields = $("credit-form").elements;
  fields.invoice.value = id;
  assert.equal(books.documents().find((d) => d.id === id)!.supplierHolds, null);
  fields.number.value = "CN-1"; fields.date.value = "2026-02-01"; fields.amount.value = "20.50";
  await $("credit-form").onsubmit();
  books.importRevolut(Buffer.from("ID,Date completed (UTC),State,Description,Amount,Fee,Payment currency\np,2026-02-02,COMPLETED,Acme,-100.00,0.00,SGD\n"));
  books.match(id, "p", BigInt(books.paymentCandidates(id)[0]!.revision));
  $("csv").files = [Buffer.from("ID,Date completed (UTC),State,Description,Amount,Fee,Payment currency\nq,2026-02-03,COMPLETED,Other,-1.00,0.00,SGD\n")];
  await $("csv").onchange(); // reloads the books
  click(posted);
  assert.match($("credited").textContent, /Credited SGD 20\.50\./);
  assert.doesNotMatch($("credited").textContent, /holds/);
  const late = books.addDocument(Buffer.from("%PDF-1.4\n% late\n")).id;
  books.creditNote(late, { invoice: id, number: "CN-2", date: "2026-02-03", amount: "5.00" });
  $("csv").files = [Buffer.from("ID,Date completed (UTC),State,Description,Amount,Fee,Payment currency\nr,2026-02-04,COMPLETED,Other,-1.00,0.00,SGD\n")];
  await $("csv").onchange();
  assert.match($("credited").textContent, /Credited SGD 25\.50\. SGD 5\.00 came after payment/);
}));

test("choosing only the invoice already counts as an unsaved credit note", () => withUi(async ({ $, confirms, upload, type, save, click, nav, unload }) => {
  await upload("a");
  type(invoice);
  await save();
  await $("post").onclick();
  const id = nav.url().split("/").at(-1)!;
  await upload("note");
  assert.equal(unload(), false);
  $("credit-form").elements.invoice.value = id;
  assert.equal(unload(), true);
  confirms.answer = false;
  const at = nav.url();
  click("/bank");
  assert.equal(nav.url(), at);
}));

test("an advance is recorded from the bank, applied on the invoice and undone again", () => withUi(async ({ $, books, confirms, upload, type, save, click, nav, unload }) => {
  await upload("a");
  type(invoice);
  await save();
  await $("post").onclick();
  const posted = nav.url();
  click("/bank");
  $("csv").files = [Buffer.from("ID,Date completed (UTC),State,Description,Amount,Fee,Payment currency\ndep,2026-01-05,COMPLETED,Deposit,-60.00,0.00,SGD\n")];
  await $("csv").onchange();
  const offered = () => $("bank").children.map((tr) => Boolean(tr.find((e) => e.tagName === "BUTTON" && e.textContent === "Paid in advance")));
  await payInAdvance($, 0, "  acme CLOUD ");
  assert.match($("advances").textContent, /acme cloud.*SGD 60\.00/);
  assert.deepEqual(offered(), [false]); // the row is used
  click(posted);
  const panel = $("advance-panel");
  const amount = panel.find((e) => e.tagName === "INPUT" && !e.type)!;
  assert.equal(amount.value, "60.00");
  assert.equal(unload(), false);
  amount.value = "50.00"; amount.oninput();
  assert.equal(unload(), true);
  confirms.answer = true;
  await panel.find((e) => e.tagName === "BUTTON" && /^Apply [A-Z]{3} .* advance$/.test(e.textContent))!.onclick();
  assert.equal(books.trialBalance().find((r) => r.code === "2000")!.net, "-70.50");
  assert.equal($("reversal").hidden, true);
  assert.match(panel.textContent, /SGD 50\.00 of the advance paid 2026-01-05 applied on 2026-01-31/);
  await panel.find((e) => e.tagName === "BUTTON" && e.textContent === "Reverse application")!.onclick();
  assert.equal(books.trialBalance().find((r) => r.code === "2000")!.net, "-120.50");
  click("/bank");
  await $("advances").find((e) => e.tagName === "BUTTON" && e.textContent === "Reverse")!.onclick();
  assert.deepEqual(books.advances(), []);
  assert.deepEqual(offered(), [true]); // a same-day correction releases the row
}));

test("advances: the ledger's supplier matching, distinct choices, and nothing typed is replaced", () => withUi(async ({ $, books, upload, type, save, click, nav, unload }) => {
  const csv = async (...ids: string[]) => {
    $("csv").files = [Buffer.from("ID,Date completed (UTC),State,Description,Amount,Fee,Payment currency\n"
      + ids.map((id) => `${id},2026-01-05,COMPLETED,Deposit,-60.00,0.00,SGD\n`).join(""))];
    await $("csv").onchange();
  };
  await upload("a");
  type({ ...invoice, vendor: "Straße GmbH" });
  await save();
  await $("post").onclick();
  const posted = nav.url();
  click("/bank");
  await csv("first", "second");
  for (const n of [0, 1]) await payInAdvance($, n, "Straße GmbH");
  click(posted);
  const panel = $("advance-panel");
  const select = () => panel.find((e) => e.tagName === "SELECT")!, amount = () => panel.find((e) => e.tagName === "INPUT" && !e.type)!;
  assert.equal(select().children.length, 2);
  const [one, two] = select().children;
  assert.notEqual(one!.textContent, two!.textContent);
  amount().value = "12.34"; amount().oninput();
  select().value = two!.value; select().onchange();
  assert.equal(amount().value, "12.34");
  await csv("third"); // an unrelated reload
  assert.equal(amount().value, "12.34");
  assert.equal(select().value, two!.value);

  await panel.find((e) => e.tagName === "BUTTON" && /^Apply [A-Z]{3} .* advance$/.test(e.textContent))!.onclick();
  assert.equal(unload(), false);
  const undoDate = () => panel.find((e) => e.attributes["aria-label"] === "Reversal date for the applied advance")!;
  undoDate().value = "2026-02-20";
  assert.equal(unload(), true);
  await csv("fourth");
  assert.equal(undoDate().value, "2026-02-20");

  // The advance that was not applied can still be reversed; its typed date outlives a reload.
  const bankDate = () => $("advances").find((e) => e.type === "date" && !e.disabled && e.attributes["aria-label"]!.includes("advance to"))!;
  bankDate().value = "2026-02-21";
  await csv("fifth");
  assert.equal(bankDate().value, "2026-02-21");
  assert.equal(books.advances().length, 2);
}));

test("a typed amount that matches one advance's suggestion survives the next choice", () => withUi(async ({ $, upload, type, save, click, nav }) => {
  await upload("a");
  type(invoice);
  await save();
  await $("post").onclick();
  const posted = nav.url();
  click("/bank");
  $("csv").files = [Buffer.from("ID,Date completed (UTC),State,Description,Amount,Fee,Payment currency\n"
    + [60, 40, 30].map((n) => `a${n},2026-01-05,COMPLETED,Deposit ${n},-${n}.00,0.00,SGD\n`).join(""))];
  await $("csv").onchange();
  for (let i = 0; i < 3; i++) await payInAdvance($, i, invoice.vendor);
  click(posted);
  const panel = $("advance-panel");
  const select = panel.find((e) => e.tagName === "SELECT")!, amount = panel.find((e) => e.tagName === "INPUT" && !e.type)!;
  const pick = (left: string) => { select.value = select.children.find((o) => o.textContent.startsWith(`${left} left`))!.value; select.onchange(); };
  pick("60.00");
  amount.value = "40.00"; amount.oninput();
  pick("40.00");
  pick("30.00");
  assert.equal(amount.value, "40.00");
}));

test("a later advance reversal does not make its bank row eligible again", () => withUi(async ({ $, books, click }) => {
  click("/bank");
  $("csv").files = [Buffer.from("ID,Date completed (UTC),State,Description,Amount,Fee,Payment currency\ndep,2026-01-05,COMPLETED,Deposit,-60.00,0.00,SGD\n")];
  await $("csv").onchange();
  await payInAdvance($, 0, "ACME");
  const date = $("advances").find(e => e.tagName === "INPUT")!;
  date.value = "2026-02-01";
  await $("advances").find(e => e.tagName === "BUTTON" && e.textContent === "Reverse")!.onclick();
  assert.deepEqual(books.advances(), []);
  assert.equal(books.bankTransactions()[0]!.usedAs, null);
  assert.equal(books.bankTransactions()[0]!.canRecordAdvance, false);
  assert.equal($("bank").children[0]!.find((e) => e.textContent === "Paid in advance" && e.tagName === "BUTTON"), undefined);
}));

test("long lists are drawn a page at a time; J, K and a search result reach any row", () => withUi(async ({ $, books, nav, key, click }) => {
  for (let i = 0; i < 105; i++) books.addDocument(Buffer.from(`%PDF-1.4\n% synthetic ${i}\n`));
  click("/bank");
  $("csv").files = [Buffer.from("ID,Date completed (UTC),State,Description,Amount,Fee,Payment currency\n"
    + Array.from({ length: 150 }, (_, i) => `r${i},2026-01-05,COMPLETED,Shop ${i},-1.00,0.00,SGD\n`).join(""))];
  await $("csv").onchange(); // reloads every list
  assert.equal($("inbox").children.length, 100);
  $("inbox-more").onclick();
  assert.equal($("inbox").children.length, 105);
  assert.equal($("inbox-more").hidden, true);
  assert.equal($("bank").children.length, 100);

  click("/inbox");
  const docs = books.documents();
  key("j");
  assert.equal(nav.url(), `/inbox/${docs[0]!.id}`);
  key("j"); key("j"); key("k");
  assert.equal(nav.url(), `/inbox/${docs[1]!.id}`);

  const last = books.bankTransactions().at(-1)!;
  key("k", { metaKey: true }); // Cmd+K: the search palette
  $("palette-q").value = last.description;
  $("palette-q").oninput();
  $("palette-q").onkeydown({ key: "Enter", preventDefault() {} });
  assert.equal(nav.url(), `/bank?row=${encodeURIComponent(`SGD ${last.id}`)}`);
  assert.equal($("bank").children.length, 150);
  assert.equal($("bank").children.at(-1)!.attributes["aria-current"], "true");
}));

test("little is typed twice: supplier defaults, category memory, one confirm for all suggestions", () => withUi(async ({ $, books, upload, type, click, unload }) => {
  await upload("a");
  type({ ...invoice, currency: "EUR", expenseAccount: "travel" });
  await $("post").onclick();
  await upload("b");
  const form = $("form").elements;
  form.vendor.value = "  acme cloud "; form.vendor.onchange();
  assert.equal(form.currency.value, "EUR");
  assert.equal(form.expenseAccount.value, "travel");
  // What was chosen by hand is not overwritten by the supplier's habit.
  form.currency.value = "GBP"; form.currency.onchange();
  form.vendor.onchange();
  assert.equal(form.currency.value, "GBP");

  click("/bank");
  const csv = async (...ids: string[]) => {
    $("csv").files = [Buffer.from("ID,Date completed (UTC),State,Description,Amount,Fee,Payment currency\n" + ids.map((id) => `${id},2026-02-0${id.slice(1)},COMPLETED,Corner shop,-1.00,0.00,SGD\n`).join(""))];
    await $("csv").onchange();
  };
  await csv("t1");
  await choose($, 0, "Office");
  await csv("t2", "t3"); // the same wording again
  assert.equal(pillOf($, 0).textContent, "Office · suggested");
  assert.equal($("confirm-all").textContent, "Confirm 2 suggestions");
  await csv("t4");
  assert.equal($("confirm-all").textContent, "Confirm 3 suggestions");
  // A suggestion marked wrong is left out of the batch.
  pillOf($, 0).onclick();
  option($, "Not this one: leave out of confirm all").onclick();
  assert.equal($("confirm-all").textContent, "Confirm 2 suggestions");
  await $("confirm-all").onclick();
  assert.equal(pillOf($, 0).textContent, "Choose category"); // the rejected suggestion, not confirmed
  assert.deepEqual(books.bankTransactions().filter((t) => t.category).length, 3);
  await choose($, 0, "Office");
  assert.deepEqual(books.bankTransactions().map((t) => t.category), ["office", "office", "office", "office"]);
  assert.equal($("confirm-all").hidden, true);
}));

test("one refused category in a batch leaves every row unchanged", () => withUi(async ({ $, books, click }) => {
  click("/bank");
  $("csv").files = [Buffer.from("ID,Date completed (UTC),State,Description,Amount,Fee,Payment currency\nx,2026-01-05,COMPLETED,One,-1.00,0.00,SGD\ny,2026-01-05,COMPLETED,Two,-1.00,0.00,SGD\n")];
  await $("csv").onchange();
  assert.throws(() => books.categorizeAll([{ id: "x", currency: "SGD", revision: 1n, account: "travel" }, { id: "y", currency: "SGD", revision: 1n, account: "no-such" }]));
  assert.deepEqual(books.bankTransactions().map((t) => t.category), [null, null]);
}));

test("the advance action prefills a supplier only when the bank line names exactly one", () => withUi(async ({ $, books, click, upload, type, save }) => {
  for (const [tag, vendor] of [["a", "Acme"], ["b", "Acme Cloud"], ["c", "Globex"]] as const) {
    await upload(tag); type({ ...invoice, vendor, number: tag }); await save();
  }
  click("/bank");
  $("csv").files = [Buffer.from("ID,Date completed (UTC),State,Description,Amount,Fee,Payment currency\n"
    + ["Transfer to Acme Cloud", "Transfer to GLOBEX", "Deposit"].map((d, n) => `p${n},2026-01-05,COMPLETED,${d},-10.00,0.00,SGD\n`).join(""))];
  await $("csv").onchange();
  const offered = (description: string) => {
    const tr = $("bank").children.find((r) => r.textContent.includes(description))!;
    tr.find((e) => e.tagName === "BUTTON" && e.textContent === "Paid in advance")!.onclick();
    return tr.find((e) => e.tagName === "INPUT")!.value;
  };
  assert.equal(offered("Transfer to Acme Cloud"), "");
  assert.equal(offered("Transfer to GLOBEX"), "Globex");
  assert.equal(offered("Deposit"), "");
}));

test("a credit note's invoice is found by typing and chosen with one press", () => withUi(async ({ $, upload, type, save, click, nav }) => {
  for (let n = 1; n <= 9; n++) {
    await upload(`i${n}`); type({ ...invoice, vendor: n === 9 ? "Globex" : "Acme Cloud", number: `INV-${n}` }); await save(); await $("post").onclick();
  }
  await upload("note");
  const find = $("credit-find"), shown = () => $("credit-targets").children.map((b) => b.textContent);
  const chosen = () => $("credit-form").elements.invoice.value;
  assert.equal(shown().length, 6);
  assert.match($("credit-more").textContent, /^3 more/);
  find.value = "globex"; find.oninput();
  assert.deepEqual(shown(), ["SGD 120.50 left · Globex INV-9"]);
  find.onkeydown({ key: "Enter", preventDefault() {} });
  const id = chosen();
  assert.notEqual(id, "");
  find.value = "acme"; find.oninput(); // the choice stays in sight while the search moves on
  assert.equal(shown()[0], "SGD 120.50 left · Globex INV-9");
  assert.equal($("credit-targets").children[0]!.attributes["aria-pressed"], "true");
  find.value = "nothing"; find.oninput();
  assert.equal(chosen(), id);
  assert.equal($("credit-more").textContent, "No invoice matches.");
}));

test("a bank row offers the invoice it pays, and one confirm records it", () => withUi(async ({ $, books, confirms, upload, type, save, click }) => {
  for (const [tag, vendor, amount] of [["a", "Acme Cloud", "60.00"], ["b", "Globex", "60.00"], ["c", "Initech", "75.00"]] as const) {
    await upload(tag); type({ ...invoice, vendor, amount, number: tag }); await save(); await $("post").onclick();
  }
  click("/bank");
  $("csv").files = [Buffer.from("ID,Date completed (UTC),State,Description,Amount,Fee,Payment currency\n"
    + "p,2026-02-05,COMPLETED,GLOBEX,-60.00,0.00,SGD\nlate,2026-06-01,COMPLETED,Acme Cloud,-60.00,0.00,SGD\n")];
  await $("csv").onchange();
  const offers = (description: string) => {
    const tr = $("bank").children.find((r) => r.textContent.includes(description))!;
    const found: string[] = [];
    tr.find((e) => { if (e.tagName === "BUTTON" && e.textContent.startsWith("Pays ")) found.push(e.textContent); return false; });
    return { found, press: () => tr.find((e) => e.textContent === found[0] && e.tagName === "BUTTON")!.onclick() };
  };
  assert.deepEqual(offers("GLOBEX").found, ["Pays Globex b", "Pays Acme Cloud a"]); // the named supplier first
  assert.deepEqual(offers("Acme Cloud").found, []); // more than 60 days after the invoices
  const only = $("only-paying"), rows = () => $("bank").children.length;
  assert.equal(only.textContent, "Pays an invoice (1)");
  only.onclick();
  assert.equal(rows(), 1);
  only.onclick();
  assert.equal(rows(), 2);
  only.onclick();
  const asked = confirms.asked;
  await offers("GLOBEX").press();
  assert.equal(confirms.asked, asked + 1);
  assert.equal(books.documents().find((d) => d.review?.vendor === "Globex")!.status, "paid");
  assert.deepEqual(offers("GLOBEX").found, []); // the row is used
  assert.equal(only.hidden, true); // nothing left to filter to, so every row is back
  assert.equal(rows(), 2);
}));

test("applying an advance is one switch that names the amount, with the fields folded away", () => withUi(async ({ $, books, upload, type, save, click, nav }) => {
  click("/bank");
  $("csv").files = [Buffer.from("ID,Date completed (UTC),State,Description,Amount,Fee,Payment currency\ndep,2026-01-05,COMPLETED,Deposit,-60.00,0.00,SGD\n")];
  await $("csv").onchange();
  await payInAdvance($, 0, "Acme Cloud");
  click("/inbox");
  await upload("a"); type(invoice); await save(); await $("post").onclick();
  const panel = $("advance-panel");
  const apply = () => panel.find((e) => e.tagName === "BUTTON" && e.textContent.startsWith("Apply "))!;
  assert.equal(apply().textContent, "Apply SGD 60.00 advance");
  assert.match(panel.textContent, /SGD 60\.00 left of the advance paid 2026-01-05: Deposit\./);
  assert.equal(panel.find((e) => e.tagName === "SELECT" )!.value !== "", true);
  assert.equal(panel.find((e) => e.tagName === "DETAILS")!.open, false);
  const amount = panel.find((e) => e.tagName === "INPUT" && !e.type)!;
  amount.value = "25.00"; amount.oninput();
  assert.equal(apply().textContent, "Apply SGD 25.00 advance");
  await apply().onclick();
  assert.equal(books.trialBalance().find((r) => r.code === "2000")!.net, "-95.50");
}));

test("every invoice a bank row could pay can be reached, not only the first three", () => withUi(async ({ $, books, upload, type, save, click }) => {
  for (let n = 1; n <= 5; n++) {
    await upload(`e${n}`); type({ ...invoice, vendor: `Supplier ${n}`, number: `E-${n}`, amount: "100.00" }); await save(); await $("post").onclick();
  }
  click("/bank");
  $("csv").files = [Buffer.from("ID,Date completed (UTC),State,Description,Amount,Fee,Payment currency\ng,2026-02-05,COMPLETED,Transfer,-100.00,0.00,SGD\n")];
  await $("csv").onchange();
  const tr = () => $("bank").children[0]!;
  const offered = () => { const found: string[] = []; tr().find((e) => { if (e.tagName === "BUTTON" && e.textContent.startsWith("Pays ")) found.push(e.textContent); return false; }); return found; };
  assert.equal(offered().length, 3);
  tr().find((e) => e.textContent === "All 5 invoices it could pay" && e.tagName === "BUTTON")!.onclick();
  assert.equal(offered().length, 5);
  const find = tr().find((e) => e.tagName === "INPUT" && e.type === "search")!;
  find.value = "E-5"; find.oninput();
  assert.deepEqual(offered(), ["Pays Supplier 5 E-5"]);
  await tr().find((e) => e.textContent === "Pays Supplier 5 E-5" && e.tagName === "BUTTON")!.onclick();
  assert.equal(books.documents().find((d) => d.review?.number === "E-5")!.status, "paid");
}));

const gone: { path?: string } = {};
test("one picker sets a row's category, moves on only when it saved, and says why when it did not", () => withUi(async ({ $, books, click }) => {
  click("/bank");
  $("csv").files = [Buffer.from("ID,Date completed (UTC),State,Description,Amount,Fee,Payment currency\n"
    + "a,2026-01-06,COMPLETED,One,-1.00,0.00,SGD\nb,2026-01-05,COMPLETED,Two,-2.00,0.00,SGD\n")];
  await $("csv").onchange();
  assert.equal($("bank").find((e) => e.tagName === "SELECT"), undefined); // no per-row form controls
  assert.equal(pillOf($, 0).textContent, "Choose category");
  pillOf($, 0).onclick();
  assert.equal($("category-picker").open, true);
  let stopped = false;
  $("category-picker").onkeydown({ key: "o", preventDefault: () => { stopped = true; } });
  assert.equal(El.focused, option($, "Office"));
  assert.equal(stopped, true);
  gone.path = "/api/bank/category";
  await option($, "Office").onclick();
  assert.equal($("category-picker").open, true);
  assert.equal(El.focused, option($, "Office"));
  assert.match($("picker-error").textContent, /Failed to fetch/);
  delete gone.path;
  await option($, "Office").onclick();
  assert.equal($("category-picker").open, false);
  assert.equal(pillOf($, 0).textContent, "Office");
  assert.equal(El.focused, pillOf($, 1));
  assert.equal(books.bankTransactions().find((t) => t.description === "One")!.category, "office");
}, gone));

test("letters typed in one picker do not carry into the next", () => withUi(async ({ $, click }) => {
  click("/bank");
  $("csv").files = [Buffer.from("ID,Date completed (UTC),State,Description,Amount,Fee,Payment currency\n"
    + "a,2026-01-06,COMPLETED,One,-1.00,0.00,SGD\nb,2026-01-05,COMPLETED,Two,-2.00,0.00,SGD\n")];
  await $("csv").onchange();
  const type = (text: string) => { for (const key of text) $("category-picker").onkeydown({ key, preventDefault() {} }); };
  pillOf($, 0).onclick();
  type("sof");
  assert.equal(El.focused, option($, "Software & cloud"));
  await option($, "Software & cloud").onclick();
  pillOf($, 1).onclick(); // straight away, well inside the typing pause
  type("off");
  assert.equal(El.focused, option($, "Office"));
}));

test("the original can be zoomed in place and put back", () => withUi(async ({ $, upload }) => {
  await upload("a");
  $("zoom").onclick();
  assert.equal($("preview").className, "zoomed");
  assert.equal($("zoom").attributes["aria-pressed"], "true");
  $("zoom").onclick();
  assert.equal($("preview").className, "");
  assert.equal($("zoom").attributes["aria-pressed"], "false");
}));

test("an applied advance names the invoice holding it and leads to the reversal there", () => withUi(async ({ $, books, upload, type, save, click, nav }) => {
  click("/bank");
  $("csv").files = [Buffer.from("ID,Date completed (UTC),State,Description,Amount,Fee,Payment currency\ndep,2026-01-05,COMPLETED,Deposit,-60.00,0.00,SGD\n")];
  await $("csv").onchange();
  await payInAdvance($, 0, "Acme Cloud");
  click("/inbox");
  await upload("a"); type(invoice); await save(); await $("post").onclick();
  await $("advance-panel").find((e) => e.tagName === "BUTTON" && e.textContent.startsWith("Apply "))!.onclick();
  const posted = nav.url();
  click("/bank");
  const link = $("advances").find((e) => e.tagName === "A")!;
  assert.equal(link.textContent, "SGD 60.00 on Acme Cloud INV-1");
  const href = link.getAttribute("href")!;
  assert.ok(href.startsWith(`${posted}?undo=`), href);
  click(href);
  const fold = $("advance-panel").find((e) => e.tagName === "DETAILS")!;
  assert.equal(fold.open, true);
  assert.equal(El.focused, fold.find((e) => e.textContent === "Reverse application" && e.tagName === "BUTTON"));
  await El.focused!.onclick();
  assert.deepEqual(books.advances()[0]!.applications, []);
}));

test("post never takes over a review saved elsewhere between this save and the reload", () => withUi(async ({ $, books, confirms, upload, type }) => {
  await upload("a");
  type(invoice);
  const real = globalThis.fetch;
  globalThis.fetch = (async (path: string, options?: RequestInit) => {
    const res = await real(path, options);
    if (path.endsWith("/review")) books.review(books.documents()[0]!.id, { ...invoice, currency: "SGD", expenseAccount: "travel" });
    return res;
  }) as typeof fetch;
  const asked = confirms.asked;
  await $("post").onclick();
  globalThis.fetch = real;
  assert.equal(confirms.asked, asked);
  assert.equal(books.documents()[0]!.status, "reviewed");
  assert.match($("msg").textContent, /changed elsewhere/);
}));

test("a row whose payment was undone is not offered for that invoice again", () => withUi(async ({ $, books, upload, type, save, click }) => {
  await upload("a"); type(invoice); await save(); await $("post").onclick();
  books.importRevolut(Buffer.from("ID,Date completed (UTC),State,Description,Amount,Fee,Payment currency\np,2026-02-01,COMPLETED,Acme Cloud,-120.50,0.00,SGD\n"));
  const id = books.documents()[0]!.id;
  books.match(id, "p", BigInt(books.bankTransactions()[0]!.revision));
  books.unmatch(id, "2026-02-02");
  assert.deepEqual(books.payable(), []);
  click("/bank");
  $("csv").files = [Buffer.from("ID,Date completed (UTC),State,Description,Amount,Fee,Payment currency\nq,2026-02-03,COMPLETED,Acme Cloud,-120.50,0.00,SGD\n")];
  await $("csv").onchange();
  assert.equal($("only-paying").textContent, "Pays an invoice (1)"); // the later row only
}));

test("the bulk button counts exactly what it confirms, past the batch limit", () => withUi(async ({ $, books, click }) => {
  const csv = (from: number, to: number) => Buffer.from("ID,Date completed (UTC),State,Description,Amount,Fee,Payment currency\n"
    + Array.from({ length: to - from }, (_, i) => `c${from + i},2026-01-05,COMPLETED,Corner shop,-1.00,0.00,SGD\n`).join(""));
  books.importRevolut(csv(0, 1));
  books.categorize("c0", "SGD", BigInt(books.bankTransactions()[0]!.revision), "office");
  click("/bank");
  $("csv").files = [csv(1, 302)];
  await $("csv").onchange();
  for (let i = 0; i < 3; i++) $("bank-more").onclick();
  assert.equal($("confirm-all").textContent, "Confirm 300 suggestions");
  await $("confirm-all").onclick();
  assert.equal(books.bankTransactions().filter((t) => t.category === "office").length, 301);
}));

test("a slow update check holds its own button and nothing else", () => withUi(async ({ $ }) => {
  const real = globalThis.fetch;
  let answer!: (r: Response) => void;
  globalThis.fetch = ((path: string, options?: RequestInit) => path === "/api/updates/check" ? new Promise<Response>((ok) => (answer = ok)) : real(path, options)) as typeof fetch;
  const checking = $("update-check").onclick();
  assert.equal($("update-check").disabled, true);
  assert.equal($("update-result").textContent, "Checking…");
  assert.ok(!(globalThis as any).document.body.inert);
  answer(new Response(JSON.stringify({ state: "no-key" })));
  await checking;
  assert.equal($("update-check").disabled, false);
  assert.match($("update-result").textContent, /No release key/);
  globalThis.fetch = (async () => { throw new Error("Failed to fetch"); }) as typeof fetch;
  await $("update-check").onclick();
  assert.equal($("update-result").textContent, "Failed to fetch");
  globalThis.fetch = real;
}));

test("an answer that is not the server's JSON is reported by its status, not by the parser", () => withUi(async ({ $, click }) => {
  const real = globalThis.fetch;
  globalThis.fetch = ((path: string, options?: RequestInit) => path === "/activity" ? Promise.resolve(new Response("<h1>Bad Gateway</h1>", { status: 502 })) : real(path, options)) as typeof fetch;
  click("/bank");
  click("/activity");
  for (let i = 0; i < 50; i++) await new Promise((ok) => setTimeout(ok, 5));
  assert.equal($("activity-error").textContent, "What is waiting could not be loaded: The server could not be understood (status 502).");
  globalThis.fetch = real;
}));

test("a link to one item is followed even when the list does not carry it", () => withUi(async ({ $, books, nav, upload, type, click }) => {
  await upload("a");
  type(invoice);
  await $("post").onclick(); // posted: no longer in the list, as an item past the cap is not
  const { id } = books.documents()[0]!;
  const settle = async () => { for (let i = 0; i < 50; i++) await new Promise((ok) => setTimeout(ok, 5)); };
  click(`/activity?ref=${id}`);
  await settle();
  assert.equal(nav.url(), `/inbox/${id}`);
  click("/activity?ref=bank");
  await settle();
  assert.equal(nav.url(), "/bank");
  click("/activity?ref=../api/documents");
  await settle();
  assert.equal(nav.url(), "/activity?ref=../api/documents"); // not an item: nothing is followed
}));

test("invoices waiting to be reviewed are told apart by name, not only to the eye", () => withUi(async ({ $, upload, click }) => {
  await upload("a");
  await upload("b");
  click("/activity");
  for (let i = 0; i < 50; i++) await new Promise((ok) => setTimeout(ok, 5));
  const links: El[] = [];
  const walk = (e: El) => { if (e.tagName === "A") links.push(e); for (const c of e.children) walk(c as El); };
  walk($("activity"));
  assert.equal(links.length, 2);
  assert.notEqual(links[0]!.textContent, links[1]!.textContent);
  for (const a of links) assert.equal(a.attributes["aria-label"], undefined); // the name is what is shown
}));

test("a failed refresh leaves no old list on the start page, and can be tried again", () => withUi(async ({ $, upload, click }) => {
  const settle = async () => { for (let i = 0; i < 50; i++) await new Promise((ok) => setTimeout(ok, 5)); };
  await upload("a");
  click("/activity");
  await settle();
  assert.equal($("activity").children.length, 1);
  const real = globalThis.fetch;
  globalThis.fetch = ((path: string, options?: RequestInit) => path === "/activity" ? Promise.resolve(new Response('{"error":"internal error"}', { status: 500 })) : real(path, options)) as typeof fetch;
  click("/bank");
  click("/activity");
  await settle();
  assert.equal($("activity").children.length, 0);
  assert.equal($("activity-empty").hidden, true); // unknown is not "nothing is waiting"
  assert.equal($("activity-failed").hidden, false);
  assert.match($("activity-error").textContent, /internal error/);
  globalThis.fetch = real;
  await $("activity-retry").onclick();
  assert.equal($("activity").children.length, 1);
  assert.equal($("activity-failed").hidden, true);
}));

test("while the start page is being fetched, no old list is shown as current", () => withUi(async ({ $, upload, click }) => {
  const settle = async () => { for (let i = 0; i < 50; i++) await new Promise((ok) => setTimeout(ok, 5)); };
  await upload("a");
  click("/activity");
  await settle();
  assert.equal($("activity").children.length, 1);
  const real = globalThis.fetch;
  let release = () => {};
  const held = new Promise<void>((ok) => { release = ok; });
  globalThis.fetch = (async (path: string, options?: RequestInit) => { if (path === "/activity") await held; return real(path, options); }) as typeof fetch;
  click("/bank");
  click("/activity");
  await settle();
  assert.equal($("activity").children.length, 0);
  assert.equal($("activity-empty").hidden, true);
  assert.equal($("activity-loading").hidden, false);
  release();
  await settle();
  assert.equal($("activity").children.length, 1);
  assert.equal($("activity-loading").hidden, true);
  globalThis.fetch = real;
}));

test("opening balances are entered in a dialog, refused inside it, and reversed after a confirmation", () => withUi(async ({ $, books, confirms }) => {
  const field = $("opening-form").elements, dialog = $("opening-dialog");
  $("opening-add").onclick();
  assert.equal(dialog.open, true);
  field.date.value = "2025-12-31";
  await $("opening-form").onsubmit();
  assert.match($("opening-form-error").textContent, /at least one non-zero balance/);
  assert.equal(dialog.open, true);
  field.bank.value = " 1000.00 ";
  await $("opening-form").onsubmit();
  assert.equal(dialog.open, false);
  assert.equal($("openings").children[0]!.children[0]!.textContent, "SGD at the end of 2025-12-31 · Bank 1,000.00");
  assert.equal($("openings-empty").hidden, true);
  assert.equal($("tb").children.length, 2);
  const reverse = () => $("openings").children[0]!.children[1]!.onclick();
  confirms.answer = false;
  await reverse();
  assert.equal(books.openingBalances().length, 1);
  confirms.answer = true;
  await reverse();
  assert.deepEqual(books.openingBalances(), []);
  assert.equal($("openings-empty").hidden, false);
}));

test("updates have their own address, and an old tab bookmark arrives there", () => withUi(async ({ $, nav, click }) => {
  click("/settings?tab=updates");
  assert.equal(nav.url(), "/settings/updates");
  assert.equal($("page-updates").hidden, false);
  assert.equal($("page-settings").hidden, true);
  click("/settings/about");
  assert.equal($("page-updates").hidden, true);
  assert.equal($("page-settings").hidden, false);
}));

test("a new username is saved from its dialog; a closed passkey prompt says so inside it", () => withUi(async ({ $, passkeys, device }) => {
  await until(() => rows($).length === 1);
  const field = $("username-form").elements.username, dialog = $("username-form-dialog");
  const before = $("who-name").textContent;
  $("username-edit").onclick();
  assert.equal(dialog.open, true);
  field.value = "  Ada  ";
  device.dismiss = true;
  await $("username-form").onsubmit();
  assert.equal($("username-form-error").textContent, "The passkey prompt was closed. Try again.");
  assert.equal(dialog.open, true);
  assert.equal(passkeys.username, undefined);
  assert.equal($("who-name").textContent, before);
  $("username-form-cancel").onclick();
  assert.equal(dialog.open, false);
  $("username-edit").onclick(); // neither the typed name nor the old complaint comes back
  assert.equal(field.value, before);
  assert.equal($("username-form-error").textContent, "");
  device.dismiss = false;
  field.value = "  Ada  ";
  await $("username-form").onsubmit();
  assert.equal(passkeys.username, "Ada");
  assert.equal(dialog.open, false);
  assert.equal($("who-name").textContent, "Ada");
  assert.equal($("username-value").textContent, "Ada");
  assert.equal($("msg").textContent, "Username changed.");
}, {}, signedIn));

test("a passkey is added and renamed from the dialogs", () => withUi(async ({ $ }) => {
  await until(() => rows($).length === 1);
  $("passkey-add").onclick();
  $("passkey-new").elements.name.value = "Phone";
  await $("passkey-new").onsubmit();
  assert.equal($("passkey-new-error").textContent, "");
  assert.equal($("passkey-new-dialog").open, false);
  assert.equal($("msg").textContent, "Passkey added.");
  assert.deepEqual(rows($).map((r) => r.split(" · ")[0]), ["Laptop (used for this sign-in)", "Phone"]);
  $("passkeys").children[1]!.find((e) => e.textContent === "Rename" && e.tagName === "BUTTON")!.onclick();
  assert.equal($("passkey-rename").elements.name.value, "Phone");
  $("passkey-rename").elements.name.value = "Security key";
  await $("passkey-rename").onsubmit();
  assert.equal($("passkey-rename-error").textContent, "");
  assert.equal($("passkey-rename-dialog").open, false);
  assert.equal($("msg").textContent, "Passkey renamed.");
  assert.deepEqual(rows($).map((r) => r.split(" · ")[0]), ["Laptop (used for this sign-in)", "Security key"]);
}, {}, signedIn));

test("going back closes a security dialog", () => withUi(async ({ $, nav, click }) => {
  await until(() => rows($).length === 1);
  click("/bank");
  click("/settings/security");
  await until(() => rows($).length === 1);
  $("username-edit").onclick();
  nav.history.go(-1);
  assert.equal($("username-form-dialog").open, false);
}, {}, signedIn));
