/**
 * Getting back in with no passkey and no email. The browser asks for a challenge; whoever can run a command on the
 * machine holding the books confirms it and is given a token; the same browser hands the token back and makes a new
 * passkey. Nothing is sent anywhere: custody of the data directory is the proof.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, existsSync, openSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { UserError } from "./books.ts";

const LASTS_MS = 10 * 60_000;
const OPEN = 100, OPEN_EACH = 3;

const hash = (v: string) => createHash("sha256").update(v).digest("hex");
const same = (value: string, hashed: string) => timingSafeEqual(Buffer.from(hash(value)), Buffer.from(hashed));

const fileIn = (dataDir: string) => join(dataDir, "recovery.sqlite");

/**
 * The server and the command are two processes. Each step is one transaction that holds the write lock from its first
 * read, so neither can write back what the other has removed; a process that dies lets go of it.
 */
function locked<T>(dataDir: string, now: number, work: (db: DatabaseSync) => T): T {
  closeSync(openSync(fileIn(dataDir), "a", 0o600));
  const db = new DatabaseSync(fileIn(dataDir));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("BEGIN IMMEDIATE");
    db.exec("CREATE TABLE IF NOT EXISTS request (challenge TEXT PRIMARY KEY, secret_hash TEXT NOT NULL, until INTEGER NOT NULL, who TEXT NOT NULL, token_hash TEXT) STRICT");
    db.prepare("DELETE FROM request WHERE until <= ?").run(now);
    const result = work(db);
    db.exec("COMMIT");
    return result;
  } finally { db.close(); } // what was not committed is undone
}

/** For the browser: `challenge` is read out to the machine; `secret` stays in the page, so a token alone is no use. */
export function openRequest(dataDir: string, who: string, now = Date.now()) {
  const challenge = randomBytes(6).toString("hex"), secret = randomBytes(32).toString("base64url");
  locked(dataDir, now, (db) => {
    const own = db.prepare("SELECT challenge FROM request WHERE who = ? ORDER BY rowid").all(who) as { challenge: string }[];
    if (own.length >= OPEN_EACH) db.prepare("DELETE FROM request WHERE challenge = ?").run(own[0]!.challenge);
    db.prepare("INSERT INTO request (challenge, secret_hash, until, who) VALUES (?, ?, ?, ?)").run(challenge, hash(secret), now + LASTS_MS, who);
    db.prepare("DELETE FROM request WHERE rowid NOT IN (SELECT rowid FROM request ORDER BY rowid DESC LIMIT ?)").run(OPEN);
  });
  return { challenge, secret, minutes: LASTS_MS / 60_000 };
}

/** The command on the machine. A second confirmation of the same challenge replaces the first one's token. */
export function confirmRequest(dataDir: string, challenge: string, now = Date.now()) {
  // A file made by another user could not be used by the server.
  const uid = process.getuid?.();
  if (uid !== undefined && statSync(dataDir).uid !== uid) throw new Error(`run this as the user who owns ${dataDir}`);
  return locked(dataDir, now, (db) => {
    const code = challenge.trim().toLowerCase();
    const request = db.prepare("SELECT who, until FROM request WHERE challenge = ?").get(code) as { who: string; until: number } | undefined;
    if (!request) throw new Error("no reset is waiting under that code: it may have expired. Start again in the browser");
    const token = randomBytes(16).toString("hex");
    db.prepare("UPDATE request SET token_hash = ? WHERE challenge = ?").run(hash(token), code);
    return { token, from: request.who, started: new Date(request.until - LASTS_MS).toISOString() };
  });
}

function mustMatch(db: DatabaseSync, secret: string, token: string): void {
  const waiting = db.prepare("SELECT secret_hash, token_hash FROM request").all() as { secret_hash: string; token_hash: string | null }[];
  const request = waiting.find((r) => same(secret, r.secret_hash));
  if (!request?.token_hash || !same(token.trim().toLowerCase(), request.token_hash)) throw new UserError("that confirmation does not match a waiting reset: check it, or start again", 403);
}

/** Refuses unless this browser's request was confirmed with this token. */
export const checkRequest = (dataDir: string, secret: string, token: string, now = Date.now()): void =>
  locked(dataDir, now, (db) => mustMatch(db, secret, token));

/** Spends the confirmation, and with it every other waiting reset, in one step. */
export const consumeRequest = (dataDir: string, secret: string, token: string, now = Date.now()): void =>
  locked(dataDir, now, (db) => { mustMatch(db, secret, token); db.exec("DELETE FROM request"); });

/** Ends every waiting reset. */
export function forgetRequests(dataDir: string): void {
  if (!existsSync(fileIn(dataDir))) return;
  try { locked(dataDir, Date.now(), (db) => db.exec("DELETE FROM request")); } catch (e) {
    // A file that is damaged (SQLITE_CORRUPT) or no database (SQLITE_NOTADB) holds nothing to keep, and must not stand
    // in the way of `reset-passkeys`. A lock that is merely held, or a disk that fails, is another matter.
    if (![11, 26].includes(((e as { errcode?: number }).errcode ?? 0) & 0xff)) throw e;
    rmSync(fileIn(dataDir));
  }
}
