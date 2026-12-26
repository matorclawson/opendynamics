// Imported bank rows and their expense categories.
import { $, api, el, grouped, paged, postJson, row, say } from "../../shell/dom.js";
import { search } from "../../shell/search.js";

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
  let payOnly = false, list = []; // the rows the table is showing: all of them, or those that pay an invoice
  function choose() {
    const paying = state.bank.filter((t) => payable(t).length);
    payOnly = payOnly && paying.length > 0;
    list = payOnly ? paying : state.bank;
    $("only-paying").hidden = paying.length === 0;
    $("only-paying").textContent = `Pays an invoice (${paying.length})`;
    $("only-paying").setAttribute("aria-pressed", String(payOnly));
  }
  $("only-paying").onclick = () => { say(""); payOnly = !payOnly; wanted = null; choose(); draw(); };
  const line = (t) => {
    const what = el("td", t.description);
    // Said only when it is not the usual case.
    if (t.state !== "COMPLETED") what.append(el("span", t.state, "zeo-stamp warn"));
    if (t.fee !== "0.00") what.append(el("small", ` fee ${grouped(t.fee)}`));
    return row(el("td", t.date ?? "", "mono"), what, el("td", `${t.currency} ${grouped(t.amount)}`, "num"), categoryCell(t));
  };
  const lines = paged($("bank-more"), (count) => {
    // A further page is added below; rows already there keep their focus and what is open on them.
    if (drawn === list && $("bank").children.length <= count) $("bank").append(...list.slice($("bank").children.length, count).map(line));
    else $("bank").replaceChildren(...list.slice(0, count).map(line));
    drawn = list;
    suggested = list.slice(0, count).filter((t) => !t.category && t.suggestion);
    countSuggestions();
  });
  function draw() {
    const at = list.findIndex((t) => `${t.currency} ${t.id}` === wanted);
    lines.render(list.length, at + 1);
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

  // Posted invoices by currency and what is still owed, so a row can offer the ones it pays exactly.
  let owing = new Map();
  const cents = (s) => BigInt(s.replace(".", ""));
  function indexOwing() {
    owing = new Map();
    for (const d of state.docs) {
      if (d.status !== "posted") continue;
      const key = `${d.review.currency} ${cents(d.review.amount) - cents(d.credited ?? "0.00") - cents(d.applied ?? "0.00")}`;
      owing.set(key, [...(owing.get(key) ?? []), d]);
    }
  }
  // The same window the server uses. It has the last word: an undone payment or a later credit can still refuse.
  function payable(t) {
    if (t.usedAs || t.state !== "COMPLETED" || cents(t.fee) !== 0n || cents(t.amount) >= 0n || !t.date) return [];
    const days = (d) => (Date.parse(t.date) - Date.parse(d.review.date)) / 86_400_000;
    const named = (d) => Number(fold(t.description).includes(fold(d.review.vendor)));
    return (owing.get(`${t.currency} ${-cents(t.amount)}`) ?? []).filter((d) => days(d) >= 0 && days(d) <= 60).sort((a, b) => named(b) - named(a));
  }
  function paysButton(t, d) {
    const b = el("button", `Pays ${d.review.vendor} ${d.review.number}`, "pays");
    b.type = "button";
    b.onclick = guard(async () => {
      if (!confirm(`Record this bank row as the payment of ${d.review.vendor} ${d.review.number}?\n${t.date} ${t.currency} ${t.amount} ${t.description}`)) return;
      await postJson(`/api/documents/${d.id}/match`, { bankId: t.id, revision: t.revision });
      say("Payment recorded.");
      await refresh();
    }, { reloadOnError: true });
    return b;
  }

  // Three are offered at once; when more fit, all of them are one press away and can be searched.
  function paysControls(t) {
    const all = payable(t);
    if (all.length <= 3) return all.map((d) => paysButton(t, d));
    const box = el("span", "", "picks"), items = all.map((d) => ({ d, text: `${d.review.vendor} ${d.review.number} ${d.review.date}` }));
    const open = el("button", `All ${all.length} invoices it could pay`);
    open.type = "button";
    open.onclick = () => {
      const find = Object.assign(document.createElement("input"), { type: "search", placeholder: "Supplier, number or date" });
      find.setAttribute("aria-label", `Invoice paid by ${t.description}`);
      const found = el("span", "", "picks all"), none = el("small", "No invoice matches.");
      const list = () => {
        const hits = search(find.value, items, items.length);
        found.replaceChildren(...hits.map((x) => paysButton(t, x.d)));
        none.hidden = hits.length > 0;
      };
      find.oninput = list;
      list();
      box.replaceChildren(find, found, none);
      find.focus?.();
    };
    box.replaceChildren(...all.slice(0, 3).map((d) => paysButton(t, d)), open);
    return [box];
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
    select.append(new Option("Choose category", ""), ...state.accounts.map((a) => new Option(a.name, a.id)));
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
    let saved = false; // guard() reports a failure on screen and returns normally
    save.onclick = guard(async () => {
      await postJson("/api/bank/category", { id: t.id, currency: t.currency, revision: t.revision, account: select.value });
      saved = true;
      unconfirmed.delete(key);
      await refresh();
    });
    // Down the list from the keyboard: type a category's first letters, Enter confirms it and moves to the next row.
    select.onkeydown = async (e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      const at = [...$("bank").children].findIndex((tr) => tr.contains?.(select));
      if (!save.hidden) {
        saved = false;
        await save.onclick();
        if (!saved) return select.focus(); // not confirmed: stay, with the reason on screen
      }
      $("bank").children[at + 1]?.querySelector?.("select")?.focus();
    };
    td.append(select, save, el("small", t.changed ? " changed: confirm again" : t.category ? "" : t.suggestion ? " suggested" : ""));
    if (t.usedAs) td.append(el("span", t.usedAs, "zeo-stamp ok"));
    td.append(...paysControls(t));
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
      if (wanted && payOnly) { payOnly = false; choose(); } // the row asked for may not be one of those
      const tr = draw();
      if (!tr || !wanted) return;
      tr.scrollIntoView?.({ block: "center" });
      tr.tabIndex = -1;
      tr.focus?.(); // keyboard use carries on from the row that was asked for
    },
    async load() {
      state.bank = await api("/api/bank");
      indexOwing();
      choose();
      draw();
      $("bank-empty").hidden = state.bank.length > 0;
      state.advances = await api("/api/advances");
      advances();
    },
  };
}
