// Application service over the store. All invariants that matter are enforced by the database;
// this layer validates input, keeps originals, and orders the writes.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { openDatabase, migrate } from "../../../packages/store/src/index.ts";
import { businessKey, formatAmount, parseAmount } from "./money.ts";

export class UserError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}

export interface ReviewInput { vendor: string; number: string; date: string; currency: string; amount: string; expenseAccount: string }

const CHART: [string, string, string, string][] = [
  ["software", "6100", "Software & cloud", "expense"],
  ["travel", "6200", "Travel", "expense"],
  ["office", "6300", "Office", "expense"],
  ["professional", "6400", "Professional fees", "expense"],
  ["payables", "2000", "Accounts payable", "liability"],
];

function sniff(b: Buffer): string | undefined {
  if (b.subarray(0, 5).toString("latin1") === "%PDF-") return "application/pdf";
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  return undefined;
}

export class Books {
  private readonly db: DatabaseSync;
  private readonly objects: string;
  readonly company: string;
  private readonly reviewer: string;

  constructor(dataDir: string, opts: { company?: string; reviewer?: string } = {}) {
    this.company = opts.company ?? "dreamhuggers";
    this.reviewer = opts.reviewer ?? "local-owner";
    this.objects = join(dataDir, "objects");
    mkdirSync(this.objects, { recursive: true, mode: 0o700 });
    this.db = openDatabase(join(dataDir, "books.sqlite"));
    migrate(this.db);
    this.tx(() => {
      if (!this.one("SELECT 1 FROM company WHERE id = ?", this.company)) {
        this.run("INSERT INTO company VALUES (?, 'SGD')", this.company);
        for (const [id, code, name, type] of CHART) this.run("INSERT INTO account VALUES (?,?,?,?,?)", this.company, id, code, name, type);
      }
    });
  }

  close(): void { this.db.close(); }

