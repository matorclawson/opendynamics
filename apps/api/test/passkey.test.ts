import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { Books } from "../src/books.ts";
import { Passkeys } from "../src/passkey.ts";
import { confirmRequest } from "../src/recovery.ts";
import { createApp, createPreview } from "../src/server.ts";
import { installation, note } from "../src/install.ts";

const sha256 = (v: string | Buffer) => createHash("sha256").update(v).digest();
const b64 = (v: string | Buffer) => Buffer.from(v).toString("base64url");

/** A software authenticator: the bytes a browser would hand over. `over` bends one of them. */
function authenticator(type: "ec" | "rsa" = "ec") {
  const keys = type === "ec" ? generateKeyPairSync("ec", { namedCurve: "prime256v1" }) : generateKeyPairSync("rsa", { modulusLength: 2048 });
  const id = randomBytes(16);
  type Over = { origin?: string; type?: string; rp?: string; flags?: number; counter?: number; challenge?: string };
  const client = (kind: string, challenge: string, origin: string, o: Over) =>
    Buffer.from(JSON.stringify({ type: o.type ?? kind, challenge: o.challenge ?? challenge, origin: o.origin ?? origin }));
  const data = (flags: number, o: Over, tail = Buffer.alloc(0)) => {
    const head = Buffer.alloc(5);
    head[0] = o.flags ?? flags;
    head.writeUInt32BE(o.counter ?? 0, 1);
    return Buffer.concat([sha256(o.rp ?? "localhost"), head, tail]);
  };
  return {
    id: b64(id),
    create(challenge: string, origin: string, o: Over = {}) {
      const length = Buffer.alloc(2);
      length.writeUInt16BE(id.length);
      return { id: b64(id), publicKey: b64(keys.publicKey.export({ type: "spki", format: "der" })),
        clientDataJSON: b64(client("webauthn.create", challenge, origin, o)),
        authenticatorData: b64(data(0x45, o, Buffer.concat([Buffer.alloc(16), length, id]))) };
    },
    get(challenge: string, origin: string, o: Over = {}) {
      const clientData = client("webauthn.get", challenge, origin, o), authData = data(0x05, o);
      return { id: b64(id), clientDataJSON: b64(clientData), authenticatorData: b64(authData),
        signature: b64(sign("sha256", Buffer.concat([authData, sha256(clientData)]), keys.privateKey)) };
    },
  };
}

async function start(t: { after(fn: () => void): void }, now?: () => number, installed = false) {
  const dir = mkdtempSync(join(tmpdir(), "od-passkey-"));
  const books = new Books(dir), passkeys = new Passkeys(dir, now);
  let port = 0;
  const preview = createPreview(books, () => port, passkeys);
  await new Promise<void>((ok) => preview.listen(0, "127.0.0.1", ok));
  const previewPort = (preview.address() as AddressInfo).port;
  const app = createApp(books, () => previewPort, undefined, undefined, passkeys, undefined, undefined, installed ? installation(dir, dir) : undefined);
  await new Promise<void>((ok) => app.listen(0, "127.0.0.1", ok));
  port = (app.address() as AddressInfo).port;
  t.after(() => { app.close(); preview.close(); books.close(); rmSync(dir, { recursive: true, force: true }); });
  type Result = { status: number; json: any; headers: Record<string, any>; token: string };
  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}, to = port) =>
    new Promise<Result>((ok, fail) => {
      const req = request({ host: "127.0.0.1", port: to, method, path, headers: { host: `localhost:${to}`, "x-opendynamics": "1", ...(body === undefined || Buffer.isBuffer(body) ? {} : { "content-type": "application/json" }), ...headers } }, (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => done({ status: res.statusCode!, headers: res.headers, token: "",
          json: String(res.headers["content-type"]).startsWith("application/json") ? JSON.parse(text) : text }));
      }).on("error", fail);
      const done = (r: Result) => ok({ ...r, token: r.json?.token ?? "" });
      req.end(body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body));
    });
  return { dir, books, passkeys, call, port, previewPort, origin: `http://localhost:${port}` };
}

