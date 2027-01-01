import type {Site} from "./server.ts";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {fstatSync,lstatSync,readFileSync} from "node:fs";
import type { Server } from "node:http";
import { dataFolder, openFolder, places } from "./paths.ts";

const port = Number(process.env["OPENDYNAMICS_PORT"] ?? 4173);
const previewPort = Number(process.env["OPENDYNAMICS_PREVIEW_PORT"] ?? port + 1);
if (port === previewPort) throw new Error("the preview port must differ from the app port");
// Held until this process ends: `migrate-paths` moves nothing while it is.
let dataDir: string;
try {
  if (process.env.OPENDYNAMICS_DATA===undefined && dataFolder({warn:()=>{}})===places().legacy)
    throw Error("Deprecated legacy books are read-only, run opendynamics migrate-paths");
  dataDir = openFolder().folder;
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}
// `opendynamics reset-passkeys`, for an owner who can no longer sign in. Whoever can run it can read the books anyway.
if (process.argv[2] === "reset-passkeys") {
  const {Devices}=await import("./devices.ts");
  const {Passkeys}=await import("./passkey.ts");
  const registry=new Devices(dataDir); registry.revokeAll();registry.close();
  Passkeys.reset(dataDir);
  console.log("Passkeys removed. Start OpenDynamics again for a new setup code.");
  process.exit(0);
}
// Served to the internet by a proxy on this machine: both addresses are named, or neither.
const origin = (name: string) => {
  const value = process.env[name];
  if (value === undefined) return undefined;
  if (!URL.canParse(value) || new URL(value).origin !== value || !value.startsWith("https://")) throw new Error(`${name} must be an https origin such as https://books.example.com, with nothing after the host`);
  return value;
};
const app = origin("OPENDYNAMICS_URL"), preview = origin("OPENDYNAMICS_PREVIEW_URL");
if (!app !== !preview) throw new Error("set both OPENDYNAMICS_URL and OPENDYNAMICS_PREVIEW_URL, or neither");
if (app && app === preview) throw new Error("originals need an address of their own: OPENDYNAMICS_PREVIEW_URL must differ from OPENDYNAMICS_URL");
const site: Site | undefined = app ? { app, preview: preview! } : undefined;
// `opendynamics auth reset <code>`: confirms a reset started in a browser, from the machine that holds the books.
if (process.argv[2] === "auth" && process.argv[3] === "reset") {
  try {
    const {confirmRequest}=await import("./recovery.ts");
    const { token, from, started } = confirmRequest(dataDir, process.argv[4] ?? "");
    console.log(`A reset was started at ${started}${from ? ` from ${from}` : ""}. Go on only if that was you: whoever gets this token and started it takes over these books.\n\nConfirmation token: ${token}`);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
  process.exit(0);
}
// Also exclude source-mode servers, which have no inherited launcher lease.
if(process.env.OD_SERVER_FD){
  const held=fstatSync(Number(process.env.OD_SERVER_FD));
  const local=lstatSync(join(dataDir,"books.sqlite.lock"));
  if(!held.isFile()||held.dev!==local.dev||held.ino!==local.ino)throw Error("server lease lost");
}
const singleton=join(dataDir,"server-lease.sqlite");
const leaseFile=lstatSync(singleton,{throwIfNoEntry:false});
if(leaseFile&&(!leaseFile.isFile()||leaseFile.nlink!==1))throw Error("invalid service lease");
const lease=new DatabaseSync(singleton);
lease.exec("BEGIN EXCLUSIVE");
process.once("exit",()=>lease.close());
// Defer server-only imports until after CLI refusals and recovery.
const [{layout},{IdentityProvider},{checkPlatform},{note,installation},{Devices},{Books},{createApp,createPreview},{Passkeys}]=await Promise.all([
  import("./host-policy.ts"),import("./oidc.ts"),import("./platform.ts"),import("./install.ts"),
  import("./devices.ts"),import("./books.ts"),import("./server.ts"),import("./passkey.ts")
]);
const books = new Books(dataDir);
const devices=new Devices(dataDir);
const passkeys = new Passkeys(dataDir, Date.now, site ? new URL(site.app).hostname : undefined);
// Set where the server was installed as deploy/README.md describes, and an updater waits for requests.
const identity=new IdentityProvider(dataDir,site?.app??`http://localhost:${port}`,process.env.OPENDYNAMICS_OIDC_ISSUER??"",fetch,!site&&process.env.OPENDYNAMICS_LOCAL_OIDC==="1");
passkeys.identityBinding=()=>identity.binding();
const install = process.env["OPENDYNAMICS_INSTALL"];
const logs=process.env.OPENDYNAMICS_LOGS??(process.env.OPENDYNAMICS_DATA?join(dataDir,"logs"):layout(false).logs);
const installed=installation(install??dataDir,dataDir,logs);
const {version}=JSON.parse(readFileSync(new URL("../package.json",import.meta.url),"utf8"));
const check=async()=>{
 try{
 const result=await checkPlatform(version,process.env.OPENDYNAMICS_BUNDLE);
 note(logs,{at:new Date().toISOString(),event:result.verified?"verified":"no trusted key",to:result.latest?.version});
 return result;
 }catch(e){note(logs,{at:new Date().toISOString(),event:"verification refused"});throw e}
};
// "localhost" is both loopback addresses, and browsers usually try [::1] first. Both are held, so that no other
// program can answer for the books there; only a machine without IPv6 goes without.
const listen = (make: () => Server, at: number) => Promise.all(["127.0.0.1", "::1"].map((host) => new Promise<void>((ok, fail) => {
  make().once("error", (e: NodeJS.ErrnoException) => (host === "::1" && ["EADDRNOTAVAIL", "EAFNOSUPPORT"].includes(e.code ?? "") ? ok() : fail(e)))
    .listen(at, host, ok);
})));
await listen(() => createPreview(books, () => port, passkeys, site), previewPort);
await listen(() => createApp(books, () => previewPort, undefined, undefined, passkeys, check, site, installed, devices,identity), port);
console.log(`OpenDynamics on ${site?.app ?? `http://localhost:${port}`} (data: ${dataDir})`);
if (!passkeys.enrolled) console.log(`No passkey yet. Open that address and enter the setup code: ${passkeys.setupCode}`);
