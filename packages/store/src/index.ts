import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const DIR = fileURLToPath(new URL("../migrations/", import.meta.url));

export function openDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys = ON");
  return db;
}

/** Applies pending migrations in order, each in one transaction; records name + sha256. */
export function migrate(db: DatabaseSync, dir: string = DIR): string[] {
  db.exec("CREATE TABLE IF NOT EXISTS schema_migration (name TEXT PRIMARY KEY, sha256 TEXT NOT NULL) STRICT");
  const applied = new Map(
    (db.prepare("SELECT name, sha256 FROM schema_migration").all() as { name: string; sha256: string }[]).map((r) => [r.name, r.sha256]),
  );
  const ran: string[] = [];
  for (const name of readdirSync(dir).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort()) {
    const sql = readFileSync(dir + name, "utf8");
    const sha = createHash("sha256").update(sql).digest("hex");
    const prev = applied.get(name);
    if (prev !== undefined) {
      if (prev !== sha) throw new Error(`migration ${name} changed after being applied`);
      continue;
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(sql);
      db.prepare("INSERT INTO schema_migration (name, sha256) VALUES (?, ?)").run(name, sha);
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
    ran.push(name);
  }
  return ran;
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
