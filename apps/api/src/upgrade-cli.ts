// `node upgrade-cli.ts`, run as root on a server installed as deploy/README.md describes: by hand, or by
// ac.zeo.opendynamics-upgrade.path when the app asks.
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { get } from "node:http";
import { join } from "node:path";
import { releaseKey } from "./updates.ts";
import { asOwner, upgrade } from "./upgrade.ts";
import { note, requestFile, type Run } from "./install.ts";

const root = process.env["OPENDYNAMICS_INSTALL"] ?? "/opt/ac.zeo/apps/ac.zeo.opendynamics";
const dataDir = process.env["OPENDYNAMICS_DATA"] ?? "/var/lib/ac.zeo/ac.zeo.opendynamics";
const logs = process.env["OPENDYNAMICS_LOGS"] ?? "/var/log/ac.zeo/opendynamics";
const backups = process.env["OPENDYNAMICS_BACKUPS"] ?? "/var/lib/ac.zeo/opendynamics/backups";
// The app has to read the history, whatever umask this was started under. What must be private is given its own mode.
process.umask(0o022);
const keyFile = process.env["OPENDYNAMICS_RELEASE_KEY"] ?? "/etc/ac.zeo/opendynamics/release-public.pem";
const port = Number(process.env["OPENDYNAMICS_PORT"] ?? 4173);
const systemctl = (verb: string) => void execFileSync("systemctl", [verb, "ac.zeo.opendynamics"], { stdio: "inherit" });
// The name on this machine, which the app answers for /health even when it is served publicly.
const health = () => new Promise<{ version?: string; commit?: string }>((ok) => {
  get({ host: "127.0.0.1", port, path: "/health", headers: { host: `localhost:${port}` }, timeout: 2000 }, (res) => {
    let text = "";
    res.on("data", (c) => (text += c)).on("end", () => { try { ok(JSON.parse(text)); } catch { ok({}); } });
  }).on("timeout", function (this: { destroy(): void }) { this.destroy(); }).on("error", () => ok({}));
});

// The request stays until the lock is held, or until why there will be no run is in the history: the app sees one or
// the other at every moment. It goes once, so one asked for after this run is not taken with it. As the books' owner: it
// is the app's file. Only a file or a link goes: a folder by that name is left with what it holds.
let taken = false;
const take = () => {
  if (taken) return;
  asOwner(dataDir, () => rmSync(join(dataDir, requestFile), { force: true }));
  taken = true;
};

// Whether this run has written to the history; other runs write to the same file.
let recorded = false;
const write = (entry: Run) => {
  note(logs, entry);
  recorded = true;
};

async function run(): Promise<void> {
  const key = releaseKey(keyFile);
  if (!key) throw new Error(`no release key at ${keyFile}: nothing can be verified`);
  const installed = await upgrade({ root, dataDir, logs, backups, key, locked: take, write, service: {
    stop: () => systemctl("stop"),
    start: () => systemctl("start"),
    async answers(release) {
      for (let i = 0; i < 30; i++) {
        const h = await health();
        if (h.version === `v${release.version}` && h.commit === release.commit.slice(0, 12)) return true;
        await new Promise((r) => setTimeout(r, 1000));
      }
      return false;
    },
  } });
  console.log(`Upgraded to ${installed.version}.`);
}

try {
  try { await run(); } catch (e) {
    // Whatever stopped it is in the history before the request goes. If it cannot be written, the request stays: the
    // app goes on saying it is waiting.
    if (!recorded) {
      console.error((e as Error).message);
      write({ at: new Date().toISOString(), event: "not installed", why: (e as Error).message });
    }
    take();
    throw e;
  }
  take();
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
}
