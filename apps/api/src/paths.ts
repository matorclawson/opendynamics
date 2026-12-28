/**
 * Where the books are when nobody says. They were in `~/.opendynamics`; they belong under `ac.zeo` now. Both are read
 * until `opendynamics migrate-paths` has moved them.
 */
import { existsSync, mkdirSync, readdirSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { backup } from "./backup.ts";

const BOOKS = "books.sqlite";
/** Present while books are on the move, when neither folder holds all of them. */
export const moving = "migrating";

type Where = { home?: string; platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; warn?: (line: string) => void };

export function places({ home = homedir(), platform = process.platform }: Where = {}) {
  return {
    legacy: join(home, ".opendynamics"),
    current: platform === "darwin" ? join(home, "Library", "Application Support", "ac.zeo.opendynamics") : join(home, ".local", "share", "ac.zeo", "opendynamics"),
  };
}

/** `OPENDYNAMICS_DATA` if set; else the `ac.zeo` folder, unless the only books are in the old one. */
export function dataFolder(where: Where = {}): string {
  const { env = process.env, warn = console.error } = where;
  const said = env["OPENDYNAMICS_DATA"];
  if (said !== undefined) return said;
  const { legacy, current } = places(where);
  if (existsSync(join(current, moving))) throw new Error(`moving the books to ${current} was cut off: run 'opendynamics migrate-paths' again`);
  if (!existsSync(join(legacy, BOOKS))) return current;
  if (existsSync(join(current, BOOKS))) {
    warn(`There are books in both ${current} and ${legacy}: using ${current}. The others are left as they are.`);
    return current;
  }
  warn(`Deprecated: the books are in ${legacy}. Stop OpenDynamics and run 'opendynamics migrate-paths' to move them to ${current}.`);
  return legacy;
}

/**
 * Moves the old folder's contents under `ac.zeo`, after a verified backup of the books there. Each file moves by one
 * rename, the books last, so a run that is cut off is finished by the next one. Run it with the server stopped.
 */
export function migratePaths(where: Where = {}, now = Date.now()): string {
  const { env = process.env } = where;
  if (env["OPENDYNAMICS_DATA"] !== undefined) throw new Error("OPENDYNAMICS_DATA is set, so the books are where it says: unset it to move the books in your home folder");
  const { legacy, current } = places(where);
  const marker = join(current, moving), resuming = existsSync(marker);
  if (!resuming) {
    if (!existsSync(join(legacy, BOOKS))) return `Nothing to move: there are no books in ${legacy}.`;
    if (existsSync(join(current, BOOKS))) throw new Error(`there are books in both ${current} and ${legacy}: nothing was moved`);
  }
  mkdirSync(current, { recursive: true, mode: 0o700 });
  if (statSync(legacy).dev !== statSync(current).dev) throw new Error(`${legacy} and ${current} are on different disks: nothing was moved. Set OPENDYNAMICS_DATA to keep the books where they are`);
  // The books last: until they move, the old folder is still where they are.
  const names = readdirSync(legacy).filter((n) => n !== "backups").sort((a, b) => Number(a === BOOKS) - Number(b === BOOKS));
  const taken = names.filter((n) => existsSync(join(current, n)));
  if (taken.length) throw new Error(`${current} already has ${taken.join(", ")}: nothing was moved`);
  let saved = "";
  if (!resuming) {
    saved = join(current, "backups", `before-migration-${new Date(now).toISOString().replace(/[:.]/g, "-")}`);
    backup(legacy, saved);
    writeFileSync(marker, `${legacy}\n`, { mode: 0o600, flush: true });
  }
  for (const name of names) renameSync(join(legacy, name), join(current, name));
  rmSync(marker);
  // What is left, such as an old backups folder, stays where its owner put it.
  if (!readdirSync(legacy).length) rmdirSync(legacy);
  return `Moved the books from ${legacy} to ${current}.${saved && ` A verified backup is in ${saved}.`}`;
}
