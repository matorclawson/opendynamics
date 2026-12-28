/**
 * Where the books are when nobody says. They were in `~/.opendynamics`; they belong under `ac.zeo` now. Both are read
 * until `opendynamics migrate-paths` has moved them.
 */
import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { backup } from "./backup.ts";

const BOOKS = "books.sqlite";
/** Present while books are on the move, when neither folder holds all of them. */
export const moving = "migrating";
/** Held shared by whoever writes the books in that folder, and alone by whoever moves them. */
const inUse = "in-use.lock";
// A connection nothing refers to is collected and closed, and its lock goes with it.
const locks = new Set<DatabaseSync>();

type Where = { home?: string; platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; warn?: (line: string) => void };

export function places({ home = homedir(), platform = process.platform }: Where = {}) {
  return {
    legacy: join(home, ".opendynamics"),
    current: platform === "darwin" ? join(home, "Library", "Application Support", "ac.zeo.opendynamics") : join(home, ".local", "share", "ac.zeo", "opendynamics"),
  };
}

/** What is at this name, a link itself rather than what it leads to; nothing if nothing is. */
function entry(path: string) {
  try { return lstatSync(path); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

/**
 * Only "it is not there" is absence. Books that cannot be looked at may well be there, and so may books behind a link
 * that leads nowhere at the moment, such as to a disk that is not mounted.
 */
function there(path: string): boolean {
  try {
    try { statSync(path); return true; } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    // The nearest name on the way there that does exist: if it is a link, it leads nowhere.
    let at = path, found = entry(at);
    while (!found && dirname(at) !== at) found = entry((at = dirname(at)));
    if (found?.isSymbolicLink()) {
      try { statSync(at); } catch { throw new Error(`${at} is a link to something that is not there`); }
    }
    return false;
  } catch (e) {
    throw new Error(`cannot tell whether ${path} is there (${(e as Error).message}): make it reachable by this user, or set OPENDYNAMICS_DATA`);
  }
}

/**
 * An SQLite lock on a file in the folder: it goes when its process does, however that ends. Returns how to let go.
 * A file made by another user could not be used by the server, so only the folder's owner makes one.
 */
function lock(folder: string, how: "shared" | "alone"): () => void {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const uid = process.getuid?.();
  if (uid !== undefined && statSync(folder).uid !== uid) throw new Error(`run this as the user who owns ${folder}`);
  const file = join(folder, inUse);
  closeSync(openSync(file, "a", 0o600));
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA journal_mode = MEMORY"); // the file holds nothing, and a journal beside it would look like one of the books'
    // A read inside a transaction keeps its shared lock until the end of it, which is never.
    db.exec(how === "alone" ? "BEGIN EXCLUSIVE" : "BEGIN; SELECT count(*) FROM sqlite_schema");
  } catch (e) {
    db.close();
    if (((e as { errcode?: number }).errcode ?? 0) !== 5) throw e;
    throw new Error(how === "alone" ? `the books in ${folder} are in use: stop OpenDynamics first` : `the books in ${folder} are being moved: try again when that is done`);
  }
  locks.add(db);
  return () => { if (locks.delete(db)) db.close(); };
}

/** Where the books are, held there for as long as the caller runs, so that nothing moves them meanwhile. */
export function openFolder(where: Where = {}): { folder: string; release: () => void } {
  for (;;) {
    const folder = dataFolder(where);
    const { legacy, current } = places(where);
    const release = lock(folder, "shared");
    // Asked again once held: they may have moved in between. A folder named outright can still be half moved.
    const half = [current, legacy].includes(resolve(folder)) && there(join(current, moving));
    if (half) { release(); throw new Error(`moving the books to ${current} was cut off: run 'opendynamics migrate-paths' again`); }
    if (dataFolder({ ...where, warn: () => {} }) === folder) return { folder, release };
    release();
  }
}

/** `OPENDYNAMICS_DATA` if set; else the `ac.zeo` folder, unless the only books are in the old one. */
export function dataFolder(where: Where = {}): string {
  const { env = process.env, warn = console.error } = where;
  const said = env["OPENDYNAMICS_DATA"];
  if (said !== undefined) return said;
  const { legacy, current } = places(where);
  if (there(join(current, moving))) throw new Error(`moving the books to ${current} was cut off: run 'opendynamics migrate-paths' again`);
  if (!there(join(legacy, BOOKS))) return current;
  if (there(join(current, BOOKS))) {
    warn(`There are books in both ${current} and ${legacy}: using ${current}. The others are left as they are.`);
    return current;
  }
  warn(`Deprecated: the books are in ${legacy}. Stop OpenDynamics and run 'opendynamics migrate-paths' to move them to ${current}.`);
  return legacy;
}

/**
 * Moves the old folder's contents under `ac.zeo`, after a verified backup of the books there. Each file moves by one
 * rename, the books last, so a run that is cut off is finished by the next one. Nothing that writes either folder
 * runs meanwhile.
 */
export function migratePaths(where: Where = {}, now = Date.now()): string {
  const { env = process.env } = where;
  if (env["OPENDYNAMICS_DATA"] !== undefined) throw new Error("OPENDYNAMICS_DATA is set, so the books are where it says: unset it to move the books in your home folder");
  const { legacy, current } = places(where);
  const marker = join(current, moving);
  if (!there(marker) && !there(join(legacy, BOOKS))) return `Nothing to move: there are no books in ${legacy}.`;
  const held: (() => void)[] = [];
  try {
    for (const folder of [legacy, current]) held.push(lock(folder, "alone"));
    return move(legacy, current, marker, now);
  } finally { for (const release of held) release(); }
}

/** The names of the links at `name` in `folder`, or anywhere under it. */
function linksAt(folder: string, name: string): string[] {
  const found = entry(join(folder, name));
  if (found?.isSymbolicLink()) return [name];
  return found?.isDirectory() ? readdirSync(join(folder, name)).flatMap((n) => linksAt(folder, join(name, n))) : [];
}

function move(legacy: string, current: string, marker: string, now: number): string {
  const resuming = there(marker);
  if (!resuming && there(join(current, BOOKS))) throw new Error(`there are books in both ${current} and ${legacy}: nothing was moved`);
  if (statSync(legacy).dev !== statSync(current).dev) throw new Error(`${legacy} and ${current} are on different disks: nothing was moved. Set OPENDYNAMICS_DATA to keep the books where they are`);
  // A link among them may lead to something that is moving, or lead elsewhere once moved itself. None is followed.
  const links = readdirSync(legacy).filter((n) => n !== "backups").flatMap((n) => linksAt(legacy, n));
  if (links.length) throw new Error(`there are links among the books in ${legacy} (${links.slice(0, 5).join(", ")}), which a move could break: nothing was moved. Put the files themselves there, or set OPENDYNAMICS_DATA to keep the books where they are`);
  let saved = "";
  if (!resuming) {
    saved = join(current, "backups", `before-migration-${new Date(now).toISOString().replace(/[:.]/g, "-")}`);
    backup(legacy, saved);
  }
  // Listed after the backup, which clears up what a crash left beside the database. The books go last: until they
  // move, the old folder is still where they are.
  const names = readdirSync(legacy).filter((n) => n !== "backups" && n !== inUse).sort((a, b) => Number(a === BOOKS) - Number(b === BOOKS));
  const taken = names.filter((n) => entry(join(current, n)));
  if (taken.length) throw new Error(`${current} already has ${taken.join(", ")}: nothing was moved${saved && `. A backup is in ${saved}`}`);
  writeFileSync(marker, `${legacy}\n`, { mode: 0o600, flush: true });
  for (const name of names) renameSync(join(legacy, name), join(current, name));
  rmSync(marker);
  // What is left, such as an old backups folder, stays where its owner put it.
  if (readdirSync(legacy).every((n) => n === inUse)) {
    rmSync(join(legacy, inUse), { force: true });
    // A link to the folder is the owner's own arrangement, and is left.
    if (entry(legacy)!.isSymbolicLink()) return `Moved the books from ${legacy} to ${current}.${saved && ` A verified backup is in ${saved}.`}`;
    rmdirSync(legacy);
  }
  return `Moved the books from ${legacy} to ${current}.${saved && ` A verified backup is in ${saved}.`}`;
}
