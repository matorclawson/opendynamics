/**
 * Passkey (WebAuthn) sign-in for the one owner of these books, with node:crypto only.
 * The browser hands over the public key already encoded, so no attestation is parsed: what authorises an
 * enrollment is the one-time code printed in the owner's terminal.
 */
import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify, type KeyObject } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { IncomingMessage } from "node:http";
import { UserError } from "./books.ts";

const RP_ID = "localhost";
const CHALLENGE_MS = 5 * 60_000;
const SESSION_MS = 12 * 60 * 60_000;
const CODE_TRIES = 10;
// Authenticator data flags.
const PRESENT = 0x01, VERIFIED = 0x04, ATTESTED = 0x40;

type Credential = { id: string; publicKey: string; counter: number; added: string };
type Store = { userId: string; credentials: Credential[] };
type Ceremony = "webauthn.create" | "webauthn.get";
// A challenge to create is issued either against the setup code or against a signature just made.
type Purpose = "first" | "another" | "sign-in";
export type Response = { id: string; clientDataJSON: string; authenticatorData: string };
export type Assertion = Response & { signature: string };

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest();
const random = (bytes = 32) => randomBytes(bytes).toString("base64url");
const bytes = (v: string) => Buffer.from(v, "base64url");
const refuse = (why: string): never => { throw new UserError(why, 403); };

function publicKey(spki: string): KeyObject {
  let key: KeyObject;
  try { key = createPublicKey({ key: bytes(spki), format: "der", type: "spki" }); } catch { return refuse("that passkey's public key cannot be read"); }
  const es256 = key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails?.namedCurve === "prime256v1";
  if (!es256 && key.asymmetricKeyType !== "rsa") refuse("that passkey uses an unsupported algorithm");
  return key;
}

export class Passkeys {
  /** Printed by the server while no passkey is enrolled. */
  readonly setupCode = random(9);
  private wrongCodes = 0;
  private readonly file: string;
  private readonly challenges = new Map<string, { purpose: Purpose; until: number }>();
  private readonly sessions = new Map<string, { credential: string; until: number }>();
  private readonly now: () => number;

