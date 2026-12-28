// `node upgrade-cli.ts`, run as root on a server installed as deploy/README.md describes.
import { execFileSync } from "node:child_process";
import { get } from "node:http";
import { join } from "node:path";
import { releaseKey } from "./updates.ts";
import { upgrade } from "./upgrade.ts";

const root = process.env["OPENDYNAMICS_INSTALL"] ?? "/opt/opendynamics";
const dataDir = process.env["OPENDYNAMICS_DATA"] ?? "/var/lib/opendynamics";
const port = Number(process.env["OPENDYNAMICS_PORT"] ?? 4173);
const systemctl = (verb: string) => void execFileSync("systemctl", [verb, "opendynamics"], { stdio: "inherit" });
// The name on this machine, which the app answers for /health even when it is served publicly.
const health = () => new Promise<{ version?: string; commit?: string }>((ok) => {
  get({ host: "127.0.0.1", port, path: "/health", headers: { host: `localhost:${port}` }, timeout: 2000 }, (res) => {
    let text = "";
    res.on("data", (c) => (text += c)).on("end", () => { try { ok(JSON.parse(text)); } catch { ok({}); } });
  }).on("timeout", function (this: { destroy(): void }) { this.destroy(); }).on("error", () => ok({}));
});

try {
  const key = releaseKey(join(root, "release-public.pem"));
  if (!key) throw new Error(`no release key at ${join(root, "release-public.pem")}: nothing can be verified`);
  const installed = await upgrade({ root, dataDir, key, service: {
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
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
}
