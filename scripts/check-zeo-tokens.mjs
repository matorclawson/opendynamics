#!/usr/bin/env node
// ============================================================================
// ZEO DESIGN SYSTEM v1.2 — HARD CI TOKEN & CSS LINTER (ADR-002 Law 3)
// Zero dependencies. Node >= 20 ESM.
//
// Usage:
//   node check-zeo-tokens.mjs <repo-root> [--ui-dir <subdir>] [--canonical-dir <dir>]
//
// Rules (all FAIL-CLOSED, exit 1 on any violation):
//   ZEO-TOK-001  No zombie ProfRod / monkeypatch files (brand/tokens.ts,
//                brand/theme.css, brand/palettes.css, hardware.css, @theme static)
//   ZEO-TOK-002  zeo-tokens.css present and byte-identical to canonical sheet
//                (and zeo-tailwind.css byte-identical if Tailwind is imported)
//   ZEO-TOK-003  Single theme attribute: html[data-zeo-theme="dark|light"] ONLY
//                (bans legacy data-palette= and data-appearance=)
//   ZEO-TOK-004  Zero hardcoded color literals (#hex, rgb/rgba, hsl/hsla, oklch)
//                outside zeo-tokens.css
//   ZEO-TOK-005  Typography floor: zero font-size < 12px (0.75rem) outside
//                explicit `/* zeo-eyebrow */` annotations (min 10px)
//   ZEO-TOK-006  No zombie Tailwind: if `@import 'tailwindcss'` is present,
//                zeo-tailwind.css must be imported AND Tailwind utility classes
//                must actually be used in UI templates
//   ZEO-TOK-007  Zero layout-jump selectors (:has(.switchboard) / :has(.drawer)
//                mutating shell/list grid geometry)
// ============================================================================

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const args = process.argv.slice(2);
const repoRoot = path.resolve(args[0] && !args[0].startsWith("--") ? args[0] : process.cwd());

function flagVal(name) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : null;
}

const CANONICAL_TOKENS_SHA256 =
  "b8cfdd668ab08239ad418dccb0d359ca734494f227cf1436b205d0c6515259c9";
const CANONICAL_TAILWIND_SHA256 =
  "f41f8b80cc83edb94c336f21279c665de280f1a94943435c73976d792f127016";

const uiDirArg = flagVal("--ui-dir");
const canonicalDirArg = flagVal("--canonical-dir");
const canonicalDir = canonicalDirArg ? path.resolve(canonicalDirArg) : null;

const IGNORE_DIRS = new Set([
  ".git", "node_modules", ".next", "dist", "build", "target", "coverage",
  ".turbo", ".cache", "legacy", "zeosigner-remediation-draft", "tests", "__tests__"
]);

const ZOMBIE_BASENAMES = new Set([
  "hardware.css",
  "palettes.css",
]);

const ZOMBIE_REL_ENDS = [
  "brand/tokens.ts",
  "brand/theme.css",
  "brand/theme.mjs",
  "brand/palettes.css",
];

const violations = [];
function fail(rule, file, line, msg) {
  const rel = path.relative(repoRoot, file);
  violations.push({ rule, file: rel, line, msg });
}

