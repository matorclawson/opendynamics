import { homedir } from "node:os";
import { join } from "node:path";
import { Books } from "./books.ts";
import { createApp } from "./server.ts";

const port = Number(process.env["OPENDYNAMICS_PORT"] ?? 4173);
const dataDir = process.env["OPENDYNAMICS_DATA"] ?? join(homedir(), ".opendynamics");
createApp(new Books(dataDir)).listen(port, "127.0.0.1", () => console.log(`OpenDynamics on http://127.0.0.1:${port} (data: ${dataDir})`));
