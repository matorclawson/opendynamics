// Imported bank rows and their expense categories.
import { $, api, el, grouped, paged, postJson, row, say } from "../../shell/dom.js";
import { search } from "../../shell/search.js";
export function createBank({ state, guard, refresh }) {
    // Reloading resets the form, so only actions with nothing typed to lose reload after a failure.
    const skipped = new Set(); // bank rows whose suggestion is left out of "confirm all"
    let wanted = null; // the row a search result asked for
    // What one press confirms: the button counts this batch and sends exactly it.
    const batch = () => suggested.filter((t) => !skipped.has(`${t.currency} ${t.id}`)).slice(0, 300);
    function countSuggestions() {
        const n = batch().length;
        $("confirm-all").hidden = n < 2;
        $("confirm-all").textContent = `Confirm ${n} suggestions`;
    }
    let drawn = null; // the list the rows on screen were built from
    let payOnly = false, list = []; // the rows the table is showing: all of them, or those that pay an invoice
    function choose() {
        const paying = state.bank.filter((t) => payable(t).length);
        payOnly = payOnly && paying.length > 0;
        list = payOnly ? paying : state.bank;
        $("only-paying").hidden = paying.length === 0;
        $("only-paying").textContent = `Pays an invoice (${paying.length})`;
        $("only-paying").setAttribute("aria-pressed", String(payOnly));
    }
    $("only-paying").onclick = () => { say(""); payOnly = !payOnly; wanted = null; choose(); draw(); };
    const line = (t) => {
        const what = el("td", t.description);
        // Said only when it is not the usual case.
        if (t.state !== "COMPLETED")
            what.append(el("span", t.state, "zeo-stamp warn"));
        if (t.fee === null)
            what.append(el("small", " Fee unreported · check original export"));
        else if (t.fee !== "0.00")
            what.append(el("small", ` fee ${grouped(t.fee)}`));
        return row(el("td", t.date ?? "", "mono"), what, el("td", `${t.currency} ${grouped(t.amount)}`, "num"), categoryCell(t));
    };
    const lines = paged($("bank-more"), (count) => {
        // A further page is added below; rows already there keep their focus and what is open on them.
        if (drawn === list && $("bank").children.length <= count)
            $("bank").append(...list.slice($("bank").children.length, count).map(line));
        else
            $("bank").replaceChildren(...list.slice(0, count).map(line));
        drawn = list;
        suggested = list.slice(0, count).filter((t) => !t.category && t.suggestion);
        countSuggestions();
    });
    function draw() {
        const at = list.findIndex((t) => `${t.currency} ${t.id}` === wanted);
        lines.render(list.length, at + 1);
        [...$("bank").children].forEach((tr, i) => tr.setAttribute("aria-current", String(i === at)));
        return $("bank").children[at];
    }
    const advancing = new Map(); // bank row -> supplier being typed for "Paid in advance"
    // The supplier is usually named in the bank line itself. Offer it only when one supplier fits:
    // with "Acme" and "Acme Cloud" both in the line, picking either would be a guess.
    const fold = (s) => s.normalize("NFKC").replace(/\s+/g, " ").trim().toUpperCase().toLowerCase(); // as the ledger matches names
    function namedIn(text) {
        const line = fold(text);
        const hits = new Map(state.docs.flatMap((d) => (d.review && line.includes(fold(d.review.vendor)) ? [[fold(d.review.vendor), d.review.vendor]] : [])));
        return hits.size === 1 ? [...hits.values()][0] : "";
    }
    // Which invoices each row could pay. The server decides: it alone knows about undone payments and later credits.
    let pays = new Map(); // bank row -> invoice ids
    function indexPays(found) {
        pays = new Map();
        for (const p of found) {
            const key = `${p.currency} ${p.bankId}`;
            pays.set(key, [...(pays.get(key) ?? []), p.documentId]);
        }
    }
    function payable(t) {
        const named = (d) => Number(fold(t.description).includes(fold(d.review.vendor)));
        return (pays.get(`${t.currency} ${t.id}`) ?? []).flatMap((id) => state.docs.find((d) => d.id === id) ?? []).sort((a, b) => named(b) - named(a));
    }
    function paysButton(t, d) {
        const b = el("button", `Pays ${d.review.vendor} ${d.review.number}`, "pays");
        b.type = "button";
        b.onclick = guard(async () => {
            if (!confirm(`Record this bank row as the payment of ${d.review.vendor} ${d.review.number}?\n${t.date} ${t.currency} ${t.amount} ${t.description}`))
                return;
            await postJson(`/api/documents/${d.id}/match`, { bankId: t.id, revision: t.revision });
            say("Payment recorded.");
            await refresh();
        }, { reloadOnError: true });
        return b;
    }
    // Three are offered at once; when more fit, all of them are one press away and can be searched.
    function paysControls(t) {
        const all = payable(t);
        if (all.length <= 3)
            return all.map((d) => paysButton(t, d));
        const box = el("span", "", "picks"), items = all.map((d) => ({ d, text: `${d.review.vendor} ${d.review.number} ${d.review.date}` }));
        const open = el("button", `All ${all.length} invoices it could pay`);
        open.type = "button";
        open.onclick = () => {
            const find = Object.assign(document.createElement("input"), { type: "search", placeholder: "Supplier, number or date" });
            find.setAttribute("aria-label", `Invoice paid by ${t.description}`);
            const found = el("span", "", "picks all"), none = el("small", "No invoice matches.");
            const list = () => {
                const hits = search(find.value, items, items.length);
                found.replaceChildren(...hits.map((x) => paysButton(t, x.d)));
                none.hidden = hits.length > 0;
            };
            find.oninput = list;
            list();
            box.replaceChildren(find, found, none);
            find.focus?.();
        };
        box.replaceChildren(...all.slice(0, 3).map((d) => paysButton(t, d)), open);
        return [box];
    }
    // The amount owed when the books started has no invoices behind it, so it is paid from the bank row alone.
    function openingButton(t) {
        const b = el("button", "Pays opening amount owed", "pays");
        b.type = "button";
        b.onclick = guard(async () => {
            if (!confirm(`Record this bank row as paying the amount owed in the opening balances?\n${t.date} ${t.currency} ${t.amount} ${t.description}`))
                return;
            await postJson("/api/bank/opening-payment", { bankId: t.id, currency: t.currency, revision: t.revision });
            say("Payment recorded.");
            await refresh();
        }, { reloadOnError: true });
        return b;
    }
    function openingUndo(t) {
        // The recorded amount: a later import can change what the row says.
        const { id, amount, date: paid } = t.openingPayment;
        const date = Object.assign(document.createElement("input"), { type: "date", value: paid, min: paid });
        date.setAttribute("aria-label", `Reversal date for the payment ${t.description}`);
        const undo = el("button", "Reverse");
        undo.type = "button";
        undo.onclick = guard(async () => {
            if (!confirm(`Undo the payment of ${t.currency} ${amount} against the opening amount owed, dated ${date.value}?`))
                return;
            await postJson(`/api/bank/opening-payment/${id}/reverse`, { date: date.value });
            say("Payment reversed.");
            await refresh();
        });
        const fold = el("details", "", "undo"), controls = el("div", "", "actions");
        controls.append(date, undo);
        fold.append(el("summary", "Undo"), controls);
        return fold;
    }
    function advanceControls(t, key) {
        const box = el("span", "", "advance");
        const show = () => {
            if (!advancing.has(key)) {
                const start = el("button", "Paid in advance");
                start.type = "button";
                start.onclick = () => { say(""); advancing.set(key, namedIn(t.description)); show()?.focus?.(); };
                return box.replaceChildren(start);
            }
            const vendor = Object.assign(document.createElement("input"), { value: advancing.get(key) ?? "" });
            vendor.setAttribute("list", "suppliers");
            vendor.setAttribute("aria-label", `Supplier paid in advance: ${t.description}`);
            vendor.oninput = () => { say(""); advancing.set(key, vendor.value); };
            const record = el("button", "Record advance", "primary");
            record.type = "button";
            record.onclick = guard(async () => {
                if (!vendor.value.trim())
                    throw new Error("Name the supplier who was paid.");
                if (!confirm(`Record ${t.currency} ${t.amount} of ${t.date} as paid in advance to ${vendor.value}?`))
                    return;
                await postJson("/api/advances", { bankId: t.id, currency: t.currency, revision: t.revision, vendor: vendor.value });
                advancing.delete(key);
                say("Advance recorded.");
                await refresh();
            });
            vendor.onkeydown = (e) => { if (e.key === "Enter") {
                e.preventDefault();
                record.click();
            } };
            const cancel = el("button", "Cancel");
            cancel.type = "button";
            cancel.onclick = () => { advancing.delete(key); show(); };
            box.replaceChildren(vendor, record, cancel);
            return vendor;
        };
        show();
        return box;
    }
    // One confirmation for every suggestion on screen, instead of one per row.
    let suggested = [];
    $("confirm-all").onclick = guard(async () => {
        const rows = batch().map((t) => ({ id: t.id, currency: t.currency, revision: t.revision, account: t.suggestion }));
        if (!confirm(`Confirm ${rows.length} categories as shown?`))
            return;
        await postJson("/api/bank/categories", { rows });
        say(`Confirmed ${rows.length} categories.`);
        await refresh();
    });
    // Each row shows its category as a pill. One picker serves every row, so a long list carries no form controls.
    const picker = $("category-picker"), pills = new Map(); // bank row -> its pill on screen
    const nameOf = (id) => state.accounts.find((a) => a.id === id)?.name;
    let picking = null; // the pill the picker was opened from
    let typed = "", typedAt = 0; // letters typed to reach a category
    function closePicker() {
        if (!picker.open)
            return;
        picker.close();
        picking?.focus();
    }
    function openPicker(t, pill) {
        const key = `${t.currency} ${t.id}`, offered = t.category ?? (skipped.has(key) ? null : t.suggestion);
        picking = pill;
        typed = ""; // letters typed for the last row must not carry into this one
        say("");
        $("picker-error").textContent = "";
        $("picker-title").textContent = `${t.description} · ${t.currency} ${grouped(t.amount)}`;
        const options = state.accounts.map((a) => {
            const b = el("button", a.name);
            b.type = "button";
            b.setAttribute("aria-pressed", String(a.id === offered));
            let saved = false; // guard() reports a failure on screen and returns normally
            const save = guard(async () => {
                await postJson("/api/bank/category", { id: t.id, currency: t.currency, revision: t.revision, account: a.id });
                saved = true;
                skipped.delete(key);
                await refresh();
            });
            b.onclick = async () => {
                if (a.id === t.category)
                    return closePicker();
                saved = false;
                await save();
                if (!saved) {
                    $("picker-error").textContent = $("msg").textContent;
                    return b.focus();
                } // stay, with the reason in sight
                picker.close();
                // On to the next row, so a list can be worked down from the keyboard.
                const keys = list.map((x) => `${x.currency} ${x.id}`), at = keys.indexOf(key);
                (pills.get(keys[at + 1]) ?? pills.get(key))?.focus();
            };
            return b;
        });
        if (!t.category && t.suggestion && !skipped.has(key)) {
            const skip = el("button", "Not this one: leave out of confirm all");
            skip.type = "button";
            skip.onclick = () => {
                skipped.add(key);
                pill.textContent = "Choose category"; // a rejected suggestion is not shown again
                pill.setAttribute("aria-label", `Category for ${t.description}: ${pill.textContent}`);
                closePicker();
                countSuggestions();
            };
            options.push(skip);
        }
        $("picker-options").replaceChildren(...options);
        picker.showModal();
        // Beside the pill, kept on screen.
        const at = pill.getBoundingClientRect?.();
        if (at && picker.style) {
            picker.style.left = `${Math.max(8, Math.min(at.left, innerWidth - picker.offsetWidth - 8))}px`;
            picker.style.top = `${Math.max(8, Math.min(at.bottom + 4, innerHeight - picker.offsetHeight - 8))}px`;
        }
        (options.find((b) => b.getAttribute("aria-pressed") === "true") ?? options[0]).focus();
    }
    picker.onkeydown = (e) => {
        const options = [...$("picker-options").children], at = options.indexOf(document.activeElement);
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            options[(at + (e.key === "ArrowDown" ? 1 : options.length - 1)) % options.length]?.focus();
        }
        else if (e.key.length === 1 && e.key !== " " && !e.metaKey && !e.ctrlKey) {
            // Type a category's first letters to reach it; Enter then presses it.
            e.preventDefault();
            typed = (Date.now() - typedAt > 1000 ? "" : typed) + e.key.toLowerCase();
            typedAt = Date.now();
            options.find((b) => b.textContent.toLowerCase().startsWith(typed))?.focus();
        }
    };
    picker.onclick = (e) => { if (e.target === picker)
        closePicker(); }; // a press outside
    function categoryCell(t) {
        const td = document.createElement("td"), key = `${t.currency} ${t.id}`;
        const name = nameOf(t.category), hint = skipped.has(key) ? undefined : nameOf(t.suggestion);
        const pill = el("button", name ?? (hint ? `${hint} · suggested` : "Choose category"), name ? "pill set" : "pill");
        pill.type = "button";
        pill.setAttribute("aria-haspopup", "dialog");
        pill.setAttribute("aria-label", `Category for ${t.description}: ${pill.textContent}`);
        pill.onclick = () => openPicker(t, pill);
        pills.set(key, pill);
        td.append(pill);
        if (t.changed)
            td.append(el("small", "changed: confirm again"));
        if (t.usedAs)
            td.append(el("span", t.usedAs, "zeo-stamp ok"));
        td.append(...paysControls(t));
        if (t.paysOpening)
            td.append(openingButton(t));
        if (t.openingPayment)
            td.append(openingUndo(t));
        if (t.canRecordAdvance)
            td.append(advanceControls(t, key));
        return td;
    }
    $("csv").onchange = guard(async () => {
        const file = $("csv").files?.[0];
        if (!file)
            return;
        $("csv").value = "";
        const { added, unchanged } = await api("/api/bank/import", { method: "POST", body: file });
        say(`Imported ${added} new or changed rows; ${unchanged} unchanged.`);
        await refresh();
    });
    const reversalDates = new Map(); // advance id -> its reversal date input, kept across reloads once typed in
    function advanceRow(a, typed) {
        const date = Object.assign(document.createElement("input"), { type: "date", value: a.date, min: a.date });
        date.setAttribute("aria-label", `Reversal date for the advance to ${a.vendor}`);
        reversalDates.set(a.id, { input: date, initial: a.date });
        if (typed !== undefined)
            date.value = typed;
        const undo = el("button", "Reverse");
        undo.type = "button";
        undo.onclick = guard(async () => {
            if (!confirm(`Reverse the advance of ${a.currency} ${a.amount} to ${a.vendor} (${a.description}), dated ${date.value}?`))
                return;
            await postJson(`/api/advances/${a.id}/reverse`, { date: date.value });
            say("Advance reversed.");
            await refresh();
        });
        const cell = document.createElement("td");
        // An applied advance is held by its invoices: name each one and go straight to where it is undone.
        if (a.applications.length)
            cell.append(el("small", "Applied. Reverse it on the invoice first:"), ...a.applications.map((p) => {
                const d = state.docs.find((x) => x.id === p.invoice);
                const link = el("a", `${a.currency} ${grouped(p.amount)} on ${d?.review ? `${d.review.vendor} ${d.review.number}` : "its invoice"}`, "zeo-btn pays");
                link.setAttribute("href", `/inbox/${p.invoice}?undo=${p.id}`);
                link.setAttribute("data-link", "");
                return link;
            }));
        else {
            const fold = el("details", "", "undo"), controls = el("div", "", "actions");
            controls.append(date, undo);
            fold.append(el("summary", "Undo"), controls);
            cell.append(fold);
        }
        return row(el("td", a.date, "mono"), supplierCell(a), el("td", `${a.currency} ${grouped(a.amount)}`, "num"), el("td", grouped(a.remaining), "num"), cell);
    }
    function supplierCell(a) {
        const td = el("td", a.vendor);
        td.append(el("small", ` ${a.description}`));
        return td;
    }
    const held = paged($("advances-more"), (count) => {
        const typed = new Map([...reversalDates].filter(([, r]) => r.input.value !== r.initial).map(([id, r]) => [id, r.input.value]));
        reversalDates.clear();
        $("advances").replaceChildren(...state.advances.slice(0, count).map((a) => advanceRow(a, typed.get(a.id))));
    }, 25);
    function advances() {
        held.render(state.advances.length);
        $("advances-empty").hidden = state.advances.length > 0;
    }
    return {
        /** A supplier typed and not yet recorded would be lost with the page. */
        hasDraft: () => advancing.size > 0,
        /** `?row=` names one transaction: draw as far as it, mark it and bring it into view. */
        open(search) {
            if (picker.open)
                picker.close(); // left by Back
            wanted = new URLSearchParams(search).get("row");
            if (wanted && payOnly) {
                payOnly = false;
                choose();
            } // the row asked for may not be one of those
            const tr = draw();
            if (!tr || !wanted)
                return;
            tr.scrollIntoView?.({ block: "center" });
            tr.tabIndex = -1;
            tr.focus?.(); // keyboard use carries on from the row that was asked for
        },
        async load() {
            state.bank = await api("/api/bank");
            indexPays(await api("/api/bank/payable"));
            choose();
            draw();
            $("bank-empty").hidden = state.bank.length > 0;
            state.advances = await api("/api/advances");
            advances();
        },
    };
}