async function enrolled(s: Awaited<ReturnType<typeof start>>, key = authenticator(), name = "") {
  const code = s.passkeys.setupCode;
  const { challenge } = (await s.call("POST", "/api/auth/enroll-options", { code })).json;
  const res = await s.call("POST", "/api/auth/enroll", { code, name, ...key.create(challenge, s.origin) });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.headers["set-cookie"], undefined);
  return { key, token: res.token };
}
const as = (token: string) => ({ authorization: `Bearer ${token}` });
const signInChallenge = async (s: Awaited<ReturnType<typeof start>>) => (await s.call("POST", "/api/auth/sign-in-options", {})).json.challenge as string;

test("without a session the books are closed: every read, every write and the originals", async (t) => {
  const s = await start(t);
  const { id } = s.books.addDocument(Buffer.from("%PDF-1.4\nx"));
  for (const path of ["/api/config", "/api/accounts", "/api/documents", "/api/bank", "/api/trial-balance", "/api/reports/pack.zip?from=2026-01-01&to=2026-12-31"])
    assert.equal((await s.call("GET", path)).status, 401, path);
  assert.equal((await s.call("POST", "/api/documents", Buffer.from("%PDF-1.4\ny"))).status, 401);
  assert.equal((await s.call("GET", `/documents/${id}`, undefined, {}, s.previewPort)).status, 401);
  assert.equal(s.books.documents().length, 1);
  assert.deepEqual((await s.call("GET", "/api/auth")).json, { enrolled: false, signedIn: false });
  assert.equal((await s.call("GET", "/health")).status, 200);
  assert.equal((await s.call("GET", "/shell/signin.js")).status, 200);
});

test("a page asked for by address is sent to localhost, where the passkey lives", async (t) => {
  const s = await start(t);
  const res = await s.call("GET", "/bank?row=x", undefined, { host: `127.0.0.1:${s.port}`, accept: "text/html" });
  assert.equal(res.status, 302);
  assert.equal(res.headers["location"], `http://localhost:${s.port}/bank?row=x`);
});

test("enrolling needs the terminal's code, once, and signs the owner in", async (t) => {
  const s = await start(t);
  assert.equal((await s.call("POST", "/api/auth/enroll-options", { code: "guess" })).status, 403);
  assert.equal(s.passkeys.enrolled, false);
  const { token } = await enrolled(s);
  assert.equal((await s.call("GET", "/api/documents", undefined, as(token))).status, 200);
  assert.equal(statSync(join(s.dir, "passkeys.json")).mode & 0o777, 0o600);
  // The code is spent: nobody can add a second passkey with it.
  assert.equal((await s.call("POST", "/api/auth/enroll-options", { code: s.passkeys.setupCode })).status, 403);
});

test("ten wrong codes stop enrollment until a restart", async (t) => {
  const s = await start(t);
  for (let i = 0; i < 10; i++) await s.call("POST", "/api/auth/enroll-options", { code: "guess" });
  assert.equal((await s.call("POST", "/api/auth/enroll-options", { code: s.passkeys.setupCode })).status, 403);
});

test("signing in takes the enrolled key, on this site, with the user verified", async (t) => {
  for (const type of ["ec", "rsa"] as const) {
    const s = await start(t);
    const { key } = await enrolled(s, authenticator(type));
    const good = await s.call("POST", "/api/auth/sign-in", key.get(await signInChallenge(s), s.origin));
    assert.equal(good.status, 200, type);
    assert.equal((await s.call("GET", "/api/documents", undefined, as(good.token))).status, 200);
    const bad = {
      "another site": { origin: `http://localhost:${s.previewPort}` },
      "another relying party": { rp: "example.com" },
      "no user verification": { flags: 0x01 },
      "an enrollment response": { type: "webauthn.create" },
      "a challenge never issued": { challenge: "made-up" },
    };
    for (const [name, over] of Object.entries(bad))
      assert.equal((await s.call("POST", "/api/auth/sign-in", key.get(await signInChallenge(s), s.origin, over))).status, 403, name);
    const stranger = authenticator(type).get(await signInChallenge(s), s.origin);
    assert.equal((await s.call("POST", "/api/auth/sign-in", { ...stranger, id: key.id })).status, 403, "another key");
  }
});

