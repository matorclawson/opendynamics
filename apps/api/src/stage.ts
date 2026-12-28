/**
 * Upgrading, first half: put the newest release beside the installed ones, verified. Nothing that runs is touched
 * and nothing is switched over.
 */
import { spawnSync } from "node:child_process";
import { createHash, type KeyObject } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parseRelease, releaseFile, type Release } from "./release.ts";
import { assetOf, compare, download, newestRelease } from "./updates.ts";

const ARCHIVE_LIMIT = 50_000_000;

/** Every file, link and folder under `root`, with what it holds. */
function contents(root: string): string {
  return (readdirSync(root, { recursive: true }) as string[]).sort().map((path) => {
    const at = join(root, path), info = lstatSync(at);
    const held = info.isSymbolicLink() ? readlinkSync(at) : info.isFile() ? createHash("sha256").update(readFileSync(at)).digest("hex") : "";
    // The kind of entry, not its permissions: those follow whoever unpacked it.
    return JSON.stringify([path, info.mode & 0o170000, held]);
  }).join("\n");
}

/** `releases/<version>` holds a whole release or does not exist: it appears by one rename, after every check. */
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
  const work = mkdtempSync(join(releases, ".staging-"));
  try {
    const tar = spawnSync("tar", ["-xzf", "-", "-C", work], { input: bytes });
    if (tar.status !== 0) throw new Error(`${source.file} could not be unpacked: ${tar.error?.message ?? tar.stderr.toString().trim()}`);
    const unpacked = join(work, `opendynamics-${version}`);
    if (!holds(unpacked)) throw new Error(`${source.file} does not hold the release the manifest describes`);
    // Rename alone would replace an empty directory, so whatever is already there is left and compared instead. Node
    // has no no-replace rename: another staging run can only appear here whole, and makes the rename fail.
    let installed = false;
    if (!lstatSync(directory, { throwIfNoEntry: false })) {
      try {
        renameSync(unpacked, directory);
        installed = true;
      } catch (e) {
        if (!["ENOTEMPTY", "EEXIST", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
      }
    }
    // Already there, from an earlier run or one running beside this: it counts only if nothing differs.
    if (!installed && (!lstatSync(directory).isDirectory() || contents(directory) !== contents(unpacked))) throw new Error(`${directory} holds something else`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return staged;
}
