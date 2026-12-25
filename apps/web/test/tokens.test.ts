// The shared design system's own linter: canonical token sheet, no colours or tiny type outside it.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

test("the UI passes the ZEO token linter", () => {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const run = spawnSync(process.execPath, [root + "scripts/check-zeo-tokens.mjs", root, "--ui-dir", "apps/web"], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
});
