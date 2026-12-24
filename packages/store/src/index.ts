import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const DIR = fileURLToPath(new URL("../migrations/", import.meta.url));

export function openDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys = ON");
  return db;
}

export const APPLICATION_ID = 0x4f445943; // "ODYC"
// Metadata table DDL is defined once here and is part of the verified schema fingerprint.
const META_DDL = "CREATE TABLE schema_migration (seq INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, sha256 TEXT NOT NULL) STRICT";

interface Known { name: string; sha: string; sql: string }

function loadKnown(dir: string): Known[] {
  return readdirSync(dir).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort().map((name) => {
    const sql = readFileSync(join(dir, name), "utf8");
    return { name, sha: createHash("sha256").update(sql).digest("hex"), sql };
  });
}

/**
 * Limitation (explicit gate): expected fingerprints replay each migration against an EMPTY scratch
 * database, so every migration must be schema-deterministic without data. A data-dependent migration
 * needs a declared fixture or an independently pinned fingerprint before it can be admitted.
 */
/** Trusted per-version schema fingerprints, derived by replaying the checksummed files in scratch memory. */
function expectedFingerprints(known: Known[]): string[] {
  const scratch = new DatabaseSync(":memory:");
  try {
    scratch.exec(META_DDL);
    const out = [schemaFingerprint(scratch)];
    for (const k of known) { scratch.exec(k.sql); out.push(schemaFingerprint(scratch)); }
    return out;
  } finally { scratch.close(); }
}

/**
 * Fail-closed migrator. Under one IMMEDIATE transaction (the migration lock): establish database
 * identity, verify the entire applied history is an exact ordered prefix of the known set with
 * matching checksums, then apply the rest and run integrity checks. Any failure rolls back everything.
 */
export function migrate(db: DatabaseSync, dir: string = DIR): string[] {
  const known = loadKnown(dir);
  if (known.length === 0) throw new Error("migration set is empty");
  if ((db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys !== 1) {
    throw new Error("foreign_keys must be ON for the supplied connection");
  }
  const expected = expectedFingerprints(known);
  db.exec("BEGIN IMMEDIATE");
  try {
    const appId = (db.prepare("PRAGMA application_id").get() as { application_id: number }).application_id;
    const objects = (db.prepare("SELECT count(*) n FROM sqlite_schema").get() as { n: number }).n;
    if (appId === 0) {
      if (objects !== 0) throw new Error("refusing to migrate an unrecognized non-empty database");
      db.exec(`PRAGMA application_id = ${APPLICATION_ID}`);
    } else if (appId !== APPLICATION_ID) {
      throw new Error("database application_id is not OpenDynamics");
    }
    const hasMeta = (db.prepare("SELECT count(*) n FROM sqlite_schema WHERE type='table' AND name='schema_migration'").get() as { n: number }).n === 1;
    if (appId === APPLICATION_ID && !hasMeta) throw new Error("identified database is missing migration metadata");
    if (!hasMeta) db.exec(META_DDL);
    const applied = db.prepare("SELECT seq, name, sha256 FROM schema_migration ORDER BY seq").all() as { seq: number; name: string; sha256: string }[];
    if (applied.length > known.length) throw new Error("database has migrations unknown to this build");
    applied.forEach((row, i) => {
      const k = known[i]!;
      if (row.seq !== i + 1) throw new Error(`migration history ordinal mismatch: seq ${row.seq}, expected ${i + 1}`);
      if (row.name !== k.name) throw new Error(`migration history mismatch at ${i}: applied ${row.name}, expected ${k.name}`);
      if (row.sha256 !== k.sha) throw new Error(`migration ${k.name} changed after being applied`);
    });
    const actual = schemaFingerprint(db);
    if (actual !== expected[applied.length]) throw new Error("actual schema does not match the recorded migration history");
    const ran: string[] = [];
    for (const [i, k] of known.slice(applied.length).entries()) {
      db.exec(k.sql);
      db.prepare("INSERT INTO schema_migration (seq, name, sha256) VALUES (?, ?, ?)").run(applied.length + i + 1, k.name, k.sha);
      ran.push(k.name);
    }
    if (schemaFingerprint(db) !== expected[known.length]) throw new Error("post-migration schema does not match expected fingerprint");
    if (db.prepare("PRAGMA foreign_key_check").all().length !== 0) throw new Error("foreign_key_check failed");
    const ic = db.prepare("PRAGMA integrity_check").all() as { integrity_check: string }[];
    if (ic.length !== 1 || ic[0]!.integrity_check !== "ok") throw new Error("integrity_check failed");
    db.exec("COMMIT");
    return ran;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

/** sqlite-schema-json-v1-sha256 compatible with PR #1's fingerprint algorithm. */
export function schemaFingerprint(db: DatabaseSync): string {
  const rows = db.prepare(
    "SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND sql IS NOT NULL",
  ).all() as { type: string; name: string; tbl_name: string; sql: string }[];
  const cmp = (a: string, b: string) => (Buffer.compare(Buffer.from(a), Buffer.from(b)));
  rows.sort((a, b) => cmp(a.type, b.type) || cmp(a.name, b.name));
  const json = JSON.stringify(rows.map((r) => [r.type, r.name, r.tbl_name, r.sql])).replace(/[\u007f-\uffff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
  return createHash("sha256").update(json).digest("hex");
}
