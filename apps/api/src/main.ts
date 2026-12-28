import type { Server } from "node:http";
import { Books } from "./books.ts";
import { createApp, createPreview, type Site } from "./server.ts";
import { Passkeys } from "./passkey.ts";
import { installation } from "./install.ts";
import { confirmRequest } from "./recovery.ts";
import { openFolder } from "./paths.ts";

const port = Number(process.env["OPENDYNAMICS_PORT"] ?? 4173);
const previewPort = Number(process.env["OPENDYNAMICS_PREVIEW_PORT"] ?? port + 1);
if (port === previewPort) throw new Error("the preview port must differ from the app port");
// Held until this process ends: `migrate-paths` moves nothing while it is.
let dataDir: string;
try { dataDir = openFolder().folder; } catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}
// `opendynamics reset-passkeys`, for an owner who can no longer sign in. Whoever can run it can read the books anyway.
if (process.argv[2] === "reset-passkeys") {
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
    const { token, from, started } = confirmRequest(dataDir, process.argv[4] ?? "");
    console.log(`A reset was started at ${started}${from ? ` from ${from}` : ""}. Go on only if that was you: whoever gets this token and started it takes over these books.\n\nConfirmation token: ${token}`);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
  process.exit(0);
}
const books = new Books(dataDir);
const passkeys = new Passkeys(dataDir, Date.now, site ? new URL(site.app).hostname : undefined);
// Set where the server was installed as deploy/README.md describes, and an updater waits for requests.
const install = process.env["OPENDYNAMICS_INSTALL"];
const installed = install ? installation(install, dataDir, process.env["OPENDYNAMICS_LOGS"] ?? install) : undefined;
// "localhost" is both loopback addresses, and browsers usually try [::1] first. Both are held, so that no other
// program can answer for the books there; only a machine without IPv6 goes without.
const listen = (make: () => Server, at: number) => Promise.all(["127.0.0.1", "::1"].map((host) => new Promise<void>((ok, fail) => {
  make().once("error", (e: NodeJS.ErrnoException) => (host === "::1" && ["EADDRNOTAVAIL", "EAFNOSUPPORT"].includes(e.code ?? "") ? ok() : fail(e)))
    .listen(at, host, ok);
})));
await listen(() => createPreview(books, () => port, passkeys, site), previewPort);
await listen(() => createApp(books, () => previewPort, undefined, undefined, passkeys, undefined, site, installed), port);
console.log(`OpenDynamics on ${site?.app ?? `http://localhost:${port}`} (data: ${dataDir})`);
if (!passkeys.enrolled) console.log(`No passkey yet. Open that address and enter the setup code: ${passkeys.setupCode}`);
