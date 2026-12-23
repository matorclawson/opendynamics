// Layer-2 recognition hook. Output is an unverified PROPOSAL: it is never stored as a review and never
// posted. No live Pomar runner exists yet; the architecture requires it to stay off until a pinned
// build's mount, callback and teardown behaviour are verified.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtractionRunner } from "../../../packages/extractor/src/index.ts";
import { CURRENCIES, parseAmount } from "./money.ts";

export type Proposal = Partial<Record<"vendor" | "number" | "date" | "currency" | "amount", string>>;

function accept(evidence: unknown): Proposal {
  const e = (typeof evidence === "object" && evidence !== null ? evidence : {}) as Record<string, unknown>;
  const text = (k: string) => (Object.hasOwn(e, k) && typeof e[k] === "string" && (e[k] as string).length <= 200 ? (e[k] as string) : undefined);
  const out: Proposal = {};
  const vendor = text("vendor"), number = text("number"), date = text("date"), currency = text("currency"), amount = text("amount");
  if (vendor) out.vendor = vendor;
  if (number) out.number = number;
  if (date && /^\d{4}-\d{2}-\d{2}$/.test(date) && new Date(`${date}T00:00:00Z`).toJSON()?.startsWith(date)) out.date = date;
  if (currency && (CURRENCIES as readonly string[]).includes(currency)) {
    out.currency = currency;
    try { if (amount) { parseAmount(amount, currency); out.amount = amount; } } catch { /* unusable amount stays unknown */ }
  }
  return out;
}

export async function propose(runner: ExtractionRunner, bytes: Buffer, mediaType: string): Promise<Proposal> {
  const batchDir = mkdtempSync(join(tmpdir(), "od-batch-"));
  const file = `document.${mediaType === "application/pdf" ? "pdf" : mediaType === "image/png" ? "png" : "jpg"}`;
  try {
    writeFileSync(join(batchDir, file), bytes, { mode: 0o400 });
    const results = await runner.extract({ batchDir, files: [file] });
    if (results.length !== 1 || results[0]!.file !== file) throw new Error("runner result does not match the staged document");
    return accept(results[0]!.evidence);
  } finally { rmSync(batchDir, { recursive: true, force: true }); }
}
