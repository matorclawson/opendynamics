#!/usr/bin/env node
// The one command: `opendynamics <command>`. Each command is a module that reads its arguments when imported.
import { request } from "node:http";
import { migratePaths,places } from "./paths.ts";

const usage = `usage: opendynamics <command>
  server                              serve the books
  upgrade --check | --dry-run --bundle DIR   verify a signed platform release
  migrate-paths                       move ~/.opendynamics under ac.zeo
  auth reset <code>                   confirm a sign-in reset started in a browser
  reset-passkeys                      remove every passkey
  backup <new-dir>                    copy the books and originals, and verify the copy
  verify <backup-dir>                 check a backup
  restore <backup-dir> <new-data-dir> restore into an empty folder`;

/** Whether anything is listening where the app would be. */
const listening = (port: number) => new Promise<boolean>((ok) => {
  request({ host: "127.0.0.1", port, path: "/health", timeout: 2000 }, (res) => { res.resume(); ok(true); })
    .on("timeout", function (this: { destroy(): void }) { this.destroy(); })
    .on("error", (e: NodeJS.ErrnoException) => ok(e.code !== "ECONNREFUSED")).end();
});

const [command, ...rest] = process.argv.slice(2);
const bare = rest.length === 0;
if (command === "server" && bare) {
  process.argv.splice(2, 1);
  await import("./main.ts");
} else if (command === "upgrade") await import("./platform-cli.ts");
else if ((command === "reset-passkeys" && bare) || (command === "auth" && rest[0] === "reset" && rest.length === 2)) await import("./main.ts");
else if (command === "backup" || command === "verify" || command === "restore") await import("./backup-cli.ts");
else if(command==="migrate-paths"&&rest.length===1&&rest[0]==="--dry-run") console.log(JSON.stringify({...places(),override:process.env.OPENDYNAMICS_DATA??null,changed:false}));
else if (command === "migrate-paths" && bare) {
  try {
    const port = Number(process.env["OPENDYNAMICS_PORT"] ?? 4173);
    if (await listening(port)) throw new Error(`something is listening on port ${port}: stop OpenDynamics first. Nothing was moved`);
    console.log(migratePaths());
  } catch (e) {
    console.error((e as Error).message);
    process.exitCode = 1;
  }
} else {
  const asked = command === "help" || command === "--help";
  (asked ? console.log : console.error)(usage);
  process.exitCode = asked ? 0 : 1;
}
