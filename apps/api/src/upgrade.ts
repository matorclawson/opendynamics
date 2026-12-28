/**
 * Upgrading, second half: switch to the staged release, and back again if it does not answer. This runs outside the
 * app, as whoever may write the installation, so the app never needs to write its own code.
 *
 * `root` holds releases/, current (a link into it), backups/ and history.jsonl.
 */
import { appendFileSync, chownSync, copyFileSync, existsSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { KeyObject } from "node:crypto";
import { backup, verify } from "./backup.ts";
import { parseRelease, releaseFile, type Release } from "./release.ts";
import { stageUpdate } from "./stage.ts";

export type Service = {
  stop(): void;
  start(): void;
  /** Whether the running app says it is this release. */
  answers(release: Release): Promise<boolean>;
};

const releaseAt = (directory: string) => parseRelease(readFileSync(join(directory, releaseFile), "utf8"));

/** `current` leads somewhere at every moment: the new link is made aside and renamed over it. */
function point(current: string, target: string): void {
  const next = `${current}.new`;
  rmSync(next, { force: true });
  symlinkSync(target, next);
  renameSync(next, current);
}

/** Run as root, a file written among the books would be one the service cannot open. */
function hand(dataDir: string): void {
  if (process.getuid?.() !== 0) return;
  const { uid, gid } = statSync(dataDir);
  for (const name of ["books.sqlite", "books.sqlite-wal", "books.sqlite-shm"])
    if (existsSync(join(dataDir, name))) chownSync(join(dataDir, name), uid, gid);
}

/** Put the database back as it was; the one the failed release left is kept beside it. Originals are never removed. */
function putBack(dataDir: string, copy: string, stamp: string): void {
  verify(copy);
  const books = join(dataDir, "books.sqlite");
  copyFileSync(books, `${books}.failed-${stamp}`);
  for (const suffix of ["-wal", "-shm", "-journal"]) rmSync(books + suffix, { force: true });
  copyFileSync(join(copy, "books.sqlite"), books); // over the file that is there, which keeps its owner
}

export async function upgrade({ root, dataDir, key, service, get = fetch, now = Date.now }:
  { root: string; dataDir: string; key: KeyObject; service: Service; get?: typeof fetch; now?: () => number }): Promise<Release> {
  const current = join(root, "current"), lock = join(root, "upgrade.lock");
  try { writeFileSync(lock, `${process.pid}\n`, { flag: "wx" }); } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    throw new Error(`an upgrade is already running; if none is, remove ${lock}`);
  }
  try {
    const before = readlinkSync(current), from = releaseAt(current);
    // Downloaded and verified while the old version still serves.
    const to = await stageUpdate(key, from.version, join(root, "releases"), get);
    const stamp = new Date(now()).toISOString().replace(/[:.]/g, "-");
    const record = (event: string, detail: Record<string, string> = {}) =>
      appendFileSync(join(root, "history.jsonl"), `${JSON.stringify({ at: new Date(now()).toISOString(), event, from: from.version, to: to.version, ...detail })}\n`);
    const copy = join(root, "backups", stamp);
    let switched = false;
    service.stop();
    try {
      backup(dataDir, copy);
      hand(dataDir);
      point(current, relative(root, to.directory));
      switched = true;
      service.start();
      if (!await service.answers(to)) throw new Error(`${to.version} did not answer`);
    } catch (e) {
      const why = (e as Error).message;
      service.stop();
      if (switched) {
        point(current, before);
        // It may have changed the database before failing, and the old version refuses what it does not know.
        putBack(dataDir, copy, stamp);
        hand(dataDir);
      }
      service.start();
      const back = await service.answers(from);
      record(back ? "failed, rolled back" : "failed, and the old version does not answer", { why, backup: copy });
      throw new Error(`the upgrade to ${to.version} failed (${why}); ${back ? `${from.version} is running again` : `${from.version} DOES NOT ANSWER: see ${copy}`}`);
    }
    record("installed", { backup: copy });
    return to;
  } finally {
    rmSync(lock, { force: true });
  }
}
