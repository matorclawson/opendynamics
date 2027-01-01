// Application service over the store. All invariants that matter are enforced by the database;
// this layer validates input, keeps originals, and orders the writes.
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { openDatabase, schemaFingerprint, migrate } from "../../../packages/store/src/index.ts";
import { businessKey, formatAmount, parseAmount } from "./money.ts";
import { readRevolutCsv } from "../../../packages/connectors/src/revolut-csv.ts";
import { suggestCategory } from "./categorize.ts";
import { zip, type Entry } from "./zip.ts";

const wireCounter=(value:bigint)=>value<=BigInt(Number.MAX_SAFE_INTEGER)?Number(value):value.toString();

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
  ["bank", "1000", "Bank", "asset"],
  ["opening-equity", "3000", "Opening balance equity", "equity"],
  ["supplier-credits", "1200", "Supplier credits", "asset"],
  ["supplier-advances", "1300", "Supplier advances", "asset"],
];

function sniff(b: Buffer): string | undefined {
  if (b.subarray(0, 5).toString("latin1") === "%PDF-") return "application/pdf";
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  return undefined;
}

// Neutralize spreadsheet formulas in text that came from documents or people.
const cell = (v: string) => `"${(/^[=+\-@\t\r]/.test(v) ? `'${v}` : v).replaceAll('"', '""')}"`;

export class Books {
  private readonly db: DatabaseSync;
  private readonly objects: string;
  private readonly dataDir: string;
  readonly company: string;
  private readonly owner: string;
  private agentActor?:string;
  private get reviewer(){return this.agentActor??this.owner}

  constructor(dataDir: string, opts: { company?: string; reviewer?: string } = {}) {
    this.company = opts.company ?? "dreamhuggers";
    this.owner = opts.reviewer ?? "local-owner";
    this.dataDir = dataDir;
    this.objects = join(dataDir, "objects");
    mkdirSync(this.objects, { recursive: true, mode: 0o700 });
    this.db = openDatabase(join(dataDir, "books.sqlite"));
    migrate(this.db);
    this.tx(() => {
      if (!this.one("SELECT 1 FROM company WHERE id = ?", this.company)) this.run("INSERT INTO company VALUES (?, 'SGD')", this.company);
      // Books created by an earlier version gain any account added since.
      for (const [id, code, name, type] of CHART)
        if (!this.one("SELECT 1 FROM account WHERE company_id = ? AND id = ?", this.company, id))
          this.run("INSERT INTO account VALUES (?,?,?,?,?)", this.company, id, code, name, type);
    });
  }

  close(): void { this.db.close(); }

  private stmt(sql: string) { const s = this.db.prepare(sql); s.setReadBigInts(true); return s; }
  private run(sql: string, ...args: SQLInputValue[]) { this.stmt(sql).run(...args); }
  private one<T>(sql: string, ...args: SQLInputValue[]): T | undefined { return this.stmt(sql).get(...args) as T | undefined; }
  private all<T>(sql: string, ...args: SQLInputValue[]): T[] { return this.stmt(sql).all(...args) as T[]; }
  private tx<T>(fn: () => T): T {
    if(this.agentTransaction)return fn();
    this.db.exec("BEGIN IMMEDIATE");
    try { const out = fn(); this.db.exec("COMMIT"); return out; }
    catch (e) { if (this.db.isTransaction) this.db.exec("ROLLBACK"); throw e; }
  }

  packRequest(from:string,to:string){
    this.checkPeriod(from,to);
    if(this.company!=="dreamhuggers")throw new UserError("unsupported export company");
    return {streamPack:true,dir:this.dataDir,from,to};
  }
  fingerprint(){return schemaFingerprint(this.db)}
  agentVersion(){
    const {epoch,watermark}=this.position();
    return epoch+"."+watermark;
  }
  private agentTransaction=false;
  private attached=false;
  private attachedFile?:{dev:number,ino:number};

  // Include historical links and their reversals to detect an ABA transition.
  entityVersion(kind:"document"|"entry",id:string){
    const c=this.company;
    const history=kind==="entry"
      ? this.all("SELECT id,reverses_id FROM journal_entry WHERE company_id=? AND (id=? OR reverses_id=?) ORDER BY id",c,id,id)
      : [
        this.one("SELECT sha256 FROM document WHERE company_id=? AND id=?",c,id),
        this.one("SELECT max(version) AS v FROM expense_review WHERE company_id=? AND document_id=?",c,id),
        this.all(`WITH related(e) AS (
          SELECT entry_id FROM expense_link WHERE company_id=? AND document_id=?
          UNION SELECT entry_id FROM bank_match WHERE company_id=? AND document_id=?
          UNION SELECT entry_id FROM credit_note WHERE company_id=? AND (invoice_document_id=? OR document_id=?)
          UNION SELECT entry_id FROM advance_application WHERE company_id=? AND invoice_document_id=?
        ) SELECT e,r.id FROM related LEFT JOIN journal_entry r ON r.company_id=? AND r.reverses_id=e ORDER BY e,r.id`,c,id,c,id,c,id,id,c,id,c)
      ];
    const epoch=this.epoch();
    return kind+"."+createHash("sha256").update(JSON.stringify([epoch,c,kind,id,history],(_,v)=>typeof v==="bigint"?v.toString():v)).digest("hex");
  }
  // One Revolut source and one bank account exist today. Count append-only
  // events, including reversals, so match -> undo cannot restore an old token.
  private cachedBank?:{stamp:string,value:string};
  private cachedWatermark?:{stamp:string,value:number};
  // Compare on this connection only. Never cache a transaction's provisional state.
  private snapshot<T>(read:(stamp?:string)=>T,stamp=true):T{
    // An enclosing transaction (especially the writer) always recomputes.
    if(this.db.isTransaction)return read();
    this.db.exec("BEGIN DEFERRED");
    try{
      this.one("SELECT rootpage FROM main.sqlite_schema LIMIT 1");
      const value=read(stamp?this.stamp():undefined);
      this.db.exec("COMMIT");
      return value;
    }catch(e){
      if(this.db.isTransaction)this.db.exec("ROLLBACK");
      throw e;
    }
  }
  agentStatus(){
    return this.snapshot(stamp=>({
      book_version:this.readPositionToken(stamp),bank_stream_version:this.readBank(stamp),
      upload_version:this.uploadVersion(),book_fingerprint:this.fingerprint()
    }));
  }
  private readPositionToken(stamp?:string){
    const {epoch,watermark}=this.readPosition(stamp);
    return epoch+"."+watermark;
  }
  private stamp(){
    const external=this.one<{data_version:bigint}>("PRAGMA main.data_version")!.data_version;
    const local=this.one<{n:bigint}>("SELECT total_changes() AS n")!.n;
    return [this.epoch(),external,local].join("/");
  }
  bankVersion(){return this.snapshot(stamp=>this.readBank(stamp))}
  private readBank(stamp?:string){
    if(stamp&&this.cachedBank?.stamp===stamp)return this.cachedBank.value;
    const counters=this.stmt(`WITH uses AS (
      SELECT entry_id FROM bank_match WHERE company_id=:company
      UNION ALL SELECT entry_id FROM advance WHERE company_id=:company
      UNION ALL SELECT entry_id FROM opening_payment WHERE company_id=:company
    ) SELECT
      (SELECT count(*) FROM bank_import WHERE company_id=:company) AS imports,
      (SELECT count(*) FROM bank_transaction WHERE company_id=:company) AS legs,
      (SELECT count(*) FROM bank_category WHERE company_id=:company) AS categories,
      (SELECT count(*) FROM uses) AS links,
      (SELECT count(*) FROM uses u JOIN journal_entry r ON r.company_id=:company AND r.reverses_id=u.entry_id) AS undos`).get({":company":this.company});
    const state=JSON.stringify([this.epoch(),this.company,"revolut-csv","1000",counters],(_,v)=>typeof v==="bigint"?v.toString():v);
    const value="bank."+createHash("sha256").update(state).digest("hex");
    if(stamp)this.cachedBank={stamp,value};
    return value;
  }
  uploadVersion(){return "upload."+this.epoch()}
  private epoch(){
    const file=join(this.dataDir,"activity-epoch");
    try{writeFileSync(file,randomUUID(),{flag:"wx",mode:0o600,flush:true})}catch(e){if((e as NodeJS.ErrnoException).code!=="EEXIST")throw e}
    return readFileSync(file,"utf8");
  }
  agentWrite(device:string,key:string,command:string,expected:string,request:string,hash:string,work:()=>unknown,reason="",scope?:()=>string){
    if(!/^[a-zA-Z0-9._-]{1,128}$/.test(request))throw new UserError("invalid request id");
    if(!this.attached){
      if(this.one<{journal_mode:string}>("PRAGMA journal_mode")?.journal_mode!=="delete")throw new UserError("agent writes require rollback journaling",503);
      const path=join(this.dataDir,"operations.sqlite");
      const file=lstatSync(path,{throwIfNoEntry:false});
      const marker=join(this.dataDir,"operations.required");
      if(!file&&lstatSync(marker,{throwIfNoEntry:false}))throw new UserError("missing receipt database",503);
      if(file&&(!file.isFile()||file.nlink!==1))throw new UserError("unsafe operations database",503);
      this.run("ATTACH DATABASE ? AS operations",path);
      if(this.one<{journal_mode:string}>("PRAGMA operations.journal_mode")?.journal_mode!=="delete"){
        this.db.exec("DETACH DATABASE operations");
        throw new UserError("agent receipts require rollback journaling",503);
      }
      this.db.exec("PRAGMA main.synchronous=FULL");
      this.db.exec(`PRAGMA operations.synchronous=FULL;
      CREATE TABLE IF NOT EXISTS operations.receipt(actor TEXT,device_key TEXT,request TEXT,action TEXT,hash TEXT,reason TEXT,reply TEXT,at TEXT,PRIMARY KEY(device_key,request)) STRICT;
      CREATE TABLE IF NOT EXISTS operations.outbox(seq INTEGER PRIMARY KEY,device_key TEXT,request TEXT,hash TEXT) STRICT;`);
      this.attachedFile=lstatSync(path);
      if(!lstatSync(marker,{throwIfNoEntry:false})){
        writeFileSync(marker,"v1\n",{flag:"wx",mode:0o600,flush:true});
        const fd=openSync(this.dataDir,"r");try{fsyncSync(fd)}finally{closeSync(fd)}
      }
      this.attached=true;
    }
    return this.tx(()=>{
      const live=lstatSync(join(this.dataDir,"operations.sqlite"),{throwIfNoEntry:false});
      if(!live||live.dev!==this.attachedFile?.dev||live.ino!==this.attachedFile?.ino||live.nlink!==1)throw new UserError("receipt database replaced",503);
      for(const db of ["main","operations"]){
        if(this.one<{journal_mode:string}>("PRAGMA "+db+".journal_mode")?.journal_mode!=="delete"||
          this.one<{synchronous:bigint}>("PRAGMA "+db+".synchronous")?.synchronous!==2n)
          throw new UserError("unsafe agent durability mode",503);
      }
      const old=this.one<{hash:string;reply:string}>("SELECT hash,reply FROM operations.receipt WHERE device_key=? AND request=?",key,request);
      if(old){if(old.hash!==hash)throw new UserError("request id reused with different content",409);return JSON.parse(old.reply)}
      const observed=scope&&/^(document|entry|upload|bank)\./.test(expected)?scope():this.agentVersion();
      if(observed!==expected)throw new UserError("book or entity version changed; reload before retrying",409);
      this.agentTransaction=true;this.agentActor="device:"+device;
      try{
        const result=work();
        const reply={device_id:device,request_id:request,command,book_version:this.agentVersion(),result};
        this.run("INSERT INTO operations.receipt VALUES(?,?,?,?,?,?,?,?)",device,key,request,command,hash,reason,JSON.stringify(reply),new Date().toISOString());
        this.run("INSERT INTO operations.outbox(device_key,request,hash) VALUES(?,?,?)",key,request,hash);
        return reply;
      }finally{this.agentTransaction=false;this.agentActor=undefined}
    });
  }
  confirmAmount(doc:string,version:bigint,amount:bigint,currency:string){
    if(!this.one("SELECT 1 FROM expense_review WHERE company_id=? AND document_id=? AND version=? AND amount=? AND currency=?",this.company,doc,version,amount,currency))
      throw new UserError("review amount, currency or version changed",409);
  }
  reverseEntry(entry:string,date:string){
    const doc=(table:string)=>this.one<{document_id:string}>(`SELECT document_id FROM ${table} WHERE company_id=? AND entry_id=?`,this.company,entry)?.document_id;
    const inv=doc("expense_link");if(inv)return this.reverse(inv,date);
    const payment=doc("bank_match");if(payment)return this.unmatch(payment,date);
    const credit=doc("credit_note");if(credit)return this.reverseCreditNote(credit,date);
    if(this.one("SELECT 1 FROM advance WHERE company_id=? AND entry_id=?",this.company,entry))return this.reverseAdvance(entry,date);
    if(this.one("SELECT 1 FROM advance_application WHERE company_id=? AND entry_id=?",this.company,entry))return this.reverseApplication(entry,date);
    if(this.one("SELECT 1 FROM opening_payment WHERE company_id=? AND entry_id=?",this.company,entry))return this.reverseOpeningPayment(entry,date);
    if(this.openingBalances().some(x=>x.entryId===entry&&x.date===date))return this.reverseOpeningBalances(entry);
    throw new UserError("entry cannot be reversed on this date",409);
  }
  entries(from:string,to:string,account?:string,id?:string){
    const groups=new Map<string,any>();
    for(const r of this.ledgerRows(from,to)){
      if(id&&r.entry!==id)continue;
      const item=groups.get(r.entry)??{entry_id:r.entry,seq:String(r.seq),date:r.date,currency:r.currency,lines:[]};
      item.lines.push({account:r.code,debit_minor:String(r.debit),credit_minor:String(r.credit)});
      groups.set(r.entry,item);
    }
    return [...groups.values()].filter(x=>!account||x.lines.some((l:any)=>l.account===account));
  }
  reportFile(name:string,from:string,to:string){
    if(name==="ledger")return this.ledgerCsv(from,to);
    const key=(name==="expenses"?"expense-report":name)+".csv";
    const data=this.packFiles(from,to,false).find(f=>f.name===key);
    if(!data)throw new UserError("unknown report");
    return data.data.toString("utf8");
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
  review(id: string, input: ReviewInput): { version: number|string } {
    const vendor = businessKey(input.vendor), number = businessKey(input.number);
    if (!vendor || !number || vendor.length > 200 || number.length > 200) throw new UserError("vendor and invoice number are required (max 200 characters)");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) throw new UserError("date must be YYYY-MM-DD");
    let amount: bigint;
    try { amount = parseAmount(input.amount, input.currency); } catch (e) { throw new UserError((e as Error).message); }
    return this.tx(() => {
      this.document(id);
      if (this.link(id)) throw new UserError("document is already posted", 409);
      if (this.creditOf(id)) throw new UserError("document is a credit note", 409);
      this.assertNumberFree(vendor, number);
      const next = (table: "expense_extraction" | "expense_review") =>
        this.one<{ v: bigint }>(`SELECT COALESCE(max(version), 0) + 1 AS v FROM ${table} WHERE company_id = ? AND document_id = ?`, this.company, id)!.v;
      const ev = next("expense_extraction"), rv = next("expense_review"), now = new Date().toISOString();
      this.run("INSERT INTO expense_extraction VALUES (?,?,?,?,?)", this.company, id, ev, JSON.stringify({ source: "manual", ...input }), now);
      this.run("INSERT INTO expense_review VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
        this.company, id, rv, ev, this.reviewer, now, vendor, number, input.date, input.currency, amount, input.expenseAccount, "payables");
      return { version: wireCounter(rv) };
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
      if (this.creditOf(id)) throw new UserError("document is a credit note", 409);
      const r = this.one<{ version: bigint; vendor_key: string; number_key: string; accounting_date: string; currency: string; amount: bigint; expense_account_id: string; counter_account_id: string }>(
        "SELECT * FROM expense_review WHERE company_id = ? AND document_id = ? ORDER BY version DESC LIMIT 1", this.company, id);
      if (!r || r.version !== reviewVersion) throw new UserError("review changed or missing; reload and confirm again", 409);
      this.assertNumberFree(r.vendor_key, r.number_key);
      // Only the document matters here: invoice and credit note numbers are separate sequences.
      const used = this.evidenceUsedUntil(id, "", "");
      if (r.accounting_date < used) throw new UserError(`this document counted as a credit note until ${used}; the invoice cannot be dated before that`, 409);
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
    return this.refusals(() => {
      const k = this.link(id);
      if (!k) throw new UserError("document is not posted", 409);
      if (k.reversal) throw new UserError("already reversed", 409);
      const o = this.one<{ currency: string; accounting_date: string }>("SELECT currency, accounting_date FROM journal_entry WHERE company_id = ? AND id = ?", this.company, k.entry_id)!;
      if (this.payment(id)) throw new UserError("this invoice has a payment; undo the payment first", 409);
      if (this.credited(id) > 0n) throw new UserError("this invoice has a credit note; reverse the credit note first", 409);
      if (this.applied(id) > 0n) throw new UserError("an advance is applied to this invoice; reverse the application first", 409);
      const creditReversed = this.lastCreditReversal(id);
      if (date < creditReversed) throw new UserError(`reversal cannot be dated before its credit note was reversed (${creditReversed})`);
      if (date < o.accounting_date) throw new UserError("reversal cannot be dated before the original");
      const undone = this.lastUndo("m.document_id = ?", id);
      if (date < undone) throw new UserError(`reversal cannot be dated before the payment was undone (${undone})`);
      return { entryId: this.mirror(k.entry_id, o.currency, date, "reversal") };
    });
  }

  private mirror(original: string, currency: string, date: string, memo: string): string {
    const entry = randomUUID();
    this.run(`INSERT INTO journal_line SELECT company_id, ?, line_no, account_id, credit, debit FROM journal_line WHERE company_id = ? AND entry_id = ?`, entry, this.company, original);
    this.run("INSERT INTO journal_entry VALUES (?,?,?,?,?,?,?)", this.company, entry, this.nextSeq(), currency, date, memo, original);
    return entry;
  }

  private creditOf(documentId: string) {
    return this.one<{ entry_id: string; invoice_document_id: string; number_key: string; amount: bigint; relieves: string }>(
      "SELECT * FROM active_credit_note WHERE company_id = ? AND document_id = ?", this.company, documentId);
  }

  /** Active credits against an invoice; with `relieves`, only those on that account. */
  private credited(invoiceId: string, relieves?: "payables" | "supplier-credits"): bigint {
    return this.all<{ amount: bigint; relieves: string }>("SELECT amount, relieves FROM active_credit_note WHERE company_id = ? AND invoice_document_id = ?", this.company, invoiceId)
      .reduce((sum, n) => (!relieves || n.relieves === relieves ? sum + n.amount : sum), 0n);
  }

  /** Active advance applications against an invoice. */
  private applied(invoiceId: string): bigint {
    return this.all<{ amount: bigint }>("SELECT amount FROM active_application WHERE company_id = ? AND invoice_document_id = ?", this.company, invoiceId)
      .reduce((sum, a) => sum + a.amount, 0n);
  }

  /**
   * The database holds the dating and amount rules for advances (migration 0010), so they are written once.
   * Its refusals are worded for the person making the entry.
   */
  private refusals<T>(fn: () => T): T {
    try { return this.tx(fn); }
    catch (e) { if ((e as { code?: string }).code === "ERR_SQLITE_ERROR") throw new UserError((e as Error).message, 409); throw e; }
  }

  private dated(date: string): void {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !new Date(`${date}T00:00:00Z`).toJSON()?.startsWith(date)) throw new UserError("date must be a real date, YYYY-MM-DD");
  }

  private postPair(debit: string, credit: string, amount: bigint, currency: string, date: string, memo: string, record: (entry: string) => void): string {
    const entry = randomUUID();
    this.run("INSERT INTO journal_line VALUES (?,?,1,?,?,0)", this.company, entry, debit, amount);
    this.run("INSERT INTO journal_line VALUES (?,?,2,?,0,?)", this.company, entry, credit, amount);
    record(entry);
    this.run("INSERT INTO journal_entry VALUES (?,?,?,?,?,?,NULL)", this.company, entry, this.nextSeq(), currency, date, memo);
    return entry;
  }

  /** Record a whole bank outflow as paid to a supplier ahead of their invoice. */
  recordAdvance(input: { bankId: string; currency: string; revision: bigint; vendor: string }): { advanceId: string } {
    const vendor = businessKey(input.vendor);
    if (!vendor || vendor.length > 200) throw new UserError("supplier name is required (max 200 characters)");
    return this.refusals(() => {
      const t = this.latestBank().find((x) => x.upstream_id === input.bankId && x.currency === input.currency);
      if (!t || BigInt(t.revision) !== input.revision) throw new UserError("that bank row changed or is missing; reload and choose again", 409);
      if (t.state !== "COMPLETED" || !t.feeReported || t.fee !== 0n || t.amount >= 0n) throw new UserError("only a completed payment out, without a fee, can be an advance", 409);
      return { advanceId: this.postPair("supplier-advances", "bank", -t.amount, t.currency, t.booked_date!, "supplier advance", (entry) =>
        this.run("INSERT INTO advance VALUES (?,?,?,'revolut-csv',?,?,?,?,?,?)",
          this.company, entry, vendor, t.upstream_id, t.currency, t.revision, -t.amount, this.reviewer, new Date().toISOString())) };
    });
  }

  private activeAdvance(advanceId: string) {
    const a = this.one<{ currency: string; amount: bigint }>("SELECT currency, amount FROM active_advance WHERE company_id = ? AND entry_id = ?", this.company, advanceId);
    if (!a) throw new UserError("no such active advance", 404);
    return a;
  }

  applyAdvance(advanceId: string, input: { invoice: string; amount: string; date: string }): { applicationId: string } {
    this.dated(input.date);
    return this.refusals(() => {
      const a = this.activeAdvance(advanceId);
      let amount: bigint;
      try { amount = parseAmount(input.amount, a.currency); } catch (e) { throw new UserError((e as Error).message); }
      if (amount <= 0n) throw new UserError("amount must be positive");
      this.document(input.invoice);
      return { applicationId: this.postPair("payables", "supplier-advances", amount, a.currency, input.date, "advance applied", (entry) =>
        this.run("INSERT INTO advance_application VALUES (?,?,?,?,?,?,?)",
          this.company, entry, advanceId, input.invoice, amount, this.reviewer, new Date().toISOString())) };
    });
  }

  reverseAdvance(advanceId: string, date: string): { entryId: string } {
    this.dated(date);
    return this.refusals(() => {
      const a = this.activeAdvance(advanceId);
      if (this.one("SELECT 1 FROM active_application WHERE company_id = ? AND advance_entry_id = ?", this.company, advanceId))
        throw new UserError("this advance has been applied; reverse the application first", 409);
      return { entryId: this.mirror(advanceId, a.currency, date, "advance reversal") };
    });
  }

  reverseApplication(applicationId: string, date: string): { entryId: string } {
    this.dated(date);
    return this.refusals(() => {
      const p = this.one<{ currency: string }>(
        `SELECT e.currency FROM active_application a JOIN journal_entry e ON e.company_id = a.company_id AND e.id = a.entry_id
         WHERE a.company_id = ? AND a.entry_id = ?`, this.company, applicationId);
      if (!p) throw new UserError("no such active application", 404);
      return { entryId: this.mirror(applicationId, p.currency, date, "advance application reversal") };
    });
  }

  /** Active advances, what is left of each, and where the rest went. */
  advances() {
    return this.all<{ entry_id: string; vendor_key: string; currency: string; amount: bigint; upstream_id: string; description: string; date: string }>(
      `SELECT a.entry_id, a.vendor_key, a.currency, a.amount, a.upstream_id, t.description, e.accounting_date AS date FROM active_advance a
       JOIN bank_transaction t ON t.company_id = a.company_id AND t.provider = a.provider AND t.upstream_id = a.upstream_id
         AND t.currency = a.currency AND t.revision = a.revision
       JOIN journal_entry e ON e.company_id = a.company_id AND e.id = a.entry_id WHERE a.company_id = ? ORDER BY e.accounting_date, a.entry_id`, this.company)
      .map((a) => {
        const used = this.all<{ entry_id: string; invoice_document_id: string; amount: bigint; date: string }>(
          `SELECT p.entry_id, p.invoice_document_id, p.amount, e.accounting_date AS date FROM active_application p
           JOIN journal_entry e ON e.company_id = p.company_id AND e.id = p.entry_id
           WHERE p.company_id = ? AND p.advance_entry_id = ? ORDER BY e.accounting_date, p.entry_id`, this.company, a.entry_id);
        return {
          id: a.entry_id, vendor: a.vendor_key, currency: a.currency, amount: formatAmount(a.amount), bankId: a.upstream_id, description: a.description, date: a.date,
          remaining: formatAmount(used.reduce((left, p) => left - p.amount, a.amount)),
          applications: used.map((p) => ({ id: p.entry_id, invoice: p.invoice_document_id, amount: formatAmount(p.amount), date: p.date })),
        };
      });
  }

  /** The last day a reversed credit still counted this document or supplier number, or "" if never. */
  private evidenceUsedUntil(documentId: string, vendor: string, number: string): string {
    return this.one<{ d: string | null }>(
      `SELECT max(r.accounting_date) AS d FROM credit_note o
       JOIN journal_entry e ON e.company_id = o.company_id AND e.id = o.entry_id
       JOIN journal_entry r ON r.company_id = o.company_id AND r.reverses_id = o.entry_id
       WHERE o.company_id = ? AND r.accounting_date > e.accounting_date AND (o.document_id = ? OR (o.vendor_key = ? AND o.number_key = ?))`,
      this.company, documentId, vendor, number)!.d ?? "";
  }

  /** The earliest day a payment may be dated, given the credits it has to account for. */
  private paymentFloor(invoiceId: string): string {
    return this.one<{ d: string | null }>(
      `SELECT max(CASE WHEN r.id IS NULL THEN e.accounting_date WHEN r.accounting_date > e.accounting_date THEN r.accounting_date END) AS d
       FROM (SELECT company_id, entry_id FROM credit_note UNION ALL SELECT company_id, entry_id FROM advance_application) n
       JOIN journal_entry e ON e.company_id = n.company_id AND e.id = n.entry_id
       LEFT JOIN journal_entry r ON r.company_id = n.company_id AND r.reverses_id = n.entry_id
       WHERE n.company_id = ?1 AND n.entry_id IN (
         SELECT entry_id FROM credit_note WHERE company_id = ?1 AND invoice_document_id = ?2 AND relieves = 'payables'
         UNION ALL SELECT entry_id FROM advance_application WHERE company_id = ?1 AND invoice_document_id = ?2)`, this.company, invoiceId)!.d ?? "";
  }

  private lastCreditReversal(invoiceId: string, relieves = "%"): string {
    return this.one<{ d: string | null }>(
      `SELECT max(r.accounting_date) AS d FROM credit_note n JOIN journal_entry r ON r.company_id = n.company_id AND r.reverses_id = n.entry_id
       WHERE n.company_id = ? AND n.invoice_document_id = ? AND n.relieves LIKE ?`, this.company, invoiceId, relieves)!.d ?? "";
  }

  /**
   * Record a document as the supplier's credit note against a posted invoice. Vendor, currency and expense
   * account come from that invoice. Before payment it reduces what is owed; after it, the supplier owes us.
   */
  creditNote(documentId: string, input: { invoice: string; number: string; date: string; amount: string }): { entryId: string } {
    const number = businessKey(input.number);
    if (!number || number.length > 200) throw new UserError("credit note number is required (max 200 characters)");
    if (/[^ -~]/.test(number)) throw new UserError("credit note number may use only plain letters, digits and punctuation");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) throw new UserError("date must be YYYY-MM-DD");
    return this.refusals(() => {
      this.document(documentId);
      if (this.link(documentId)) throw new UserError("document is already posted as an invoice", 409);
      this.document(input.invoice);
      const k = this.link(input.invoice);
      if (!k || k.reversal) throw new UserError("the invoice is not posted, or is reversed", 409);
      const v = this.one<{ vendor_key: string; currency: string; amount: bigint; accounting_date: string; expense_account_id: string; counter_account_id: string }>(
        `SELECT r.vendor_key, r.currency, r.amount, r.accounting_date, r.expense_account_id, r.counter_account_id FROM expense_link l JOIN expense_review r
           ON r.company_id = l.company_id AND r.document_id = l.document_id AND r.version = l.review_version
         WHERE l.company_id = ? AND l.document_id = ?`, this.company, input.invoice)!;
      if (v.counter_account_id !== "payables") throw new UserError("this invoice was not posted to accounts payable, so there is nothing to credit", 409);
      let amount: bigint;
      try { amount = parseAmount(input.amount, v.currency); } catch (e) { throw new UserError((e as Error).message); }
      if (amount <= 0n) throw new UserError("amount must be positive");
      if (this.one("SELECT 1 FROM active_credit_note WHERE company_id = ? AND (document_id = ? OR (vendor_key = ? AND number_key = ?))", this.company, documentId, v.vendor_key, number))
        throw new UserError("this document or credit note number is already recorded", 409);
      if (this.applied(input.invoice) > 0n) throw new UserError("an advance is applied to this invoice; reverse the application first", 409);
      const left = v.amount - this.credited(input.invoice);
      if (amount > left) throw new UserError(`only ${formatAmount(left)} of this invoice is left to credit`, 409);
      const paid = this.payment(input.invoice);
      const relieves = paid ? "supplier-credits" : "payables";
      const earliest = [v.accounting_date, this.lastCreditReversal(input.invoice), paid?.date ?? this.lastUndo("m.document_id = ?", input.invoice)].sort().at(-1)!;
      if (input.date < earliest) throw new UserError(`credit note cannot be dated before ${earliest}`);
      const used = this.evidenceUsedUntil(documentId, v.vendor_key, number);
      if (input.date < used) throw new UserError(`this document or number still counted until ${used}; date the credit note from then`);
      const entry = randomUUID();
      this.run("INSERT INTO journal_line VALUES (?,?,1,?,?,0)", this.company, entry, relieves, amount);
      this.run("INSERT INTO journal_line VALUES (?,?,2,?,0,?)", this.company, entry, v.expense_account_id, amount);
      this.run("INSERT INTO credit_note VALUES (?,?,?,?,?,?,?,?,?,?)",
        this.company, entry, documentId, input.invoice, v.vendor_key, number, amount, relieves, this.reviewer, new Date().toISOString());
      this.run("INSERT INTO journal_entry VALUES (?,?,?,?,?,?,NULL)", this.company, entry, this.nextSeq(), v.currency, input.date, "supplier credit note");
      return { entryId: entry };
    });
  }

  reverseCreditNote(documentId: string, date: string): { entryId: string } {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new UserError("date must be YYYY-MM-DD");
    return this.refusals(() => {
      const n = this.creditOf(documentId);
      if (!n) throw new UserError("document has no active credit note", 409);
      if (n.relieves === "payables" && this.payment(n.invoice_document_id)) throw new UserError("this invoice has a payment; undo the payment first", 409);
      const o = this.one<{ currency: string; accounting_date: string }>("SELECT currency, accounting_date FROM journal_entry WHERE company_id = ? AND id = ?", this.company, n.entry_id)!;
      if (date < o.accounting_date) throw new UserError("reversal cannot be dated before the original");
      const undone = n.relieves === "payables" ? this.lastUndo("m.document_id = ?", n.invoice_document_id) : "";
      if (date < undone) throw new UserError(`the credit note cannot be reversed before the payment was undone (${undone})`);
      return { entryId: this.mirror(n.entry_id, o.currency, date, "credit note reversal") };
    });
  }

  /**
   * Balances as at the end of `date`, when the books start in `currency`. Each amount is in the
   * account's natural sense (money held in an asset, money owed on a liability), negative if the other
   * way round. The difference goes to opening balance equity.
   */
  setOpeningBalances(input: { date: string; currency: string; balances: Record<string, string> }): { entryId: string } {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) throw new UserError("date must be YYYY-MM-DD");
    return this.tx(() => {
      const types = new Map(this.accounts().map((a) => [a.id, a.type]));
      const lines: [string, bigint][] = []; // positive is a debit
      for (const [account, text] of Object.entries(input.balances)) {
        const type = types.get(account);
        if (account === "opening-equity" || (type !== "asset" && type !== "liability" && type !== "equity"))
          throw new UserError("opening balances are for asset, liability and equity accounts; the equity difference is computed");
        if (/^-?0+(\.0{1,2})?$/.test(text)) continue;
        let amount: bigint;
        try { amount = parseAmount(text.replace(/^-/, ""), input.currency); } catch (e) { throw new UserError((e as Error).message); }
        if (text.startsWith("-")) amount = -amount;
        lines.push([account, type === "asset" ? amount : -amount]);
      }
      if (!lines.length) throw new UserError("enter at least one non-zero balance");
      const difference = -lines.reduce((sum, [, v]) => sum + v, 0n);
      if (difference !== 0n) lines.push(["opening-equity", difference]);
      const max = 2n ** 63n - 1n;
      if (lines.some(([, v]) => v > max || v < -max)) throw new UserError("amount out of range");
      const entry = randomUUID();
      lines.forEach(([account, v], i) => this.run("INSERT INTO journal_line VALUES (?,?,?,?,?,?)",
        this.company, entry, i + 1, account, v > 0n ? v : 0n, v < 0n ? -v : 0n));
      this.run("INSERT INTO opening_balance VALUES (?,?,?,?,?)", this.company, entry, input.currency, this.reviewer, new Date().toISOString());
      this.run("INSERT INTO journal_entry VALUES (?,?,?,?,?,?,NULL)", this.company, entry, this.nextSeq(), input.currency, input.date, "opening balance");
      return { entryId: entry };
    });
  }

  /** The active opening balances, amounts in each account's natural sense. */
  openingBalances(): { entryId: string; currency: string; date: string; balances: Record<string, string> }[] {
    const rows = this.all<{ entry: string; currency: string; date: string; account: string; type: string; debit: bigint; credit: bigint }>(
      `SELECT o.entry_id AS entry, o.currency, e.accounting_date AS date, a.id AS account, a.type, l.debit, l.credit FROM opening_balance o
       JOIN journal_entry e ON e.company_id = o.company_id AND e.id = o.entry_id
       JOIN journal_line l ON l.company_id = o.company_id AND l.entry_id = o.entry_id
       JOIN account a ON a.company_id = l.company_id AND a.id = l.account_id
       WHERE o.company_id = ? AND NOT EXISTS (SELECT 1 FROM journal_entry r WHERE r.company_id = o.company_id AND r.reverses_id = o.entry_id)
       ORDER BY o.currency, a.code`, this.company);
    const out = new Map<string, { entryId: string; currency: string; date: string; balances: Record<string, string> }>();
    for (const r of rows) {
      const o = out.get(r.currency) ?? { entryId: r.entry, currency: r.currency, date: r.date, balances: {} };
      o.balances[r.account] = formatAmount(r.type === "asset" ? r.debit - r.credit : r.credit - r.debit);
      out.set(r.currency, o);
    }
    return [...out.values()];
  }

  /**
   * Cancels opening balances on their own date, so they can be entered again. The caller names the entry
   * it saw, so a repeated or delayed request never cancels the replacement.
   */
  reverseOpeningBalances(entryId: string): { entryId: string } {
    return this.tx(() => {
      const o = this.one<{ entry_id: string; currency: string; date: string }>(
        `SELECT o.entry_id, o.currency, e.accounting_date AS date FROM opening_balance o JOIN journal_entry e ON e.company_id = o.company_id AND e.id = o.entry_id
         WHERE o.company_id = ? AND o.entry_id = ? AND NOT EXISTS (SELECT 1 FROM journal_entry r WHERE r.company_id = o.company_id AND r.reverses_id = o.entry_id)`,
        this.company, entryId);
      if (!o) throw new UserError("those opening balances are no longer active; reload before reversing", 409);
      return { entryId: this.mirror(o.entry_id, o.currency, o.date, "opening balance reversal") };
    });
  }

  /** Record a whole bank outflow as paying part or all of the amount owed in the opening balances. */
  payOpening(input: { bankId: string; currency: string; revision: bigint }): { paymentId: string } {
    return this.refusals(() => {
      const t = this.latestBank().find((x) => x.upstream_id === input.bankId && x.currency === input.currency);
      if (!t || BigInt(t.revision) !== input.revision) throw new UserError("that bank row changed or is missing; reload and choose again", 409);
      if (!this.paysOpening(t)) throw new UserError("that bank row cannot pay the opening amount owed; reload and choose again", 409);
      return { paymentId: this.postPair("payables", "bank", -t.amount, t.currency, t.booked_date!, "opening amount paid", (entry) =>
        this.run("INSERT INTO opening_payment VALUES (?,?,'revolut-csv',?,?,?,?,?,?)",
          this.company, entry, t.upstream_id, t.currency, t.revision, -t.amount, this.reviewer, new Date().toISOString())) };
    });
  }

  reverseOpeningPayment(paymentId: string, date: string): { entryId: string } {
    this.dated(date);
    return this.refusals(() => {
      const p = this.one<{ currency: string; date: string }>(
        `SELECT p.currency, e.accounting_date AS date FROM active_opening_payment p JOIN journal_entry e ON e.company_id = p.company_id AND e.id = p.entry_id
         WHERE p.company_id = ? AND p.entry_id = ?`, this.company, paymentId);
      if (!p) throw new UserError("no such active payment", 404);
      if (date < p.date) throw new UserError("reversal cannot be dated before the payment");
      return { entryId: this.mirror(paymentId, p.currency, date, "opening payment reversal") };
    });
  }

  /** What could still be paid against the opening amount owed by a payment dated `date`: the least left on that day or any later one. */
  private openingOwed(currency: string, date: string): bigint {
    const owed = this.one<{ n: bigint }>(
      `SELECT COALESCE(sum(l.credit - l.debit), 0) AS n FROM opening_balance o
       JOIN journal_line l ON l.company_id = o.company_id AND l.entry_id = o.entry_id AND l.account_id = 'payables'
       WHERE o.company_id = ? AND o.currency = ? AND NOT EXISTS (SELECT 1 FROM journal_entry r WHERE r.company_id = o.company_id AND r.reverses_id = o.entry_id)`,
      this.company, currency)!.n;
    const moves = this.all<{ date: string; net: bigint }>(
      `SELECT e.accounting_date AS date, sum(l.debit - l.credit) AS net FROM opening_payment p
       JOIN journal_entry e ON e.company_id = p.company_id AND (e.id = p.entry_id OR e.reverses_id = p.entry_id)
       JOIN journal_line l ON l.company_id = e.company_id AND l.entry_id = e.id AND l.account_id = 'payables'
       WHERE p.company_id = ? AND p.currency = ? GROUP BY e.accounting_date ORDER BY e.accounting_date`, this.company, currency);
    let paid = 0n, most = 0n;
    for (const m of moves) {
      paid += m.net;
      if (m.date <= date) most = paid;
      else if (paid > most) most = paid;
    }
    return owed - most;
  }

  private paysOpening(t: ReturnType<Books["latestBank"]>[number]): boolean {
    if (t.state !== "COMPLETED" || !t.feeReported || t.fee !== 0n || t.amount >= 0n) return false;
    const opened = this.one<{ d: string }>(
      `SELECT e.accounting_date AS d FROM opening_balance o JOIN journal_entry e ON e.company_id = o.company_id AND e.id = o.entry_id
       WHERE o.company_id = ? AND o.currency = ? AND NOT EXISTS (SELECT 1 FROM journal_entry r WHERE r.company_id = o.company_id AND r.reverses_id = o.entry_id)`,
      this.company, t.currency);
    return opened !== undefined && t.booked_date! > opened.d && this.rowUse(t.upstream_id, t.currency) === null &&
      t.booked_date! >= this.rowFreeFrom(t.upstream_id, t.currency) && -t.amount <= this.openingOwed(t.currency, t.booked_date!);
  }

  private openingPaymentOfRow(upstreamId: string, currency: string) {
    return this.one<{ entry_id: string; amount: bigint; date: string }>(
      `SELECT p.entry_id, p.amount, e.accounting_date AS date FROM active_opening_payment p JOIN journal_entry e ON e.company_id = p.company_id AND e.id = p.entry_id
       WHERE p.company_id = ? AND p.provider = 'revolut-csv' AND p.upstream_id = ? AND p.currency = ?`, this.company, upstreamId, currency);
  }

  /** What a bank row is recorded as, if anything. */
  private rowUse(upstreamId: string, currency: string): "advance" | "payment" | "opening payment" | null {
    if (this.advanceOfRow(upstreamId, currency)) return "advance";
    if (this.activeMatchOfRow(upstreamId, currency)) return "payment";
    return this.openingPaymentOfRow(upstreamId, currency) ? "opening payment" : null;
  }

  /** The earliest day the row may be used again: the latest date any earlier use of it was undone. */
  private rowFreeFrom(upstreamId: string, currency: string): string {
    const opening = this.one<{ d: string | null }>(
      `SELECT max(u.accounting_date) AS d FROM opening_payment p JOIN journal_entry u ON u.company_id = p.company_id AND u.reverses_id = p.entry_id
       WHERE p.company_id = ? AND p.upstream_id = ? AND p.currency = ?`, this.company, upstreamId, currency)!.d ?? "";
    return [opening, this.lastAdvanceUndo(upstreamId, currency), this.lastUndo("m.upstream_id = ? AND m.currency = ?", upstreamId, currency)].sort().at(-1)!;
  }

  /** Opening-amount payments in effect at the end of a day. */
  private openingPaymentsAsOf(asOf: string) {
    return this.all<{ upstream_id: string; currency: string; revision: bigint; date: string }>(
      `SELECT p.upstream_id, p.currency, p.revision, e.accounting_date AS date FROM opening_payment p
       JOIN journal_entry e ON e.company_id = p.company_id AND e.id = p.entry_id
       WHERE p.company_id = ? AND e.accounting_date <= ? AND NOT EXISTS (SELECT 1 FROM journal_entry u
         WHERE u.company_id = p.company_id AND u.reverses_id = p.entry_id AND u.accounting_date <= ?)`,
      this.company, asOf, asOf);
  }

  /** The active (not undone) payment of a document, if any. */
  private payment(documentId: string) {
    return this.one<{ entry_id: string; upstream_id: string; currency: string; revision: bigint; date: string }>(
      `SELECT m.entry_id, m.upstream_id, m.currency, m.revision, e.accounting_date AS date FROM bank_match m
       JOIN journal_entry e ON e.company_id = m.company_id AND e.id = m.entry_id
       WHERE m.company_id = ? AND m.document_id = ?
         AND NOT EXISTS (SELECT 1 FROM journal_entry r WHERE r.company_id = m.company_id AND r.reverses_id = m.entry_id)`,
      this.company, documentId);
  }

  private activeMatchOfRow(upstreamId: string, currency: string) {
    return this.one<{ revision: bigint }>(
      `SELECT m.revision FROM bank_match m WHERE m.company_id = ? AND m.provider = 'revolut-csv' AND m.upstream_id = ? AND m.currency = ?
         AND NOT EXISTS (SELECT 1 FROM journal_entry r WHERE r.company_id = m.company_id AND r.reverses_id = m.entry_id)`,
      this.company, upstreamId, currency);
  }

  private advanceOfRow(upstreamId: string, currency: string) {
    return this.one("SELECT 1 FROM active_advance WHERE company_id = ? AND provider = 'revolut-csv' AND upstream_id = ? AND currency = ?", this.company, upstreamId, currency);
  }

  private lastAdvanceUndo(upstreamId: string, currency: string): string {
    return this.one<{ d: string | null }>(
      `SELECT max(u.accounting_date) AS d FROM advance a JOIN journal_entry u ON u.company_id = a.company_id AND u.reverses_id = a.entry_id
       WHERE a.company_id = ? AND a.upstream_id = ? AND a.currency = ?`, this.company, upstreamId, currency)!.d ?? "";
  }

  /** Latest effective date of any payment undo matching the condition, or "" if none. */
  private lastUndo(where: "m.document_id = ?" | "m.upstream_id = ? AND m.currency = ?", ...args: string[]): string {
    return this.one<{ d: string | null }>(
      `SELECT max(u.accounting_date) AS d FROM bank_match m JOIN journal_entry u ON u.company_id = m.company_id AND u.reverses_id = m.entry_id
       WHERE m.company_id = ? AND ${where}`, this.company, ...args)!.d ?? "";
  }

  /** Matches in effect at the end of a day: paid on or before it and not undone on or before it. */
  private matchesAsOf(asOf: string) {
    return this.all<{ document_id: string; upstream_id: string; currency: string; revision: bigint; date: string }>(
      `SELECT m.document_id, m.upstream_id, m.currency, m.revision, e.accounting_date AS date FROM bank_match m
       JOIN journal_entry e ON e.company_id = m.company_id AND e.id = m.entry_id
       WHERE m.company_id = ? AND e.accounting_date <= ? AND NOT EXISTS (SELECT 1 FROM journal_entry u
         WHERE u.company_id = m.company_id AND u.reverses_id = m.entry_id AND u.accounting_date <= ?)`,
      this.company, asOf, asOf);
  }

  /** Posted invoices dated on or before a day and not reversed by it. */
  private invoicesAsOf(asOf: string): Set<string> {
    return new Set(this.all<{ document_id: string }>(
      `SELECT k.document_id FROM expense_link k JOIN journal_entry e ON e.company_id = k.company_id AND e.id = k.entry_id
       WHERE k.company_id = ? AND e.accounting_date <= ? AND NOT EXISTS (SELECT 1 FROM journal_entry r
         WHERE r.company_id = k.company_id AND r.reverses_id = k.entry_id AND r.accounting_date <= ?)`,
      this.company, asOf, asOf).map((r) => r.document_id));
  }

  /**
   * Bank rows that could have paid this invoice: same currency, exact amount, no fee, booked from the
   * invoice date to 60 days after it (advance payments are not supported). Suggestions only; the owner confirms one.
   */
  paymentCandidates(documentId: string, bank?: ReturnType<Books["latestBank"]>) {
    this.document(documentId);
    const k = this.link(documentId);
    if (!k || k.reversal || this.payment(documentId)) return [];
    const v = this.one<{ vendor_key: string; currency: string; amount: bigint; accounting_date: string }>(
      `SELECT r.vendor_key, r.currency, r.amount, r.accounting_date FROM expense_link l JOIN expense_review r
         ON r.company_id = l.company_id AND r.document_id = l.document_id AND r.version = l.review_version
       WHERE l.company_id = ? AND l.document_id = ?`, this.company, documentId)!;
    const day = (offset: number) => new Date(Date.parse(`${v.accounting_date}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);
    const from = v.accounting_date, to = day(60);
    const invoiceUndone = this.lastUndo("m.document_id = ?", documentId);
    const due = v.amount - this.credited(documentId, "payables") - this.applied(documentId);
    const floor = this.paymentFloor(documentId);
    return (bank ?? this.latestBank())
      .filter((t) => t.state === "COMPLETED" && t.feeReported && t.fee === 0n && due > 0n && t.amount === -due && t.booked_date! >= floor && t.currency === v.currency &&
        t.booked_date! >= from && t.booked_date! <= to && this.rowUse(t.upstream_id, t.currency) === null &&
        t.booked_date! >= invoiceUndone && t.booked_date! >= this.rowFreeFrom(t.upstream_id, t.currency))
      .map((t) => ({ id: t.upstream_id, currency: t.currency, revision: wireCounter(t.revision), date: t.booked_date!,
        amount: formatAmount(t.amount), description: t.description, namesVendor: businessKey(t.description).includes(v.vendor_key) }));
  }

  /** Every bank row that could pay an invoice right now, by the same rules that guard the match itself. */
  payable(): { bankId: string; currency: string; documentId: string }[] {
    const bank = this.latestBank();
    return this.all<{ document_id: string }>("SELECT document_id FROM expense_link WHERE company_id = ?", this.company)
      .flatMap(({ document_id }) => this.paymentCandidates(document_id, bank).map((c) => ({ bankId: c.id, currency: c.currency, documentId: document_id })));
  }

  /** The caller names the bank row revision it saw. */
  match(documentId: string, upstreamId: string, revision: bigint): { entryId: string } {
    return this.refusals(() => {
      const c = this.paymentCandidates(documentId).find((x) => x.id === upstreamId && BigInt(x.revision) === revision);
      if (!c) throw new UserError("that bank row is no longer a possible payment; reload and choose again", 409);
      const amount = -this.latestBank().find((t) => t.upstream_id === upstreamId && t.currency === c.currency)!.amount;
      const entry = randomUUID();
      this.run("INSERT INTO journal_line VALUES (?,?,1,'payables',?,0)", this.company, entry, amount);
      this.run("INSERT INTO journal_line VALUES (?,?,2,'bank',0,?)", this.company, entry, amount);
      this.run("INSERT INTO bank_match VALUES (?,?,?,'revolut-csv',?,?,?,'bank',?,?)",
        this.company, entry, documentId, upstreamId, c.currency, revision, this.reviewer, new Date().toISOString());
      this.run("INSERT INTO journal_entry VALUES (?,?,?,?,?,?,NULL)", this.company, entry, this.nextSeq(), c.currency, c.date, "invoice payment");
      return { entryId: entry };
    });
  }

  /** Undo a payment match by reversing its journal; the history stays. */
  unmatch(documentId: string, date: string): { entryId: string } {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new UserError("date must be YYYY-MM-DD");
    return this.refusals(() => {
      const p = this.payment(documentId);
      if (!p) throw new UserError("document has no payment to undo", 409);
      if (date < p.date) throw new UserError("reversal cannot be dated before the payment");
      if (this.credited(documentId, "supplier-credits") > 0n) throw new UserError("a credit note depends on this payment; reverse the credit note first", 409);
      const creditReversed = this.lastCreditReversal(documentId, "supplier-credits");
      if (date < creditReversed) throw new UserError(`the payment cannot be undone before its credit note was reversed (${creditReversed})`);
      return { entryId: this.mirror(p.entry_id, p.currency, date, "payment reversal") };
    });
  }

  /**
   * Where the books stand, for a feed that must tell newer from older. Every table only ever grows, so the
   * row count is a sequence; the epoch is made once per data directory.
   */
  position(): { epoch: string; watermark: number } {
    return this.snapshot(stamp=>this.readPosition(stamp));
  }
  private readPosition(stamp?:string){
    if(stamp&&this.cachedWatermark?.stamp===stamp)return {epoch:this.epoch(),watermark:this.cachedWatermark.value};
    const tables = this.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'");
    const watermark = tables.reduce((sum, t) => sum + Number(this.one<{ n: bigint }>(`SELECT count(*) AS n FROM "${t.name}"`)!.n), 0);
    if(stamp)this.cachedWatermark={stamp,value:watermark};
    return { epoch:this.epoch(),watermark };
  }

  documents() {
    return this.all<{ id: string; media_type: string; received_at: string }>(
      "SELECT id, media_type, received_at FROM document WHERE company_id = ? ORDER BY received_at DESC, id", this.company,
    ).map((d) => {
      // Show what was typed; the normalized keys are only for duplicate detection.
      const r = this.one<{ version: bigint; vendor: string; number: string; accounting_date: string; currency: string; amount: bigint; expense_account_id: string; vendor_key: string }>(
        `SELECT r.version, r.vendor_key, r.accounting_date, r.currency, r.amount, r.expense_account_id,
           COALESCE(json_extract(x.result, '$.vendor'), r.vendor_key) AS vendor,
           COALESCE(json_extract(x.result, '$.number'), r.number_key) AS number
         FROM expense_review r JOIN expense_extraction x
           ON x.company_id = r.company_id AND x.document_id = r.document_id AND x.version = r.extraction_version
         WHERE r.company_id = ? AND r.document_id = ? ORDER BY r.version DESC LIMIT 1`, this.company, d.id);
      const k = this.link(d.id);
      const paid = k ? this.payment(d.id) : undefined;
      const note = k ? undefined : this.creditOf(d.id);
      const noteEntry = note && this.one<{ currency: string; date: string }>("SELECT currency, accounting_date AS date FROM journal_entry WHERE company_id = ? AND id = ?", this.company, note.entry_id);
      const credited = k ? this.credited(d.id) : 0n;
      const applied = k ? this.applied(d.id) : 0n;
      const full = k && r && credited + applied === r.amount;
      return {
        id: d.id, mediaType: d.media_type, receivedAt: d.received_at,
        status: note ? "credit-note" : k ? (k.reversal ? "reversed" : paid ? "paid" : full ? (applied ? "settled" : "credited") : "posted") : r ? "reviewed" : "received",
        credited: credited ? formatAmount(credited) : null,
        applied: applied ? formatAmount(applied) : null,
        // Only credits given after payment are money the supplier holds; earlier ones reduced what was paid.
        supplierHolds: credited && this.credited(d.id, "supplier-credits") ? formatAmount(this.credited(d.id, "supplier-credits")) : null,
        creditNote: note ? { invoice: note.invoice_document_id, number: note.number_key, amount: formatAmount(note.amount), currency: noteEntry!.currency, date: noteEntry!.date } : null,
        paidOn: paid?.date ?? null,
        // The ledger's own supplier key, so the screen matches advances exactly as posting does.
        supplierKey: r?.vendor_key ?? null,
        review: r ? { version: wireCounter(r.version), vendor: r.vendor, number: r.number, date: r.accounting_date, currency: r.currency, amount: formatAmount(r.amount), expenseAccount: r.expense_account_id } : null,
      };
    });
  }

  /** All or nothing. Keeps the original file; unchanged rows are not duplicated. */
  importRevolut(bytes: Buffer): { added: number; unchanged: number } {
    let legs: ReturnType<typeof readRevolutCsv>;
    try { legs = readRevolutCsv(bytes); } catch (e) { throw new UserError((e as Error).message); }
    if(legs.some(l=>l.fee===null&&!["PENDING","REVERTED"].includes(l.state)))throw new UserError("unreported Fee: provide an export with explicit fees, nothing was imported",422);
    const sha = createHash("sha256").update(bytes).digest("hex");
    return this.tx(() => {
      // A file seen before still has its rows checked: it may now be older than what is stored.
      if (!this.one("SELECT 1 FROM bank_import WHERE company_id = ? AND sha256 = ?", this.company, sha))
        this.run("INSERT INTO bank_import VALUES (?,?,?,?)", this.company, sha, bytes, new Date().toISOString());
      let added = 0;
      for (const l of legs) {
        const key = [this.company, l.upstreamId, l.currency] as const;
        const where = "company_id = ? AND provider = 'revolut-csv' AND upstream_id = ? AND currency = ?";
        const seen = this.one<{ latest: bigint }>(
          `SELECT revision = (SELECT max(revision) FROM bank_transaction WHERE ${where}) AS latest
             FROM bank_transaction WHERE ${where} AND content_sha256 = ?`, ...key, ...key, l.contentSha256);
        if (seen?.latest === 1n) continue;
        // An older export and a real change back look identical. Refuse the whole file rather than guess.
        if (seen) throw new UserError(`transaction ${l.upstreamId} (${l.currency}) matches an older version than the one stored: nothing was imported`, 409);
        const rev = this.one<{ v: bigint }>(`SELECT COALESCE(max(revision), 0) + 1 AS v FROM bank_transaction WHERE ${where}`, ...key)!.v;
        this.run("INSERT INTO bank_transaction VALUES (?,'revolut-csv',?,?,?,?,?,?,?,?,?,?)",
          this.company, l.upstreamId, l.currency, rev, sha, l.contentSha256, l.state, l.bookedDate, l.amount, l.fee??0n, l.description);
        added++;
      }
      return { added, unchanged: legs.length - added };
    });
  }

  // Derived from immutable, verified CSV bytes. Never persist a second
  // authority for whether a fee can qualify for settlement. Keep only
  // explicit zero digests. The historical SQL column cannot store null.
  private readonly explicitZeros=new Map<string,Buffer>();
  private feeBytes=0;
  private rememberZeros(key:string,index:Buffer){
    if(this.explicitZeros.has(key))return;
    while(this.explicitZeros.size>=4096||this.feeBytes+index.length>32*1024*1024){
      const oldest=this.explicitZeros.keys().next().value!;
      this.feeBytes-=this.explicitZeros.get(oldest)!.length;
      this.explicitZeros.delete(oldest);
    }
    this.explicitZeros.set(key,index);
    this.feeBytes+=index.length;
  }
  private latestBank(audit=false) {
    const rows=this.all<{ import_sha256:string; content_sha256:string; upstream_id: string; currency: string; state: string; booked_date: string | null; amount: bigint; fee: bigint; description: string; category: string | null; previous: string | null; revision: bigint }>(
      `SELECT t.import_sha256,t.content_sha256,t.upstream_id, t.currency, t.state, t.booked_date, t.amount, t.fee, t.description,
         t.revision,
         (SELECT c.account_id FROM bank_category c WHERE c.company_id = t.company_id AND c.provider = t.provider
            AND c.upstream_id = t.upstream_id AND c.currency = t.currency AND c.revision = t.revision ORDER BY c.version DESC LIMIT 1) AS category,
         (SELECT c.account_id FROM bank_category c WHERE c.company_id = t.company_id AND c.provider = t.provider
            AND c.upstream_id = t.upstream_id AND c.currency = t.currency ORDER BY c.version DESC LIMIT 1) AS previous
       FROM bank_transaction t WHERE t.company_id = ? AND t.revision = (SELECT max(revision) FROM bank_transaction x
         WHERE x.company_id = t.company_id AND x.provider = t.provider AND x.upstream_id = t.upstream_id AND x.currency = t.currency)
       ORDER BY t.booked_date DESC, t.upstream_id, t.currency`, this.company);
    // Historical blanks were stored as 0. Authenticate source and identify
    // the exact revision before allowing any zero-fee use.
    // Keep request-local references even if the bounded cross-request cache evicts.
    const evidence=new Map<string,Buffer>();
    return rows.map(t=>{
      if(t.fee!==0n)return {...t,feeReported:true};
      let reported=evidence.get(t.import_sha256)??(audit?undefined:this.explicitZeros.get(t.import_sha256));
      if(!reported){
        const raw=this.one<{source:Uint8Array}>("SELECT source FROM bank_import WHERE company_id=? AND sha256=?",this.company,t.import_sha256)?.source;
        if(!raw||createHash("sha256").update(raw).digest("hex")!==t.import_sha256)throw new UserError("damaged source CSV",422);
        reported=Buffer.from(readRevolutCsv(raw).filter(l=>l.fee===0n).map(l=>l.contentSha256).sort().join(""),"hex");
        if(!audit)this.rememberZeros(t.import_sha256,reported);
      }
      evidence.set(t.import_sha256,reported);
      const needle=Buffer.from(t.content_sha256,"hex");
      let lo=0,hi=reported.length/32;
      while(lo<hi){
        const mid=(lo+hi)>>>1;
        if(needle.compare(reported,mid*32,mid*32+32)>0)lo=mid+1;
        else hi=mid;
      }
      const feeReported=needle.length===32&&lo*32<reported.length&&needle.compare(reported,lo*32,lo*32+32)===0;
      return {...t,feeReported};
    });
  }

  bankTransactions() {
    return this.snapshot(()=>this.bankRows(),false);
  }

  private bankRows() {
    // Compute usage and the last reversal date once in the same snapshot
    // as the imported revisions. Mutation paths still recheck under the writer.
    const key=(row:{currency:string;upstream_id:string})=>JSON.stringify([row.currency,row.upstream_id]);
    const history=this.all<{currency:string;upstream_id:string;provider:string;kind:"advance"|"payment"|"opening";undo:string|null;entry_id:string;amount:bigint|null;date:string}>(
      `SELECT u.currency,u.upstream_id,u.provider,u.kind,r.accounting_date AS undo,
              u.entry_id,p.amount,e.accounting_date AS date
       FROM bank_row_use u
       JOIN journal_entry e ON e.company_id=u.company_id AND e.id=u.entry_id
       LEFT JOIN journal_entry r ON r.company_id=u.company_id AND r.reverses_id=u.entry_id
       LEFT JOIN opening_payment p ON u.kind='opening' AND p.company_id=u.company_id AND p.entry_id=u.entry_id
       WHERE u.company_id=?`,this.company);
    const active=new Map<string,typeof history[number]>(),free=new Map<string,string>();
    for(const h of history){
      const id=key(h);
      if(h.undo!==null){
        if(h.undo>(free.get(id)??""))free.set(id,h.undo);
      }else if(h.provider==="revolut-csv"){
        if(active.has(id))throw new UserError("multiple active uses of a bank row",409);
        active.set(id,h);
      }
    }
    const openingCurrencies=new Set(this.all<{currency:string}>("SELECT DISTINCT currency FROM opening_balance WHERE company_id=?",this.company).map(x=>x.currency));
    const rows = this.latestBank(), byText = new Map<string, string>();
    // The category last confirmed for the same bank wording is the suggestion for the next one.
    for (const t of rows) if (t.category && !byText.has(businessKey(t.description))) byText.set(businessKey(t.description), t.category);
    return rows.map((t) => {
      const id=key(t),use=active.get(id);
      const usedAs=use?.kind==="opening"?"opening payment":use?.kind??null;
      const canRecordAdvance = usedAs === null && t.state === "COMPLETED" && t.amount < 0n && t.feeReported && t.fee === 0n
        && t.booked_date !== null
        && t.booked_date >= (free.get(id)??"");
      const paid = use?.kind==="opening" ? use : undefined;
      return {
        usedAs, canRecordAdvance, paysOpening: openingCurrencies.has(t.currency) && this.paysOpening(t), openingPayment: paid ? { id: paid.entry_id, amount: formatAmount(paid.amount!), date: paid.date } : null,
        id: t.upstream_id, currency: t.currency, state: t.state, date: t.booked_date, amount: formatAmount(t.amount),
        fee: t.feeReported ? formatAmount(t.fee) : null, description: t.description, category: t.category, suggestion: t.category ? null : t.previous ?? byText.get(businessKey(t.description)) ?? suggestCategory(t.description),
        revision: wireCounter(t.revision), changed: !t.category && t.previous !== null,
      };
    });
  }

  categorize(upstreamId: string, currency: string, revision: bigint, account: string): void {
    this.categorizeAll([{ id: upstreamId, currency, revision, account }]);
  }

  /** All or nothing: one refused row leaves every row as it was. */
  categorizeAll(rows: { id: string; currency: string; revision: bigint; account: string }[]): void {
    this.tx(() => {
      for (const { id: upstreamId, currency, revision, account } of rows) {
      const v = this.one<{ v: bigint }>(
        "SELECT COALESCE(max(version), 0) + 1 AS v FROM bank_category WHERE company_id = ? AND provider = 'revolut-csv' AND upstream_id = ? AND currency = ?",
        this.company, upstreamId, currency)!.v;
      this.run("INSERT INTO bank_category VALUES (?,'revolut-csv',?,?,?,?,?,?,?)",
        this.company, upstreamId, currency, v, revision, account, this.reviewer, new Date().toISOString());
      }
    });
  }

  private checkPeriod(from: string, to: string) {
    for (const d of [from, to])
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !new Date(`${d}T00:00:00Z`).toJSON()?.startsWith(d)) throw new UserError("from and to must be real dates, YYYY-MM-DD");
    if (from > to) throw new UserError("from must not be after to");
  }

  private ledgerRows(from: string, to: string) {
    this.checkPeriod(from, to);
    // A reversal carries the vendor, number and original of the entry it reverses.
    return this.all<{ date: string; seq: bigint; entry: string; currency: string; code: string; name: string; type: string; debit: bigint; credit: bigint; vendor: string | null; number: string | null; sha256: string | null }>(
      `SELECT e.accounting_date AS date, e.seq, e.id AS entry, e.currency, a.code, a.name, a.type, l.debit, l.credit,
         COALESCE(k.vendor_key, n.vendor_key, v.vendor_key) AS vendor, COALESCE(k.number_key, n.number_key) AS number, d.sha256
       FROM journal_entry e
       JOIN journal_line l ON l.company_id = e.company_id AND l.entry_id = e.id
       JOIN account a ON a.company_id = l.company_id AND a.id = l.account_id
       LEFT JOIN expense_link k ON k.company_id = e.company_id AND k.document_id = COALESCE(
         (SELECT x.document_id FROM expense_link x WHERE x.company_id = e.company_id AND x.entry_id = COALESCE(e.reverses_id, e.id)),
         (SELECT m.document_id FROM bank_match m WHERE m.company_id = e.company_id AND m.entry_id = COALESCE(e.reverses_id, e.id)),
         (SELECT p.invoice_document_id FROM advance_application p WHERE p.company_id = e.company_id AND p.entry_id = COALESCE(e.reverses_id, e.id)))
       LEFT JOIN advance v ON v.company_id = e.company_id AND v.entry_id = COALESCE(e.reverses_id, e.id)
       LEFT JOIN credit_note n ON n.company_id = e.company_id AND n.entry_id = COALESCE(e.reverses_id, e.id)
       LEFT JOIN document d ON d.company_id = e.company_id AND d.id = COALESCE(k.document_id, n.document_id)
       WHERE e.company_id = ? AND e.accounting_date BETWEEN ? AND ?
       ORDER BY e.accounting_date, e.seq, l.line_no`, this.company, from, to);
  }

  /**
   * Working view for the accountant, NOT a tax return: no GST treatment, no SGD conversion. Ledger
   * expenses and bank outflows overlap, so they are reported side by side and never added together.
   */
  expenseReport(from: string, to: string) {
    return this.expensesFrom(from, to, this.ledgerRows(from, to), this.latestBank());
  }

  private expensesFrom(from: string, to: string, period: ReturnType<Books["ledgerRows"]>, bankRows: ReturnType<Books["latestBank"]>) {
    const add = (m: Map<string, { currency: string; account: string; net: bigint }>, currency: string, account: string, v: bigint) => {
      const key = JSON.stringify([currency, account]);
      const cur = m.get(key) ?? { currency, account, net: 0n };
      cur.net += v;
      m.set(key, cur);
    };
    const ledger = new Map<string, { currency: string; account: string; net: bigint }>();
    for (const r of period) if (r.type === "expense") add(ledger, r.currency, `${r.code} ${r.name}`, r.debit - r.credit);
    const names = new Map(this.accounts().map((a) => [a.id, `${a.code} ${a.name}`]));
    const bank = new Map<string, { currency: string; account: string; net: bigint }>();
    for (const t of bankRows) {
      if (t.state !== "COMPLETED" || t.booked_date! < from || t.booked_date! > to || t.amount >= 0n) continue;
      add(bank, t.currency, t.category ? names.get(t.category)! : "Uncategorized", -t.amount);
    }
    const out = (m: typeof ledger) => [...m.values()].sort((a, b) => (a.currency + a.account < b.currency + b.account ? -1 : 1))
      .map((v) => ({ currency: v.currency, account: v.account, total: formatAmount(v.net) }));
    return { from, to, ledger: out(ledger), bankOutflows: out(bank) };
  }

  ledgerCsv(from: string, to: string): string {
    return this.formatLedger(this.ledgerRows(from, to));
  }

  private formatLedger(period: ReturnType<Books["ledgerRows"]>) {
    const lines = period.map((r) => [
      r.date, String(r.seq), r.entry, r.currency, r.code, r.name, formatAmount(r.debit), formatAmount(r.credit), r.vendor ?? "", r.number ?? "", r.sha256 ?? "",
    ].map(cell).join(","));
    return ["date,seq,entry,currency,account_code,account_name,debit,credit,vendor_key,invoice_number_key,original_sha256", ...lines].join("\r\n") + "\r\n";
  }

  /**
   * Offline pack for an accountant: ledger for the period, trial balance as of its end, the originals
   * behind those entries, what is still unresolved, and a SHA-256 manifest. Not a tax return, and it
   * cannot show that every document or bank row was imported.
   */
  accountantPack(from: string, to: string): Buffer {
    return zip(this.packFiles(from,to,true));
  }
  private packFiles(from:string,to:string,includeOriginals:boolean):Entry[]{
    // One read transaction, so every file describes the same state.
    return this.tx(() => {
      // `amountColumn` holds formatAmount output, which stays a number even when negative.
      const csv = (header: string, rows: string[][], amountColumn = -1) =>
        Buffer.from([header, ...rows.map((r) => r.map((v, i) => (i === amountColumn ? `"${v}"` : cell(v))).join(","))].join("\r\n") + "\r\n");
      this.checkPeriod(from, to);
      const balance = new Map<string, { currency: string; code: string; name: string; type: string; net: bigint }>();
      const history = this.ledgerRows("0001-01-01", to);
      const period = history.filter((r) => r.date >= from);
      const bank = this.latestBank(true);
      const report = this.expensesFrom(from, to, period, bank);
      const byAccount = new Map<string, typeof history>();
      for (const r of history) {
        const key = JSON.stringify([r.currency, r.code]);
        const bucket = byAccount.get(key) ?? [];
        bucket.push(r);
        byAccount.set(key, bucket);
        const v = balance.get(key) ?? { currency: r.currency, code: r.code, name: r.name, type: r.type, net: 0n };
        v.net += r.debit - r.credit;
        balance.set(key, v);
      }
      const accounts = [...balance.values()].sort((a, b) => (a.currency + a.code < b.currency + b.code ? -1 : 1));
      // There is no year-end close, so equity carries the result of every entry up to the period end.
      const sheet = [...new Set(accounts.map((a) => a.currency))].flatMap((currency) => {
        const own = accounts.filter((a) => a.currency === currency);
        const sum = (list: typeof own) => list.reduce((n, a) => n + a.net, 0n);
        const of = (type: string) => own.filter((a) => a.type === type);
        const assets = of("asset"), liabilities = of("liability"), equity = of("equity");
        const result = -sum(own.filter((a) => !["asset", "liability", "equity"].includes(a.type)));
        return [
          ...assets.map((a) => [currency, "asset", a.code, a.name, formatAmount(a.net)]),
          [currency, "total_assets", "", "", formatAmount(sum(assets))],
          ...liabilities.map((a) => [currency, "liability", a.code, a.name, formatAmount(-a.net)]),
          ...equity.map((a) => [currency, "equity", a.code, a.name, formatAmount(-a.net)]),
          [currency, "equity", "", "Result to date", formatAmount(result)],
          [currency, "total_liabilities_and_equity", "", "", formatAmount(result - sum(liabilities) - sum(equity))],
        ];
      });
      const general = accounts.flatMap((a) => {
        const lines = byAccount.get(JSON.stringify([a.currency, a.code]))!;
        let net = lines.reduce((n, r) => (r.date < from ? n + r.debit - r.credit : n), 0n);
        const head = [a.currency, a.code, a.name];
        return [[...head, from, "", "Brought forward", "", "", formatAmount(net)],
          ...lines.filter((r) => r.date >= from).map((r) => {
            net += r.debit - r.credit;
            return [...head, r.date, String(r.seq), r.entry, formatAmount(r.debit), formatAmount(r.credit), formatAmount(net)];
          })];
      });
      // Reconciliation is reported as of the period end, like the trial balance. Bank row versions are
      // always the latest imported; there is no history of them by date.
      const matched = this.matchesAsOf(to), open = this.invoicesAsOf(to);
      const paid = new Set(matched.map((m) => m.document_id));
      const openingPaid = this.openingPaymentsAsOf(to);
      // Invoices owing nothing at the period end (credit notes, applied advances) need no payment.
      const cleared = new Set(this.all<{ document_id: string }>(
        `SELECT i.document_id FROM invoice_entry i
         JOIN journal_entry e ON e.company_id = i.company_id AND COALESCE(e.reverses_id, e.id) = i.entry_id AND e.accounting_date <= ?2
         JOIN journal_line l ON l.company_id = e.company_id AND l.entry_id = e.id AND l.account_id = 'payables'
         WHERE i.company_id = ?1 GROUP BY i.document_id HAVING sum(l.credit - l.debit) = 0`, this.company, to).map((r) => r.document_id));
      // Advances as of the period end, with what was still unused then.
      const advances = this.all<{ upstream_id: string; currency: string; vendor_key: string; revision: bigint; date: string; left: bigint }>(
        `SELECT a.upstream_id, a.currency, a.vendor_key, a.revision,
           (SELECT accounting_date FROM journal_entry p WHERE p.company_id = a.company_id AND p.id = a.entry_id) AS date,
           sum(l.debit - l.credit) AS left FROM advance a
         JOIN journal_entry e ON e.company_id = a.company_id AND e.accounting_date <= ?2 AND COALESCE(e.reverses_id, e.id) IN
           (SELECT a.entry_id UNION ALL SELECT entry_id FROM advance_application WHERE company_id = a.company_id AND advance_entry_id = a.entry_id)
         JOIN journal_line l ON l.company_id = e.company_id AND l.entry_id = e.id AND l.account_id = 'supplier-advances'
         WHERE a.company_id = ?1 AND NOT EXISTS (SELECT 1 FROM journal_entry r WHERE r.company_id = a.company_id AND r.reverses_id = a.entry_id AND r.accounting_date <= ?2)
         GROUP BY a.entry_id`, this.company, to);
      const rowKey = (id: string, currency: string) => JSON.stringify([id, currency]);
      const rows = new Map(bank.map((t) => [rowKey(t.upstream_id, t.currency), t]));
      const used = new Set([...matched, ...advances, ...openingPaid].map((m) => rowKey(m.upstream_id, m.currency)));
      const inPeriod = (date: string | null) => date === null || (date >= from && date <= to);
      const describe = (t: (typeof bank)[number]) =>
        `${t.booked_date ?? "undated"} ${t.state} ${t.currency} ${formatAmount(t.amount)} fee ${t.feeReported?formatAmount(t.fee):"unreported"} category ${t.category ?? "none"}`;
      const originals = new Set(period.flatMap((r) => (r.sha256 ? [r.sha256] : [])));
      const docs = this.all<{ id: string; sha256: string; media_type: string }>(
        "SELECT id, sha256, media_type FROM document WHERE company_id = ? ORDER BY sha256", this.company);
      const files: Entry[] = [
        { name: "README.txt", data: Buffer.from(`OpenDynamics accountant pack, ${from} to ${to}\r\n\r\nWorking records only, not a tax return. No GST treatment, no SGD conversion. Opening balances are included only if entered.\r\nCompleteness is only relative to what was added to this register.\r\nLedger expenses and bank outflows overlap: do not add them.\r\nbalance-sheet.csv is per currency as of the period end, from ledger entries only: its bank figure is not a statement balance. No year has been closed, so Result to date covers every entry so far.\r\ngeneral-ledger.csv lists each account's balance brought forward to the period start and every line in the period, with a running balance (debits positive).\r\nReconciliation is only the one-to-one payment matches you confirmed; plus payments against the opening amount owed; no fees, FX, partial payments of an invoice or statement balance check. A category is not a match: unresolved.csv lists unpaid invoices (those cleared by credit notes or advances are left out; unused supplier advances are listed; amounts credited after payment are on account 1200) and matched status as of the period end, unmatched bank rows dated in this period or undated, and matched rows that changed since. Other rows dated outside the period are not listed. Unposted documents, bank row versions and categories are as they are today.\r\nmanifest.json lists the SHA-256 of every other file.\r\n`) },
        { name: "ledger.csv", data: Buffer.from(this.formatLedger(period)) },
        { name: "trial-balance.csv", data: csv("currency,account_code,account_name,net_debit_as_of_end", accounts.map((v) => [v.currency, v.code, v.name, formatAmount(v.net)]), 3) },
        { name: "balance-sheet.csv", data: csv("currency,section,account_code,account_name,amount_as_of_end", sheet, 4) },
        { name: "general-ledger.csv", data: csv("currency,account_code,account_name,date,seq,entry,debit,credit,net_debit_balance", general, 8) },
        { name: "expense-report.csv", data: csv("source,currency,category,total", [
          ...report.ledger.map((r) => ["ledger", r.currency, r.account, r.total]),
          ...report.bankOutflows.map((r) => ["bank_outflow", r.currency, r.account, r.total])], 3) },
        { name: "unresolved.csv", data: csv("kind,reference,detail", [
          ...docs.filter((d) => !this.link(d.id) && !this.creditOf(d.id)).map((d) => ["document_not_posted", d.id, d.sha256]),
          ...docs.filter((d) => open.has(d.id) && !paid.has(d.id) && !cleared.has(d.id)).map((d) => ["invoice_without_payment", d.id, d.sha256]),
          ...this.all<{ document_id: string; upstream_id: string }>(
            `SELECT m.document_id, m.upstream_id FROM bank_match m
             JOIN journal_entry p ON p.company_id = m.company_id AND p.id = m.entry_id
             JOIN expense_link k ON k.company_id = m.company_id AND k.document_id = m.document_id
             JOIN journal_entry i ON i.company_id = k.company_id AND i.id = k.entry_id
             WHERE m.company_id = ? AND p.accounting_date < i.accounting_date AND p.accounting_date <= ?
               AND NOT EXISTS (SELECT 1 FROM journal_entry u WHERE u.company_id = m.company_id AND u.reverses_id = m.entry_id AND u.accounting_date <= ?)`,
            this.company, to, to).map((m) => ["payment_before_invoice", m.document_id, m.upstream_id]),
          // A category is not a match. Changed rows are listed if the row OR its payment falls in the period.
          ...bank.flatMap((t) => {
            return !used.has(rowKey(t.upstream_id, t.currency)) && inPeriod(t.booked_date) ? [["bank_unreconciled", t.upstream_id, describe(t)]] : [];
          }),
          ...matched.flatMap((m) => {
            const t = rows.get(rowKey(m.upstream_id, m.currency))!;
            return m.revision !== t.revision && (inPeriod(t.booked_date) || inPeriod(m.date))
              ? [["bank_changed_after_match", t.upstream_id, describe(t)]] : [];
          }),
          ...openingPaid.flatMap((p) => {
            const t = rows.get(rowKey(p.upstream_id, p.currency))!;
            return p.revision !== t.revision && (inPeriod(t.booked_date) || inPeriod(p.date))
              ? [["bank_changed_after_match", t.upstream_id, describe(t)]] : [];
          }),
          ...advances.flatMap((a) => {
            const t = rows.get(rowKey(a.upstream_id, a.currency))!;
            return a.revision !== t.revision && (inPeriod(t.booked_date) || inPeriod(a.date))
              ? [["bank_changed_after_advance", t.upstream_id, describe(t)]] : [];
          }),
          ...advances.filter((a) => a.left > 0n).map((a) => ["advance_unapplied", a.upstream_id, `${a.vendor_key} ${a.currency} ${formatAmount(a.left)}`])]) },
      ];
      if(!includeOriginals)return files;
      const extension: Record<string, string> = { "application/pdf": "pdf", "image/png": "png", "image/jpeg": "jpg" };
      // content() re-hashes each original, so a damaged file fails the export instead of shipping.
      for (const d of docs) if (originals.has(d.sha256)) files.push({ name: `originals/${d.sha256}.${extension[d.media_type]}`, data: this.content(d.id).bytes });
      const manifest = { from, to, files: files.map((f) => ({ name: f.name, bytes: f.data.length, sha256: createHash("sha256").update(f.data).digest("hex") })) };
      return [...files, { name: "manifest.json", data: Buffer.from(JSON.stringify(manifest, null, 2) + "\n") }];
    });
  }

  /** Every journal leg behind a document: its posting, payments, and the reversals of either. */
  documentJournal(id: string) {
    this.document(id);
    return this.all<{ date: string; memo: string; code: string; name: string; debit: bigint; credit: bigint }>(
      `WITH own(entry_id) AS (
         SELECT entry_id FROM expense_link WHERE company_id = ?1 AND document_id = ?2
         UNION SELECT entry_id FROM bank_match WHERE company_id = ?1 AND document_id = ?2
         UNION SELECT entry_id FROM credit_note WHERE company_id = ?1 AND (invoice_document_id = ?2 OR document_id = ?2)
         UNION SELECT entry_id FROM advance_application WHERE company_id = ?1 AND invoice_document_id = ?2)
       SELECT e.accounting_date AS date, e.memo, a.code, a.name, l.debit, l.credit FROM journal_entry e
       JOIN journal_line l ON l.company_id = e.company_id AND l.entry_id = e.id
       JOIN account a ON a.company_id = l.company_id AND a.id = l.account_id
       WHERE e.company_id = ?1 AND (e.id IN (SELECT entry_id FROM own) OR e.reverses_id IN (SELECT entry_id FROM own))
       ORDER BY e.seq, l.line_no`, this.company, id)
      .map((l) => ({ ...l, debit: l.debit ? formatAmount(l.debit) : "", credit: l.credit ? formatAmount(l.credit) : "" }));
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
