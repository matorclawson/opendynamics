// The frame around every page: rail, breadcrumbs, theme, identity, search palette and shortcuts.
import { $, el } from "./dom.js";
import { search } from "./search.js";
const NAV = ["activity", "inbox", "bank", "reports", "settings"];
const THEMES = ["light", "dark", "system"];
function link(text, href, cls) {
    const a = el("a", text, cls);
    a.href = href;
    a.setAttribute("data-link", "");
    return a;
}
export function createShell({ records, navigate, isBusy, onDocument, step }) {
    const root = document.documentElement;
    const stored = () => { try {
        return localStorage.getItem("od-theme");
    }
    catch {
        return null;
    } };
    const storedTheme = stored();
    let theme = storedTheme && THEMES.includes(storedTheme) ? storedTheme : "light";
    const system = typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : null;
    const paint = () => {
        root.setAttribute("data-zeo-theme", theme === "system" ? (system?.matches ? "dark" : "light") : theme);
        $("theme").textContent = `Theme: ${theme}`;
    };
    system?.addEventListener("change", paint);
    const nextTheme = () => {
        theme = THEMES[(THEMES.indexOf(theme) + 1) % THEMES.length];
        try {
            localStorage.setItem("od-theme", theme);
        }
        catch { /* private window: the choice lasts until reload */ }
        paint();
    };
    $("theme").onclick = nextTheme;
    paint();
    const rail = (open) => {
        root.setAttribute("data-rail", open ? "open" : "closed");
        $("menu").setAttribute("aria-expanded", String(open));
    };
    $("menu").onclick = () => rail(root.getAttribute("data-rail") !== "open");
    $("scrim").onclick = () => rail(false);
    let hits = [], active = 0;
    const run = (item) => {
        $("palette").close();
        if (item.href !== undefined)
            navigate(item.href);
        else
            item.run();
    };
    const paintHits = () => {
        $("palette-list").replaceChildren(...hits.map((item, i) => {
            const b = el("button", item.text);
            b.type = "button";
            b.id = `hit-${i}`;
            b.tabIndex = -1;
            b.setAttribute("role", "option");
            b.setAttribute("aria-selected", String(i === active));
            b.onclick = () => run(item);
            const li = document.createElement("li");
            li.setAttribute("role", "none");
            li.append(b);
            return li;
        }));
        // Focus never leaves the input; this is how assistive technology follows the highlight.
        $("palette-q").setAttribute("aria-activedescendant", hits.length ? `hit-${active}` : "");
        $(`palette-list`).children[active]?.scrollIntoView?.({ block: "nearest" });
        if (!hits.length)
            $("palette-list").replaceChildren(el("li", "Nothing matches.", "empty"));
    };
    const find = () => {
        const commands = [
            { text: "Go to Activity", href: "/activity" }, { text: "Go to Inbox", href: "/inbox" }, { text: "Go to Bank", href: "/bank" }, { text: "Import a bank CSV", run: () => { navigate("/bank/import"); $("csv").click(); } },
            { text: "Go to Reports", href: "/reports" }, { text: "Expense report", href: "/reports/expenses" }, { text: "Trial balance", href: "/reports/trial-balance" },
            { text: "Settings: About", href: "/settings/about" }, { text: "Settings: Security", href: "/settings/security" }, { text: "Settings: Updates", href: "/settings/updates" }, { text: "Add a PDF or image", run: () => $("file").click() }, { text: "Change theme", run: nextTheme },
        ];
        hits = search($("palette-q").value, [...commands, ...records()]);
        active = 0;
        paintHits();
    };
    const openPalette = () => {
        if ($("palette").open || isBusy())
            return;
        $("palette-q").value = "";
        find();
        $("palette").showModal();
        $("palette-q").focus();
    };
    $("search").onclick = openPalette;
    $("palette-q").oninput = find;
    $("palette-q").onkeydown = (e) => {
        // A search field would spend the first Esc on clearing itself.
        if (e.key === "Escape") {
            e.preventDefault();
            $("palette").close();
        }
        else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            active = (active + (e.key === "ArrowDown" ? 1 : hits.length - 1)) % (hits.length || 1);
            paintHits();
        }
        else if (e.key === "Enter" && hits[active]) {
            e.preventDefault();
            run(hits[active]);
        }
    };
    $("shortcuts").onclick = () => $("help").showModal();
    addEventListener("keydown", (e) => {
        if (e.defaultPrevented || ["palette", "help", "category-picker", "passkey-new-dialog", "passkey-rename-dialog", "username-form-dialog"].some((id) => $(id).open))
            return; // a dialog closes itself on Esc
        const typing = ["INPUT", "TEXTAREA", "SELECT"].includes(e.target.tagName);
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
            e.preventDefault();
            openPalette();
        }
        else if (e.key === "Escape") {
            if (root.getAttribute("data-rail") === "open")
                rail(false);
            else if (onDocument())
                navigate("/inbox");
        }
        else if (typing || e.metaKey || e.ctrlKey || e.altKey)
            return;
        else if (e.key === "/") {
            e.preventDefault();
            openPalette();
        }
        else if (e.key === "?" && !isBusy())
            $("help").showModal();
        else if (e.key === "j" || e.key === "k")
            step(e.key === "j" ? 1 : -1);
    });
    return {
        named(user) {
            $("who-name").textContent = user;
            $("who-mark").textContent = user.slice(0, 2).toUpperCase();
        },
        who(config) {
            this.named(config.user);
            $("version").textContent = config.version;
            $("build").textContent = config.build || "unknown (not a source checkout)";
            $("installed").textContent = `Installed: ${config.version} · ${config.build || "source"} · ${config.activePath ?? "source"}, ${config.releasedAt ? `released ${config.releasedAt.slice(0, 10)}` : "not a released build"}.`;
        },
        route(match, current) {
            rail(false);
            for (const id of ["page-login", "page-activity", "page-inbox", "page-bank", "page-expenses", "page-tb", "page-settings", "page-security", "page-updates", "page-devices", "page-pair", "page-notfound"])
                $(id).hidden = id !== (match?.page ?? "page-notfound");
            for (const n of NAV)
                $(`nav-${n}`).setAttribute("aria-current", match?.nav === n ? "page" : "false");
            const crumbs = match?.crumbs ?? [["Not found"]];
            $("crumbs").replaceChildren(...crumbs.map(([text, href], i) => {
                const li = document.createElement("li"), last = i === crumbs.length - 1;
                const node = last || !href ? el("span", text ?? current) : link(text ?? current, href);
                if (last)
                    node.setAttribute("aria-current", "page");
                li.append(node);
                return li;
            }));
            document.title = `${crumbs.at(-1)[0] ?? current} · OpenDynamics`;
        },
    };
}
