// Builds and signs the files of a release. Run by the holder of the release key; it publishes nothing.
//
//   node scripts/build-release.ts OUT_DIR KEY.pem [COMMIT]
//
// OUT_DIR receives the source archive, MANIFEST.json, a signature for each, and SHA256SUMS. The version is the one
// in apps/api/package.json at COMMIT (default HEAD), and released_at is that commit's time.
import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, sign, type KeyObject } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { archiveName, buildManifest, manifestName, releaseFile } from "../apps/api/src/release.ts";

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

export function buildRelease(out: string, key: KeyObject, commit = "HEAD", repo = fileURLToPath(new URL("..", import.meta.url))) {
  if (key.asymmetricKeyType !== "ed25519") throw new Error("the release key must be Ed25519");
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { maxBuffer: 1 << 28 });
  const full = git("rev-parse", "--verify", `${commit}^{commit}`).toString().trim();
  const { version } = JSON.parse(git("show", `${full}:apps/api/package.json`).toString()) as { version: string };
  const released_at = new Date(git("show", "-s", "--format=%cI", full).toString().trim()).toISOString();
  const release = { version, commit: full, released_at };
  const prefix = `opendynamics-${version}/`, name = archiveName(version);
  const archive = git("archive", "--format=tar.gz", `--prefix=${prefix}`, `--add-virtual-file=${prefix}${releaseFile}:${JSON.stringify(release)}`, full);
  const manifest = Buffer.from(buildManifest(release, sha256(archive)));
  const files: [string, Buffer | string][] = [
    [name, archive], [`${name}.sig`, sign(null, archive, key).toString("base64")],
    [manifestName, manifest], [`${manifestName}.sig`, sign(null, manifest, key).toString("base64")],
  ];
  files.push(["SHA256SUMS", files.map(([file, data]) => `${sha256(Buffer.from(data))}  ${file}\n`).join("")]);
  mkdirSync(out, { recursive: true });
  for (const [file, data] of files) writeFileSync(join(out, file), data);
  return { ...release, files: files.map(([file]) => file) };
}

if (process.argv[1] && import.meta.filename === realpathSync(process.argv[1])) {
  const [out, keyFile, commit] = process.argv.slice(2);
  if (!out || !keyFile) throw new Error("Usage: node scripts/build-release.ts OUT_DIR KEY.pem [COMMIT]");
  const built = buildRelease(out, createPrivateKey(readFileSync(keyFile)), commit);
  console.log(`Built v${built.version} at ${built.commit} into ${out}:\n  ${built.files.join("\n  ")}`);
}
