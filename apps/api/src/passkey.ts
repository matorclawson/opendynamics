/**
 * Passkey (WebAuthn) sign-in for the one owner of these books, with node:crypto only.
 * The browser hands over the public key already encoded, so no attestation is parsed: what authorises an
 * enrollment is the one-time code printed in the owner's terminal.
 */
import { createHash, createHmac, createPublicKey, randomBytes, timingSafeEqual, verify, type KeyObject } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { IncomingMessage } from "node:http";
import { UserError } from "./books.ts";
import { confirmRequest, checkRequest, consumeRequest, forgetRequests, openRequest } from "./recovery.ts";

const CHALLENGE_MS = 5 * 60_000;
const SESSION_MS = 12 * 60 * 60_000;
const CODE_TRIES = 10;
// Challenges waiting for an answer, in all and for one caller from outside.
const OPEN = 1000, OPEN_EACH = 5, PROTECTED = 64;
// Authenticator data flags.
const PRESENT = 0x01, VERIFIED = 0x04, ATTESTED = 0x40;

type Credential = { id: string; publicKey: string; counter: number; added: string; name: string };
/** A change to who can sign in or what they are called, naming the passkey that allowed it. */
export type Change = { at: string; event: string; by: string; [detail: string]: string };
// Kept with the passkeys, so a change and its record are written as one or not at all.
type Store = { offline?:string[]; userId: string; credentials: Credential[]; username?: string; history?: Change[] };
const KEPT = 500;
type Ceremony = "webauthn.create" | "webauthn.get";
// A challenge to create is issued either against the setup code or against a signature just made.
type Purpose = "first" | "another" | "recovery" | "sign-in";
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

const named = (name: string): string => {
  if (!name || name.length > 40) throw new UserError("name the passkey in 1 to 40 characters");
  return name;
};

export class Passkeys {
  /** Printed by the server while no passkey is enrolled. */
  readonly setupCode = random(9);
  // By caller, so that a stranger's wrong guesses do not lock the owner out. Local use is the one caller "".
  private readonly wrongCodes = new Map<string, number>();
  private readonly file: string;
  private readonly challenges = new Map<string, { purpose: Purpose; until: number; who: string; by: string; protected: boolean }>();
  private readonly refs = new Map<string,string>();
  private readonly sessions = new Map<string, { credential: string; until: number; ref: string }>();
  private readonly viewSecret = randomBytes(32);
  private readonly now: () => number;

  private readonly rpId: string;

