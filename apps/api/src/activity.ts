/**
 * What waits for the owner, in the shape of the ZEO Hub `zeo.activity/v1` snapshot (draft revision 9). One
 * address: a browser gets the start page, anything else this. Titles name suppliers but never amounts.
 */
import type { Books } from "./books.ts";

export type Item = { id: string; kind: "approval" | "draft"; severity: "info" | "action_required"; state: "open"; occurred_at: string; title: string; item_ref: string };

const LIMIT = 64 * 1024;
// Titles are capped in bytes, and a character is never cut in half.
const title = (text: string) => {
  let out = "", bytes = 0;
  for (const c of text) {
    if ((bytes += Buffer.byteLength(c)) > 200) break;
    out += c;
  }
  return out;
};
const item = (ref: string, kind: Item["kind"], severity: Item["severity"], at: string, text: string): Item =>
  ({ id: ref, kind, severity, state: "open", occurred_at: at, title: title(text), item_ref: ref });

export function activity(books: Books, now = new Date()) {
  const docs = books.documents();
  const open: Item[] = [
    // What only needs a yes comes first.
    ...docs.filter((d) => d.status === "reviewed").map((d) => item(d.id, "approval", "action_required", d.receivedAt, `Invoice waiting to be posted: ${d.review!.vendor} ${d.review!.number}`)),
    ...docs.filter((d) => d.status === "received").map((d) => item(d.id, "draft", "info", d.receivedAt, "Invoice to review")),
  ];
  const uncategorised = books.bankTransactions().filter((t) => !t.category && t.usedAs === null && t.state === "COMPLETED").length;
  // One line for the whole bank, however many rows: it is kept when the list has to be cut.
  const bank = uncategorised ? [item("bank", "draft", "info", now.toISOString(), `${uncategorised} bank ${uncategorised === 1 ? "row needs" : "rows need"} a category`)] : [];
  const { epoch, watermark } = books.position();
  const snapshot = { schema: "zeo.activity/v1", source: "opendynamics", account: "owner", epoch, watermark, truncated: false, open: [...open, ...bank] };
  while (Buffer.byteLength(JSON.stringify(snapshot)) > LIMIT) {
    snapshot.truncated = true;
    open.length = Math.floor(open.length * 0.9);
    snapshot.open = [...open, ...bank];
  }
  return snapshot;
}