test("a response cannot be replayed, and a used counter must move forward", async (t) => {
  const s = await start(t);
  const { key } = await enrolled(s);
  const once = key.get(await signInChallenge(s), s.origin, { counter: 5 });
  assert.equal((await s.call("POST", "/api/auth/sign-in", once)).status, 200);
  assert.equal((await s.call("POST", "/api/auth/sign-in", once)).status, 403);
  assert.equal((await s.call("POST", "/api/auth/sign-in", key.get(await signInChallenge(s), s.origin, { counter: 5 }))).status, 403);
  assert.equal((await s.call("POST", "/api/auth/sign-in", key.get(await signInChallenge(s), s.origin, { counter: 6 }))).status, 200);
});

test("sessions and challenges run out", async (t) => {
  let clock = 0;
  const s = await start(t, () => clock);
  const { key, token } = await enrolled(s);
  clock = 13 * 60 * 60_000;
  assert.equal((await s.call("GET", "/api/documents", undefined, as(token))).status, 401);
  const late = await signInChallenge(s);
  clock += 6 * 60_000;
  assert.equal((await s.call("POST", "/api/auth/sign-in", key.get(late, s.origin))).status, 403);
});

test("a damaged passkey file stops the start; it never reads as nobody enrolled", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "od-passkey-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "passkeys.json"), "{}");
  assert.throws(() => new Passkeys(dir), /not a passkey file/);
});

test("another passkey takes a fresh signature; removing one ends its sessions; the last one stays", async (t) => {
  const s = await start(t);
  const { key: first, token } = await enrolled(s);
  const post = (path: string, body: unknown, c = token) => s.call("POST", path, body, as(c));
  const proof = async (k = first) => k.get(await signInChallenge(s), s.origin);
  const second = authenticator();
  assert.equal((await post("/api/auth/add-options", {})).status, 400, "a session alone");
  assert.equal((await post("/api/auth/add-options", await proof(second))).status, 403, "a stranger's signature");
  assert.equal((await post("/api/auth/add", { ...second.create(await signInChallenge(s), s.origin), name: "x" })).status, 403, "a sign-in challenge");
  const { challenge } = (await post("/api/auth/add-options", await proof())).json;
  assert.equal((await post("/api/auth/add", { ...second.create(challenge, s.origin), name: " Phone " })).status, 201);
  assert.deepEqual((await s.call("GET", "/api/auth/passkeys", undefined, as(token))).json.map((p: any) => [p.name, p.current]), [["First passkey", true], ["Phone", false]]);
  const blank = (await post("/api/auth/add-options", await proof())).json.challenge;
  assert.equal((await post("/api/auth/add", { ...authenticator().create(blank, s.origin), name: "  " })).status, 400, "no name");
  const other = (await s.call("POST", "/api/auth/sign-in", await proof(second))).token;
  assert.equal((await post("/api/auth/remove", { remove: second.id, ...await proof() })).status, 200);
  assert.equal((await s.call("GET", "/api/documents", undefined, as(other))).status, 401);
  assert.equal((await post("/api/auth/remove", { remove: first.id, ...await proof() })).status, 403);
  assert.equal((await s.call("GET", "/api/documents", undefined, as(token))).status, 200);
});

test("signing out ends the session, and so does a reset", async (t) => {
  const s = await start(t);
  const { key, token } = await enrolled(s);
  assert.equal((await s.call("POST", "/api/auth/sign-out", {}, as(token))).status, 200);
  assert.equal((await s.call("GET", "/api/documents", undefined, as(token))).status, 401);
  const again = (await s.call("POST", "/api/auth/sign-in", key.get(await signInChallenge(s), s.origin))).token;
  rmSync(join(s.dir, "passkeys.json"));
  assert.equal((await s.call("GET", "/api/documents", undefined, as(again))).status, 401);
});

