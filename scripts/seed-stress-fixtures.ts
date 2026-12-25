// Fills an EMPTY scratch data directory with synthetic books for UI stress tests (ADR-002).
// Every record goes through the same service as the app, so it obeys the same rules. Names, amounts and
// dates are deterministic; record ids and arrival times are not.
//
//   node scripts/seed-stress-fixtures.ts <new-empty-directory>
//   OPENDYNAMICS_DATA=<that directory> npm start
//
// --demo-user (npm run demo): a demo workspace with no setup. The same books in a new temporary directory, so each
// run is a reset, with the app started on them.
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { Books } from "../apps/api/src/books.ts";

const demo = process.argv[2] === "--demo-user";
const dir = demo ? mkdtempSync(join(tmpdir(), "opendynamics-demo-")) : process.argv[2] && resolve(process.argv[2]);
if (!dir) throw new Error("usage: node scripts/seed-stress-fixtures.ts <new-empty-directory> | --demo-user");
if (dir === join(homedir(), ".opendynamics") || (existsSync(dir) && readdirSync(dir).length)) throw new Error(`refusing to write into ${dir}: it must be new or empty`);

const INVOICES = 1000, SUPPLIERS = 150;
const CURRENCIES = ["SGD", "EUR", "GBP", "USD", "MXN"] as const;
const EXPENSES = ["software", "travel", "office", "professional"];
const WORDS = ["Cloud", "Legal", "Travel", "Studio", "Analytics", "Münster", "Evaluación", "Logística", "Ærø", "Søn", "Kraków", "Ateliê"];
const KINDS = ["Pte. Ltd.", "GmbH", "S.A. de C.V.", "Ltd", "Inc.", "B.V.", "Sp. z o.o."];

/** Short, ordinary, very long, unbroken, accented and non-Latin names, all distinct. */
function supplier(n: number): string {
  if (n < 6) return ["3M7", "Ωmg", "A&B", "日本語商事", "Straße GmbH", "O'Neil & Søn"][n]!;
  if (n % 25 === 0) return `Internationale Gesellschaft für grenzüberschreitende ${WORDS[n % WORDS.length]} Dienstleistungen und Unternehmensberatung mbH & Co. KG ${n}`.slice(0, 140);
  if (n % 31 === 0) return `billing-and-collections.${"x".repeat(60)}@supplier-${n}.example`;
  return `${WORDS[n % WORDS.length]} ${WORDS[(n * 7 + 3) % WORDS.length]} ${n} ${KINDS[n % KINDS.length]}`;
}

const day = (n: number) => new Date(Date.UTC(2026, 0, 1) + n * 86_400_000).toISOString().slice(0, 10);
const money = (cents: number) => `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;

/** A small page-like grey PNG; a text chunk makes each original unique. */
function original(tag: string): Buffer {
  const w = 300, h = 400, raw = Buffer.alloc((w + 1) * h, 0xff);
  for (let y = 0; y < h; y++) {
    raw[y * (w + 1)] = 0;
    if (y % 24 < 6 && y > 30 && y < 340) raw.fill(0xb0, y * (w + 1) + 24, y * (w + 1) + 24 + 120 + ((y * 37) % 130));
  }
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]), out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", head),
    chunk("tEXt", Buffer.from(`Comment\0SYNTHETIC ${tag}`)), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

interface Plan { n: number; vendor: string; currency: string; cents: number; date: number; fate: "draft" | "reviewed" | "posted" | "paid" | "void" | "settled" | "part-advance" | "credited" }
// Of every 20 invoices: the mix below. Advances and payments get their own bank row.
const FATES: Plan["fate"][] = ["draft", "reviewed", "posted", "posted", "posted", "posted", "posted", "paid", "paid", "paid", "paid", "paid", "paid", "void", "settled", "part-advance", "part-advance", "credited", "posted", "paid"];
const plans: Plan[] = Array.from({ length: INVOICES }, (_, n) => ({
  n, vendor: supplier(n % SUPPLIERS), currency: CURRENCIES[(n % SUPPLIERS) % CURRENCIES.length]!,
  cents: n % 97 === 0 ? 987_654_321_00 + n : 500 + ((n * 7919) % 900_000),
  date: 40 + (n % 270), fate: FATES[n % FATES.length]!,
}));

const advanceCents = (p: Plan) => (p.fate === "settled" ? p.cents : p.fate === "part-advance" ? Math.ceil(p.cents / 3) : 0);
const csv = ["ID,Date completed (UTC),State,Description,Amount,Fee,Payment currency"];
for (const p of plans) {
  const name = p.vendor.replaceAll('"', '""');
  if (p.fate === "paid") csv.push(`pay-${p.n},${day(p.date + 5)},COMPLETED,"${name}",-${money(p.cents)},0.00,${p.currency}`);
  if (advanceCents(p)) csv.push(`adv-${p.n},${day(p.date - 20)},COMPLETED,"Deposit ${name}",-${money(advanceCents(p))},0.00,${p.currency}`);
}
for (let i = 0; i < 300; i++) {
  const state = i % 20 === 0 ? "PENDING" : i % 33 === 0 ? "REVERTED" : "COMPLETED";
  const what = i % 11 === 0 ? `Card payment reference ${"Z9".repeat(40)} ${i}` : `${supplier((i * 13) % SUPPLIERS)} card ${i}`;
  csv.push(`misc-${i},${state === "PENDING" ? "" : day(i % 300)},${state},"${what.replaceAll('"', '""')}",${i % 9 === 0 ? "" : "-"}${money(100 + i * 311)},${i % 17 === 0 ? "0.40" : "0.00"},${CURRENCIES[i % 5]}`);
}