  /** `rpId` is the name in the address these books are used at: a passkey made for one name signs in at no other. */
  constructor(dataDir: string, now: () => number = Date.now, rpId = "localhost") {
    this.rpId = rpId;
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

  private change(store: Store, event: string, by: string, detail: Record<string, string> = {}): void {
    const entry: Change = { at: new Date(this.now()).toISOString(), event, by, ...detail };
    this.write({ ...store, history: [...(store.history ?? []), entry].slice(-KEPT) });
  }

  /** Oldest first. */
  get history(): Change[] {
    return this.read().history ?? [];
  }

  /**
   * `opendynamics reset-passkeys`, from the machine itself: every passkey goes, what has happened stays. A file that
   * cannot be read is removed, as there is nothing in it to keep.
   */
  static reset(dataDir: string, now: () => number = Date.now): void {
    forgetRequests(dataDir);
    let passkeys: Passkeys, store: Store;
    try { passkeys = new Passkeys(dataDir, now); store = passkeys.read(); } catch { rmSync(join(dataDir, "passkeys.json"), { force: true }); return; }
    passkeys.change({ ...store, offline:[], credentials: [] }, "passkeys removed from the machine", "");
  }

  /** The name the owner chose to be shown, if any. */
  get username(): string | undefined {
    return this.read().username;
  }

  get enrolled(): boolean {
    return this.read().credentials.length > 0;
  }

  private challenge(purpose: Purpose, who = "", by = "", protectedSlot = purpose !== "sign-in" || !!by): string {
    for (const [c, v] of this.challenges) if (v.until < this.now()) this.challenges.delete(c);
    // Public sign-in requests cannot evict protected challenges.
    const pool = [...this.challenges].filter(([,v])=>v.protected===protectedSlot);
    const own = who ? pool.filter(([, v]) => v.who === who) : [];
    if (own.length >= OPEN_EACH) this.challenges.delete(own[0]![0]);
    else if(pool.length >= (protectedSlot ? PROTECTED : OPEN))this.challenges.delete(pool[0]![0]);
    const c = random();
    this.challenges.set(c, { purpose, until: this.now() + CHALLENGE_MS, who, by, protected:protectedSlot });
    return c;
  }

  private checkCode(code: string, who: string): void {
    if (this.enrolled) refuse("a passkey is already enrolled for these books");
    const wrong = this.wrongCodes.get(who) ?? 0;
    if (wrong >= CODE_TRIES) refuse("too many wrong codes: restart OpenDynamics for a new one");
    if (!timingSafeEqual(sha256(code), sha256(this.setupCode))) {
      this.wrongCodes.set(who, wrong + 1);
      refuse("that is not the setup code shown in the terminal");
    }
  }

  enrollOptions(code: string, who = "") {
    this.checkCode(code, who);
    return { challenge: this.challenge("first", who), rpId: this.rpId, userId: this.read().userId };
  }

  signInOptions(who = "",authenticated=false) {
    return { challenge: this.challenge("sign-in", who,"",authenticated), rpId: this.rpId, credentials: this.read().credentials.map((c) => c.id) };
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
    if (data.length < 37 || !data.subarray(0, 32).equals(sha256(this.rpId))) refuse("the passkey response is for another site");
    const flags = data[32]!;
    if (!(flags & PRESENT) || !(flags & VERIFIED)) refuse("the passkey did not verify who you are");
    return { clientData, data, flags, counter: data.readUInt32BE(33), by: issued!.by };
  }

  private created(purpose: "first" | "another" | "recovery", origin: string, response: Response & { publicKey: string }, name: string): { credential: Credential; by: string } {
    const { data, flags, counter, by } = this.ceremony(purpose, origin, response);
    // Attested data: 16 bytes of authenticator model, then the credential id with its length.
    const id = flags & ATTESTED && data.length >= 55 ? data.subarray(55, 55 + data.readUInt16BE(53)) : Buffer.alloc(0);
    if (!id.length || id.toString("base64url") !== response.id) refuse("the passkey response names another passkey");
    publicKey(response.publicKey);
    return { credential: { id: response.id, publicKey: response.publicKey, counter, added: new Date(this.now()).toISOString(), name }, by };
  }

  enroll(code: string, origin: string, response: Response & { publicKey: string }, name: string, who = ""): string {
    this.checkCode(code, who);
    const { credential } = this.created("first", origin, response, named(name.trim() || "First passkey"));
    this.change({ ...this.read(), offline:[], credentials: [credential] }, "passkey added", credential.id, { passkey: credential.id, name: credential.name });
    return this.session(credential.id);
  }

  // Recovery: see recovery.ts. There is nothing to recover before the first passkey, which the setup code makes.
  makeOffline(req:IncomingMessage,origin:string,proof:Assertion){
    if(this.identityBinding())refuse("OpenPassword is enabled");
    const by=this.confirm(origin,proof,"offline-codes",req);
    const codes=Array.from({length:8},()=>"od1."+random(24));
    this.change({...this.read(),offline:codes.map(c=>sha256(c).toString("hex"))},"offline codes replaced",by);
    return {codes};
  }
  redeemOffline(code:string,challenge:string,secret:string){
    const store=this.read();
    const candidate=sha256(code);
    const remaining=(store.offline??[]).filter(x=>!timingSafeEqual(candidate,Buffer.from(x,"hex")));
    if(!this.enrolled||this.identityBinding()||remaining.length===(store.offline??[]).length)refuse("invalid offline code");
    const token=confirmRequest(dirname(this.file),challenge,this.now()).token;
    checkRequest(dirname(this.file),secret,token,this.now());
    this.change({...store,offline:remaining},"offline code spent","");
    return {token};
  }
  recoveryStart(who = "") {
    if (!this.enrolled) refuse("no passkey is enrolled yet: use the setup code");
    return openRequest(dirname(this.file), who, this.now());
  }

  recoveryOptions(secret: string, token: string, who = "") {
    checkRequest(dirname(this.file), secret, token, this.now());
    return { challenge: this.challenge("recovery", who), rpId: this.rpId, userId: this.read().userId };
  }

  /** The new passkey replaces every old one, so a lost or stolen device signs in no longer. */
  recover(secret: string, token: string, origin: string, response: Response & { publicKey: string }, name: string): string {
    checkRequest(dirname(this.file), secret, token, this.now());
    const { credential } = this.created("recovery", origin, response, named(name.trim() || "Recovered passkey"));
    // Spent and everyone signed out before the new passkey is written: a failure or a crash from here on leaves the old
    // passkeys and nothing to replay.
    consumeRequest(dirname(this.file), secret, token, this.now());
    this.sessions.clear();this.refs.clear();
    this.challenges.clear(); // nothing begun before this can be finished
    this.change({ ...this.read(), offline:[], credentials: [credential] }, "sign-in recovered from the machine", "", { passkey: credential.id, name: credential.name });
    return this.session(credential.id);
  }

  /** The signature of an enrolled passkey, made now. Returns that passkey's id. */
  private assert(origin: string, response: Assertion, binding=""): string {
    const { clientData, data, counter, by } = this.ceremony("sign-in", origin, response);
    if(!timingSafeEqual(sha256(by),sha256(binding)))refuse("incorrect challenge purpose");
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

  /** `current` marks the passkey the asking session was opened with. */
  list(req: IncomingMessage): { id: string; name: string; added: string; current: boolean }[] {
    const own = this.live(this.token(req))?.credential;
    return this.read().credentials.map(({ id, name, added }) => ({ id, name, added, current: id === own }));
  }

  // Changing who can sign in takes a fresh signature: a session alone is not enough to leave a key behind.
  addOptions(origin: string, proof: Assertion) {
    // The passkey that allowed it is remembered with the challenge, for the record of what gets added.
    const by = this.assert(origin, proof);
    const store = this.read();
    return { challenge: this.challenge("another", "", by), rpId: this.rpId, userId: store.userId, credentials: store.credentials.map((c) => c.id) };
  }

  add(origin: string, response: Response & { publicKey: string }, name: string): void {
    const { credential, by } = this.created("another", origin, response, named(name.trim()));
    const store = this.read();
    if (store.credentials.some((c) => c.id === credential.id)) refuse("that passkey is already enrolled");
    this.change({ ...store, credentials: [...store.credentials, credential] }, "passkey added", by, { passkey: credential.id, name: credential.name });
  }

  remove(origin: string, id: string, proof: Assertion): void {
    const by = this.assert(origin, proof);
    const store = this.read();
    const left = store.credentials.filter((c) => c.id !== id);
    if (left.length === store.credentials.length) refuse("that passkey is not enrolled for these books");
    if (!left.length) refuse("the last passkey stays: add another before removing this one");
    this.change({ ...store, credentials: left }, "passkey removed", by, { passkey: id });
  }

  rename(origin: string, id: string, name: string, proof: Assertion): void {
    const by = this.assert(origin, proof);
    const next = named(name.trim());
    const store = this.read();
    const credential = store.credentials.find((c) => c.id === id) ?? refuse("that passkey is not enrolled for these books");
    credential.name = next;
    this.change(store, "passkey renamed", by, { passkey: id, name: next });
  }

  /** Asking the server to upgrade itself takes a fresh signature too. */
  approveUpgrade(origin: string, proof: Assertion): void {
    const by = this.assert(origin, proof);
    this.change(this.read(), "upgrade asked for", by);
  }

  setUsername(origin: string, username: string, proof: Assertion): void {
    const by = this.assert(origin, proof);
    const next = username.trim();
    if (!next || next.length > 40 || /\p{Cc}|\p{Cf}/u.test(next)) throw new UserError("choose a name of 1 to 40 visible characters");
    this.change({ ...this.read(), username: next }, "name changed", by, { name: next });
  }

  /**
   * The session is a token the page keeps in its origin's storage and sends as a header. Not a cookie: a
   * browser sends those to every program listening on localhost, whatever its port.
   */
  private session(credential: string): string {
    for (const [token, s] of this.sessions) if (s.until <= this.now()) this.dropSession(token);
    const token = random();
    const key=sha256(token).toString("hex"),ref=random(16);
    this.sessions.set(key,{credential,until:this.now()+SESSION_MS,ref});
    this.refs.set(ref,key);
    return token;
  }

  // A session ends with the passkey that opened it: removing it, or a reset, signs it out.
  identityBinding:()=>string=()=>"";
  invalidate(){this.sessions.clear();this.refs.clear();this.challenges.clear()}
  federated(binding:string){
    if(!binding||binding!==this.identityBinding())refuse("invalid identity");
    return this.session("oidc:"+binding);
  }
  private live(token: string) {
    return token?this.liveDigest(sha256(token).toString("hex")):undefined;
  }
  private dropSession(key:string){
    const session=this.sessions.get(key);
    if(session)this.refs.delete(session.ref);
    this.sessions.delete(key);
  }
  private liveDigest(key:string){
    const s=this.sessions.get(key);
    if(!s||s.until<=this.now())return;
    const binding=this.identityBinding();
    return (binding?s.credential==="oidc:"+binding:this.read().credentials.some((c)=>c.id===s.credential))?s:undefined;
  }

  private token(req: IncomingMessage): string {
    return /^Bearer ([A-Za-z0-9_-]+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "";
  }

  signedIn(req: IncomingMessage): boolean {
    return this.live(this.token(req)) !== undefined;
  }

  sessionCheck(req:IncomingMessage) {
    const token=this.token(req);
    return ()=>Boolean(this.live(token));
  }
  boundOptions(context:string,req:IncomingMessage){
    const by=sha256(JSON.stringify([context,this.token(req)])).toString("hex");
    return {challenge:this.challenge("sign-in","",by),rpId:this.rpId,credentials:this.read().credentials.map(c=>c.id)};
  }
  confirm(origin:string,proof:Assertion,context:string,req:IncomingMessage){
    if(!this.signedIn(req))refuse("sign in first");
    return this.assert(origin,proof,sha256(JSON.stringify([context,this.token(req)])).toString("hex"));
  }

  signOut(req: IncomingMessage): void {
    this.dropSession(sha256(this.token(req)).toString("hex"));
  }

  private viewMac(ref: string, path: string): string {
    return createHmac("sha256", this.viewSecret).update(`${ref} ${path}`).digest("base64url");
  }

  /**
   * An original is framed and opened by address, which carries no header. This key, in the address, reads that
   * one document for as long as the session asking for it lasts, and does nothing else.
   */
  viewKey(req: IncomingMessage, path: string): string {
    const s = this.live(this.token(req));
    return s ? `${s.ref}.${this.viewMac(s.ref, path)}` : "";
  }

  mayView(key: string, path: string): boolean {
    if(key.split(".").length!==2)return false;
    const [ref = "", mac = ""] = key.split(".");
    const token = this.refs.get(ref);
    return token !== undefined && this.liveDigest(token) !== undefined && timingSafeEqual(sha256(mac), sha256(this.viewMac(ref, path)));
  }
}
