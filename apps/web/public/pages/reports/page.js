// Trial balance with its opening balances, and the expense report with its downloads.
import { $, api, el, grouped, postJson, row, say, download } from "../../shell/dom.js";
export function createReports({ guard, setQuery, refresh }) {
    const fields = $("opening-form").elements;
    $("opening-add").onclick = () => {
        $("opening-form").reset();
        $("opening-form-error").textContent = "";
        $("opening-dialog").showModal();
    };
    $("opening-cancel").onclick = () => $("opening-dialog").close();
    addEventListener("popstate", () => $("opening-dialog").close());
    // What went wrong is said inside the dialog: the page's own message line is behind it.
    $("opening-form").onsubmit = guard(async () => {
        $("opening-form-error").textContent = "";
        const balances = Object.fromEntries(["bank", "payables"].map((id) => [id, fields[id].value.trim()]).filter(([, v]) => v));
        try {
            await postJson("/api/opening-balances", { date: fields.date.value, currency: fields.currency.value, balances });
        }
        catch (e) {
            $("opening-form-error").textContent = (e instanceof Error ? e.message : String(e));
            return;
        }
        $("opening-dialog").close();
        say("Opening balances entered.");
        await refresh();
    });
    // The difference in equity is computed, so only what was typed is listed.
    const names = { bank: "Bank", payables: "Owed to suppliers" };
    function openings(list) {
        $("openings-empty").hidden = list.length > 0;
        $("openings").replaceChildren(...list.map(({ entryId, currency, date, balances }) => {
            const undo = el("button", "Reverse");
            undo.type = "button";
            undo.onclick = guard(async () => {
                if (!confirm(`Reverse the ${currency} opening balances of ${date}? Both entries stay in the ledger, and you can then enter new ones.`))
                    return;
                await postJson("/api/opening-balances/reverse", { entryId });
                say("Opening balances reversed.");
                await refresh();
            }, { reloadOnError: true });
            const typed = Object.entries(balances).filter(([id]) => id !== "opening-equity").map(([id, v]) => `${names[id] ?? id} ${grouped(v)}`);
            const li = document.createElement("li");
            li.append(el("span", `${currency} at the end of ${date} · ${typed.join(" · ")}`), undo);
            return li;
        }));
    }
    // A plain link could not carry the session, so the file is fetched and then saved.
    for (const [id, name] of [["export", "ledger.csv"], ["pack", "accountant-pack.zip"]])
        $(id).onclick = guard(() => download($(id).href, name));
    let shownRange = null, request = 0; // a response is shown only if nothing has changed since it was asked for
    function clear() {
        request++;
        shownRange = null;
        $("report").replaceChildren();
        $("export").hidden = $("pack").hidden = true;
        $("report-empty").hidden = true;
    }
    async function report(q) {
        clear(); // a failed request must not leave old totals looking current
        const asked = request;
        const r = await api(`/api/reports/expenses?${q}`);
        if (asked !== request)
            return;
        const rows = [...r.ledger.map((x) => ["Ledger", x]), ...r.bankOutflows.map((x) => ["Bank outflow", x])].filter(([, x]) => x.total !== "0.00");
        $("report").replaceChildren(...rows.map(([source, x]) => row(el("td", source), el("td", x.currency, "mono"), el("td", x.account), el("td", grouped(x.total), "num"))));
        $("report-empty").hidden = rows.length > 0;
        $("export").href = `/api/reports/ledger.csv?${q}`;
        $("pack").href = `/api/reports/pack.zip?${q}`;
        $("export").hidden = $("pack").hidden = false;
        shownRange = q;
    }
    const { from, to } = $("range").elements;
    const year = new Date().getFullYear();
    from.value = `${year}-01-01`;
    to.value = `${year}-12-31`;
    $("range").oninput = () => { say(""); clear(); };
    const show = guard(async () => {
        const q = new URLSearchParams(new FormData($("range"))).toString();
        await report(q);
        if (shownRange === q)
            setQuery(q);
    });
    // A complete period shows its figures; there is nothing else to press.
    $("range").onsubmit = show;
    $("range").onchange = () => { if (from.value && to.value)
        return show(); };
    for (const [name, back] of [["this-year", 0], ["last-year", 1]])
        $(name).onclick = () => {
            from.value = `${year - back}-01-01`;
            to.value = `${year - back}-12-31`;
            return show();
        };
    return {
        async load() {
            const tb = await api("/api/trial-balance");
            $("tb").replaceChildren(...tb.map((r) => row(el("td", r.currency, "mono"), el("td", `${r.code} ${r.name}`), el("td", grouped(r.net), "num"))));
            $("tb-empty").hidden = tb.length > 0;
            openings(await api("/api/opening-balances"));
            if (shownRange)
                await report(shownRange);
        },
        /** The address carries the applied period, so reload and Back restore the same report. */
        async open(search) {
            const params = new URLSearchParams(search);
            const range = [params.get("from"), params.get("to")];
            if (!range[0] || !range[1])
                return report(new URLSearchParams({ from: from.value, to: to.value }).toString());
            const q = new URLSearchParams({ from: range[0], to: range[1] }).toString();
            if (q === shownRange)
                return;
            [from.value, to.value] = [range[0], range[1]];
            await report(q);
        },
    };
}
