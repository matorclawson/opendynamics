import {hostReady} from "./host-policy.ts";
import type {IdentityProvider} from "./oidc.ts";
import {streamPack} from "./stream.ts";
import { Devices,digest,exact } from "./devices.ts";
const pairLimit=limiter();
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync, readFileSync, lstatSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { userInfo } from "node:os";
import { execFileSync } from "node:child_process";
import { parseStrictJson } from "../../../packages/ledger/src/strict-json.ts";
import { Books, UserError, type ReviewInput } from "./books.ts";
import { localConfirm, type ApprovalGate } from "./approval.ts";
import { propose } from "./proposal.ts";
import { activity } from "./activity.ts";
import type { Passkeys } from "./passkey.ts";
import { caller, limiter } from "./rate.ts";
import { parseRelease, releaseFile } from "./release.ts";
import { checkForUpdate, releaseKey } from "./updates.ts";
import type { Installation } from "./install.ts";
import type { ExtractionRunner } from "../../../packages/extractor/src/index.ts";
import { matchRoute } from "../../web/public/shell/routes.js";

const WEB = fileURLToPath(new URL("../../web/public/", import.meta.url));
// An explicit list: there is no path-to-file fallback.
const TYPES: Record<string, string> = { html: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8", woff2: "font/woff2" };
const STATIC = new Map([
  "app.js", "app.css", "zeo-tokens.css", "zeo-components.css", "fonts.css",
  "shell/devices.js", "shell/dom.js", "shell/router.js", "shell/routes.js", "shell/search.js", "shell/shell.js", "shell/signin.js",
  "pages/inbox/page.js", "pages/settings/page.js", "pages/activity/page.js", "pages/bank/page.js", "pages/reports/page.js",
  ...["instrumentsans", "spacegrotesk", "splinesansmono"].flatMap((f) => [`fonts/${f}-latin.woff2`, `fonts/${f}-latin-ext.woff2`]),
].map((f) => [`/${f}`, f]));
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };

// A session can end while a request is still arriving. What must hold once it has is kept here.
const stillAllowed = new WeakMap<IncomingMessage, () => void>();

async function body(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > limit) throw new UserError("request body too large", 413);
    chunks.push(c as Buffer);
  }
  stillAllowed.get(req)?.();
  return Buffer.concat(chunks);
}

async function json(req: IncomingMessage, keys: readonly string[]): Promise<Record<string, unknown>> {
  if (!/^application\/json(\s*;\s*charset=utf-8)?$/i.test(req.headers["content-type"] ?? "")) throw new UserError("content-type must be application/json", 415);
  let v: unknown;
  try { v = parseStrictJson(new TextDecoder("utf-8", { fatal: true }).decode(await body(req, 65536)), { maxBytes: 65536, maxDepth: 4 }); }
  catch (e) { if (e instanceof UserError) throw e; throw new UserError("invalid JSON"); }
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new UserError("body must be an object");
  const o = v as Record<string, unknown>;
  if (Object.keys(o).sort().join() !== [...keys].sort().join()) throw new UserError(`expected fields: ${keys.join(", ")}`);
  const counter=(record:Record<string,unknown>,field:string)=>{
    const n=record[field];
    if(typeof n==="string"&&/^[1-9][0-9]{0,18}$/.test(n)&&BigInt(n)<=9223372036854775807n)record[field]=BigInt(n);
    else if(typeof n==="bigint"&&(n>9007199254740991n||n<0n))throw new UserError("unsafe numeric counter");
  };
  for(const field of ["revision","reviewVersion"])if(Object.hasOwn(o,field))counter(o,field);
  if(Array.isArray(o.rows))for(const row of o.rows)if(row&&typeof row==="object")counter(row,"revision");
  return o;
}

