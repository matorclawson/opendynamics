// All server and document text is rendered with textContent only.
export const $ = (id) => document.getElementById(id);

export async function api(path, options = {}) {
  const res = await fetch(path, { ...options, headers: { "x-opendynamics": "1", ...options.headers } });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  return data;
}
export const postJson = (path, body) => api(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
export const el = (tag, text, cls) => Object.assign(document.createElement(tag), { textContent: text, className: cls ?? "" });
export const say = (text) => { $("msg").textContent = text; };
export const row = (...cells) => { const tr = document.createElement("tr"); tr.append(...cells); return tr; };
