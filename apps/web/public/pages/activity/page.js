// The start page: what waits for the owner, each line leading to where it is dealt with.
import { $, api, el } from "../../shell/dom.js";
const REF = /^(bank|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const where = (ref) => (ref === "bank" ? "/bank" : `/inbox/${ref}`);
// The heading says what a group needs, so a line only has to say which one. What is shown is also the link's
// name, so two lines never sound alike: invoices not yet read are told apart by time and the end of their id.
const GROUPS = [
    ["Waiting to be posted", (i) => i.kind === "approval", (i) => i.title.slice(i.title.indexOf(": ") + 2)],
    ["To review", (i) => i.kind === "draft" && i.item_ref !== "bank", (i) => `${i.title}, received ${i.occurred_at.slice(0, 16).replace("T", " ")} UTC · ${i.item_ref.slice(-6)}`],
    ["Bank", (i) => i.item_ref === "bank", (i) => i.title],
    ["Other", (i) => i.kind !== "approval" && i.kind !== "draft", (i) => i.title],
];
export function createActivity({ navigate }) {
    let asked = 0;
    async function open(search) {
        const request = ++asked;
        // A link from ZEO Hub names one item. It is followed whether or not the capped list below would show it.
        const ref = new URLSearchParams(search).get("ref");
        if (ref && REF.test(ref))
            return void navigate(where(ref));
        // Until the answer is in, the old list would pass for what is waiting now.
        $("activity").replaceChildren();
        $("activity-failed").hidden = $("activity-empty").hidden = $("activity-more").hidden = true;
        $("activity-loading").hidden = false;
        let snapshot;
        try {
            snapshot = await api("/activity");
        }
        catch (e) {
            if (request !== asked)
                return;
            $("activity-loading").hidden = true;
            $("activity-error").textContent = `What is waiting could not be loaded: ${(e instanceof Error ? e.message : String(e))}`;
            $("activity-failed").hidden = false;
            return;
        }
        if (request !== asked)
            return;
        $("activity-loading").hidden = true;
        $("activity").replaceChildren(...GROUPS.flatMap(([heading, belongs, text]) => {
            const items = snapshot.open.filter(belongs);
            if (!items.length)
                return [];
            const list = document.createElement("ul");
            list.append(...items.map((i) => {
                const a = el("a", text(i));
                a.href = where(i.item_ref);
                a.setAttribute("data-link", "");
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
    $("activity-retry").onclick = () => open("");
    return { open };
}
