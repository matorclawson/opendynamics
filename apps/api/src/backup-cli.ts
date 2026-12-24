import { homedir } from "node:os";
import { join } from "node:path";
import { backup, restore, verify } from "./backup.ts";

const [command, a, b] = process.argv.slice(2);
const dataDir = process.env["OPENDYNAMICS_DATA"] ?? join(homedir(), ".opendynamics");
try {
  if (command === "backup" && a && !b) console.log(`Backed up ${backup(dataDir, a).originals.length} originals to ${a}`), verify(a), console.log("Verified.");
  else if (command === "verify" && a && !b) console.log(`OK: database and ${verify(a).originals.length} originals`);
  else if (command === "restore" && a && b) console.log(`Restored ${restore(a, b).originals.length} originals to ${b}. Start with OPENDYNAMICS_DATA=${b}`);
  else throw new Error("usage: backup <new-dir> | verify <backup-dir> | restore <backup-dir> <new-data-dir>");
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
}
