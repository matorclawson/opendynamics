import type { Server } from "node:http";
import { rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Books } from "./books.ts";
import { createApp, createPreview } from "./server.ts";
import { Passkeys } from "./passkey.ts";

const port = Number(process.env["OPENDYNAMICS_PORT"] ?? 4173);
const previewPort = Number(process.env["OPENDYNAMICS_PREVIEW_PORT"] ?? port + 1);
if (port === previewPort) throw new Error("the preview port must differ from the app port");
const dataDir = process.env["OPENDYNAMICS_DATA"] ?? join(homedir(), ".opendynamics");
// `npm start -- reset-passkeys`, for an owner who can no longer sign in. Whoever can run it can read the books anyway.
if (process.argv[2] === "reset-passkeys") {
  rmSync(join(dataDir, "passkeys.json"), { force: true });
  console.log("Passkeys removed. Start OpenDynamics again for a new setup code.");
  process.exit(0);
}
const books = new Books(dataDir);
const passkeys = new Passkeys(dataDir);
// "localhost" is both loopback addresses, and browsers usually try [::1] first. Both are held, so that no other
// program can answer for the books there; only a machine without IPv6 goes without.
const listen = (make: () => Server, at: number) => Promise.all(["127.0.0.1", "::1"].map((host) => new Promise<void>((ok, fail) => {
  make().once("error", (e: NodeJS.ErrnoException) => (host === "::1" && ["EADDRNOTAVAIL", "EAFNOSUPPORT"].includes(e.code ?? "") ? ok() : fail(e)))
    .listen(at, host, ok);
})));
await listen(() => createPreview(books, () => port, passkeys), previewPort);
await listen(() => createApp(books, () => previewPort, undefined, undefined, passkeys), port);
console.log(`OpenDynamics on http://localhost:${port} (data: ${dataDir})`);
if (!passkeys.enrolled) console.log(`No passkey yet. Open that address and enter the setup code: ${passkeys.setupCode}`);