// A released archive says what it is in RELEASE.json; a source checkout is asked through git.
const root = fileURLToPath(new URL("../../../", import.meta.url));
const installed = existsSync(root + releaseFile) ? parseRelease(readFileSync(root + releaseFile, "utf8")) : null;
// The commit of this code; empty when it is neither.
const build = (() => {
  if (installed) return installed.commit.slice(0, 12);
  if (!existsSync(root + ".git")) return process.env.OD_BUILD??"";
  try { return execFileSync("git", ["-C", root, "rev-parse", "--short=12", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return ""; }
})();
// The release's own time, or the release tag's when a checkout is that release; null for anything not released.
const releasedAt = (() => {
  if (installed) return installed.released_at;
  if (!existsSync(root + ".git")) return process.env.OD_TIME||null;
  try {
    const at = execFileSync("git", ["-C", root, "tag", "--points-at", "HEAD", "--list", `v${version}`, "--format=%(creatordate:iso-strict)"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return at ? new Date(at).toISOString() : null;
  } catch { return null; }
})();

// The signed-in account of this computer: the app has no sign-in of its own.
const userName = () => { try { return userInfo().username; } catch { return "owner"; } };

const loopback = (port: number) => `http://127.0.0.1:${port} http://localhost:${port}`;
/** The two `https` origins a proxy serves these books at; without them they are used on this computer only. */
export type Site = { app: string; preview: string };

// Behind a proxy only the public name is answered, and the machine's own name still asks whether the app is up.
const hostAllowed = (req: IncomingMessage, path: string, origin?: string) => {
  const host = req.headers.host ?? "";
  if (origin && host === new URL(origin).host) return true;
  return (!origin || path === "/health") && [`127.0.0.1:${req.socket.localPort}`, `localhost:${req.socket.localPort}`, `[::1]:${req.socket.localPort}`].includes(host);
};

function send(res: ServerResponse, status: number, type: string, data: string | Buffer, csp = "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"): void {
  res.writeHead(status, {
    "content-type": type,
    "content-length": Buffer.byteLength(data),
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "content-security-policy": csp,
  });
  res.end(data);
}

/**
 * Uploaded originals are untrusted, so they are served from their own origin (a second loopback port)
 * that has no API: active content in a document cannot read or drive the books. Only the app may frame it.
 */
// Both listeners answer it, with the same words.
const health = () => ({ status: "ok", version: `v${version}`, commit: build, released_at: releasedAt });

export function createPreview(books: Books, appPort: () => number, passkeys?: Passkeys, site?: Site): Server {
  return createServer((req, res) => {
    const csp = `default-src 'self'; frame-ancestors ${site?.app ?? loopback(appPort())}; base-uri 'none'; form-action 'none'`;
    const fail = (status: number, error: string) => send(res, status, "application/json", JSON.stringify({ error }), csp);
    try {
      const url = new URL(req.url ?? "/", "http://localhost"), path = url.pathname;
      if (!hostAllowed(req, path, site?.preview)) return fail(403, "unexpected host");
      if (req.method === "GET" && path === "/health") return send(res, 200, "application/json", JSON.stringify(health()), csp);
      const m = /^\/documents\/([0-9a-f-]{36})$/.exec(path);
      if (req.method !== "GET" || !m) return fail(404, "not found");
      if (passkeys && !passkeys.mayView(url.searchParams.get("view") ?? "", path)) return fail(401, "sign in first");
      const c = books.content(m[1]!);
      return send(res, 200, c.mediaType, c.bytes, csp);
    } catch (e) {
      if (e instanceof UserError) return fail(e.status, e.message);
      console.error(e);
      return fail(500, "internal error");
    }
  });
}

// One count for the process: the app listens on both loopback addresses, and a caller is the same on either.
const mayTry = limiter();

/**
 * Local single-user server: bind to loopback only. With `passkeys` (as `main.ts` always starts it) everything
 * that reads or changes the books needs a signed-in session.
 */
export function createApp(books: Books, previewPort: () => number, gate: ApprovalGate = localConfirm, runner?: ExtractionRunner, passkeys?: Passkeys,
  updates = () => checkForUpdate(releaseKey(process.env["OPENDYNAMICS_RELEASE_KEY"] ?? root + "release-public.pem"), version),
  site?: Site, installed?: Installation, devices?: Devices, identity?:IdentityProvider): Server {
  // What a stranger can ask: limited by caller when served to the internet.
  const open = ["/api/auth/enroll-options", "/api/auth/enroll", "/api/auth/sign-in-options", "/api/auth/sign-in",
    "/api/auth/offline-redeem", "/api/auth/recover-start", "/api/auth/recover-options", "/api/auth/recover"];
  return createServer(async (req, res) => {
    let attest:((hash:string,status:number,size?:number)=>void)|undefined;
    const reply = (status: number, v: unknown) => {
      const bytes=JSON.stringify(v);
      attest?.(digest(bytes),status);
      return send(res,status,"application/json",bytes);
    };
    try {
      // Refuse DNS-rebinding and cross-site requests.
      const url = new URL(req.url ?? "/", "http://localhost");
      const path = url.pathname;
      if (!hostAllowed(req, path, site?.app)) throw new UserError("unexpected host", 403);
      const appPort = req.socket.localPort!;
      const signedIn = !passkeys || passkeys.signedIn(req);
      const range = () => [url.searchParams.get("from") ?? "", url.searchParams.get("to") ?? ""] as const;
      if (req.method === "GET") {
        // One address: a browser asking for a page falls through to it; anything else gets the snapshot.
        if (path === "/activity" && !(req.headers.accept ?? "").includes("text/html")) {
          if (!signedIn) throw new UserError("sign in first", 401);
          return reply(200, activity(books));
        }
        const file = STATIC.get(path);
        // Page addresses get the app; an unknown page gets it too, as a styled 404. Assets and the API never do.
        const known = matchRoute(path) !== null;
        const page = !file && (known || (!path.startsWith("/api/") && !/\.[^/]*$/.test(path) && (req.headers.accept ?? "").includes("text/html")));
        // A passkey belongs to a name, not an address: the pages are only ever used at localhost.
        if (page && passkeys && !site && req.headers.host === `127.0.0.1:${appPort}`) {
          res.writeHead(302, { location: `http://localhost:${appPort}${url.pathname}${url.search}` });
          return void res.end();
        }
        if (file || page) {
          const name = file ?? "index.html";
          const from = site?.preview ?? loopback(previewPort());
          return send(res, file || known ? 200 : 404, TYPES[name.slice(name.lastIndexOf(".") + 1)]!, readFileSync(WEB + name),
            `default-src 'self'; img-src 'self' ${from}; frame-src ${from}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`);
        }
        if (path === "/health") return reply(200, health());
        if (path === "/api/auth") return reply(200, { enrolled: !passkeys || passkeys.enrolled, signedIn,...(identity?{oidc:identity.active()}:{}) });
        if (!signedIn) throw new UserError("sign in first", 401);
        if(devices&&passkeys&&path === "/api/devices")return reply(200,devices.list());
        if (passkeys && path === "/api/auth/passkeys") return reply(200, passkeys.list(req));
        if (path === "/api/config") return reply(200, { previewPort: previewPort(), previewOrigin: site?.preview ?? null, version, build, releasedAt, installable: Boolean(passkeys && installed && (!devices||hostReady())), updateHistory:!!installed, activePath:process.env.OD_EXECUTABLE??"source", user: passkeys?.username ?? userName() });
        const j = /^\/api\/documents\/([0-9a-f-]{36})\/journal$/.exec(path);
        if (j) return reply(200, books.documentJournal(j[1]!));
        if (path === "/api/updates/history" && installed) return reply(200, installed.state());
        if (path === "/api/accounts") return reply(200, books.accounts());
        if (path === "/api/documents")
          return reply(200, passkeys ? books.documents().map((d) => ({ ...d, view: passkeys.viewKey(req, `/documents/${d.id}`) })) : books.documents());
        if (path === "/api/trial-balance") return reply(200, books.trialBalance());
        if (path === "/api/bank/payable") return reply(200, books.payable());
        if (path === "/api/bank") return reply(200, books.bankTransactions());
        if (path === "/api/opening-balances") return reply(200, books.openingBalances());
        if (path === "/api/advances") return reply(200, books.advances());
        const c = /^\/api\/documents\/([0-9a-f-]{36})\/payment-candidates$/.exec(path);
        if (c) return reply(200, books.paymentCandidates(c[1]!));
        if (path === "/api/reports/expenses") return reply(200, books.expenseReport(...range()));
        if (path === "/api/reports/pack.zip") {
          if(process.env.OD_EXECUTABLE){const x=books.packRequest(...range());return await streamPack(res,x.dir,x.from,x.to)}
          const pack = books.accountantPack(...range());
          res.setHeader("content-disposition", 'attachment; filename="accountant-pack.zip"');
          return send(res, 200, "application/zip", pack);
        }
        if (path === "/api/reports/ledger.csv") {
          const csv = books.ledgerCsv(...range());
          res.setHeader("content-disposition", 'attachment; filename="ledger.csv"');
          return send(res, 200, "text/csv; charset=utf-8", csv);
        }
      } else if (req.method === "POST") {
        const origin = req.headers.origin;
        if (req.headers["x-opendynamics"] !== "1" || (origin !== undefined && origin !== (site?.app ?? `http://${req.headers.host}`)))
          throw new UserError("cross-site request refused", 403);
        const who = site ? caller(req) : "";
        const deviceOrigin=site?.app??`http://${req.headers.host}`;
        const ownerOrigin=site?.app??`http://localhost:${appPort}`;
        if(passkeys&&identity&&path.startsWith("/api/oidc/")){
          if(!identity.available())throw new UserError("Live SSO is gated pending interoperability review",503);
          const input=async(keys:string[])=>{
            const o=await json(req,keys);exact(o,keys);
            if(!Object.values(o).every(v=>typeof v==="string"))throw new UserError("invalid identity fields");
            return o as Record<string,string>;
          };
          if(path === "/api/oidc/start"&&identity.active()){
            if(!mayTry(who))throw new UserError("try later",429);
            await input([]);return reply(200,await identity.begin());
          }
          if(path === "/api/oidc/exchange"&&identity.active()){
            const x=await input(["state","secret","code"]);
            return reply(200,{token:passkeys.federated(await identity.finish(x.state,x.secret,x.code))});
          }
          if(!signedIn)throw new UserError("sign in first",401);
          const valid=passkeys.sessionCheck(req);
          if(path === "/api/oidc/options"){
            const x=await input(["invite"]);
            return reply(200,passkeys.boundOptions("oidc:"+digest(x.invite),req));
          }
          if(path === "/api/oidc/claim"){
            const {invite,...proof}=await input(["invite","id","signature","clientDataJSON","authenticatorData"]);
            passkeys.confirm(ownerOrigin,proof as any,"oidc:"+digest(invite),req);
            return reply(200,await identity.claim(invite,valid));
          }
          if(path === "/api/oidc/finalize"){
            const x=await input(["counter"]);if(!valid())throw new UserError("sign in first",401);
            const result=await identity.finalize(x.counter);passkeys.invalidate();return reply(200,result);
          }
        }
        if(identity?.active()&&open.includes(path))throw new UserError("OpenPassword sign-in required",403);
        if(devices&&passkeys){
          const fields=async(keys:string[])=>{
            const o=await json(req,keys);
            exact(o,keys);
            if(!Object.values(o).every(v=>typeof v==="string"))throw new UserError("expected strings");
            return o as Record<string,string>;
          };
          if(path === "/api/devices/pair/start"||path === "/api/devices/pair/finish"){
            if(!passkeys.enrolled||!pairLimit(site?who:req.socket.remoteAddress??"local"))throw new UserError("pairing unavailable",429);
            if(path === "/api/devices/pair/start")return reply(200,devices.start(await fields(["device_id","role","pubkey_b64","client_version"]),deviceOrigin));
            return reply(200,devices.finish(await fields(["enrollment_id","code_2","sig"]),deviceOrigin));
          }
          if(path === "/api/agent"){
            const meta=req.headers["x-od-command"],sig=req.headers["x-od-proof"];
            if(!passkeys.enrolled||typeof meta!=="string"||typeof sig!=="string"||req.url!==path)throw new UserError("signed request required",401);
            attest=(hash,status,size)=>{
              if(size===undefined)res.setHeader("x-od-response",devices.response(meta,status,hash));
              if(size!==undefined){
                res.setHeader("x-od-response-bytes",String(size));
                res.setHeader("x-od-response","v2."+devices.response(meta,status,hash,size));
              }
            };
            const result=devices.execute(books,deviceOrigin,meta,sig,await body(req,8388608),health());
            if(result?.streamPack===true)return await streamPack(res,result.dir,result.from,result.to,attest);
            if(Buffer.isBuffer(result)){attest(digest(result),200,result.length);res.setHeader("x-content-sha256",digest(result));return send(res,200,"application/zip",result)}
            if(typeof result==="string"){attest(digest(result),200);return send(res,200,"text/csv; charset=utf-8",result)}
            return reply(200,result);
          }
          if(path.startsWith("/api/devices/")){
            if(!signedIn)throw new UserError("sign in first",401);
            stillAllowed.set(req,()=>{if(!passkeys.signedIn(req))throw new UserError("sign in first",401)});
            if(path === "/api/devices/revoke")return reply(200,devices.revoke((await fields(["key_id"])).key_id));
            const cliOrigin=site?.app??`http://127.0.0.1:${appPort}`;
            if(path === "/api/devices/inspect"){
              const input=await fields(["request_code"]);
              const view=devices.inspect(input.request_code,cliOrigin);
              return reply(200,{view,options:passkeys.boundOptions(JSON.stringify(view),req)});
            }
            if(path === "/api/devices/approve"){
              const {request_code,...proof}=await fields(["request_code","id","clientDataJSON","authenticatorData","signature"]);
              return reply(200,devices.approve(request_code,cliOrigin,passkeys,req,proof,ownerOrigin));
            }
          }
        }

        if (site && open.includes(path) && !mayTry(who)) throw new UserError("too many sign-in attempts: wait a minute and try again", 429);
        if (passkeys && path.startsWith("/api/auth/")) {
          const at = site?.app ?? `http://localhost:${appPort}`;
          const strings = async (keys: readonly string[]) => {
            const o = await json(req, keys);
            if (!keys.every((k) => typeof o[k] === "string")) throw new UserError(`${keys.join(", ")} must be strings`);
            return o as Record<string, string>;
          };
          if(path === "/api/auth/offline-redeem"){
            const x=await strings(["code","challenge","secret"]);
            return reply(200,passkeys.redeemOffline(x.code,x.challenge,x.secret));
          }
          const signIn = (token: string) => reply(200, { token });
          const response = ["id", "clientDataJSON", "authenticatorData"] as const;
          if (path === "/api/auth/enroll-options") return reply(200, passkeys.enrollOptions((await strings(["code"]))["code"]!, who));
          if (path === "/api/auth/enroll") {
            const o = await strings(["code", "publicKey", "name", ...response]);
            return signIn(passkeys.enroll(o["code"]!, at, o as { id: string; clientDataJSON: string; authenticatorData: string; publicKey: string }, o["name"]!, who));
          }
          if (path === "/api/auth/recover-start") { await strings([]); return reply(200, passkeys.recoveryStart(who)); }
          if (path === "/api/auth/recover-options") {
            const o = await strings(["secret", "token"]);
            return reply(200, passkeys.recoveryOptions(o["secret"]!, o["token"]!, who));
          }
          if (path === "/api/auth/recover") {
            const o = await strings(["secret", "token", "publicKey", "name", ...response]);
            const recovered=passkeys.recover(o["secret"]!, o["token"]!, at, o as { id: string; clientDataJSON: string; authenticatorData: string; publicKey: string }, o["name"]!); devices?.revokeAll(); return signIn(recovered);
          }
          if (path === "/api/auth/sign-in-options") { await strings([]); return reply(200, passkeys.signInOptions(who,signedIn&&passkeys.signedIn(req))); }
          if (path === "/api/auth/sign-in") {
            const o = await strings(["signature", ...response]);
            return signIn(passkeys.signIn(at, o as { id: string; clientDataJSON: string; authenticatorData: string; signature: string }));
          }
        }
        if (!signedIn) throw new UserError("sign in first", 401);
        // Asked again after every wait that comes before a change.
        const still = () => { if (passkeys && !passkeys.signedIn(req)) throw new UserError("sign in first", 401); };
        stillAllowed.set(req, still);
        const approve = async (what: Parameters<ApprovalGate["approve"]>[0]) => {
          const { approved } = await gate.approve(what);
          still();
          return approved;
        };
        if (passkeys && path.startsWith("/api/auth/")) {
          const at = site?.app ?? `http://localhost:${appPort}`;
          const strings = async (keys: readonly string[]) => {
            const o = await json(req, keys);
            if (!keys.every((k) => typeof o[k] === "string")) throw new UserError(`${keys.join(", ")} must be strings`);
            return o as Record<string, string>;
          };
          const proof = ["id", "clientDataJSON", "authenticatorData", "signature"] as const;
          type Proof = { id: string; clientDataJSON: string; authenticatorData: string; signature: string };
          if(path === "/api/auth/offline-options"){await strings([]);return reply(200,passkeys.boundOptions("offline-codes",req))}
          if(path === "/api/auth/offline-create")return reply(200,passkeys.makeOffline(req,at,await strings(proof) as Proof));
          if (path === "/api/auth/sign-out") { await strings([]); passkeys.signOut(req); return reply(200, {}); }
          if (path === "/api/auth/add-options") return reply(200, passkeys.addOptions(at, await strings(proof) as Proof));
          if (path === "/api/auth/add") {
            const o = await strings(["id", "clientDataJSON", "authenticatorData", "publicKey", "name"]);
            const { name, ...made } = o;
            passkeys.add(at, made as { id: string; clientDataJSON: string; authenticatorData: string; publicKey: string }, name!);
            return reply(201, {});
          }
          if (path === "/api/auth/rename") {
            const { passkey, name, ...p } = await strings(["passkey", "name", ...proof]);
            passkeys.rename(at, passkey!, name!, p as Proof);
            return reply(200, {});
          }
          if (path === "/api/auth/username") {
            const { username, ...p } = await strings(["username", ...proof]);
            passkeys.setUsername(at, username!, p as Proof);
            return reply(200, {});
          }
          if (path === "/api/auth/remove") {
            const { remove, ...p } = await strings(["remove", ...proof]);
            passkeys.remove(at, remove!, p as Proof);
            return reply(200, {});
          }
        }
        if(path === "/api/updates/options"&&passkeys&&installed&&devices){
          if(!hostReady())throw new UserError("activation blocked until Nonlinear approves the host profile",403);
          const {manifest}=await json(req,["manifest"]);
          const checked:any=await updates();still();
          if(!checked.verified||checked.state!=="newer"||checked.manifest_sha256!==manifest)throw new UserError("release changed, check again",409);
          return reply(200,passkeys.boundOptions("upgrade:"+manifest,req));
        }
        if (path === "/api/updates/install" && passkeys && installed) {
          const o = await json(req, ["id", "clientDataJSON", "authenticatorData", "signature",...(devices?["manifest"]:[])]);
          if (!Object.values(o).every((v) => typeof v === "string")) throw new UserError("the passkey response must be strings");
          if(devices&&!hostReady())throw new UserError("activation blocked until Nonlinear approves the host profile",403);
          const { waiting, running } = installed.busy();
          if (waiting || running) throw new UserError("an upgrade is already asked for or running", 409);
          if(devices){
            const {manifest,...proof}=o;
            passkeys.confirm(ownerOrigin,proof as any,"upgrade:"+manifest,req);
            const checked:any=await updates();still();
            if(!hostReady()||!checked.verified||checked.state!=="newer"||checked.manifest_sha256!==manifest)throw new UserError("release changed, check again",409);
            installed.ask(checked);
          }else{
            passkeys.approveUpgrade(ownerOrigin,o as any);
            installed.ask();
          }
          return reply(202, {});
        }
        // Only when the owner asks: the books make no call of their own.
        if (path === "/api/updates/check") {
          await json(req, []);
          try { return reply(200, await updates()); }
          catch (e) { throw new UserError(`could not check for updates: ${(e as Error).message}`, 502); }
        }
        if (path === "/api/documents") return reply(201, books.addDocument(await body(req, 8 * 1024 * 1024)));
        if (path === "/api/bank/import") return reply(201, books.importRevolut(await body(req, 5 * 1024 * 1024)));
        if (path === "/api/opening-balances") {
          const o = await json(req, ["date", "currency", "balances"]);
          const balances = o["balances"];
          if (typeof o["date"] !== "string" || typeof o["currency"] !== "string" || typeof balances !== "object" || balances === null ||
              Array.isArray(balances) || !Object.values(balances).every((v) => typeof v === "string"))
            throw new UserError("date and currency must be strings and balances an object of account to amount strings");
          return reply(201, books.setOpeningBalances({ date: o["date"], currency: o["currency"], balances: balances as Record<string, string> }));
        }
        if (path === "/api/opening-balances/reverse") {
          const { entryId } = await json(req, ["entryId"]);
          if (typeof entryId !== "string") throw new UserError("entryId must be a string");
          return reply(201, books.reverseOpeningBalances(entryId));
        }
        if (path === "/api/bank/categories") {
          const { rows } = await json(req, ["rows"]);
          type Row = { id: string; currency: string; revision: bigint; account: string };
          const ok = (r: any): r is Row => typeof r?.id === "string" && typeof r.currency === "string" && typeof r.account === "string" && typeof r.revision === "bigint";
          if (!Array.isArray(rows) || !rows.every(ok)) throw new UserError("rows must each name id, currency, revision and account");
          books.categorizeAll(rows);
          return reply(201, {});
        }
        if (path === "/api/bank/category") {
          const o = await json(req, ["id", "currency", "revision", "account"]);
          if (typeof o["id"] !== "string" || typeof o["currency"] !== "string" || typeof o["account"] !== "string" || typeof o["revision"] !== "bigint")
            throw new UserError("id, currency and account must be strings and revision an integer");
          books.categorize(o["id"], o["currency"], o["revision"], o["account"]);
          return reply(201, {});
        }
        const s = /^\/api\/documents\/([0-9a-f-]{36})\/suggest$/.exec(path);
        if (s) {
          if (!runner) throw new UserError("no extraction runner is configured", 501);
          const c = books.content(s[1]!);
          const proposal = await propose(runner, c.bytes, c.mediaType);
          still();
          return reply(200, { verified: false, proposal });
        }
        if (path === "/api/advances") {
          const o = await json(req, ["bankId", "currency", "revision", "vendor"]);
          if (typeof o["bankId"] !== "string" || typeof o["currency"] !== "string" || typeof o["vendor"] !== "string" || typeof o["revision"] !== "bigint")
            throw new UserError("bankId, currency and vendor must be strings and revision an integer");
          if (!await approve({ documentId: o["bankId"], reviewVersion: o["revision"] })) throw new UserError("payment not approved", 403);
          return reply(201, books.recordAdvance({ bankId: o["bankId"], currency: o["currency"], revision: o["revision"], vendor: o["vendor"] }));
        }
        if (path === "/api/bank/opening-payment") {
          const o = await json(req, ["bankId", "currency", "revision"]);
          if (typeof o["bankId"] !== "string" || typeof o["currency"] !== "string" || typeof o["revision"] !== "bigint")
            throw new UserError("bankId and currency must be strings and revision an integer");
          if (!await approve({ documentId: o["bankId"], reviewVersion: o["revision"] })) throw new UserError("payment not approved", 403);
          return reply(201, books.payOpening({ bankId: o["bankId"], currency: o["currency"], revision: o["revision"] }));
        }
        const openingPayment = /^\/api\/bank\/opening-payment\/([0-9a-f-]{36})\/reverse$/.exec(path);
        if (openingPayment) {
          const { date } = await json(req, ["date"]);
          if (typeof date !== "string") throw new UserError("date must be a string");
          return reply(201, books.reverseOpeningPayment(openingPayment[1]!, date));
        }
        const advance = /^\/api\/advances\/([0-9a-f-]{36})\/(apply|reverse)$/.exec(path);
        if (advance) {
          if (advance[2] === "apply") {
            const o = await json(req, ["invoice", "amount", "date"]);
            if (typeof o["invoice"] !== "string" || typeof o["amount"] !== "string" || typeof o["date"] !== "string") throw new UserError("invoice, amount and date must be strings");
            return reply(201, books.applyAdvance(advance[1]!, { invoice: o["invoice"], amount: o["amount"], date: o["date"] }));
          }
          const { date } = await json(req, ["date"]);
          if (typeof date !== "string") throw new UserError("date must be a string");
          return reply(201, books.reverseAdvance(advance[1]!, date));
        }
        const application = /^\/api\/advance-applications\/([0-9a-f-]{36})\/reverse$/.exec(path);
        if (application) {
          const { date } = await json(req, ["date"]);
          if (typeof date !== "string") throw new UserError("date must be a string");
          return reply(201, books.reverseApplication(application[1]!, date));
        }
        const credit = /^\/api\/documents\/([0-9a-f-]{36})\/credit-note(\/reverse)?$/.exec(path);
        if (credit) {
          if (credit[2]) {
            const { date } = await json(req, ["date"]);
            if (typeof date !== "string") throw new UserError("date must be a string");
            return reply(201, books.reverseCreditNote(credit[1]!, date));
          }
          const keys = ["invoice", "number", "date", "amount"] as const;
          const o = await json(req, keys);
          if (!keys.every((k) => typeof o[k] === "string")) throw new UserError("invoice, number, date and amount must be strings");
          return reply(201, books.creditNote(credit[1]!, o as { invoice: string; number: string; date: string; amount: string }));
        }
        const m = /^\/api\/documents\/([0-9a-f-]{36})\/(review|post|reverse|match|unmatch)$/.exec(path);
        if (m) {
          const id = m[1]!;
          if (m[2] === "review") {
            const keys = ["vendor", "number", "date", "currency", "amount", "expenseAccount"] as const;
            const o = await json(req, keys);
            if (!keys.every((k) => typeof o[k] === "string")) throw new UserError("all review fields must be strings");
            return reply(201, books.review(id, o as unknown as ReviewInput));
          }
          if (m[2] === "post") {
            const { reviewVersion } = await json(req, ["reviewVersion"]);
            if (typeof reviewVersion !== "bigint") throw new UserError("reviewVersion must be an integer");
            if (!await approve({ documentId: id, reviewVersion })) throw new UserError("posting not approved", 403);
            return reply(201, books.post(id, reviewVersion));
          }
          if (m[2] === "match") {
            const o = await json(req, ["bankId", "revision"]);
            if (typeof o["bankId"] !== "string" || typeof o["revision"] !== "bigint") throw new UserError("bankId must be a string and revision an integer");
            if (!await approve({ documentId: id, reviewVersion: o["revision"] })) throw new UserError("payment not approved", 403);
            return reply(201, books.match(id, o["bankId"], o["revision"]));
          }
          const { date } = await json(req, ["date"]);
          if (typeof date !== "string") throw new UserError("date must be a string");
          return reply(201, m[2] === "unmatch" ? books.unmatch(id, date) : books.reverse(id, date));
        }
      }
      throw new UserError("not found", 404);
    } catch (e) {
      if (e instanceof UserError) return reply(e.status, { error: e.message });
      const msg = e instanceof Error ? e.message : String(e);
      // Database refusals (constraints and triggers) are the caller's conflict, not a server fault.
      if ((e as { code?: string }).code === "ERR_SQLITE_ERROR") return reply(409, { error: msg });
      console.error(e);
      return reply(500, { error: "internal error" });
    }
  });
}
