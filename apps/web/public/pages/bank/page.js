// Imported bank rows and their expense categories.
import { $, api, el, postJson, row, say } from "../../shell/dom.js";

export function createBank({ state, guard, refresh }) {
  // Reloading resets the form, so only actions with nothing typed to lose reload after a failure.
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

  $("advance-form").oninput = () => say("");
  $("advance-form").onsubmit = guard(async () => {
    const { row: chosen, vendor } = $("advance-form").elements;
    const t = state.bank.find((x) => `${x.currency} ${x.id}` === chosen.value);
    if (!t) throw new Error("Choose the payment that was made in advance.");
    if (!confirm(`Record ${t.currency} ${t.amount} of ${t.date} as paid in advance to ${vendor.value}?`)) return;
    await postJson("/api/advances", { bankId: t.id, currency: t.currency, revision: t.revision, vendor: vendor.value });
    $("advance-form").reset();
    say("Advance recorded.");
    await refresh();
  });

  function advanceRow(a) {
    const date = Object.assign(document.createElement("input"), { type: "date", value: a.date, min: a.date });
    date.setAttribute("aria-label", `Reversal date for the advance to ${a.vendor}`);
    const undo = el("button", "Reverse");
    undo.type = "button";
    undo.disabled = a.applications.length > 0;
    undo.onclick = guard(async () => {
      if (!confirm(`Reverse the advance of ${a.currency} ${a.amount} to ${a.vendor}, dated ${date.value}?`)) return;
      await postJson(`/api/advances/${a.id}/reverse`, { date: date.value });
      say("Advance reversed.");
      await refresh();
    });
    const cell = document.createElement("td");
    cell.append(date, undo, el("small", a.applications.length ? " applied: reverse that on the invoice first" : ""));
    return row(el("td", a.date, "mono"), el("td", a.vendor), el("td", `${a.currency} ${a.amount}`, "num"), el("td", a.remaining, "num"), cell);
  }

  function advances() {
    $("advances").replaceChildren(...state.advances.map(advanceRow));
    $("advances-empty").hidden = state.advances.length > 0;
    const select = $("advance-form").elements.row, chosen = select.value;
    const free = state.bank.filter((t) => t.state === "COMPLETED" && !t.usedAs && t.amount.startsWith("-") && t.fee === "0.00");
    select.replaceChildren(new Option("— choose —", ""), ...free.map((t) => new Option(`${t.date} · ${t.currency} ${t.amount} · ${t.description}`, `${t.currency} ${t.id}`)));
    select.value = free.some((t) => `${t.currency} ${t.id}` === chosen) ? chosen : "";
    const names = [...new Set(state.docs.flatMap((d) => (d.review ? [d.review.vendor] : [])))];
    $("suppliers").replaceChildren(...names.map((n) => new Option(n, n)));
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
