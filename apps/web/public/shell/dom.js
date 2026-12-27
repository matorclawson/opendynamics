// All server and document text is rendered with textContent only.
export const $ = (id) => document.getElementById(id);

// The session token lives in this origin's storage, port included; without storage it lasts as long as the page.
let held = "";
const stored = () => { try { return localStorage.getItem("od-session") ?? held; } catch { return held; } };
export function keepSession(token) {
  held = token;
  try { if (token) localStorage.setItem("od-session", token); else localStorage.removeItem("od-session"); } catch { /* kept in the page */ }
}

async function send(path, options = {}) {
  const token = stored();
  const res = await fetch(path, { ...options, headers: { "x-opendynamics": "1", ...(token && { authorization: `Bearer ${token}` }), ...options.headers } });
  // The session ended (the server restarted, or it ran out): start again at the sign-in card.
  if (res.status === 401) { keepSession(""); location.reload(); }
  return res;
}
// What stands between the page and the server may answer in its own words; a parser's complaint about them says nothing.
const read = (res) => res.json().catch(() => { throw Object.assign(new Error(`The server could not be understood (status ${res.status}).`), { status: res.status }); });
export async function download(path, name) {
  const res = await send(path);
  if (!res.ok) throw new Error((await read(res)).error);
  const href = URL.createObjectURL(await res.blob());
  Object.assign(document.createElement("a"), { href, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(href), 60_000);
}
export async function api(path, options = {}) {
  const res = await send(path, options);
  const data = await read(res);
  if (!res.ok) throw Object.assign(new Error(data.error), { status: res.status });
  return data;
}
export const postJson = (path, body) => api(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
// Every button is a ZEO switch.
export const el = (tag, text, cls) => Object.assign(document.createElement(tag), { textContent: text, className: tag === "button" ? `zeo-btn ${cls ?? ""}`.trim() : cls ?? "" });
// Thousands separators for reading; amounts sent to the server stay plain.
export const grouped = (amount) => amount.replace(/\d+(?=\.\d\d$)/, (n) => n.replace(/\B(?=(\d{3})+$)/g, ","));
export const say = (text) => { $("msg").textContent = text; };
export const row = (...cells) => { const tr = document.createElement("tr"); tr.append(...cells); return tr; };
// Choices that would read the same get the bank row id, so each can be told apart.
export const distinct = (items, text, id) => {
  const all = items.map(text);
  return items.map((x, i) => (all.indexOf(all[i]) === all.lastIndexOf(all[i]) ? all[i] : `${all[i]} · row ${id(x)}`));
};
// A long list is drawn a page at a time; the button at its end draws the next one as it comes into view.
export function paged(button, draw, size = 100) {
  let shown = size, total = 0;
  const paint = () => { draw(Math.min(shown, total)); button.hidden = shown >= total; };
  button.onclick = () => { shown += size; paint(); };
  if (typeof IntersectionObserver === "function")
    new IntersectionObserver(([e]) => { if (e.isIntersecting && !button.hidden) button.onclick(); }, { rootMargin: "200px" }).observe(button);
  return { render(count, atLeast = 0) { total = count; while (shown < atLeast) shown += size; paint(); } };
}