  private stmt(sql: string) { const s = this.db.prepare(sql); s.setReadBigInts(true); return s; }
  private run(sql: string, ...args: SQLInputValue[]) { this.stmt(sql).run(...args); }
  private one<T>(sql: string, ...args: SQLInputValue[]): T | undefined { return this.stmt(sql).get(...args) as T | undefined; }
  private all<T>(sql: string, ...args: SQLInputValue[]): T[] { return this.stmt(sql).all(...args) as T[]; }
  private tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try { const out = fn(); this.db.exec("COMMIT"); return out; }
    catch (e) { if (this.db.isTransaction) this.db.exec("ROLLBACK"); throw e; }
  }

  accounts() {
    return this.all<{ id: string; code: string; name: string; type: string }>(
      "SELECT id, code, name, type FROM account WHERE company_id = ? ORDER BY code", this.company);
  }

  /** Original bytes are durably on disk (content-addressed, unencrypted) before the row exists. */
  addDocument(bytes: Buffer): { id: string; duplicate: boolean } {
    const mediaType = sniff(bytes);
    if (!mediaType) throw new UserError("only PDF, PNG or JPEG files are accepted", 415);
    if (bytes.length > 8 * 1024 * 1024) throw new UserError("file exceeds 8 MiB", 413);
    const sha = createHash("sha256").update(bytes).digest("hex");
    const tmp = join(this.objects, `.${randomUUID()}.tmp`);
    try {
      const fd = openSync(tmp, "wx", 0o600);
      try {
        for (let n = 0; n < bytes.length;) n += writeSync(fd, bytes, n);
        fsyncSync(fd);
      } finally { closeSync(fd); }
      renameSync(tmp, join(this.objects, sha));
    } finally { rmSync(tmp, { force: true }); }
    const dir = openSync(this.objects, "r");
    try { fsyncSync(dir); } finally { closeSync(dir); }
    return this.tx(() => {
      const existing = this.one<{ id: string }>("SELECT id FROM document WHERE company_id = ? AND sha256 = ?", this.company, sha);
      if (existing) return { id: existing.id, duplicate: true };
      const id = randomUUID();
      this.run("INSERT INTO document VALUES (?,?,?,?,?,?)", this.company, id, sha, mediaType, bytes.length, new Date().toISOString());
      return { id, duplicate: false };
    });
  }

  content(id: string): { mediaType: string; bytes: Buffer } {
    const d = this.document(id);
    const bytes = readFileSync(join(this.objects, d.sha256));
    if (createHash("sha256").update(bytes).digest("hex") !== d.sha256) throw new Error(`stored original for ${id} is corrupt`);
    return { mediaType: d.media_type, bytes };
  }

  private document(id: string) {
    const d = this.one<{ sha256: string; media_type: string }>("SELECT sha256, media_type FROM document WHERE company_id = ? AND id = ?", this.company, id);
    if (!d) throw new UserError("document not found", 404);
    return d;
  }

  private link(id: string) {
    return this.one<{ entry_id: string; reversal: string | null }>(
      `SELECT k.entry_id, r.id AS reversal FROM expense_link k
       LEFT JOIN journal_entry r ON r.company_id = k.company_id AND r.reverses_id = k.entry_id
       WHERE k.company_id = ? AND k.document_id = ?`, this.company, id);
  }

  /** Manual entry: records what was typed as an extraction, then the review of it. */
  review(id: string, input: ReviewInput): { version: number } {
    const vendor = businessKey(input.vendor), number = businessKey(input.number);
    if (!vendor || !number || vendor.length > 200 || number.length > 200) throw new UserError("vendor and invoice number are required (max 200 characters)");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) throw new UserError("date must be YYYY-MM-DD");
    let amount: bigint;
    try { amount = parseAmount(input.amount, input.currency); } catch (e) { throw new UserError((e as Error).message); }
    return this.tx(() => {
      this.document(id);
      if (this.link(id)) throw new UserError("document is already posted", 409);
      this.assertNumberFree(vendor, number);
      const next = (table: "expense_extraction" | "expense_review") =>
        this.one<{ v: bigint }>(`SELECT COALESCE(max(version), 0) + 1 AS v FROM ${table} WHERE company_id = ? AND document_id = ?`, this.company, id)!.v;
      const ev = next("expense_extraction"), rv = next("expense_review"), now = new Date().toISOString();
      this.run("INSERT INTO expense_extraction VALUES (?,?,?,?,?)", this.company, id, ev, JSON.stringify({ source: "manual", ...input }), now);
      this.run("INSERT INTO expense_review VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
        this.company, id, rv, ev, this.reviewer, now, vendor, number, input.date, input.currency, amount, input.expenseAccount, "payables");
      return { version: Number(rv) };
    });
  }

  private assertNumberFree(vendor: string, number: string): void {
    if (this.one("SELECT 1 FROM expense_link WHERE company_id = ? AND vendor_key = ? AND number_key = ?", this.company, vendor, number))
      throw new UserError("this vendor invoice number has already been posted; a correction needs a new number", 409);
  }

  private nextSeq(): bigint {
    return this.one<{ s: bigint }>("SELECT COALESCE(max(seq), 0) + 1 AS s FROM journal_entry WHERE company_id = ?", this.company)!.s;
  }

  /** The caller names the review version it saw, so a newer review is never posted unseen. */
  post(id: string, reviewVersion: bigint): { entryId: string } {
    return this.tx(() => {
      this.document(id);
      if (this.link(id)) throw new UserError("document is already posted", 409);
      const r = this.one<{ version: bigint; vendor_key: string; number_key: string; accounting_date: string; currency: string; amount: bigint; expense_account_id: string; counter_account_id: string }>(
        "SELECT * FROM expense_review WHERE company_id = ? AND document_id = ? ORDER BY version DESC LIMIT 1", this.company, id);
      if (!r || r.version !== reviewVersion) throw new UserError("review changed or missing; reload and confirm again", 409);
      this.assertNumberFree(r.vendor_key, r.number_key);
      const entry = randomUUID();
      this.run("INSERT INTO journal_line VALUES (?,?,1,?,?,0)", this.company, entry, r.expense_account_id, r.amount);
      this.run("INSERT INTO journal_line VALUES (?,?,2,?,0,?)", this.company, entry, r.counter_account_id, r.amount);
      this.run("INSERT INTO expense_link VALUES (?,?,?,?,?,?)", this.company, id, r.version, entry, r.vendor_key, r.number_key);
      this.run("INSERT INTO journal_entry VALUES (?,?,?,?,?,?,NULL)", this.company, entry, this.nextSeq(), r.currency, r.accounting_date, "expense invoice");
      return { entryId: entry };
    });
  }

  /** Reversal keeps the document posted and its invoice number used, permanently. */
  reverse(id: string, date: string): { entryId: string } {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new UserError("date must be YYYY-MM-DD");
    return this.tx(() => {
      const k = this.link(id);
      if (!k) throw new UserError("document is not posted", 409);
      if (k.reversal) throw new UserError("already reversed", 409);
      const o = this.one<{ currency: string; accounting_date: string }>("SELECT currency, accounting_date FROM journal_entry WHERE company_id = ? AND id = ?", this.company, k.entry_id)!;
      if (date < o.accounting_date) throw new UserError("reversal cannot be dated before the original");
      const entry = randomUUID();
      this.run(`INSERT INTO journal_line SELECT company_id, ?, line_no, account_id, credit, debit FROM journal_line WHERE company_id = ? AND entry_id = ?`, entry, this.company, k.entry_id);
      this.run("INSERT INTO journal_entry VALUES (?,?,?,?,?,?,?)", this.company, entry, this.nextSeq(), o.currency, date, "reversal", k.entry_id);
      return { entryId: entry };
    });
  }

  documents() {
    return this.all<{ id: string; media_type: string; received_at: string }>(
      "SELECT id, media_type, received_at FROM document WHERE company_id = ? ORDER BY received_at DESC, id", this.company,
    ).map((d) => {
      // Show what was typed; the normalized keys are only for duplicate detection.
      const r = this.one<{ version: bigint; vendor: string; number: string; accounting_date: string; currency: string; amount: bigint; expense_account_id: string }>(
        `SELECT r.version, r.accounting_date, r.currency, r.amount, r.expense_account_id,
           COALESCE(json_extract(x.result, '$.vendor'), r.vendor_key) AS vendor,
           COALESCE(json_extract(x.result, '$.number'), r.number_key) AS number
         FROM expense_review r JOIN expense_extraction x
           ON x.company_id = r.company_id AND x.document_id = r.document_id AND x.version = r.extraction_version
         WHERE r.company_id = ? AND r.document_id = ? ORDER BY r.version DESC LIMIT 1`, this.company, d.id);
      const k = this.link(d.id);
      return {
        id: d.id, mediaType: d.media_type, receivedAt: d.received_at,
        status: k ? (k.reversal ? "reversed" : "posted") : r ? "reviewed" : "received",
        review: r ? { version: Number(r.version), vendor: r.vendor, number: r.number, date: r.accounting_date, currency: r.currency, amount: formatAmount(r.amount), expenseAccount: r.expense_account_id } : null,
      };
    });
  }

  /** Net (debit - credit) per currency and account, summed in BigInt. */
  trialBalance() {
    const rows = this.all<{ currency: string; code: string; name: string; debit: bigint; credit: bigint }>(
      `SELECT e.currency, a.code, a.name, l.debit, l.credit FROM journal_line l
       JOIN journal_entry e ON e.company_id = l.company_id AND e.id = l.entry_id
       JOIN account a ON a.company_id = l.company_id AND a.id = l.account_id
       WHERE l.company_id = ? ORDER BY e.currency, a.code`, this.company);
    const net = new Map<string, { currency: string; code: string; name: string; net: bigint }>();
    for (const r of rows) {
      const key = `${r.currency} ${r.code}`;
      const cur = net.get(key) ?? { currency: r.currency, code: r.code, name: r.name, net: 0n };
      cur.net += r.debit - r.credit;
      net.set(key, cur);
    }
    return [...net.values()].map((v) => ({ ...v, net: formatAmount(v.net) }));
  }
}
