import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { matchRoute, redirect, REDIRECTS, ROUTES } from "../public/shell/routes.js";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const map = readFileSync(root + "ROUTES.md", "utf8");
const server = readFileSync(root + "apps/api/src/server.ts", "utf8");

/** The cells of every table row under a heading, without their code marks. */
const rows = (heading: string) => map.split(`## ${heading}\n`)[1]!.split("\n## ")[0]!.split("\n")
  .filter((l) => l.startsWith("| ") && l.includes("`")).map((l) => l.split(/(?<!\\)\|/).slice(1, -1).map((c) => c.trim().replaceAll("`", "").replaceAll("\\|", "|")));

test("ROUTES.md names exactly the pages and redirects of the route table", () => {
  const pages = rows("Pages");
  assert.deepEqual(pages.map(([path]) => path), ROUTES.map((r) => r.path));
  const from = pages.flatMap(([to, sources]) => sources!.split(", ").filter(Boolean).map((source) => [source, to!] as const));
  assert.deepEqual(Object.fromEntries(from.filter(([source]) => !source.includes("?"))), REDIRECTS);
  // An old tab bookmark leads to every settings section, so each section lists its own.
  for (const { path } of ROUTES.filter((r) => r.path.startsWith("/settings/")))
    assert.ok(from.some(([source, to]) => source === `/settings?tab=${path.slice("/settings/".length)}` && to === path), `${path} does not list its ?tab= address`);
  for (const [source, to] of from) {
    const url = new URL(source, "http://localhost");
    assert.equal(redirect(url.pathname, url.search), to, source);
  }
});

test("ROUTES.md names exactly the paths the server handles", () => {
  const exact = [...server.matchAll(/\bpath === "([^"]+)"/g)].map((m) => m[1]!);
  const patterns = [...server.matchAll(/\/(\^\\\/.*?\$)\/\.exec\(path\)/g)].map((m) => new RegExp(m[1]!));
  assert.ok(exact.length > 20 && patterns.length > 5, "the server is still written the way this test reads it");
  // A documented address stands for each of its spellings: `(a|b)` for either, `:id` for an id.
  const spellings = (path: string): string[] => {
    const either = /\(([^)]*)\)/.exec(path);
    return either ? either[1]!.split("|").flatMap((one) => spellings(path.replace(either[0], one))) : [path.replace(":id", id)];
  };
  const id = "00000000-0000-0000-0000-000000000000";
  // Every path a server pattern takes: each branch of a group, and with and without an optional one.
  const taken = (source: string): string[] => {
    const group = /\(([^()]*)\)(\??)/.exec(source);
    if (!group) return [source.replace(/^\^|\$$/g, "").replace(/\\(.)/g, "$1")];
    const branches = group[1] === "[0-9a-f-]{36}" ? [id] : group[1]!.split("|");
    return [...branches, ...(group[2] ? [""] : [])].flatMap((one) => taken(source.replace(group[0], one)));
  };
  const documented = rows("API").flatMap(([, path]) => spellings(path!.split(" ")[0]!));
  for (const path of documented) assert.ok(exact.includes(path) || patterns.some((p) => p.test(path)), `${path} is not handled by the server`);
  for (const path of exact) assert.ok(documented.includes(path), `${path} is missing from ROUTES.md`);
  for (const path of patterns.flatMap((p) => taken(p.source))) assert.ok(documented.includes(path), `${path} is missing from ROUTES.md`);
});

test("every file ROUTES.md points to exists", () => {
  for (const [file] of map.matchAll(/apps\/[\w./-]+\.(ts|js|html)/g)) assert.ok(existsSync(root + file), file);
});

test("an old tab bookmark leads to the section's own address", () => {
  assert.equal(redirect("/settings", "?tab=updates"), "/settings/updates");
  assert.equal(redirect("/settings", "?tab=about"), "/settings/about");
  assert.equal(redirect("/settings", "?tab=../bank"), "/settings/about");
  assert.equal(redirect("/settings"), "/settings/about");
  assert.equal(redirect("/settings/updates"), undefined);
  assert.equal(matchRoute("/settings/updates")?.page, "page-updates");
});