const started = Date.now();
const books = new Books(dir);
books.setOpeningBalances({ date: day(0), currency: "SGD", balances: { bank: "2000000.00" } });
books.importRevolut(Buffer.from(csv.join("\n") + "\n"));
const rows = new Map(books.bankTransactions().map((t) => [t.id, t]));

for (const p of plans) {
  const { id } = books.addDocument(original(`invoice ${p.n}`));
  if (p.fate === "draft") continue;
  const number = p.n % 41 === 0 ? `INV-2026-${"0".repeat(60)}-${p.n}` : `INV-${p.n}`;
  const { version } = books.review(id, { vendor: p.vendor, number, date: day(p.date), currency: p.currency, amount: money(p.cents), expenseAccount: EXPENSES[p.n % 4]! });
  if (p.fate === "reviewed") continue;
  // An advance is applied straight after posting, so the database checks as little history as it can.
  books.post(id, BigInt(version));
  if (p.fate === "paid") books.match(id, `pay-${p.n}`, BigInt(rows.get(`pay-${p.n}`)!.revision));
  if (p.fate === "void") books.reverse(id, day(p.date + 2));
  if (advanceCents(p)) {
    const row = rows.get(`adv-${p.n}`)!;
    const { advanceId } = books.recordAdvance({ bankId: row.id, currency: row.currency, revision: BigInt(row.revision), vendor: p.vendor });
    books.applyAdvance(advanceId, { invoice: id, amount: money(advanceCents(p)), date: day(p.date) });
  }
  if (p.fate === "credited") {
    const note = books.addDocument(original(`credit note ${p.n}`));
    books.creditNote(note.id, { invoice: id, number: `CN-${p.n}`, date: day(p.date + 3), amount: money(p.n % 40 === 17 ? p.cents : Math.ceil(p.cents / 4)) });
  }
  if (p.n % 100 === 99) console.log(`${p.n + 1} invoices, ${((Date.now() - started) / 1000).toFixed(1)} s`);
}
// Money paid ahead with no invoice yet: several alike for one supplier, so choices must be told apart.
for (const t of books.bankTransactions().filter((x) => x.id.startsWith("misc-") && x.state === "COMPLETED" && x.fee === "0.00" && x.amount.startsWith("-")).slice(0, 80))
  books.recordAdvance({ bankId: t.id, currency: t.currency, revision: BigInt(t.revision), vendor: supplier(Number(t.id.slice(5)) % 12) });

const count = (items: string[]) => Object.fromEntries([...new Set(items)].sort().map((k) => [k, items.filter((x) => x === k).length]));
const docs = books.documents();
console.log(JSON.stringify({
  documents: docs.length, byStatus: count(docs.map((d) => d.status)), suppliers: new Set(plans.map((p) => p.vendor)).size,
  bankRows: books.bankTransactions().length, advances: books.advances().length,
  journalEntries: books.ledgerCsv("2025-01-01", "2027-12-31").split("\n").length - 2, seconds: (Date.now() - started) / 1000,
}, null, 1));
books.close();
if (demo) {
  // Its own port, so it never stands in for the real books.
  process.env["OPENDYNAMICS_DATA"] = dir;
  process.env["OPENDYNAMICS_PORT"] ??= "4273";
  await import("../apps/api/src/main.ts");
}
