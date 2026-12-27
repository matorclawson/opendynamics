// The start page: what waits for the owner, each line leading to where it is dealt with.
import { $, api, el } from "../../shell/dom.js";

const where = (ref) => (ref === "bank" ? "/bank" : `/inbox/${ref}`);
// The heading says what a group needs, so a line only has to say which one. Its full title stays its name.
const GROUPS = [
  ["Waiting to be posted", (i) => i.kind === "approval", (i) => i.title.slice(i.title.indexOf(": ") + 2)],
  ["To review", (i) => i.kind === "draft" && i.item_ref !== "bank", (i) => `${i.title}, received ${i.occurred_at.slice(0, 10)}`],
  ["Bank", (i) => i.item_ref === "bank", (i) => i.title],
  ["Other", (i) => i.kind !== "approval" && i.kind !== "draft", (i) => i.title],
];

export function createActivity({ navigate }) {
  let asked = 0;
  async function open(search) {
    const request = ++asked;
    const snapshot = await api("/activity");
    if (request !== asked) return;
    // A link from ZEO Hub names one item; if it is still open, go straight to it.
    const ref = new URLSearchParams(search).get("ref");
    if (ref && snapshot.open.some((i) => i.item_ref === ref)) return void navigate(where(ref));
    $("activity").replaceChildren(...GROUPS.flatMap(([heading, belongs, text]) => {
      const items = snapshot.open.filter(belongs);
      if (!items.length) return [];
      const list = document.createElement("ul");
      list.append(...items.map((i) => {
        const a = el("a", text(i));
        a.href = where(i.item_ref);
        a.setAttribute("data-link", "");
        a.setAttribute("aria-label", i.title);
        const li = document.createElement("li");
        li.append(a);
        return li;
      }));
      const group = document.createElement("section");
      group.append(el("h2", heading === "Bank" ? heading : `${heading} (${items.length})`), list);
      return [group];
    }));
    $("activity-empty").hidden = snapshot.open.length > 0;
    $("activity-more").hidden = !snapshot.truncated;
  }
  return { open };
}
