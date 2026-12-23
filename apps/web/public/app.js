// All server and document text is rendered with textContent only.
const $ = (id) => document.getElementById(id);
const form = $("form");
let docs = [], selected = null, dirty = false;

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
  $("post").disabled = d.status !== "reviewed" || dirty;
  $("reverse").disabled = d.status !== "posted";
}

function show(id) {
  selected = id;
  dirty = false;
  const d = current();
  $("detail").hidden = !d;
  if (!d) return;
  const src = `/api/documents/${d.id}/content`;
  const view = document.createElement(d.mediaType === "application/pdf" ? "iframe" : "img");
  view.src = src;
  view[view.tagName === "IMG" ? "alt" : "title"] = "Original document";
  $("preview").replaceChildren(view);
  form.reset();
  if (d.review) for (const [k, v] of Object.entries(d.review)) if (form.elements[k]) form.elements[k].value = v;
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

async function refresh(id = selected) {
  docs = await api("/api/documents");
  const tb = await api("/api/trial-balance");
  $("tb").replaceChildren(...tb.map((r) => {
    const tr = document.createElement("tr");
    tr.append(el("td", r.currency), el("td", `${r.code} ${r.name}`), el("td", r.net, "num"));
    return tr;
  }));
  list();
  if (id) show(id);
}

const guard = (fn) => async (event) => {
  event?.preventDefault();
  try { await fn(); } catch (e) { say(e.message); await refresh(); }
};

$("file").onchange = guard(async () => {
  const file = $("file").files[0];
  if (!file) return;
  const { id, duplicate } = await api("/api/documents", { method: "POST", body: file });
  $("file").value = "";
  say(duplicate ? "That file was already added." : "Added.");
  await refresh(id);
});
form.oninput = () => { dirty = true; buttons(); };
form.onsubmit = guard(async () => {
  await postJson(`/api/documents/${selected}/review`, Object.fromEntries(new FormData(form)));
  say("Review saved. Check it against the original, then post.");
  await refresh();
});
$("post").onclick = guard(async () => {
  const r = current().review;
  if (!confirm(`Post ${r.currency} ${r.amount} from ${r.vendor}, invoice ${r.number}? This cannot be edited afterwards.`)) return;
  await postJson(`/api/documents/${selected}/post`, { reviewVersion: r.version });
  say("Posted.");
  await refresh();
});
$("reverse").onclick = guard(async () => {
  const today = new Date().toLocaleDateString("sv");
  if (!confirm(`Reverse this posting dated ${today}? The invoice number stays used; a correction needs a new number.`)) return;
  await postJson(`/api/documents/${selected}/reverse`, { date: today });
  say("Reversed.");
  await refresh();
});

for (const a of await api("/api/accounts"))
  if (a.type === "expense") form.elements.expenseAccount.append(new Option(a.name, a.id));
await refresh();
