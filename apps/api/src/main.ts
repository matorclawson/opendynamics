import { homedir } from "node:os";
import { join } from "node:path";
import { Books } from "./books.ts";
import { createApp, createPreview } from "./server.ts";
import { Passkeys } from "./passkey.ts";

const port = Number(process.env["OPENDYNAMICS_PORT"] ?? 4173);
const previewPort = Number(process.env["OPENDYNAMICS_PREVIEW_PORT"] ?? port + 1);
if (port === previewPort) throw new Error("the preview port must differ from the app port");
const dataDir = process.env["OPENDYNAMICS_DATA"] ?? join(homedir(), ".opendynamics");
const books = new Books(dataDir);
const passkeys = new Passkeys(dataDir);
createPreview(books, () => port, passkeys).listen(previewPort, "127.0.0.1", () =>
  createApp(books, () => previewPort, undefined, undefined, passkeys).listen(port, "127.0.0.1", () => {
    console.log(`OpenDynamics on http://localhost:${port} (data: ${dataDir})`);
    if (!passkeys.enrolled) console.log(`No passkey yet. Open that address and enter the setup code: ${passkeys.setupCode}`);
  }));
