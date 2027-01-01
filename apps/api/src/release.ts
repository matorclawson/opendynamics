/**
 * The signed description of a release (`zeo.release-manifest/v1`, as openpassword publishes it): what an
 * installed app reads to know which version, commit and archive to take. Signatures are Ed25519 over the exact
 * bytes, in base64.
 */
import { verify, type KeyObject } from "node:crypto";
import { parseStrictJson } from "../../../packages/ledger/src/strict-json.ts";

export const manifestSchema = "zeo.release-manifest/v1";
export const product = "ac.zeo.opendynamics";
export const manifestName = "MANIFEST.json";
/** The file a released archive carries in place of a git checkout. */
export const releaseFile = "RELEASE.json";

export type Release = { version: string; commit: string; released_at: string };
export type Manifest = Release & {
  schema: typeof manifestSchema;
  product: typeof product;
  artifacts: { source: { file: string; sha256: string; sig_file: string } };
};

/** One archive for every platform: the app is source that Node runs. */
export const archiveName = (version: string) => `opendynamics-${version}.tar.gz`;

export const signedBy = (key: KeyObject, bytes: Buffer, signature: string) =>
  verify(null, bytes, key, Buffer.from(signature.trim(), "base64"));

const VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z]+(\.[0-9A-Za-z]+)*)?$/;
const COMMIT = /^([a-f0-9]{12}|[a-f0-9]{40})$/;
const TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/;

function members(value: unknown, names: string[], what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${what} is not an object`);
  const keys = Object.keys(value);
  if (keys.length !== names.length || !names.every((n) => keys.includes(n))) throw new Error(`${what} does not have exactly: ${names.join(", ")}`);
  return value as Record<string, unknown>;
}
function matching(value: unknown, pattern: RegExp, what: string): string {
  if (typeof value !== "string" || !pattern.test(value)) throw new Error(`${what} is not valid`);
  return value;
}
// A member named twice is refused: readers disagree on which one counts.
const json = (text: string, what: string): unknown => {
  try { return parseStrictJson(text, { maxBytes: 65_536, maxDepth: 8 }); } catch { throw new Error(`${what} is not JSON`); }
};
function release(o: Record<string, unknown>): Release {
  const released_at = matching(o["released_at"], TIME, "released_at");
  // The pattern alone takes 30 February, which Date would read as 2 March.
  const at = new Date(released_at);
  if (Number.isNaN(at.getTime()) || at.toISOString().slice(0, 19) !== released_at.slice(0, 19)) throw new Error("released_at is not valid");
  return { version: matching(o["version"], VERSION, "version"), commit: matching(o["commit"], COMMIT, "commit"), released_at };
}

export const parseRelease = (text: string): Release => release(members(json(text, releaseFile), ["version", "commit", "released_at"], releaseFile));

/** Exactly the members of version 1, or the reason it is not one. Verify the signature over `text` first. */
export function parseManifest(text: string): Manifest {
  const m = members(json(text, "The manifest"), ["schema", "product", "version", "commit", "released_at", "artifacts"], "The manifest");
  if (m["schema"] !== manifestSchema) throw new Error("Unknown manifest version");
  if (m["product"] !== product) throw new Error("The manifest is for another product");
  const { version } = release(m);
  if(String(m.commit).length!==40)throw new Error("expected full source commit");
  const source = members(members(m["artifacts"], ["source"], "artifacts")["source"], ["file", "sha256", "sig_file"], "source");
  const name = archiveName(version);
  if (source["file"] !== name || source["sig_file"] !== `${name}.sig`) throw new Error(`source does not name ${name} and its signature`);
  matching(source["sha256"], /^[a-f0-9]{64}$/, "source sha256");
  return m as unknown as Manifest;
}

export function buildManifest(r: Release, sha256: string): string {
  const file = archiveName(r.version);
  const text = `${JSON.stringify({ schema: manifestSchema, product, version: r.version, commit: r.commit, released_at: r.released_at, artifacts: { source: { file, sha256, sig_file: `${file}.sig` } } }, null, 2)}\n`;
  parseManifest(text);
  return text;
}
