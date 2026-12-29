import { backup, restore, verify } from "./backup.ts";
import { dataFolder } from "./paths.ts";

const [command, a, b] = process.argv.slice(2);
try {
  if (command === "backup" && a && !b) console.log(`Backed up and verified ${backup(dataFolder(), a).originals.length} originals to ${a}`);
  else if (command === "verify" && a && !b) console.log(`OK: database and ${verify(a).originals.length} originals`);
  else if (command === "restore" && a && b) console.log(`Restored ${restore(a, b).originals.length} originals to ${b}. Start with OPENDYNAMICS_DATA=${b}`);
  else throw new Error("usage: opendynamics backup <new-dir> | verify <backup-dir> | restore <backup-dir> <new-data-dir>");
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
}
