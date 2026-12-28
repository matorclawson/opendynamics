/**
 * Is there a newer release? Read only: it reads the latest release's signed manifest and installs nothing.
 * Nothing is believed that the pinned release key did not sign, and with no key nothing is asked of anyone.
 */
import { createPublicKey, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { manifestName, parseManifest, signedBy, type Manifest, type Release } from "./release.ts";

const repository = "rodriveracom/opendynamics";
const LIMIT = 1_000_000;
// GitHub lists releases by when they were made, not by version, so every page is read.
const PER_PAGE = 30, PAGES = 20;
const DOWNLOADS = `https://github.com/${repository}/releases/download/`;

export type Check =
  | { state: "no-key" }
  | { state: "none" }
  | { state: "unverified"; tag: string; reason: string }
  | { state: "current" | "newer"; latest: Release };

/** The key this installation trusts: a file the owner names, or the one shipped beside the code. Absent is fine. */
export function releaseKey(file: string): KeyObject | null {
  let pem: string;
  try { pem = readFileSync(file, "utf8"); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== "ed25519") throw new Error(`${file} is not an Ed25519 public key`);
  return key;
}

type Version = { core: number[]; pre: string[] };
const parse = (v: string): Version | null => {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*))?$/.exec(v);
  return m ? { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4]?.split(".") ?? [] } : null;
};

/** Semantic-version order: a pre-release comes before its release, and numbers are compared as numbers. */
export function compare(a: string, b: string): number {
  const x = parse(a)!, y = parse(b)!;
  for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return x.core[i]! - y.core[i]!;
  if (!x.pre.length || !y.pre.length) return y.pre.length - x.pre.length;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i], q = y.pre[i];
    if (p === q) continue;
    if (p === undefined || q === undefined) return p === undefined ? -1 : 1;
    const n = /^\d+$/.test(p), m = /^\d+$/.test(q);
    if (n && m) return Number(p) - Number(q);
    if (n !== m) return n ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

type Asset = { name: string; browser_download_url: string };
type Listed = { tag_name: string; draft: boolean; assets: Asset[] };

export async function download(get: typeof fetch, url: string, limit = LIMIT, wait = 10_000): Promise<Buffer> {
  const res = await get(url, { headers: { accept: "application/vnd.github+json", "user-agent": "opendynamics" }, signal: AbortSignal.timeout(wait) });
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  // Counted as it arrives: an oversized answer is dropped, not first held in memory.
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body ?? []) {
    if ((size += chunk.length) > limit) throw new Error("GitHub's answer is too large"); // leaving the loop cancels the body
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

type Newest =
  | { state: "none" }
  | { state: "unverified"; tag: string; reason: string }
  | { state: "verified"; tag: string; manifest: Manifest; assets: Asset[] };

/** The newest release, believed only as far as the release key signed it. */
export async function newestRelease(key: KeyObject, get: typeof fetch): Promise<Newest> {
  const read = (url: string) => download(get, url);
  const listed: Listed[] = [];
  for (let page = 1; ; page++) {
    const some = JSON.parse((await read(`https://api.github.com/repos/${repository}/releases?per_page=${PER_PAGE}&page=${page}`)).toString("utf8")) as Listed[];
    // Better no answer than "up to date" from part of the list. The page past the limit shows whether it was all of it.
    if (page > PAGES && some.length) throw new Error("there are too many releases to read them all");
    listed.push(...some);
    if (some.length < PER_PAGE) break;
  }
  const [newest] = listed
    .filter((r) => !r.draft && r.tag_name.startsWith("v") && parse(r.tag_name.slice(1)))
    .sort((a, b) => compare(b.tag_name.slice(1), a.tag_name.slice(1)));
  if (!newest) return { state: "none" };
  const tag = newest.tag_name;
  const unverified = (reason: string): Newest => ({ state: "unverified", tag, reason });
  const manifest = assetOf(newest.assets, tag, manifestName), signature = assetOf(newest.assets, tag, `${manifestName}.sig`);
  if (!manifest || !signature) return unverified("it has no signed manifest");
  const bytes = await read(manifest.browser_download_url);
  if (!signedBy(key, bytes, (await read(signature.browser_download_url)).toString("utf8"))) return unverified("its manifest is not signed by the release key");
  let m;
  try { m = parseManifest(bytes.toString("utf8")); } catch (e) { return unverified((e as Error).message); }
  // A signed manifest of an older release, attached to a newer tag, must not pass for it.
  if (`v${m.version}` !== tag) return unverified("its manifest names another version");
  return { state: "verified", tag, manifest: m, assets: newest.assets };
}

/** A release's file, only where this repository's downloads are. */
export const assetOf = (assets: Asset[], tag: string, name: string) =>
  assets.find((a) => a.name === name && a.browser_download_url === `${DOWNLOADS}${tag}/${name}`);

export async function checkForUpdate(key: KeyObject | null, running: string, get: typeof fetch = fetch): Promise<Check> {
  if (!key) return { state: "no-key" };
  const newest = await newestRelease(key, get);
  if (newest.state !== "verified") return newest;
  const { version, commit, released_at } = newest.manifest;
  return { state: compare(version, running) > 0 ? "newer" : "current", latest: { version, commit, released_at } };
}
