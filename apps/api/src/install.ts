/**
 * What the app and the updater share on an installed server. The app cannot upgrade itself: it leaves a request among
 * its books, which tells the updater to run and nothing more, and it reads what the updater did.
 */
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const requestFile = "upgrade.request";
export const lockFile = "upgrade.lock";
export const historyFile = "history.jsonl";
const SHOWN = 50;

export type Run = { at: string; event: string; from?: string; to?: string; why?: string; backup?: string; trouble?: string };

/** The updater's side. Only the product and the controller may record outcomes. */
export function note(logs: string, run: Run): void {
  // A folder that is already there keeps the mode its owner gave it.
  if (mkdirSync(logs, { recursive: true })) chmodSync(logs, 0o750);
  const file = join(logs, historyFile);
  appendFileSync(file, `${JSON.stringify(run)}\n`);
  chmodSync(file, 0o640);
}

/** Newest first. A line cut off by a crash is left out. */
function runs(logs: string): Run[] {
  let text: string;
  try { text = readFileSync(join(logs, historyFile), "utf8"); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  return text.split("\n").flatMap((line) => { try { return [JSON.parse(line) as Run]; } catch { return []; } }).slice(-SHOWN).reverse();
}

/** The app's side. */
export function installation(root: string, dataDir: string, logs = root) {
  const request = join(dataDir, requestFile);
  // Waiting for the updater to take it up, or the updater at work: it holds its lock from then until it is done.
  const busy = () => ({ waiting: existsSync(request)||existsSync(join(dataDir,"nonlinear.request")), running: existsSync(join(root, lockFile)) });
  return {
    busy,
    ask: (verified?:object): void => writeFileSync(request, JSON.stringify({at:new Date().toISOString(),verified})+"\n", { mode: 0o600,flag:"wx",flush:true }),
    state: () => ({ ...busy(), runs: runs(logs) }),
  };
}
export type Installation = ReturnType<typeof installation>;