  constructor(dataDir: string, now: () => number = Date.now) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.file = join(dataDir, "passkeys.json");
    this.now = now;
    this.read(); // a damaged file stops the start: it must never read as "nobody is enrolled"
  }

  private read(): Store {
    let text: string;
    try { text = readFileSync(this.file, "utf8"); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return { userId: random(16), credentials: [] };
      throw e;
    }
    const store = JSON.parse(text) as Store;
    if (typeof store?.userId !== "string" || !Array.isArray(store.credentials)) throw new Error(`${this.file} is not a passkey file`);
    return store;
  }

  private write(store: Store): void {
    const next = `${this.file}.new`;
    writeFileSync(next, JSON.stringify(store, null, 1), { mode: 0o600 });
    renameSync(next, this.file);
  }

  get enrolled(): boolean {
    return this.read().credentials.length > 0;
  }

  private challenge(purpose: Purpose): string {
    for (const [c, v] of this.challenges) if (v.until < this.now()) this.challenges.delete(c);
    if (this.challenges.size >= 100) this.challenges.delete(this.challenges.keys().next().value!);
    const c = random();
    this.challenges.set(c, { purpose, until: this.now() + CHALLENGE_MS });
    return c;
  }

  private checkCode(code: string): void {
    if (this.enrolled) refuse("a passkey is already enrolled for these books");
    if (this.wrongCodes >= CODE_TRIES) refuse("too many wrong codes: restart OpenDynamics for a new one");
    if (!timingSafeEqual(sha256(code), sha256(this.setupCode))) {
      this.wrongCodes++;
      refuse("that is not the setup code shown in the terminal");
    }
  }

  enrollOptions(code: string) {
    this.checkCode(code);
    return { challenge: this.challenge("first"), rpId: RP_ID, userId: this.read().userId };
  }

  signInOptions() {
    return { challenge: this.challenge("sign-in"), rpId: RP_ID, credentials: this.read().credentials.map((c) => c.id) };
  }

  /** What both ceremonies must show: our challenge, used once, on our origin, by a user the authenticator verified. */
  private ceremony(purpose: Purpose, origin: string, response: Response) {
    const type: Ceremony = purpose === "sign-in" ? "webauthn.get" : "webauthn.create";
    const clientData = bytes(response.clientDataJSON);
    let client: { type?: unknown; challenge?: unknown; origin?: unknown; crossOrigin?: unknown };
    try { client = JSON.parse(clientData.toString("utf8")); } catch { return refuse("the passkey response cannot be read"); }
    const issued = this.challenges.get(String(client?.challenge));
    this.challenges.delete(String(client?.challenge));
    if (!issued || issued.purpose !== purpose || issued.until < this.now()) refuse("that request has expired: try again");
    if (client.type !== type || client.origin !== origin || client.crossOrigin === true) refuse("the passkey response is for another site");
    const data = bytes(response.authenticatorData);
    if (data.length < 37 || !data.subarray(0, 32).equals(sha256(RP_ID))) refuse("the passkey response is for another site");
    const flags = data[32]!;
    if (!(flags & PRESENT) || !(flags & VERIFIED)) refuse("the passkey did not verify who you are");
    return { clientData, data, flags, counter: data.readUInt32BE(33) };
  }

  private created(purpose: "first" | "another", origin: string, response: Response & { publicKey: string }): Credential {
    const { data, flags, counter } = this.ceremony(purpose, origin, response);
    // Attested data: 16 bytes of authenticator model, then the credential id with its length.
    const id = flags & ATTESTED && data.length >= 55 ? data.subarray(55, 55 + data.readUInt16BE(53)) : Buffer.alloc(0);
    if (!id.length || id.toString("base64url") !== response.id) refuse("the passkey response names another passkey");
    publicKey(response.publicKey);
    return { id: response.id, publicKey: response.publicKey, counter, added: new Date(this.now()).toISOString() };
  }

  enroll(code: string, origin: string, response: Response & { publicKey: string }): string {
    this.checkCode(code);
    const credential = this.created("first", origin, response);
    this.write({ userId: this.read().userId, credentials: [credential] });
    return this.session(credential.id);
  }

  /** The signature of an enrolled passkey, made now. Returns that passkey's id. */
  private assert(origin: string, response: Assertion): string {
    const { clientData, data, counter } = this.ceremony("sign-in", origin, response);
    const store = this.read();
    const credential = store.credentials.find((c) => c.id === response.id) ?? refuse("that passkey is not enrolled for these books");
    if (!verify("sha256", Buffer.concat([data, sha256(clientData)]), publicKey(credential.publicKey), bytes(response.signature)))
      refuse("the passkey signature does not verify");
    // Synced passkeys always report zero; a counter that is used must only move forward.
    if ((counter || credential.counter) && counter <= credential.counter) refuse("this passkey may have been copied: its use counter went backwards");
    credential.counter = counter;
    this.write(store);
    return credential.id;
  }

  signIn(origin: string, response: Assertion): string {
    return this.session(this.assert(origin, response));
  }

  list(): { id: string; added: string }[] {
    return this.read().credentials.map(({ id, added }) => ({ id, added }));
  }

  // Changing who can sign in takes a fresh signature: a session alone is not enough to leave a key behind.
  addOptions(origin: string, proof: Assertion) {
    this.assert(origin, proof);
    const store = this.read();
    return { challenge: this.challenge("another"), rpId: RP_ID, userId: store.userId, credentials: store.credentials.map((c) => c.id) };
  }

  add(origin: string, response: Response & { publicKey: string }): void {
    const credential = this.created("another", origin, response);
    const store = this.read();
    if (store.credentials.some((c) => c.id === credential.id)) refuse("that passkey is already enrolled");
    this.write({ userId: store.userId, credentials: [...store.credentials, credential] });
  }

  remove(origin: string, id: string, proof: Assertion): void {
    this.assert(origin, proof);
    const store = this.read();
    const left = store.credentials.filter((c) => c.id !== id);
    if (left.length === store.credentials.length) refuse("that passkey is not enrolled for these books");
    if (!left.length) refuse("the last passkey stays: add another before removing this one");
    this.write({ userId: store.userId, credentials: left });
  }

  private session(credential: string): string {
    const id = random();
    this.sessions.set(id, { credential, until: this.now() + SESSION_MS });
    return id;
  }

  private sessionIds(req: IncomingMessage, appPort: number): string[] {
    const name = `od_session_${appPort}=`;
    return (req.headers.cookie ?? "").split("; ").filter((c) => c.startsWith(name)).map((c) => c.slice(name.length));
  }

  signOut(req: IncomingMessage, appPort: number): string {
    for (const id of this.sessionIds(req, appPort)) this.sessions.delete(id);
    return `od_session_${appPort}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
  }

  /** Cookies ignore ports, so the name carries the app's: two sets of books do not sign each other out. */
  cookie(appPort: number, session: string): string {
    return `od_session_${appPort}=${session}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}`;
  }

  signedIn(req: IncomingMessage, appPort: number): boolean {
    // A session ends with the passkey that opened it: removing it, or a reset, signs it out.
    return this.sessionIds(req, appPort).some((id) => {
      const s = this.sessions.get(id);
      return s !== undefined && s.until > this.now() && this.read().credentials.some((c) => c.id === s.credential);
    });
  }
}
