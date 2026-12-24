// All server and document text is rendered with textContent only.
const $ = (id) => document.getElementById(id);
const form = $("form");
let docs = [], selected = null, expenseAccounts = [], previewPort;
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
  $("reverse").disabled = d.status !== "posted";
  $("reversal-date").disabled = d.status !== "posted" && d.status !== "paid";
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
  // Fit the page to the frame and keep the thumbnail rail shut, so the invoice is what fills the view.
  view.src = view.tagName === "IFRAME" ? `${src}#navpanes=0&view=FitH` : src;
  $("original").href = src;
  $("doc-title").textContent = label(d);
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
  // Undoing a payment defaults to the payment date (a correction), which leaves the row free to match again.
  if (d.status === "paid") $("reversal-date").min = d.paidOn;
  if (!dateDirty) $("reversal-date").value = d.status === "paid" ? d.paidOn : today > original ? today : original;
  list();
  buttons();
  showPayment().catch((e) => say(e.message));
}

// Unreviewed documents have no vendor yet, so arrival time, type and a piece of the ID tell them apart.
function label(d) {
  if (d.review) return `${d.review.vendor} ${d.review.number} · ${d.review.currency} ${d.review.amount}`;
  const at = new Date(d.receivedAt).toLocaleString("sv").slice(0, 16);
  return `${d.mediaType === "application/pdf" ? "PDF" : "Image"} received ${at} · ${d.id.slice(0, 6)}`;
}

function list() {
  $("inbox").replaceChildren(...docs.map((d) => {
    const b = el("button", `${label(d)} · ${d.status}`);
    b.setAttribute("aria-current", String(d.id === selected));
    b.onclick = () => { say(""); show(d.id); };
    const li = document.createElement("li");
    li.append(b);
    return li;
  }));
}

// Payment panel for the selected invoice: confirm one possible bank row, or undo the payment.
async function showPayment() {
  const d = current(), box = $("payment");
  box.replaceChildren();
  if (d?.status === "paid") {
    const undo = el("button", "Undo payment");
    undo.type = "button";
    undo.onclick = guard(async () => {
      const date = $("reversal-date").value;
      if (!date || date < d.paidOn) throw new Error("Set the reversal date to the payment date or later.");
      if (!confirm(`Undo the payment of ${d.paidOn}, reversal dated ${date}?`)) return;
      await postJson(`/api/documents/${d.id}/unmatch`, { date });
      say("Payment undone.");
      await refresh();
    });
    box.append(el("p", `Paid on ${d.paidOn}.`), undo);
  } else if (d?.status === "posted") {
    const candidates = await api(`/api/documents/${d.id}/payment-candidates`);
    if (selected !== d.id) return;
    box.replaceChildren(el("h3", "Payment"), ...(candidates.length ? [] : [el("p", "No bank row with this exact amount and currency, dated from the invoice date (rows before an earlier undo are excluded).")]));
    for (const c of candidates) {
      const b = el("button", `Match ${c.date} · ${c.currency} ${c.amount} · ${c.description}${c.namesVendor ? " (names vendor)" : ""}`);
      b.type = "button";
      b.onclick = guard(async () => {
        if (!confirm(`Record this bank row as the payment?\n${c.date} ${c.currency} ${c.amount} ${c.description}`)) return;
        await postJson(`/api/documents/${d.id}/match`, { bankId: c.id, revision: c.revision });
        say("Payment recorded.");
        await refresh();
      }, { reloadOnError: true });
      box.append(b);
    }
  }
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
  select.onchange = () => { say(""); sync(); };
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

// Totals and download links belong to one period; nothing stays on screen once that may have changed.
let reportRequest = 0; // a response is shown only if nothing has changed since it was asked for
function clearReport() {
  reportRequest++;
  shownRange = null;
  $("report").replaceChildren();
  $("export").hidden = $("pack").hidden = true;
}

async function report(q) {
  clearReport(); // a failed request must not leave old totals looking current
  const asked = reportRequest;
  const r = await api(`/api/reports/expenses?${q}`);
  if (asked !== reportRequest) return;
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
  say(""); // the last action's outcome must not read as this one's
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
$("range").oninput = () => { say(""); clearReport(); };
$("range").onsubmit = guard(() => report(new URLSearchParams(new FormData($("range"))).toString()));
form.oninput = () => { formDirty = ++revision; say(""); buttons(); };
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

// A failed load hides the books: empty tables would read as lost data.
async function load() {
  $("load-error").hidden = true;
  $("file").disabled = true; // nothing can be added to books that are not on screen
  try {
    ({ previewPort } = await api("/api/config"));
    expenseAccounts = (await api("/api/accounts")).filter((a) => a.type === "expense");
    form.elements.expenseAccount.replaceChildren(...expenseAccounts.map((a) => new Option(a.name, a.id)));
    await refresh();
    $("books").hidden = false;
    $("file").disabled = false;
  } catch (e) {
    say(`Load failed: ${e.message}`);
    $("load-error").hidden = false;
  }
}
const year = new Date().getFullYear();
$("range").elements.from.value = `${year}-01-01`;
$("range").elements.to.value = `${year}-12-31`;
$("retry").onclick = guard(load);
await load();
