// Imported bank rows and their expense categories.
import { $, api, el, postJson, row, say } from "../../shell/dom.js";

export function createBank({ state, guard, refresh }) {
  // Reloading resets the form, so only actions with nothing typed to lose reload after a failure.
  const advancing = new Map(); // bank row -> supplier being typed for "Paid in advance"
  // The supplier is usually named in the bank line itself. Offer it only when one supplier fits:
  // with "Acme" and "Acme Cloud" both in the line, picking either would be a guess.
  const fold = (s) => s.normalize("NFKC").replace(/\s+/g, " ").trim().toUpperCase().toLowerCase(); // as the ledger matches names
  function namedIn(text) {
    const line = fold(text);
    const hits = new Map(state.docs.flatMap((d) => (d.review && line.includes(fold(d.review.vendor)) ? [[fold(d.review.vendor), d.review.vendor]] : [])));
    return hits.size === 1 ? [...hits.values()][0] : "";
  }

  function advanceControls(t, key) {
    const box = el("span", "", "advance");
    const show = () => {
      if (!advancing.has(key)) {
        const start = el("button", "Paid in advance");
        start.type = "button";
        start.onclick = () => { say(""); advancing.set(key, namedIn(t.description)); show(); };
        return box.replaceChildren(start);
      }
      const vendor = Object.assign(document.createElement("input"), { value: advancing.get(key) });
      vendor.setAttribute("list", "suppliers");
      vendor.setAttribute("aria-label", `Supplier paid in advance: ${t.description}`);
      vendor.oninput = () => { say(""); advancing.set(key, vendor.value); };
      const record = el("button", "Record advance", "primary");
      record.type = "button";
      record.onclick = guard(async () => {
        if (!vendor.value.trim()) throw new Error("Name the supplier who was paid.");
        if (!confirm(`Record ${t.currency} ${t.amount} of ${t.date} as paid in advance to ${vendor.value}?`)) return;
        await postJson("/api/advances", { bankId: t.id, currency: t.currency, revision: t.revision, vendor: vendor.value });
        advancing.delete(key);
        say("Advance recorded.");
        await refresh();
      });
      vendor.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); record.onclick(); } };
      const cancel = el("button", "Cancel");
      cancel.type = "button";
      cancel.onclick = () => { advancing.delete(key); show(); };
      box.replaceChildren(vendor, record, cancel);
    };
    show();
    return box;
  }

  function categoryCell(t) {
    const td = document.createElement("td"), select = document.createElement("select"), save = el("button", "Confirm");
    select.append(new Option("— choose —", ""), ...state.accounts.map((a) => new Option(a.name, a.id)));
    select.value = t.category ?? t.suggestion ?? "";
    select.setAttribute("aria-label", `Category for ${t.description}`);
    const sync = () => { save.disabled = !select.value || select.value === t.category; };
    select.onchange = () => { say(""); sync(); };
    sync();
    save.onclick = guard(async () => {
      await postJson("/api/bank/category", { id: t.id, currency: t.currency, revision: t.revision, account: select.value });
      await refresh();
    });
    td.append(select, save, el("small", t.changed ? " changed: confirm again" : t.category ? "" : t.suggestion ? " suggested" : ""));
    if (t.usedAs) td.append(el("small", ` ${t.usedAs}`));
    if (t.canRecordAdvance) td.append(advanceControls(t, `${t.currency} ${t.id}`));
    return td;
  }

  $("csv").onchange = guard(async () => {
    const file = $("csv").files[0];
    if (!file) return;
    $("csv").value = "";
    const { added, unchanged } = await api("/api/bank/import", { method: "POST", body: file });
    say(`Imported ${added} new or changed rows; ${unchanged} unchanged.`);
    await refresh();
  });

  const reversalDates = new Map(); // advance id -> its reversal date input, kept across reloads once typed in

  function advanceRow(a, typed) {
    const date = Object.assign(document.createElement("input"), { type: "date", value: a.date, min: a.date });
    date.setAttribute("aria-label", `Reversal date for the advance to ${a.vendor}`);
    reversalDates.set(a.id, { input: date, initial: a.date });
    if (typed !== undefined) date.value = typed;
    const undo = el("button", "Reverse");
    undo.type = "button";
    undo.disabled = a.applications.length > 0;
    undo.onclick = guard(async () => {
      if (!confirm(`Reverse the advance of ${a.currency} ${a.amount} to ${a.vendor} (${a.description}), dated ${date.value}?`)) return;
      await postJson(`/api/advances/${a.id}/reverse`, { date: date.value });
      say("Advance reversed.");
      await refresh();
    });
    const cell = document.createElement("td");
    cell.append(date, undo, el("small", a.applications.length ? " applied: reverse that on the invoice first" : ""));
    return row(el("td", a.date, "mono"), supplierCell(a), el("td", `${a.currency} ${a.amount}`, "num"), el("td", a.remaining, "num"), cell);
  }

  function supplierCell(a) {
    const td = el("td", a.vendor);
    td.append(el("small", ` ${a.description}`));
    return td;
  }

  function advances() {
    const typed = new Map([...reversalDates].filter(([, r]) => r.input.value !== r.initial).map(([id, r]) => [id, r.input.value]));
    reversalDates.clear();
    $("advances").replaceChildren(...state.advances.map((a) => advanceRow(a, typed.get(a.id))));
    $("advances-empty").hidden = state.advances.length > 0;
    const vendors = [...new Set(state.docs.flatMap((d) => (d.review ? [d.review.vendor] : [])))];
    $("suppliers").replaceChildren(...vendors.map((n) => new Option(n, n)));
  }

  return {
    async load() {
      state.bank = await api("/api/bank");
      $("bank").replaceChildren(...state.bank.map((t) =>
        row(el("td", t.date ?? "", "mono"), el("td", t.description), el("td", t.state, "mono"), el("td", `${t.currency} ${t.amount}`, "num"), el("td", t.fee, "num"), categoryCell(t))));
      $("bank-empty").hidden = state.bank.length > 0;
      state.advances = await api("/api/advances");
      advances();
    },
  };
}
