// Verified backup and restore of the local books: a consistent database snapshot plus the originals it
// refers to, with a SHA-256 manifest written last. Unencrypted, like the source. A manifest detects
// damage, not deliberate rewriting of both the files and the manifest.
import { createHash } from "node:crypto";
import { closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase, migrate } from "../../../packages/store/src/index.ts";

const DB = "books.sqlite", MANIFEST = "manifest.json";
const hashFile = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
const sync = (p: string) => { const fd = openSync(p, "r"); try { fsyncSync(fd); } finally { closeSync(fd); } };

interface Manifest { database: string; originals: string[] }

function emptyDirectory(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (readdirSync(dir).length) throw new Error(`${dir} is not empty`);
  mkdirSync(join(dir, "objects"), { mode: 0o700 });
}

function copyVerified(from: string, to: string, sha: string): void {
  copyFileSync(from, to);
  if (hashFile(to) !== sha) throw new Error(`${from} does not match its recorded hash`);
  sync(to);
}

function originalsIn(database: string): string[] {
  const db = openDatabase(database);
  try { return (db.prepare("SELECT DISTINCT sha256 FROM document ORDER BY sha256").all() as { sha256: string }[]).map((r) => r.sha256); }
  finally { db.close(); }
}

/** Safe while the app is running: rows are snapshotted first, and originals are written before rows and never removed. */
export function backup(dataDir: string, destination: string): Manifest {
  const source = join(dataDir, DB);
  if (!existsSync(source)) throw new Error(`no books at ${source}`);
  emptyDirectory(destination);
  const snapshot = join(destination, DB);
  const db = openDatabase(source);
  try { db.prepare("VACUUM INTO ?").run(snapshot); } finally { db.close(); }
  sync(snapshot);
  const originals = originalsIn(snapshot);
  for (const sha of originals) copyVerified(join(dataDir, "objects", sha), join(destination, "objects", sha), sha);
  const manifest: Manifest = { database: hashFile(snapshot), originals };
  writeFileSync(join(destination, MANIFEST), JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600, flush: true });
  sync(join(destination, "objects"));
  sync(destination);
  return manifest;
}

/** Throws unless the backup is complete: hashes, schema history, integrity, and every original. */
export function verify(directory: string): Manifest {
  if (!existsSync(join(directory, MANIFEST))) throw new Error("no manifest: the backup is incomplete or not a backup");
  const manifest = JSON.parse(readFileSync(join(directory, MANIFEST), "utf8")) as Manifest;
  if (hashFile(join(directory, DB)) !== manifest.database) throw new Error("database does not match the manifest");
  const scratch = mkdtempSync(join(tmpdir(), "od-verify-"));
  try {
    const copy = join(scratch, DB);
    copyFileSync(join(directory, DB), copy);
    const db = openDatabase(copy);
    // The migrator checks identity, history, schema fingerprint, foreign keys and integrity.
    try { migrate(db); } finally { db.close(); }
    const referenced = originalsIn(copy);
    if (JSON.stringify(referenced) !== JSON.stringify(manifest.originals)) throw new Error("manifest does not list the database's originals");
    for (const sha of referenced)
      if (!existsSync(join(directory, "objects", sha)) || hashFile(join(directory, "objects", sha)) !== sha) throw new Error(`original ${sha} is missing or damaged`);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
  return manifest;
}

/** Restores only into an empty directory; never overwrites existing books. */
export function restore(directory: string, dataDir: string): Manifest {
  const manifest = verify(directory);
  emptyDirectory(dataDir);
  for (const sha of manifest.originals) copyVerified(join(directory, "objects", sha), join(dataDir, "objects", sha), sha);
  copyVerified(join(directory, DB), join(dataDir, DB), manifest.database);
  sync(dataDir);
  return manifest;
}
