// All server and document text is rendered with textContent only.
const $ = (id) => document.getElementById(id);
const form = $("form");
let docs = [], selected = null, expenseAccounts = [];
let shownRange = null; // query of the report currently on screen
// Revision of the operator's unsaved edit (0 = none). Revisions never repeat, so a late response can
// only clear the exact edit it submitted. A reload must never overwrite what the operator typed.
let revision = 0, formDirty = 0, dateDirty = 0;

async function api(path, options = {}) {
  const res = await fetch(path, { ...options, headers: { "x-opendynamics": "1", ...options.headers } });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  return data;
}
const postJson = (path, body) => api(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const el = (tag, text, cls) => Object.assign(document.createElement(tag), { textContent: text, className: cls ?? "" });
const say = (text) => { $("msg").textContent = text; };
const current = () => docs.find((d) => d.id === selected);

function buttons() {
  const d = current();
  if (!d) return;
  const open = d.status === "received" || d.status === "reviewed";
  for (const f of form.elements) f.disabled = !open;
  $("post").disabled = d.status !== "reviewed" || formDirty > 0;
  $("reverse").disabled = $("reversal-date").disabled = d.status !== "posted";
}

function show(id) {
  if (id !== selected) formDirty = dateDirty = 0;
  selected = id;
  const d = current();
  $("detail").hidden = !d;
  if (!d) return;
  // Originals come from a separate origin so their content cannot reach the API.
  const src = `${location.protocol}//${location.hostname}:${previewPort}/documents/${d.id}`;
  const view = document.createElement(d.mediaType === "application/pdf" ? "iframe" : "img");
  view.src = src;
  view[view.tagName === "IMG" ? "alt" : "title"] = "Original document";
  $("preview").replaceChildren(view);
  if (!formDirty) {
    form.reset();
    if (d.review) for (const [k, v] of Object.entries(d.review)) if (form.elements[k]) form.elements[k].value = v;
  }
  // A reversal may not predate the original; default to today or the invoice date, whichever is later.
  const original = d.review?.date ?? "";
  const today = new Date().toLocaleDateString("sv");
  $("reversal-date").min = original;
  if (!dateDirty) $("reversal-date").value = today > original ? today : original;
  list();
  buttons();
}

function list() {
  $("inbox").replaceChildren(...docs.map((d) => {
    const b = el("button", d.review ? `${d.review.vendor} · ${d.review.currency} ${d.review.amount} · ${d.status}` : `${d.receivedAt.slice(0, 10)} · ${d.status}`);
    b.setAttribute("aria-current", String(d.id === selected));
    b.onclick = () => show(d.id);
    const li = document.createElement("li");
    li.append(b);
    return li;
  }));
}

async function refresh(open) {
  docs = await api("/api/documents");
  const tb = await api("/api/trial-balance");
  $("tb").replaceChildren(...tb.map((r) => {
    const tr = document.createElement("tr");
    tr.append(el("td", r.currency), el("td", `${r.code} ${r.name}`), el("td", r.net, "num"));
    return tr;
  }));
  await refreshBank();
  if (shownRange) await report(shownRange);
  list();
  // Read the selection after the requests: the operator may have switched documents meanwhile.
  const id = open ?? selected;
  if (id) show(id);
}

// Reloading resets the form, so only actions with nothing typed to lose reload after a failure.
function categoryCell(t) {
  const td = document.createElement("td"), select = document.createElement("select"), save = el("button", "Confirm");
  select.append(new Option("— choose —", ""), ...expenseAccounts.map((a) => new Option(a.name, a.id)));
  select.value = t.category ?? t.suggestion ?? "";
  select.setAttribute("aria-label", `Category for ${t.description}`);
  const sync = () => { save.disabled = !select.value || select.value === t.category; };
  select.onchange = sync;
  sync();
  save.onclick = guard(async () => {
    await postJson("/api/bank/category", { id: t.id, currency: t.currency, revision: t.revision, account: select.value });
    await refresh();
  });
  td.append(select, save, el("small", t.changed ? " changed: confirm again" : t.category ? "" : t.suggestion ? " suggested" : ""));
  return td;
}

async function refreshBank() {
  $("bank").replaceChildren(...(await api("/api/bank")).map((t) => {
    const tr = document.createElement("tr");
    tr.append(el("td", t.date ?? ""), el("td", t.description), el("td", t.state), el("td", `${t.currency} ${t.amount}`, "num"), el("td", t.fee, "num"), categoryCell(t));
    return tr;
  }));
}

async function report(q) {
  // Hide first: a failed request must not leave old totals looking current.
  shownRange = null;
  $("report").replaceChildren();
  $("export").hidden = $("pack").hidden = true;
  const r = await api(`/api/reports/expenses?${q}`);
  const rows = [...r.ledger.map((x) => ["Ledger", x]), ...r.bankOutflows.map((x) => ["Bank outflow", x])];
  $("report").replaceChildren(...rows.map(([source, x]) => {
    const tr = document.createElement("tr");
    tr.append(el("td", source), el("td", x.currency), el("td", x.account), el("td", x.total, "num"));
    return tr;
  }));
  $("export").href = `/api/reports/ledger.csv?${q}`;
  $("pack").href = `/api/reports/pack.zip?${q}`;
  $("export").hidden = $("pack").hidden = false;
  shownRange = q;
}

const guard = (fn, { reloadOnError = false } = {}) => async (event) => {
  event?.preventDefault();
  if (document.body.inert) return;
  document.body.inert = true; // one action at a time: no edits, switching or resubmits while in flight
  try { await fn(); } catch (e) { say(e.message); if (reloadOnError) await refresh(); }
  finally { document.body.inert = false; }
};

$("file").onchange = guard(async () => {
  const file = $("file").files[0];
  if (!file) return;
  const { id, duplicate } = await api("/api/documents", { method: "POST", body: file });
  $("file").value = "";
  say(duplicate ? "That file was already added." : "Added.");
  await refresh(id);
});
$("csv").onchange = guard(async () => {
  const file = $("csv").files[0];
  if (!file) return;
  $("csv").value = "";
  const { added, unchanged } = await api("/api/bank/import", { method: "POST", body: file });
  say(`Imported ${added} new or changed rows; ${unchanged} unchanged.`);
  await refresh();
});
$("range").onsubmit = guard(() => report(new URLSearchParams(new FormData($("range"))).toString()));
form.oninput = () => { formDirty = ++revision; buttons(); };
$("reversal-date").oninput = () => { dateDirty = ++revision; };
form.onsubmit = guard(async () => {
  const id = selected, sent = formDirty;
  await postJson(`/api/documents/${id}/review`, Object.fromEntries(new FormData(form)));
  if (formDirty === sent) formDirty = 0;
  say("Review saved. Check it against the original, then post.");
  await refresh();
});
$("post").onclick = guard(async () => {
  const r = current().review;
  if (!confirm(`Post ${r.currency} ${r.amount} from ${r.vendor}, invoice ${r.number}? This cannot be edited afterwards.`)) return;
  await postJson(`/api/documents/${selected}/post`, { reviewVersion: r.version });
  say("Posted.");
  await refresh();
}, { reloadOnError: true });
const reverse = guard(async () => {
  const date = $("reversal-date").value;
  if (!confirm(`Reverse this posting dated ${date}? The invoice number stays used; a correction needs a new number.`)) return;
  await postJson(`/api/documents/${selected}/reverse`, { date });
  say("Reversed.");
  await refresh();
}, { reloadOnError: true });
$("reverse").onclick = () => {
  const input = $("reversal-date");
  if (!input.value || input.value < input.min) return say("Choose a reversal date on or after the invoice date.");
  return reverse();
};

const { previewPort } = await api("/api/config");
expenseAccounts = (await api("/api/accounts")).filter((a) => a.type === "expense");
for (const a of expenseAccounts) form.elements.expenseAccount.append(new Option(a.name, a.id));
const year = new Date().getFullYear();
$("range").elements.from.value = `${year}-01-01`;
$("range").elements.to.value = `${year}-12-31`;
await refresh();
