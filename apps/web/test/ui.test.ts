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

class El {
  tagName: string; children: El[] = []; own = ""; value = ""; initial = ""; disabled = false; hidden = false;
  files: unknown[] = []; elements: any = []; attributes: Record<string, string> = {}; [key: string]: any;
  constructor(tag: string) { this.tagName = tag.toUpperCase(); }
  get textContent(): string { return this.own + this.children.map((c) => c.textContent).join(""); }
  set textContent(t: string) { this.own = String(t); this.children = []; }
  append(...c: El[]) { this.children.push(...c); if (this.tagName === "SELECT" && !this.value) this.value = c[0]?.value ?? ""; }
  replaceChildren(...c: El[]) { this.children = []; this.own = ""; this.append(...c); }
  setAttribute(k: string, v: string) { this.attributes[k] = v; }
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
async function withUi(fn: (ui: Ui) => Promise<void>, failing: { path?: string } = {}) {
  // Anything that can fail comes before the listener or inside the try: an open server hangs the run.
  const ids = page(), $ = (id: string) => ids.get(id) ?? assert.fail(`no element #${id}`);
  const dir = mkdtempSync(join(tmpdir(), "odui-"));
  const books = new Books(dir);
  const server = createApp(books, () => 1);
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const realFetch = globalThis.fetch;
  const before: (readonly [string, PropertyDescriptor | undefined])[] = [];
  try {
    const confirms = { answer: true };
    const stubs = {
      fetch: (path: string, options?: RequestInit) => path === failing.path ? Promise.reject(new Error("Failed to fetch")) : realFetch(base + path, options),
      document: { getElementById: $, createElement: (tag: string) => new El(tag), body: new El("body") },
      Option: class { constructor(text: string, value: string) { return Object.assign(new El("option"), { own: text, value }); } },
      FormData: class { constructor(form: El) { return form.elements.filter((f: El) => f.name && !f.disabled).map((f: El) => [f.name, f.value]); } },
      location: { protocol: "http:", hostname: "127.0.0.1" },
      confirm: () => confirms.answer,
    };
    before.push(...Object.keys(stubs).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const));
    Object.assign(globalThis, stubs);
    await import(`../public/app.js?${++instance}`);
    const fields = $("form").elements;
    const ui: Ui = {
      $, books, confirms,
      async upload(tag) { $("file").files = [Buffer.from(`%PDF-1.4\n% synthetic ${tag}\n`)]; await $("file").onchange(); },
      type(values) { for (const [k, v] of Object.entries(values)) fields[k].value = v; $("form").oninput(); },
      save: () => $("form").onsubmit(),
    };
    await fn(ui);
  } finally {
    for (const [k, d] of before) d ? Object.defineProperty(globalThis, k, d) : delete (globalThis as any)[k];
    server.closeAllConnections(); server.close(); books.close(); rmSync(dir, { recursive: true });
  }
}
interface Ui { $: (id: string) => El; books: Books; confirms: { answer: boolean }; upload(tag: string): Promise<void>; type(v: Record<string, string>): void; save(): Promise<void> }

const invoice = { vendor: "Acme Cloud", number: "INV-1", date: "2026-01-31", amount: "120.50", expenseAccount: "software" };

test("post stays locked until the edit on screen is saved, and posting needs confirmation", () => withUi(async ({ $, books, confirms, upload, type, save }) => {
  await upload("a");
  assert.equal($("post").disabled, true);
  type(invoice);
  await save();
  assert.equal($("post").disabled, false);
  type({ amount: "99.00" });
  assert.equal($("post").disabled, true);
  await save();
  confirms.answer = false;
  await $("post").onclick();
  assert.equal(books.documents()[0]!.status, "reviewed");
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
  $("bank").find((e) => e.tagName === "SELECT")!.onchange();
  assert.equal($("msg").textContent, "");
}));