test("an original opens with a key for that one document, and only while its session lasts", async (t) => {
  const s = await start(t);
  const { id } = s.books.addDocument(Buffer.from("%PDF-1.4\nx")), second = s.books.addDocument(Buffer.from("%PDF-1.4\ny")).id;
  const { token } = await enrolled(s);
  const view = (await s.call("GET", "/api/documents", undefined, as(token))).json.find((d: any) => d.id === id).view;
  const open = (path: string, key: string) => s.call("GET", `${path}?view=${key}`, undefined, {}, s.previewPort);
  assert.equal((await open(`/documents/${id}`, view)).status, 200);
  assert.equal((await open(`/documents/${second}`, view)).status, 401);
  assert.equal((await s.call("GET", `/documents/${id}`, undefined, as(token), s.previewPort)).status, 401);
  // A key is not a session: it opens neither the books nor a download of them.
  const range = "from=2026-01-01&to=2026-12-31";
  for (const file of ["ledger.csv", "pack.zip"]) {
    assert.equal((await s.call("GET", `/api/reports/${file}?${range}&view=${view}`)).status, 401, file);
    assert.equal((await s.call("GET", `/api/reports/${file}?${range}`, undefined, as(token))).status, 200, file);
  }
  assert.equal((await s.call("GET", `/api/documents?view=${view}`)).status, 401);
  await s.call("POST", "/api/auth/sign-out", {}, as(token));
  assert.equal((await open(`/documents/${id}`, view)).status, 401);
});

test("the first passkey takes the name given at setup", async (t) => {
  const s = await start(t);
  const { token } = await enrolled(s, authenticator(), " This Mac ");
  assert.equal((await s.call("GET", "/api/auth/passkeys", undefined, as(token))).json[0].name, "This Mac");
});

test("renaming a passkey or the owner takes a fresh signature, survives other changes and is recorded", async (t) => {
  const { dir, passkeys, call, origin } = await start(t);
  const key = authenticator();
  const made = key.create((await call("POST", "/api/auth/enroll-options", { code: passkeys.setupCode })).json.challenge, origin);
  const { token } = await call("POST", "/api/auth/enroll", { ...made, code: passkeys.setupCode, name: "Laptop" });
  const as = { authorization: `Bearer ${token}` };
  const proof = async () => key.get((await call("POST", "/api/auth/sign-in-options", {})).json.challenge, origin);

  assert.equal((await call("POST", "/api/auth/username", { username: "Ada" }, as)).status, 400, "a session alone changes nothing");
  assert.equal((await call("POST", "/api/auth/username", { username: "Ada", ...await proof() })).status, 401, "nor a signature without a session");
  for (const bad of ["  ", "a".repeat(41), "A\u202eda", "A\nda"])
    assert.equal((await call("POST", "/api/auth/username", { username: bad, ...await proof() }, as)).status, 400, JSON.stringify(bad));
  assert.equal((await call("POST", "/api/auth/username", { username: " Ada ", ...await proof() }, as)).status, 200);
  assert.equal((await call("GET", "/api/config", undefined, as)).json.user, "Ada");
  assert.equal((await call("POST", "/api/auth/rename", { passkey: key.id, name: "Desk", ...await proof() }, as)).status, 200);
  assert.equal((await call("POST", "/api/auth/rename", { passkey: "nobody", name: "Desk", ...await proof() }, as)).status, 403);
  assert.deepEqual((await call("GET", "/api/auth/passkeys", undefined, as)).json.map((c: { name: string }) => c.name), ["Desk"]);
  assert.equal(passkeys.username, "Ada");

  assert.deepEqual(passkeys.history.map((e) => [e.event, e.by]), [["passkey added", key.id], ["name changed", key.id], ["passkey renamed", key.id]]);

  // A second passkey is recorded as allowed by the one that signed for it.
  const second = authenticator();
  const options = (await call("POST", "/api/auth/add-options", await proof(), as)).json;
  assert.equal((await call("POST", "/api/auth/add", { ...second.create(options.challenge, origin), name: "Phone" }, as)).status, 201);
  assert.deepEqual([passkeys.history.at(-1)!.by, passkeys.history.at(-1)!["passkey"]], [key.id, second.id]);

  // When the record cannot be written, nothing changes.
  mkdirSync(join(dir, "passkeys.json.new"));
  const before = passkeys.history.length;
  assert.equal((await call("POST", "/api/auth/username", { username: "Eve", ...await proof() }, as)).status, 500);
  assert.deepEqual([passkeys.username, passkeys.history.length], ["Ada", before]);
  rmdirSync(join(dir, "passkeys.json.new"));

  Passkeys.reset(dir);
  assert.equal(passkeys.enrolled, false);
  assert.equal(passkeys.history.length, before + 1, "what happened is kept");
  assert.equal(passkeys.history.at(-1)!.event, "passkeys removed from the machine");
  assert.equal(statSync(join(dir, "passkeys.json")).mode & 0o777, 0o600);
});

