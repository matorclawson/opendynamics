import test from "node:test";
import assert from "node:assert/strict";
import { openDatabase, migrate, schemaFingerprint } from "../src/index.ts";

const H1 = "a".repeat(64), H2 = "b".repeat(64);
function fresh() {
  const db = openDatabase(":memory:");
  migrate(db);
  db.exec("PRAGMA recursive_triggers = OFF");
  db.exec("INSERT INTO company VALUES ('c1','SGD'),('c2','SGD')");
  db.prepare("INSERT INTO document VALUES ('c1','d1',?, 'application/pdf', 10, 't')").run(H1);
  return db;
}
const doc = (db: ReturnType<typeof fresh>, verb: string, co: string, id: string, sha: string) =>
  db.prepare(`${verb} INTO document VALUES (?,?,?, 'application/pdf', 99, 't2')`).run(co, id, sha);

test("migrate is idempotent, fingerprint stable, FK enforced", () => {
  const db = openDatabase(":memory:");
  assert.deepEqual(migrate(db), ["0001_documents.sql"]);
  const f = schemaFingerprint(db);
  assert.deepEqual(migrate(db), []);
  assert.equal(schemaFingerprint(db), f);
  assert.throws(() => db.prepare("INSERT INTO document VALUES ('nope','d',?, 'image/png',1,'t')").run(H1));
});
test("INSERT OR REPLACE rejected on id and sha256 conflicts with recursive triggers off", () => {
  const db = fresh();
  assert.throws(() => doc(db, "INSERT OR REPLACE", "c1", "d1", H2), /already exists/);
  assert.throws(() => doc(db, "INSERT OR REPLACE", "c1", "d9", H1), /already exists/);
  assert.throws(() => doc(db, "INSERT OR IGNORE", "c1", "d1", H2), /already exists/);
  assert.equal((db.prepare("SELECT size FROM document WHERE id='d1'").get() as { size: number }).size, 10);
});
test("UPDATE OR REPLACE and DELETE rejected; other company unaffected", () => {
  const db = fresh();
  doc(db, "INSERT", "c2", "d1", H1);
  assert.throws(() => db.exec("UPDATE OR REPLACE document SET sha256 = '" + H2 + "' WHERE company_id='c1'"), /immutable/);
  assert.throws(() => db.exec("DELETE FROM document"), /immutable/);
  assert.throws(() => db.exec("INSERT OR REPLACE INTO company VALUES ('c1','USD')"), /already exists/);
  assert.equal((db.prepare("SELECT count(*) n FROM document").get() as { n: number }).n, 2);
});
test("changed applied migration is detected", () => {
  const db = openDatabase(":memory:");
  migrate(db);
  db.prepare("UPDATE schema_migration SET sha256 = 'x'").run();
  assert.throws(() => migrate(db), /changed after/);
});
