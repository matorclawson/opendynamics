// The start page: what waits for the owner, each line leading to where it is dealt with.
import { $, api, el } from "../../shell/dom.js";

const where = (ref) => (ref === "bank" ? "/bank" : `/inbox/${ref}`);
const LABEL = { approval: "To post", draft: "To do" };

export function createActivity({ navigate }) {
  let asked = 0;
  async function open(search) {
    const request = ++asked;
    const snapshot = await api("/activity");
    if (request !== asked) return;
    // A link from ZEO Hub names one item; if it is still open, go straight to it.
    const ref = new URLSearchParams(search).get("ref");
    if (ref && snapshot.open.some((i) => i.item_ref === ref)) return void navigate(where(ref));
    $("activity").replaceChildren(...snapshot.open.map((i) => {
      const a = el("a", i.title);
      a.href = where(i.item_ref);
      a.setAttribute("data-link", "");
      const li = document.createElement("li");
      li.append(el("span", LABEL[i.kind] ?? "Update", i.severity === "action_required" ? "stamp warn" : "stamp"), a);
      return li;
    }));
    $("activity-empty").hidden = snapshot.open.length > 0;
    $("activity-more").hidden = !snapshot.truncated;
  }
  return { open };
}