test("asking for an upgrade takes a session and a fresh signature, and only where an updater waits", async (t) => {
  const s = await start(t, undefined, true);
  const { key, token } = await enrolled(s);
  const proof = async (k = key) => k.get(await signInChallenge(s), s.origin);
  const request = join(s.dir, "upgrade.request");
  assert.equal((await s.call("GET", "/api/config", undefined, as(token))).json.installable, true);
  assert.equal((await s.call("POST", "/api/updates/install", await proof())).status, 401, "no session");
  assert.equal((await s.call("POST", "/api/updates/install", {}, as(token))).status, 400, "a session alone");
  assert.equal((await s.call("POST", "/api/updates/install", await proof(authenticator()), as(token))).status, 403, "a stranger's signature");
  assert.equal(existsSync(request), false);
  assert.equal((await s.call("POST", "/api/updates/install", await proof(), as(token))).status, 202);
  assert.equal(statSync(request).mode & 0o777, 0o600);
  assert.equal(s.passkeys.history.at(-1)!.event, "upgrade asked for");
  const asked = s.passkeys.history.length;
  assert.equal((await s.call("POST", "/api/updates/install", await proof(), as(token))).status, 409, "one at a time");
  rmSync(request);
  writeFileSync(join(s.dir, "upgrade.lock"), "1\n");
  assert.equal((await s.call("POST", "/api/updates/install", await proof(), as(token))).status, 409, "nor while one runs");
  const during = (await s.call("GET", "/api/updates/history", undefined, as(token))).json;
  assert.deepEqual([during.waiting, during.running, s.passkeys.history.length, existsSync(request)], [false, true, asked, false]);
  rmSync(join(s.dir, "upgrade.lock"));
  writeFileSync(request, "");

  assert.equal((await s.call("GET", "/api/updates/history")).status, 401);
  note(s.dir, { at: "2026-01-01T00:00:00Z", event: "installed", from: "1", to: "2" });
  appendFileSync(join(s.dir, "history.jsonl"), "{cut off");
  const { json } = await s.call("GET", "/api/updates/history", undefined, as(token));
  assert.deepEqual([json.waiting, json.runs.map((r: { event: string }) => r.event)], [true, ["installed"]]);

  const plain = await start(t);
  const other = await enrolled(plain);
  assert.equal((await plain.call("GET", "/api/config", undefined, as(other.token))).json.installable, false);
  assert.equal((await plain.call("GET", "/api/updates/history", undefined, as(other.token))).status, 404);
  assert.equal((await plain.call("POST", "/api/updates/install", {}, as(other.token))).status, 404);
});

test("recovery replaces every passkey and ends every session, and only with a confirmed token", async (t) => {
  const { dir, passkeys, call, origin } = await start(t);
  assert.equal((await call("POST", "/api/auth/recover-start", {})).status, 403, "nothing to recover yet");
  const lost = authenticator(), fresh = authenticator();
  const made = lost.create((await call("POST", "/api/auth/enroll-options", { code: passkeys.setupCode })).json.challenge, origin);
  const { token: old } = await call("POST", "/api/auth/enroll", { ...made, code: passkeys.setupCode, name: "Lost" });

  const { challenge, secret } = (await call("POST", "/api/auth/recover-start", {})).json;
  assert.equal((await call("POST", "/api/auth/recover-options", { secret, token: "0".repeat(32) })).status, 403);
  const { token } = confirmRequest(dir, challenge);
  const options = (await call("POST", "/api/auth/recover-options", { secret, token })).json;
  const next = fresh.create(options.challenge, origin);
  assert.equal((await call("POST", "/api/auth/recover", { ...next, secret, token: "0".repeat(32), name: "" })).status, 403);
  const done = await call("POST", "/api/auth/recover", { ...next, secret, token, name: "New" });
  assert.equal(done.status, 200, done.json.error);
  assert.equal((await call("GET", "/api/auth/passkeys", undefined, { authorization: `Bearer ${old}` })).status, 401);
  assert.deepEqual((await call("GET", "/api/auth/passkeys", undefined, { authorization: `Bearer ${done.token}` })).json.map((c: { id: string }) => c.id), [fresh.id]);
  assert.equal((await call("POST", "/api/auth/recover-options", { secret, token })).status, 403, "a token is used once");
  assert.deepEqual([passkeys.history.at(-1)!.event, passkeys.history.at(-1)!.by, passkeys.history.at(-1)!["passkey"]], ["sign-in recovered from the machine", "", fresh.id]);
});

