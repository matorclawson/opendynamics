/**
 * What the app and the updater share on an installed server. The app cannot upgrade itself: it leaves a request among
 * its books, which tells the updater to run and nothing more, and it reads what the updater did.
 */
import { appendFileSync, chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const requestFile = "upgrade.request";
export const lockFile = "upgrade.lock";
export const historyFile = "history.jsonl";
const SHOWN = 50;

export type Run = { at: string; event: string; from?: string; to?: string; why?: string; backup?: string; trouble?: string };

/** The updater's side. Root writes the history, and the app may read it. */
export function note(root: string, run: Run): void {
  const file = join(root, historyFile);
  appendFileSync(file, `${JSON.stringify(run)}\n`);
  chmodSync(file, 0o644);
}

/** Newest first. A line cut off by a crash is left out. */
function runs(root: string): Run[] {
  let text: string;
  try { text = readFileSync(join(root, historyFile), "utf8"); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  return text.split("\n").flatMap((line) => { try { return [JSON.parse(line) as Run]; } catch { return []; } }).slice(-SHOWN).reverse();
}

/** The app's side. */
export function installation(root: string, dataDir: string) {
  const request = join(dataDir, requestFile);
  // Waiting for the updater to take it up, or the updater at work: it holds its lock from then until it is done.
  const busy = () => ({ waiting: existsSync(request), running: existsSync(join(root, lockFile)) });
  return {
    busy,
    ask: (): void => writeFileSync(request, `${new Date().toISOString()}\n`, { mode: 0o600 }),
    state: () => ({ ...busy(), runs: runs(root) }),
  };
}
export type Installation = ReturnType<typeof installation>;
