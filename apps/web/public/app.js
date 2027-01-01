import { devices } from "./shell/devices.js";
// Wires the pages to the shell. Each page owns its elements; this file owns loading and navigation.
import { $, api, say } from "./shell/dom.js";
import { matchRoute, redirect } from "./shell/routes.js";
import { createRouter } from "./shell/router.js";
import { createShell } from "./shell/shell.js";
import { signIn } from "./shell/signin.js";
import { createInbox, label } from "./pages/inbox/page.js";
import { createBank } from "./pages/bank/page.js";
import { createReports } from "./pages/reports/page.js";
import { createSettings } from "./pages/settings/page.js";
import { createActivity } from "./pages/activity/page.js";
const state = { docs: [], accounts: [], bank: [], advances: [], previewPort: 0, previewOrigin: null, installable: false };
let router, loaded = false;
const guard = (fn, { reloadOnError = false } = {}) => async (event) => {
    event?.preventDefault();
    if (document.body.inert)
        return;
    document.body.inert = true; // one action at a time: no edits, switching or resubmits while in flight
    say(""); // the last action's outcome must not read as this one's
    try {
        await fn();
    }
    catch (e) {
        say((e instanceof Error ? e.message : String(e)));
        if (reloadOnError)
            await refresh();
    }
    finally {
        document.body.inert = false;
    }
};
const registry = devices(guard);
const ctx = { state, guard, refresh, setQuery: (q) => router.setQuery(q) };
const inbox = createInbox(ctx);
const bank = createBank(ctx);
const reports = createReports(ctx);
const settings = createSettings({ ...ctx, renamed: (name) => shell.named(name) });
const feed = createActivity({ navigate: (url) => router.navigate(url, { internal: true, replace: true }) });
const shell = createShell({
    records: () => [
        ...state.docs.map((d) => ({ text: `${label(d)} · ${d.status}`, href: `/inbox/${d.id}` })),
        ...state.bank.map((t) => ({ text: `Bank ${t.date ?? ""} ${t.description} ${t.currency} ${t.amount}`, href: `/bank?row=${encodeURIComponent(`${t.currency} ${t.id}`)}` })),
    ],
    navigate: (url) => router.navigate(url),
    isBusy: () => Boolean(document.body.inert),
    onDocument: () => Boolean(matchRoute(location.pathname)?.documentId),
    step: (by) => {
        if (matchRoute(location.pathname)?.page !== "page-inbox")
            return;
        const id = inbox.neighbour(by);
        if (id)
            router.navigate(`/inbox/${id}`);
    },
});
function render() {
    const to = redirect(location.pathname, location.search);
    if (to)
        return void router.navigate(to, { internal: true, replace: true });
    const match = matchRoute(location.pathname);
    if (loaded)
        inbox.open(match?.documentId ?? null);
    shell.route(match, inbox.title());
    if (loaded && match?.documentId)
        inbox.reveal(location.search);
    registry.reset();
    if (loaded && match?.page === "page-devices")
        registry.list().catch(e => say((e instanceof Error ? e.message : String(e))));
    if (loaded && match?.page === "page-bank")
        bank.open(location.search);
    if (loaded && match?.page === "page-activity")
        feed.open(location.search).catch((e) => say((e instanceof Error ? e.message : String(e))));
    if (loaded && match?.page === "page-updates")
        settings.upgrades().catch((e) => say((e instanceof Error ? e.message : String(e))));
    if (loaded && match?.page === "page-security")
        settings.open().catch((e) => say((e instanceof Error ? e.message : String(e))));
    if (loaded && match?.page === "page-expenses")
        reports.open(location.search).catch((e) => say((e instanceof Error ? e.message : String(e))));
}
async function refresh() {
    state.docs = await api("/api/documents");
    await reports.load();
    await bank.load();
    // Rendered after the requests: the operator may have moved meanwhile.
    if (!loaded)
        return;
    inbox.render();
    shell.route(matchRoute(location.pathname), inbox.title()); // a saved review renames the document
}
$("file").onchange = guard(async () => {
    const file = $("file").files?.[0];
    if (!file)
        return;
    const { id, duplicate } = await api("/api/documents", { method: "POST", body: file });
    $("file").value = "";
    say(duplicate ? "That file was already added." : "Added.");
    await refresh();
    router.navigate(`/inbox/${id}`, { internal: true });
});
router = createRouter({
    history, location,
    hasDraft: () => inbox.hasDraft(),
    isBusy: () => Boolean(document.body.inert),
    confirmDiscard: () => confirm("Leave this document? Your unsaved changes will be discarded."),
    discard: () => inbox.discard(),
    render,
});
addEventListener("popstate", (e) => router.popstate(e.state));
addEventListener("beforeunload", (e) => { if (inbox.hasDraft() || bank.hasDraft())
    e.preventDefault(); });
addEventListener("click", (e) => {
    // Modified and middle clicks keep their native meaning.
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)
        return;
    const a = e.target?.closest?.("a[data-link]");
    if (!a)
        return;
    e.preventDefault();
    say("");
    router.navigate(a.getAttribute("href"));
});
// A failed load hides the books: empty tables would read as lost data.
async function load() {
    $("load-error").hidden = true;
    $("file").disabled = true; // nothing can be added to books that are not on screen
    try {
        const config = await api("/api/config");
        state.previewPort = config.previewPort;
        state.previewOrigin = config.previewOrigin;
        state.installable = config.installable;
        state.updateHistory = config.updateHistory;
        shell.who(config);
        state.accounts = (await api("/api/accounts")).filter((a) => a.type === "expense");
        $("form").elements.expenseAccount.replaceChildren(...state.accounts.map((a) => new Option(a.name, a.id)));
        await refresh();
        loaded = true;
        $("books").hidden = false;
        $("file").disabled = false;
        render();
    }
    catch (e) {
        say(`Load failed: ${(e instanceof Error ? e.message : String(e))}`);
        $("load-error").hidden = false;
    }
}
$("retry").onclick = guard(load);
router.start();
await signIn(guard);
await load();
