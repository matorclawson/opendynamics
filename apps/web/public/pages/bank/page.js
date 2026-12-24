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

  return {
    async load() {
      state.bank = await api("/api/bank");
      $("bank").replaceChildren(...state.bank.map((t) =>
        row(el("td", t.date ?? "", "mono"), el("td", t.description), el("td", t.state, "mono"), el("td", `${t.currency} ${t.amount}`, "num"), el("td", t.fee, "num"), categoryCell(t))));
      $("bank-empty").hidden = state.bank.length > 0;
    },
  };
}
