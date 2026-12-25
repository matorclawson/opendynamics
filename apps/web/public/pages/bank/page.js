// Imported bank rows and their expense categories.
import { $, api, el, grouped, paged, postJson, row, say } from "../../shell/dom.js";

export function createBank({ state, guard, refresh }) {
  // Reloading resets the form, so only actions with nothing typed to lose reload after a failure.
  const unconfirmed = new Map(); // bank row -> category chosen but not yet confirmed
  let wanted = null; // the row a search result asked for
  function countSuggestions() {
    const n = suggested.filter((t) => unconfirmed.get(`${t.currency} ${t.id}`) !== "").length;
    $("confirm-all").hidden = n < 2;
    $("confirm-all").textContent = `Confirm ${n} suggestions`;
  }
  let drawn = null; // the list the rows on screen were built from
  const line = (t) => {
    const what = el("td", t.description);
    // Said only when it is not the usual case.
    if (t.state !== "COMPLETED") what.append(el("span", t.state, "zeo-stamp warn"));
    if (t.fee !== "0.00") what.append(el("small", ` fee ${grouped(t.fee)}`));
    return row(el("td", t.date ?? "", "mono"), what, el("td", `${t.currency} ${grouped(t.amount)}`, "num"), categoryCell(t));
  };
  const lines = paged($("bank-more"), (count) => {
    // A further page is added below; rows already there keep their focus and what is open on them.
    if (drawn === state.bank && $("bank").children.length <= count) $("bank").append(...state.bank.slice($("bank").children.length, count).map(line));
    else $("bank").replaceChildren(...state.bank.slice(0, count).map(line));
    drawn = state.bank;
    suggested = state.bank.slice(0, count).filter((t) => !t.category && t.suggestion);
    countSuggestions();
  });
  function draw() {
    const at = state.bank.findIndex((t) => `${t.currency} ${t.id}` === wanted);
    lines.render(state.bank.length, at + 1);
    [...$("bank").children].forEach((tr, i) => tr.setAttribute("aria-current", String(i === at)));
    return $("bank").children[at];
  }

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
        start.onclick = () => { say(""); advancing.set(key, namedIn(t.description)); show()?.focus?.(); };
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
      return vendor;
    };
    show();
    return box;
  }

  // One confirmation for every suggestion on screen, instead of one per row.
  let suggested = [];
  $("confirm-all").onclick = guard(async () => {
    // A row whose suggestion was cleared is left alone.
    const rows = suggested.map((t) => ({ id: t.id, currency: t.currency, revision: t.revision, account: unconfirmed.get(`${t.currency} ${t.id}`) ?? t.suggestion }))
      .filter((r) => r.account).slice(0, 300);
    if (!confirm(`Confirm ${rows.length} categories as shown?`)) return;
    await postJson("/api/bank/categories", { rows });
    for (const r of rows) unconfirmed.delete(`${r.currency} ${r.id}`);
    say(`Confirmed ${rows.length} categories.`);
    await refresh();
  });

  function categoryCell(t) {
    const td = document.createElement("td"), select = document.createElement("select"), save = el("button", "Confirm");
    select.append(new Option("— choose —", ""), ...state.accounts.map((a) => new Option(a.name, a.id)));
    const offered = t.category ?? t.suggestion ?? "", key = `${t.currency} ${t.id}`;
    // A choice made but not confirmed outlives a reload of the list.
    select.value = unconfirmed.get(key) ?? offered;
    select.setAttribute("aria-label", `Category for ${t.description}`);
    // Nothing to confirm, no button.
    const sync = () => { save.hidden = save.disabled = !select.value || select.value === t.category; };
    select.onchange = () => {
      say("");
      if (select.value === offered) unconfirmed.delete(key); else unconfirmed.set(key, select.value);
      countSuggestions();
      sync();
    };
    sync();
    save.onclick = guard(async () => {
      await postJson("/api/bank/category", { id: t.id, currency: t.currency, revision: t.revision, account: select.value });
      unconfirmed.delete(key);
      await refresh();
    });
    td.append(select, save, el("small", t.changed ? " changed: confirm again" : t.category ? "" : t.suggestion ? " suggested" : ""));
    if (t.usedAs) td.append(el("span", t.usedAs, "zeo-stamp ok"));
    if (t.canRecordAdvance) td.append(advanceControls(t, key));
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
    undo.onclick = guard(async () => {
      if (!confirm(`Reverse the advance of ${a.currency} ${a.amount} to ${a.vendor} (${a.description}), dated ${date.value}?`)) return;
      await postJson(`/api/advances/${a.id}/reverse`, { date: date.value });
      say("Advance reversed.");
      await refresh();
    });
    const cell = document.createElement("td");
    if (a.applications.length) cell.append(el("small", "applied: reverse that on the invoice first"));
    else {
      const fold = el("details", "", "undo"), controls = el("div", "", "actions");
      controls.append(date, undo);
      fold.append(el("summary", "Undo"), controls);
      cell.append(fold);
    }
    return row(el("td", a.date, "mono"), supplierCell(a), el("td", `${a.currency} ${grouped(a.amount)}`, "num"), el("td", grouped(a.remaining), "num"), cell);
  }

  function supplierCell(a) {
    const td = el("td", a.vendor);
    td.append(el("small", ` ${a.description}`));
    return td;
  }

  const held = paged($("advances-more"), (count) => {
    const typed = new Map([...reversalDates].filter(([, r]) => r.input.value !== r.initial).map(([id, r]) => [id, r.input.value]));
    reversalDates.clear();
    $("advances").replaceChildren(...state.advances.slice(0, count).map((a) => advanceRow(a, typed.get(a.id))));
  }, 25);

  function advances() {
    held.render(state.advances.length);
    $("advances-empty").hidden = state.advances.length > 0;
  }

  return {
    /** A choice made and not yet confirmed would be lost with the page. */
    hasDraft: () => unconfirmed.size > 0 || advancing.size > 0,
    /** `?row=` names one transaction: draw as far as it, mark it and bring it into view. */
    open(search) {
      wanted = new URLSearchParams(search).get("row");
      const tr = draw();
      if (!tr || !wanted) return;
      tr.scrollIntoView?.({ block: "center" });
      tr.tabIndex = -1;
      tr.focus?.(); // keyboard use carries on from the row that was asked for
    },
    async load() {
      state.bank = await api("/api/bank");
      draw();
      $("bank-empty").hidden = state.bank.length > 0;
      state.advances = await api("/api/advances");
      advances();
    },
  };
}
