/**
 * Getting back in with no passkey and no email. The browser asks for a challenge; whoever can run a command on the
 * machine holding the books confirms it and is given a token; the same browser hands the token back and makes a new
 * passkey. Nothing is sent anywhere: custody of the data directory is the proof.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { UserError } from "./books.ts";

const LASTS_MS = 10 * 60_000;
const OPEN = 100, OPEN_EACH = 3;

type Request = { challenge: string; secretHash: string; until: number; who: string; tokenHash?: string };

const hash = (v: string) => createHash("sha256").update(v).digest("hex");
const same = (value: string, hashed: string) => timingSafeEqual(Buffer.from(hash(value)), Buffer.from(hashed));

const fileIn = (dataDir: string) => join(dataDir, "recovery.json");

// The server and the command are two processes: what one writes, the other reads whole.
function read(dataDir: string, now: number): Request[] {
  let text: string;
  try { text = readFileSync(fileIn(dataDir), "utf8"); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  return (JSON.parse(text) as Request[]).filter((r) => r.until > now);
}
function write(dataDir: string, requests: Request[]): void {
  const next = `${fileIn(dataDir)}.${randomBytes(4).toString("hex")}`;
  writeFileSync(next, JSON.stringify(requests), { mode: 0o600 });
  renameSync(next, fileIn(dataDir));
}

/** For the browser: `challenge` is read out to the machine; `secret` stays in the page, so a token alone is no use. */
export function openRequest(dataDir: string, who: string, now = Date.now()) {
  let requests = read(dataDir, now);
  const own = requests.filter((r) => r.who === who);
  if (own.length >= OPEN_EACH) requests = requests.filter((r) => r !== own[0]);
  const challenge = randomBytes(6).toString("hex"), secret = randomBytes(32).toString("base64url");
  write(dataDir, [...requests, { challenge, secretHash: hash(secret), until: now + LASTS_MS, who }].slice(-OPEN));
  return { challenge, secret, minutes: LASTS_MS / 60_000 };
}

/** The command on the machine. A second confirmation of the same challenge replaces the first one's token. */
export function confirmRequest(dataDir: string, challenge: string, now = Date.now()) {
  // A file written by another user could not be read back by the server.
  const uid = process.getuid?.();
  if (uid !== undefined && statSync(dataDir).uid !== uid) throw new Error(`run this as the user who owns ${dataDir}`);
  const requests = read(dataDir, now);
  const request = requests.find((r) => r.challenge === challenge.trim().toLowerCase());
  if (!request) throw new Error("no reset is waiting under that code: it may have expired. Start again in the browser");
  const token = randomBytes(16).toString("hex");
  request.tokenHash = hash(token);
  write(dataDir, requests);
  return { token, from: request.who, started: new Date(request.until - LASTS_MS).toISOString() };
}

/** Refuses unless this browser's request was confirmed with this token. */
export function checkRequest(dataDir: string, secret: string, token: string, now = Date.now()): void {
  const request = read(dataDir, now).find((r) => same(secret, r.secretHash));
  if (!request?.tokenHash || !same(token.trim().toLowerCase(), request.tokenHash)) throw new UserError("that confirmation does not match a waiting reset: check it, or start again", 403);
}

/** A recovery that succeeded ends every other one. */
export const forgetRequests = (dataDir: string): void => rmSync(fileIn(dataDir), { force: true });
