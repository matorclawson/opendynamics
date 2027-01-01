/**
 * Upgrading, second half: switch to the staged release, and back again if it does not answer. This runs outside the
 * app, as whoever may write the installation, so the app never needs to write its own code.
 *
 * `root` holds releases/ and current (a link into it). `backups` and `logs` (history.jsonl) are folders of their own on a
 * server, and inside `root` when not said.
 */
import { chmodSync, closeSync, constants, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { createHash, type KeyObject } from "node:crypto";
import { backup, type Manifest } from "./backup.ts";
import { lockFile, note, type Run } from "./install.ts";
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

type Ids = Pick<NodeJS.Process, "getuid" | "geteuid" | "getegid" | "getgroups" | "seteuid" | "setegid" | "setgroups">;

/**
 * The app can put anything in its data folder, a link to a file of root's included. So root does nothing there as
 * root: the work runs as the folder's owner, and reaches only what the app already could. `work` is synchronous, so
 * nothing else runs under that identity.
 */
export function asOwner<T>(folder: string, work: () => T, self: Ids = process): T {
  if (self.getuid!() !== 0) return work();
  const { uid, gid } = statSync(folder);
  if (uid === 0) throw new Error(`${folder} belongs to root: it must belong to the user the service runs as`);
  const before = { uid: self.geteuid!(), gid: self.getegid!(), groups: self.getgroups!() };
  try {
    self.setgroups!([gid]);
    self.setegid!(gid);
    self.seteuid!(uid);
    return work();
  } finally {
    self.seteuid!(before.uid);
    self.setegid!(before.gid);
    self.setgroups!(before.groups);
  }
}

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const flush = (path: string) => { const fd = openSync(path, "r"); try { fsyncSync(fd); } finally { closeSync(fd); } };

/**
 * A backup the app cannot change, then or later: only root can read or write it. A verified snapshot is made among the
 * books and read back as their owner, and root writes what it read. What it must hold is remembered here, not asked of
 * anything the app can write, and root never opens the app's database.
 */
function keep(dataDir: string, copy: string, stamp: string): Manifest {
  const staging = join(dataDir, `.upgrade-${stamp}`);
  // Fails on anything already there, so what is removed afterwards is only ever what this run made.
  asOwner(dataDir, () => mkdirSync(staging, { mode: 0o700 }));
  try {
    const manifest = asOwner(dataDir, () => backup(dataDir, staging));
    mkdirSync(join(copy, ".."), { recursive: true, mode: 0o700 });
    mkdirSync(copy, { mode: 0o700 });
    mkdirSync(join(copy, "objects"), { mode: 0o700 });
    const seal = (name: string, sha: string) => {
      const bytes = asOwner(dataDir, () => readFileSync(join(staging, name)));
      if (sha256(bytes) !== sha) throw new Error(`${name} changed after it was verified`);
      writeFileSync(join(copy, name), bytes, { mode: 0o600, flag: "wx", flush: true });
    };
    for (const sha of manifest.originals) {
      // The names come from the books, and root writes under them.
      if (!/^[0-9a-f]{64}$/.test(sha)) throw new Error("the books name an original that is not a hash");
      seal(join("objects", sha), sha);
    }
    seal("books.sqlite", manifest.database);
    if(manifest.operations)seal("operations.sqlite",manifest.operations);
    writeFileSync(join(copy, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600, flush: true });
    for (const folder of [join(copy, "objects"), copy, join(copy, "..")]) flush(folder);
    return manifest;
  } finally { asOwner(dataDir, () => rmSync(staging, { recursive: true, force: true })); }
}

/**
 * Put the database back as it was. What the failed release left is first kept beside it, with its sidecars, under
 * names SQLite reads together. The replacement is made and checked aside and takes the place by one rename, so the
 * database is never half written. Originals are never removed.
 */
function putBack(dataDir: string, saved: Buffer, stamp: string, publish: typeof renameSync, name="books.sqlite"): void {
  const books = join(dataDir, name), failed = `${books}.failed-${stamp}`, next = `${books}.restoring-${stamp}`;
  for (const suffix of ["", "-wal", "-journal"]) if (existsSync(books + suffix)) copyFileSync(books + suffix, failed + suffix, constants.COPYFILE_EXCL);
  // Opened before the `try`: a name already taken is someone else's file, and is left as it is.
  const made = openSync(next, "wx", 0o600);
  try {
    try { writeFileSync(made, saved); fsyncSync(made); } finally { closeSync(made); }
    if (!readFileSync(next).equals(saved)) throw new Error("the restored copy differs from the backup");
    // Sidecars of the database being replaced must not be read into the restored one.
    for (const suffix of ["-wal", "-shm", "-journal"]) rmSync(books + suffix, { force: true });
    publish(next, books);
  } finally {
    rmSync(next, { force: true });
  }
}

export async function upgrade({ root, dataDir, key, service, stage=stageUpdate, get = fetch, now = Date.now, publish = renameSync, locked, logs = root, backups = join(root, "backups"), write = (run: Run) => note(logs, run) }:
  { root: string; dataDir: string; key: KeyObject; service: Service; stage?:typeof stageUpdate; get?: typeof fetch; now?: () => number; publish?: typeof renameSync; locked?: () => void; write?: (run: Run) => void; logs?: string; backups?: string }): Promise<Release> {
  const current = join(root, "current"), lock = join(root, lockFile);
  try { writeFileSync(lock, `${process.pid}\n`, { flag: "wx" }); } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    // A run cut off by a restart leaves the lock behind, and from Settings this line is all the owner sees.
    const why = `an upgrade is already running; if none is, remove ${lock}`;
    write({ at: new Date(now()).toISOString(), event: "not installed", why });
    throw new Error(why);
  }
  try {
    // On record before whatever asked for the run is put away: if nothing more can be written, this line still says
    // that one began and has no end. If it cannot be written, nothing is put away.
    write({ at: new Date(now()).toISOString(), event: "checking for a newer release" });
    let running: string | undefined;
    const { before, from, to } = await (async () => {
      locked?.();
      const before = readlinkSync(current), from = releaseAt(current);
      running = from.version;
      // Downloaded and verified while the old version still serves.
      return { before, from, to: await stage(key, from.version, join(root, "releases"), get) };
    })().catch((e: Error) => {
      write({ at: new Date(now()).toISOString(), event: "not installed", ...(running && { from: running }), why: e.message });
      throw e;
    });
    const stamp = new Date(now()).toISOString().replace(/[:.]/g, "-");
    const record = (event: string, detail: Record<string, string> = {}) =>
      write({ at: new Date(now()).toISOString(), event, from: from.version, to: to.version, ...detail });
    const copy = join(backups, stamp);
    let switched = false, kept: Manifest | undefined;
    // Written before anything stops: a run that is cut off leaves this behind.
    record("started", { backup: copy });
    try {
      service.stop();
      kept = keep(dataDir, copy, stamp);
      point(current, relative(root, to.directory));
      switched = true;
      service.start();
      if (!await service.answers(to)) throw new Error(`${to.version} did not answer`);
    } catch (e) {
      const why = (e as Error).message;
      // Every step of the way back is tried, and what could not be done is said.
      const trouble: string[] = [];
      const attempt = (step: string, work: () => void) => {
        try { work(); return true; } catch (failure) { trouble.push(`${step}: ${(failure as Error).message}`); return false; }
      };
      // A service that may still be running is left as it is: neither its code nor its books are changed under it.
      const stopped = !switched || attempt("stop", () => service.stop());
      let usable = stopped;
      if (switched && stopped) {
        usable = attempt("point back", () => point(current, before))
          // It may have changed the database before failing.
          && attempt("restore the books", () => {
            // Read as root, from where only root writes.
            const saved = readFileSync(join(copy, "books.sqlite"));
            if (sha256(saved) !== kept!.database) throw new Error("the backup does not match what was saved");
            const ops=kept!.operations?readFileSync(join(copy,"operations.sqlite")):undefined;
            if(ops&&sha256(ops)!==kept!.operations)throw new Error("receipt backup mismatch");
            asOwner(dataDir, () => {
              if(ops)putBack(dataDir,ops,stamp,publish,"operations.sqlite");
              else if(existsSync(join(dataDir,"operations.sqlite")))throw new Error("unexpected receipts after upgrade, inspect before restoring");
              putBack(dataDir, saved, stamp, publish);
            });
          });
      }
      // Books that could not be put back are not served: the service stays stopped for the operator.
      if (usable) attempt("start", () => service.start());
      const back = usable && await service.answers(from).catch(() => false);
      const [event, state] = back ? ["failed, rolled back", `${from.version} is running again`]
        : usable ? ["failed, and the old version does not answer", `${from.version} DOES NOT ANSWER`]
        : stopped ? ["failed, books not restored, left stopped", "the books were NOT restored and the service is left stopped"]
        : ["failed, stop not confirmed, nothing put back", `the service could not be confirmed stopped, so nothing was put back: it may be running ${to.version}`];
      attempt("record", () => record(event!, { why, backup: copy, ...(trouble.length && { trouble: trouble.join("; ") }) }));
      throw new Error(`the upgrade to ${to.version} failed (${why}); ${state}. Backup: ${copy}${trouble.length ? `. Also: ${trouble.join("; ")}` : ""}`);
    }
    record("installed", { backup: copy });
    return to;
  } finally {
    rmSync(lock, { force: true });
  }
}
