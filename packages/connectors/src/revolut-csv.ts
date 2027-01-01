// Revolut Business CSV reader. The column names are ASSUMED: no sanitized real export has been
// verified yet. Anything unexpected fails the whole file; nothing is rounded or silently dropped.
// To be replaced by chaperone-pack-revolut behind the same BankLeg shape.
import { createHash } from "node:crypto";

export interface BankLeg {
  upstreamId: string; currency: string; state: string; bookedDate: string | null;
  amount: bigint; fee: bigint | null; description: string; contentSha256: string;
}

const REQUIRED = ["ID", "Date completed (UTC)", "State", "Description", "Amount", "Fee", "Payment currency"] as const;
const CURRENCIES = new Set(["SGD", "EUR", "GBP", "USD", "MXN"]);
const MAX = 2n ** 63n - 1n;

/** Strict RFC 4180: quoted fields, doubled quotes, CR LF or LF. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], field = "", i = 0, quoted = false, closed = false;
  const endField = () => { row.push(field); field = ""; closed = false; };
  const endRow = () => { endField(); rows.push(row); row = []; };
  if (text.includes("\0")) throw new RangeError("NUL byte in CSV");
  while (i < text.length) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i += 2; continue; }
      if (c === '"') { quoted = false; closed = true; } else field += c;
    } else if (c === ",") endField();
    else if (c === "\n") endRow();
    else if (c === "\r" && text[i + 1] === "\n") { endRow(); i++; }
    else if (c === '"' && field === "" && !closed) quoted = true;
    else if (closed || c === '"' || c === "\r") throw new RangeError("malformed CSV quoting");
    else field += c;
    i++;
  }
  if (quoted) throw new RangeError("unterminated quoted field");
  if (field !== "" || closed || row.length) endRow();
  return rows;
}

function signedMinor(text: string, what: string): bigint {
  const m = /^(-)?(\d{1,17})(?:\.(\d{1,2}))?$/.exec(text);
  if (!m) throw new RangeError(`${what} must be a plain decimal with at most 2 places, got "${text.slice(0, 40)}"`);
  const v = BigInt(m[2]!) * 100n + BigInt((m[3] ?? "").padEnd(2, "0"));
  if (v > MAX) throw new RangeError(`${what} out of range`);
  return m[1] ? -v : v;
}

export function readRevolutCsv(bytes: Uint8Array): BankLeg[] {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/^\uFEFF/, "");
  const [header, ...rows] = parseCsv(text);
  if (!header || rows.length === 0) throw new RangeError("CSV has no data rows");
  if (rows.length > 5000) throw new RangeError("CSV has more than 5000 rows; split the export");
  if (new Set(header).size !== header.length) throw new RangeError("duplicate column names");
  const missing = REQUIRED.filter((c) => !header.includes(c));
  if (missing.length) throw new RangeError(`missing columns: ${missing.join(", ")}`);
  const seen = new Set<string>();
  return rows.map((row, n) => {
    const at = `row ${n + 2}`;
    if (row.length !== header.length) throw new RangeError(`${at}: expected ${header.length} fields, got ${row.length}`);
    const get = (name: (typeof REQUIRED)[number]) => row[header.indexOf(name)]!;
    const upstreamId = get("ID"), currency = get("Payment currency"), state = get("State");
    if (!upstreamId || upstreamId.length > 128) throw new RangeError(`${at}: bad ID`);
    if (!CURRENCIES.has(currency)) throw new RangeError(`${at}: unsupported currency`);
    if (!/^[A-Z_]{1,32}$/.test(state)) throw new RangeError(`${at}: unexpected state`);
    const key = JSON.stringify([upstreamId, currency]);
    if (seen.has(key)) throw new RangeError(`${at}: the same ID and currency appear twice`);
    seen.add(key);
    const completed = get("Date completed (UTC)");
    const date = /^(\d{4}-\d{2}-\d{2})(?:[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?)?$/.exec(completed)?.[1] ?? null;
    if (completed !== "" && (date === null || !new Date(`${date}T00:00:00Z`).toJSON()?.startsWith(date))) throw new RangeError(`${at}: unrecognized completion date`);
    if (state === "COMPLETED" && date === null) throw new RangeError(`${at}: completed row without a date`);
    // Every column is part of the identity of a revision, independent of column order.
    const content = JSON.stringify(header.map((h, i) => [h, row[i]]).sort((a, b) => (a[0]! < b[0]! ? -1 : 1)));
    return {
      upstreamId, currency, state, bookedDate: date,
      amount: signedMinor(get("Amount"), `${at}: amount`),
      fee: get("Fee") === "" ? null : signedMinor(get("Fee"), `${at}: fee`),
      description: get("Description").slice(0, 500),
      contentSha256: createHash("sha256").update(content).digest("hex"),
    };
  });
}
