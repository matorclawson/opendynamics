/**
 * Upgrading, first half: put the newest release beside the installed ones, verified. Nothing that runs is touched
 * and nothing is switched over.
 */
import { spawnSync } from "node:child_process";
import { createHash, type KeyObject } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { join, relative } from "node:path";
import { parseRelease, releaseFile, type Release } from "./release.ts";
import { assetOf, compare, download, newestRelease } from "./updates.ts";

const ARCHIVE_LIMIT = 50_000_000;

/** Permissions as the archive means them, whatever the umask of whoever unpacked it. */
function settle(root: string): void {
  for (const path of [".", ...readdirSync(root, { recursive: true }) as string[]]) {
    const at = join(root, path), info = lstatSync(at);
    if (!info.isSymbolicLink()) chmodSync(at, info.isDirectory() || info.mode & 0o100 ? 0o755 : 0o644);
  }
}

/** Every file, link and folder under `root`, with what it holds. */
function contents(root: string): string {
  return [".", ...(readdirSync(root, { recursive: true }) as string[]).sort()].map((path) => {
    const at = join(root, path), info = lstatSync(at);
    const held = info.isSymbolicLink() ? readlinkSync(at) : info.isFile() ? createHash("sha256").update(readFileSync(at)).digest("hex") : "";
    return JSON.stringify([path, info.mode, held]);
  }).join("\n");
}

/**
 * `releases/<version>` leads to a whole release or does not exist. It is a link, made after every check: making one
 * fails when anything is already there, so nothing is ever replaced.
 */
export async function stageUpdate(key: KeyObject, running: string, releases: string, get: typeof fetch = fetch): Promise<Release & { directory: string }> {
  const newest = await newestRelease(key, get);
  if (newest.state === "none") throw new Error("there is no release");
  if (newest.state === "unverified") throw new Error(`${newest.tag} cannot be trusted: ${newest.reason}`);
  const { version, commit, released_at, artifacts: { source } } = newest.manifest;
  // Never backwards: an older release may not read what a newer one wrote.
  if (compare(version, running) <= 0) throw new Error(`${newest.tag} is not newer than ${running}`);
  const directory = join(releases, version);
  const staged = { version, commit, released_at, directory };
  const holds = (at: string) => {
    const r = parseRelease(readFileSync(join(at, releaseFile), "utf8"));
    return r.version === version && r.commit === commit && r.released_at === released_at && existsSync(join(at, "apps/api/src/main.ts"));
  };
  const archive = assetOf(newest.assets, newest.tag, source.file);
  if (!archive) throw new Error(`${newest.tag} has no ${source.file}`);
  const bytes = await download(get, archive.browser_download_url, ARCHIVE_LIMIT, 120_000);
  // The signed manifest names these bytes; only then are they unpacked.
  if (createHash("sha256").update(bytes).digest("hex") !== source.sha256) throw new Error(`${source.file} is not what the manifest describes`);
  mkdirSync(releases, { recursive: true });
  chmodSync(releases, 0o755); // the service reads what another user unpacked, whatever that user's umask
  const work = mkdtempSync(join(releases, ".tree-"));
  chmodSync(work, 0o755);
  let linked = false;
  try {
    const tar = spawnSync("tar", ["-xzf", "-", "-C", work], { input: bytes });
    if (tar.status !== 0) throw new Error(`${source.file} could not be unpacked: ${tar.error?.message ?? tar.stderr.toString().trim()}`);
    const unpacked = join(work, `opendynamics-${version}`);
    if (!holds(unpacked)) throw new Error(`${source.file} does not hold the release the manifest describes`);
    settle(unpacked);
    try {
      symlinkSync(relative(releases, unpacked), directory);
      linked = true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      // Already there, from an earlier run or one running beside this: it counts only if nothing differs.
      if (!statSync(directory, { throwIfNoEntry: false })?.isDirectory() || contents(realpathSync(directory)) !== contents(unpacked)) throw new Error(`${directory} holds something else`);
    }
  } finally {
    if (!linked) rmSync(work, { recursive: true, force: true });
  }
  return staged;
}