/** A request whose body is held back until `finish`, so that something else can happen in between. */
function slow(s: Awaited<ReturnType<typeof start>>, path: string, token: string, body: Buffer, type = "application/json") {
  let finish!: () => void;
  const status = new Promise<number>((ok, fail) => {
    const req = request({ host: "127.0.0.1", port: s.port, method: "POST", path, headers: { host: `localhost:${s.port}`, "x-opendynamics": "1", "content-type": type, "content-length": body.length, ...as(token) } },
      (res) => { res.resume(); res.on("end", () => ok(res.statusCode!)); }).on("error", fail);
    req.write(body.subarray(0, 5));
    finish = () => void req.end(body.subarray(5));
  });
  return { status, finish };
}
const arrive = () => new Promise((ok) => setTimeout(ok, 100));

async function recovered(s: Awaited<ReturnType<typeof start>>, key = authenticator()) {
  const { challenge, secret } = (await s.call("POST", "/api/auth/recover-start", {})).json;
  const { token } = confirmRequest(s.dir, challenge);
  const options = (await s.call("POST", "/api/auth/recover-options", { secret, token })).json;
  const res = await s.call("POST", "/api/auth/recover", { ...key.create(options.challenge, s.origin), secret, token, name: "" });
  return { key, secret, token, res };
}

test("a recovery ends what was already on its way: a passkey being added, and the ceremonies begun", async (t) => {
  const s = await start(t);
  const { key, token } = await enrolled(s);
  const options = async () => (await s.call("POST", "/api/auth/add-options", key.get(await signInChallenge(s), s.origin), as(token))).json.challenge as string;
  const intruder = authenticator(), add = { ...intruder.create(await options(), s.origin), name: "Intruder" };
  const later = { ...intruder.create(await options(), s.origin), name: "Later" };
  const inFlight = slow(s, "/api/auth/add", token, Buffer.from(JSON.stringify(add)));
  await arrive();
  const fresh = await recovered(s);
  inFlight.finish();
  assert.equal(await inFlight.status, 401);
  // A challenge issued before the recovery is worth nothing to the session after it either.
  assert.equal((await s.call("POST", "/api/auth/add", later, as(fresh.res.token))).status, 403);
  assert.deepEqual((await s.call("GET", "/api/auth/passkeys", undefined, as(fresh.res.token))).json.map((c: { id: string }) => c.id), [fresh.key.id]);
});

test("a write still arriving when its session ends changes nothing", async (t) => {
  const s = await start(t);
  const { token } = await enrolled(s);
  const upload = slow(s, "/api/documents", token, Buffer.from("%PDF-1.4\nlate"), "application/pdf");
  await arrive();
  assert.equal((await s.call("POST", "/api/auth/sign-out", {}, as(token))).status, 200);
  upload.finish();
  assert.equal(await upload.status, 401);
  assert.equal(s.books.documents().length, 0);
});

test("a recovery that cannot be written leaves the old passkey and nothing to replay", async (t) => {
  const s = await start(t);
  const { key } = await enrolled(s);
  mkdirSync(join(s.dir, "passkeys.json.new"));
  const failed = await recovered(s);
  assert.equal(failed.res.status, 500);
  rmdirSync(join(s.dir, "passkeys.json.new"));
  assert.equal((await s.call("POST", "/api/auth/recover-options", { secret: failed.secret, token: failed.token })).status, 403);
  assert.equal((await s.call("POST", "/api/auth/sign-in", key.get(await signInChallenge(s), s.origin))).status, 200);
});