function sha256(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORE_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

const scanRoot = uiDirArg ? path.join(repoRoot, uiDirArg) : repoRoot;
const allFiles = walk(scanRoot);
const cssFiles = allFiles.filter((f) => f.endsWith(".css"));
const uiCodeFiles = allFiles.filter((f) => /\.(tsx|jsx|ts|html|svelte|vue)$/.test(f));

// ── ZEO-TOK-001: Zombie files & stale ProfRod markers ───────────────────────
for (const f of allFiles) {
  const rel = path.relative(repoRoot, f).replaceAll("\\", "/");
  const base = path.basename(f);
  if (ZOMBIE_BASENAMES.has(base) || ZOMBIE_REL_ENDS.some((e) => rel.endsWith(e))) {
    fail("ZEO-TOK-001", f, 1, `Zombie legacy stylesheet/token file must be deleted: ${rel}`);
  }
  if (f.endsWith(".css") || f.endsWith("tokens.ts")) {
    const txt = fs.readFileSync(f, "utf8");
    const lines = txt.split("\n");
    lines.forEach((ln, idx) => {
      const noComment = ln.replace(/\/\*.*?\*\//g, "");
      if (base !== "zeo-tailwind.css" && noComment.includes("@theme static")) {
        fail("ZEO-TOK-001", f, idx + 1, "Forbidden '@theme static' (use zeo-tailwind.css '@theme inline')");
      }
      if (ln.includes("Sovereign Agents / Prof Rod brand universe") || ln.includes("WARM_CREAM")) {
        fail("ZEO-TOK-001", f, idx + 1, "Stale ProfRod/Sovereign Agents token copy inside ZEO software repo");
      }
    });
  }
}

// ── ZEO-TOK-002: Canonical zeo-tokens.css (& zeo-tailwind.css) parity ───────
// Always fail-closed against pinned ZEO v1.2 SHA-256 digests (or explicit --canonical-dir).
const foundTokens = cssFiles.filter((f) => path.basename(f) === "zeo-tokens.css");
const foundTailwind = cssFiles.filter((f) => path.basename(f) === "zeo-tailwind.css");

let expectedTokensHash = CANONICAL_TOKENS_SHA256;
let expectedTailwindHash = CANONICAL_TAILWIND_SHA256;
if (canonicalDir) {
  const canonTokens = path.join(canonicalDir, "zeo-tokens.css");
  const canonTailwind = path.join(canonicalDir, "zeo-tailwind.css");
  if (!fs.existsSync(canonTokens) || !fs.existsSync(canonTailwind)) {
    fail("ZEO-TOK-002", canonicalDir, 1, `--canonical-dir missing zeo-tokens.css or zeo-tailwind.css: ${canonicalDir}`);
  } else {
    expectedTokensHash = sha256(canonTokens);
    expectedTailwindHash = sha256(canonTailwind);
  }
}

if (foundTokens.length === 0) {
  fail("ZEO-TOK-002", scanRoot, 1, "Missing canonical zeo-tokens.css");
} else {
  for (const tf of foundTokens) {
    const actual = sha256(tf);
    if (actual !== expectedTokensHash) {
      fail("ZEO-TOK-002", tf, 1, `zeo-tokens.css drifted from canonical ZEO v1.2 (expected sha256 ${expectedTokensHash.slice(0, 12)}, got ${actual.slice(0, 12)})`);
    }
  }
}

let importsTailwind = false;
let importsZeoTailwind = false;

// ── ZEO-TOK-003, 004, 005, 007: Scan CSS files (excluding zeo-tokens.css) ───
const HEX_RE = /#[0-9a-fA-F]{3,8}\b/;
const FUNC_COLOR_RE = /\b(?:rgba?|hsla?|oklch|oklab)\s*\(/i;
const FONT_SIZE_RE = /font-size\s*:\s*([0-9.]+)(px|rem)\b/i;

for (const f of cssFiles) {
  const base = path.basename(f);
  const txt = fs.readFileSync(f, "utf8");
  const lines = txt.split("\n");

  if (/@import\s+['"]tailwindcss['"]/.test(txt)) importsTailwind = true;
  if (/zeo-tailwind\.css/.test(txt)) importsZeoTailwind = true;

  if (base === "zeo-tokens.css" || base === "zeo-tailwind.css") continue;

  lines.forEach((rawLine, idx) => {
    const lineNo = idx + 1;
    // Strip block comments on the same line for color/selector checks, keep rawLine for eyebrow check
    const stripped = rawLine.replace(/\/\*.*?\*\//g, "");

    // ZEO-TOK-003: Legacy theme attributes
    if (/data-palette\s*=|data-appearance\s*=/.test(stripped)) {
      fail("ZEO-TOK-003", f, lineNo, "Legacy theme attribute (use html[data-zeo-theme=\"dark|light\"] only)");
    }

    // ZEO-TOK-004: Hardcoded color literals (ignore SVG data URLs & comments)
    if (!stripped.includes("data:image/svg+xml")) {
      if (HEX_RE.test(stripped)) {
        fail("ZEO-TOK-004", f, lineNo, `Hardcoded hex color outside zeo-tokens.css: ${stripped.trim().slice(0, 90)}`);
      } else if (FUNC_COLOR_RE.test(stripped)) {
        fail("ZEO-TOK-004", f, lineNo, `Hardcoded rgb/hsl/oklch color outside zeo-tokens.css: ${stripped.trim().slice(0, 90)}`);
      }
    }

    // ZEO-TOK-005: Typography floor (< 12px / < 0.75rem)
    const m = stripped.match(FONT_SIZE_RE);
    if (m) {
      const val = parseFloat(m[1]);
      const px = m[2].toLowerCase() === "rem" ? val * 16 : val;
      const isEyebrow = rawLine.includes("zeo-eyebrow");
      if (px < 12 && !(isEyebrow && px >= 10)) {
        fail("ZEO-TOK-005", f, lineNo, `Font size ${m[1]}${m[2]} (${px}px) violates 12px readable floor (use --zeo-text-meta or annotate 10px+ eyebrow with /* zeo-eyebrow */)`);
      }
    }

    // ZEO-TOK-007: Layout-jump selectors
    if (/:has\(\.(?:switchboard|drawer)\)/.test(stripped)) {
      fail("ZEO-TOK-007", f, lineNo, "Forbidden layout-jump selector (:has(.switchboard|.drawer)) mutates shell geometry across sibling items");
    }
  });
}

// ── ZEO-TOK-003 in UI code files (TSX/JSX/HTML) ─────────────────────────────
let tailwindUtilityHits = 0;
const TW_UTIL_RE = /\bclass(?:Name)?=["'][^"']*\b(?:flex|grid|px-\d|py-\d|p-\d|gap-\d|bg-(?:bg|surface|card|inset|accent|rail)|text-(?:ink|h1|h2|body|meta)|border-(?:hair|rule)|rounded-(?:sm|md)|shadow-switch|h-ctrl)\b/;

for (const f of uiCodeFiles) {
  const txt = fs.readFileSync(f, "utf8");
  const lines = txt.split("\n");
  lines.forEach((ln, idx) => {
    if (/data-palette|data-appearance|dataset\.palette|dataset\.appearance/.test(ln)) {
      fail("ZEO-TOK-003", f, idx + 1, "Legacy theme attribute in code (use data-zeo-theme / dataset.zeoTheme)");
    }
    if (TW_UTIL_RE.test(ln)) tailwindUtilityHits++;
  });
}

// ── ZEO-TOK-006: No zombie Tailwind ─────────────────────────────────────────
if (importsTailwind) {
  if (foundTailwind.length === 0 || !importsZeoTailwind) {
    fail("ZEO-TOK-006", scanRoot, 1, "Tailwind is imported without canonical zeo-tailwind.css (@theme inline bridge)");
  } else {
    for (const twf of foundTailwind) {
      const actualTw = sha256(twf);
      if (actualTw !== expectedTailwindHash) {
        fail("ZEO-TOK-006", twf, 1, `zeo-tailwind.css drifted from canonical ZEO v1.2 (expected sha256 ${expectedTailwindHash.slice(0, 12)}, got ${actualTw.slice(0, 12)})`);
      }
    }
  }
  if (tailwindUtilityHits === 0) {
    fail("ZEO-TOK-006", scanRoot, 1, "Zombie Tailwind: '@import tailwindcss' present but 0 Tailwind utility classes found in UI templates — either use Tailwind utilities or drop tailwindcss");
  }
}

// ── Report ──────────────────────────────────────────────────────────────────
if (violations.length === 0) {
  console.log(`PASS: ZEO v1.2 token lint clean (${cssFiles.length} CSS files, ${uiCodeFiles.length} UI files, ${tailwindUtilityHits} Tailwind utility hits).`);
  process.exit(0);
}

const byRule = new Map();
for (const v of violations) {
  byRule.set(v.rule, (byRule.get(v.rule) ?? 0) + 1);
}
console.error(`FAIL: ${violations.length} ZEO v1.2 token violation(s) in ${repoRoot}`);
for (const [rule, count] of [...byRule.entries()].sort()) {
  console.error(`  ${rule}: ${count}`);
}
console.error("");
for (const v of violations.slice(0, 40)) {
  console.error(`  [${v.rule}] ${v.file}:${v.line} — ${v.msg}`);
}
if (violations.length > 40) {
  console.error(`  ... and ${violations.length - 40} more violation(s).`);
}
process.exit(1);
