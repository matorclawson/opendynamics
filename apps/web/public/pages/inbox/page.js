// Inbox and one document: original, review, posting, payment and the journal legs behind it.
import { $, api, distinct, el, paged, postJson, row, say } from "../../shell/dom.js";
import { search } from "../../shell/search.js";
// Amounts arrive as decimal strings with two places; compare and subtract them as whole cents.
const cents = (s) => BigInt(s.replace(".", ""));
const money = (c) => `${c / 100n}.${String(c % 100n).padStart(2, "0")}`;
// Unreviewed documents have no vendor yet, so arrival time, type and a piece of the ID tell them apart.
export function label(d) {
    if (d.creditNote)
        return `Credit note ${d.creditNote.number} · ${d.creditNote.currency} ${d.creditNote.amount}`;
    if (d.review)
        return `${d.review.vendor} ${d.review.number} · ${d.review.currency} ${d.review.amount}`;
    const at = new Date(d.receivedAt).toLocaleString("sv").slice(0, 16);
    return `${d.mediaType === "application/pdf" ? "PDF" : "Image"} received ${at} · ${d.id.slice(0, 6)}`;
}
export function createInbox({ state, guard, refresh }) {
    // Larger than the frame, scrolled in place, so small print can be read beside the fields it goes into.
    let zoomed = false;
    $("zoom").onclick = () => {
        zoomed = !zoomed;
        $("zoom").setAttribute("aria-pressed", String(zoomed));
        $("preview").className = zoomed ? "zoomed" : "";
    };
    const form = $("form"), credit = $("credit-form");
    // The draft is whatever differs from what was last filled in from the books or saved.
    let filter = "todo", categoryTyped = false, currencyTyped = false, listScroll = 0;
    let selected = null, filledFor = null, shownOriginal = null, baseline = "", dateBaseline = "";
    const current = () => state.docs.find((d) => d.id === selected);
    const values = () => JSON.stringify([...form.elements].filter((f) => f.name).map((f) => f.value));
    const formEdited = () => values() !== baseline;
    const creditEdited = () => ["invoice", "number", "date", "amount"].some((n) => credit.elements[n].value !== "");
    const hasDraft = () => filledFor !== null && filledFor === selected && (formEdited() || creditEdited() || applyEdited() || undoEdited() || $("reversal-date").value !== dateBaseline || creditDateEdited());
    const creditDateEdited = () => Boolean(current()?.creditNote) && $("credit-reversal-date").value !== current()?.creditNote?.date;
    // Advances paid to this supplier: what is applied here, and what could still be.
    let applyFields = null; // the apply controls on screen, and what was suggested in them
    const undoDates = new Map(); // application id -> its reversal date input and the date it started with
    const undoFolds = new Map(); // application id -> its fold and button, so a link can lead straight there
    const applyEdited = () => applyFields !== null && (applyFields.typed.amount || applyFields.typed.date);
    const undoEdited = () => [...undoDates.values()].some((u) => u.input.value !== u.initial);
    const field = (text, node) => { const l = el("label", text); l.append(node); return l; };
    const dateInput = (value, min) => Object.assign(document.createElement("input"), { type: "date", value, min });
    // Rebuilt on every reload so it never shows stale books; what was typed or chosen is carried over.
    function advancePanel(d, keep) {
        const box = $("advance-panel"), typed = { dates: new Map() };
        if (keep) {
            for (const [id, u] of undoDates)
                if (u.input.value !== u.initial)
                    typed.dates.set(id, u.input.value);
            if (applyFields) {
                typed.advance = applyFields.select.value;
                for (const n of ["amount", "date"])
                    if (applyFields.typed[n])
                        typed[n] = applyFields[n].value;
            }
        }
        applyFields = null;
        undoDates.clear();
        undoFolds.clear();
        box.replaceChildren();
        if (!d.review || !["posted", "paid", "settled"].includes(d.status))
            return;
        const names = distinct(state.advances, (a) => `paid ${a.date} · ${a.description}`, (a) => a.bankId);
        const named = new Map(state.advances.map((a, i) => [a.id, names[i]]));
        for (const a of state.advances)
            for (const p of a.applications.filter((x) => x.invoice === d.id)) {
                const date = dateInput(p.date, p.date), undo = el("button", "Reverse application");
                date.setAttribute("aria-label", "Reversal date for the applied advance");
                undoDates.set(p.id, { input: date, initial: p.date });
                if (typed.dates.has(p.id))
                    date.value = typed.dates.get(p.id);
                undo.type = "button";
                undo.onclick = guard(async () => {
                    if (!confirm(`Take ${a.currency} ${p.amount} of the advance (${named.get(a.id)}) off this invoice, dated ${date.value}?`))
                        return;
                    await postJson(`/api/advance-applications/${p.id}/reverse`, { date: date.value });
                    say("Application reversed.");
                    await refresh();
                });
                const line = el("details", "", "undo"), controls = el("div", "", "actions");
                controls.append(date, undo);
                line.append(el("summary", "Undo"), controls);
                undoFolds.set(p.id, { line, undo });
                box.append(el("p", `${a.currency} ${p.amount} of the advance paid ${a.date} applied on ${p.date}. Bank row: ${a.description.replace(/\.$/, "")}.`, "hint"), line);
            }
        if (d.status !== "posted")
            return;
        const owed = cents(d.review.amount) - cents(d.credited ?? "0.00") - cents(d.applied ?? "0.00");
        const usable = state.advances.filter((a) => a.currency === d.review.currency && a.vendor === d.supplierKey && cents(a.remaining) > 0n);
        if (!usable.length || owed <= 0n)
            return;
        const select = document.createElement("select");
        const options = usable.map((a) => new Option(`${a.remaining} left · ${named.get(a.id)}`, a.id));
        select.append(...options);
        const amount = document.createElement("input"), date = dateInput("", "");
        // Typed is remembered from the keystroke: a typed value can equal one advance's suggestion and not the next.
        const controls = { select, amount, date, suggested: { amount: "", date: "" }, typed: { amount: false, date: false } };
        // The switch says what it will do; the suggestion is usually right, so changing it is folded away.
        const apply = el("button", "", "primary");
        const when = el("p", "", "hint");
        const naming = () => {
            const a = usable.find((x) => x.id === select.value) ?? usable[0];
            apply.textContent = `Apply ${d.review.currency} ${amount.value} advance`;
            // What there is to apply, and where it came from, without opening anything.
            when.textContent = `Dated ${date.value}. ${a.currency} ${a.remaining} left of the advance paid ${a.date}: ${a.description.replace(/\.$/, "")}.`;
        };
        for (const n of ["amount", "date"])
            controls[n].oninput = () => { say(""); controls.typed[n] = controls[n].value !== controls.suggested[n]; naming(); };
        // Another advance brings new suggestions, but never over something typed.
        const fill = () => {
            const a = usable.find((x) => x.id === select.value) ?? usable[0];
            const left = cents(a.remaining);
            const next = { amount: money(left < owed ? left : owed), date: a.date > d.review.date ? a.date : d.review.date };
            for (const n of ["amount", "date"])
                if (!controls.typed[n])
                    controls[n].value = next[n];
            controls.suggested = next;
            naming();
        };
        select.value = usable.some((a) => a.id === typed.advance) ? typed.advance : usable[0].id;
        select.onchange = () => { say(""); fill(); };
        fill();
        for (const n of ["amount", "date"])
            if (typed[n] !== undefined) {
                controls[n].value = typed[n];
                controls.typed[n] = true;
            }
        naming();
        applyFields = controls;
        apply.type = "button";
        apply.onclick = guard(async () => {
            if (!confirm(`Apply ${d.review.currency} ${amount.value} of the advance (${named.get(select.value)}) to this invoice, dated ${date.value}?`))
                return;
            await postJson(`/api/advances/${select.value}/apply`, { invoice: d.id, amount: amount.value, date: date.value });
            applyFields = null;
            say("Advance applied.");
            await refresh();
        });
        const change = el("details", "", "undo"), inputs = el("div", "", "actions"), actions = el("div", "", "actions");
        inputs.append(field("Amount", amount), field("Date", date));
        change.append(el("summary", "Change amount or date"), inputs);
        change.open = controls.typed.amount || controls.typed.date; // what was typed stays in sight
        const which = field("Advance", select);
        which.hidden = usable.length < 2;
        actions.append(apply);
        box.append(el("h3", "Advance paid to this supplier"), which, actions, when, change);
    }
    // Which invoice a credit note is for: type to narrow, press one. There can be hundreds.
    let targets = []; // { id, text } for every invoice that can still be credited
    function drawTargets() {
        const chosen = credit.elements.invoice.value;
        const found = search($("credit-find").value, targets, targets.length);
        const shown = found.slice(0, 6);
        const picked = targets.find((t) => t.id === chosen);
        if (picked && !shown.includes(picked))
            shown.unshift(picked); // the choice never drops out of sight
        $("credit-targets").replaceChildren(...shown.map((t) => {
            const b = el("button", t.text);
            b.type = "button";
            b.setAttribute("aria-pressed", String(t.id === chosen));
            b.onclick = () => { say(""); credit.elements.invoice.value = t.id; drawTargets(); };
            return b;
        }));
        const more = found.filter((t) => !shown.includes(t)).length;
        $("credit-more").hidden = found.length > 0 && !more;
        $("credit-more").textContent = found.length ? `${more} more. Type to narrow.` : "No invoice matches.";
    }
    const clearCredit = () => { credit.reset(); credit.elements.invoice.value = ""; }; // reset() leaves hidden inputs alone
    $("credit-find").oninput = drawTargets;
    $("credit-find").onkeydown = (e) => {
        if (e.key !== "Enter")
            return;
        e.preventDefault(); // choose, don't record
        const first = search($("credit-find").value, targets, 1)[0];
        if (first && $("credit-find").value.trim()) {
            credit.elements.invoice.value = first.id;
            drawTargets();
        }
    };
    // A document that is not posted can be the supplier's credit note for one that is.
    function creditPanel(d, fresh) {
        const open = d.status === "received" || d.status === "reviewed";
        const left = (x) => cents(x.review.amount) - cents(x.credited ?? "0.00");
        targets = state.docs.filter((x) => (x.status === "posted" || x.status === "paid") && x.review && !x.applied && left(x) > 0n)
            .map((x) => ({ id: x.id, text: `${x.review.currency} ${money(left(x))} left · ${x.review.vendor} ${x.review.number}` }));
        $("as-credit").hidden = !open || targets.length === 0;
        if (fresh) {
            clearCredit();
            $("as-credit").open = false;
        }
        if (!targets.some((t) => t.id === credit.elements.invoice.value))
            credit.elements.invoice.value = "";
        drawTargets();
        const note = d.creditNote;
        form.hidden = Boolean(note);
        $("credit-view").hidden = !note;
        if (note) {
            const invoice = state.docs.find((x) => x.id === note.invoice);
            $("credit-text").textContent = `Credits ${invoice ? label(invoice) : "an invoice"}, dated ${note.date}.`;
            $("credit-reversal-date").min = note.date;
            if (fresh || !$("credit-reversal-date").value)
                $("credit-reversal-date").value = note.date;
        }
        $("credited").hidden = !d.credited;
        if (d.credited)
            $("credited").textContent = [`Credited ${d.review.currency} ${d.credited}.`,
                d.supplierHolds && `${d.review.currency} ${d.supplierHolds} came after payment, so the supplier holds it for you.`,
                d.status !== "paid" && "Reverse the credit note before reversing this invoice."].filter(Boolean).join(" ");
    }
    function buttons() {
        const d = current();
        if (!d)
            return;
        const open = d.status === "received" || d.status === "reviewed";
        for (const f of form.elements)
            f.disabled = !open;
        $("post").disabled = !open;
        $("reverse").disabled = d.status !== "posted";
        $("reverse").hidden = d.status === "paid";
        $("unmatch").hidden = d.status !== "paid";
        $("reversal-date").disabled = d.status !== "posted" && d.status !== "paid";
        // A credited invoice cannot be reversed until its credit notes are.
        $("reversal").hidden = d.status !== "paid" && (d.status !== "posted" || Boolean(d.credited || d.applied));
        $("unsaved").hidden = !formEdited();
    }
    // What still wants something done: not yet posted, or posted and unpaid. The open one is always listed.
    const listed = () => (filter === "all" ? state.docs : state.docs.filter((d) => ["received", "reviewed", "posted"].includes(d.status) || d.id === selected));
    const STAMP = { posted: "ok", paid: "ok", credited: "ok", settled: "ok", reviewed: "warn", reversed: "err" };
    const stamp = (status) => `zeo-stamp ${STAMP[status] ?? ""}`.trim();
    const rows = paged($("inbox-more"), (count) => {
        $("inbox").replaceChildren(...listed().slice(0, count).map((d) => {
            const a = el("a", "", "item zeo-row");
            a.href = `/inbox/${d.id}`;
            a.setAttribute("data-link", "");
            a.setAttribute("aria-current", d.id === selected ? "page" : "false");
            a.append(el("span", label(d), "item-name"), el("span", d.status.replace("-", " "), stamp(d.status)));
            const li = document.createElement("li");
            li.append(a);
            return li;
        }));
    });
    let revealed = null;
    function list() {
        const shown = listed(), at = shown.findIndex((d) => d.id === selected);
        rows.render(shown.length, at + 1);
        $("inbox-empty").hidden = shown.length > 0;
        $("inbox-empty").textContent = state.docs.length ? "Nothing left to do. “All” shows finished documents." : "No documents yet. Add a PDF or an image of an invoice to start.";
        // Only on arriving at a document: a reload must not move the list under the reader.
        if (selected !== revealed)
            $("inbox").children[at]?.scrollIntoView?.({ block: "nearest" });
        revealed = selected;
    }
    function render() {
        list();
        const d = current();
        $("page-inbox").setAttribute("data-open", String(Boolean(selected)));
        $("detail").hidden = !d;
        $("missing").hidden = !selected || Boolean(d);
        $("pick").hidden = Boolean(selected);
        if (!d)
            return;
        // Originals come from a separate origin so their content cannot reach the API.
        const src = `${state.previewOrigin ?? `${location.protocol}//${location.hostname}:${state.previewPort}`}/documents/${d.id}${d.view ? `?view=${d.view}` : ""}`;
        if (shownOriginal !== d.id) {
            const view = document.createElement(d.mediaType === "application/pdf" ? "iframe" : "img");
            // Fit the page to the frame and keep the thumbnail rail shut, so the invoice is what fills the view.
            view.src = view.tagName === "IFRAME" ? `${src}#navpanes=0&view=FitH` : src;
            if ("alt" in view)
                view.alt = "Original document";
            else
                view.title = "Original document";
            $("preview").replaceChildren(view);
            shownOriginal = d.id;
        }
        $("original").href = src;
        $("doc-title").textContent = label(d);
        $("doc-status").textContent = d.status.replace("-", " ");
        $("doc-status").className = stamp(d.status);
        const fresh = filledFor !== d.id;
        if (fresh)
            categoryTyped = currencyTyped = false;
        $("suppliers").replaceChildren(...[...new Set(state.docs.flatMap((x) => (x.review ? [x.review.vendor] : [])))].map((v) => new Option(v, v)));
        // A reload must never overwrite what the operator typed.
        if (fresh || !formEdited()) {
            form.reset();
            if (d.review)
                for (const [k, v] of Object.entries(d.review))
                    if (form.elements[k])
                        form.elements[k].value = String(v);
            baseline = values();
        }
        // A reversal may not predate the original; default to today or the invoice date, whichever is later.
        const original = d.review?.date ?? "";
        const today = new Date().toLocaleDateString("sv");
        // Undoing a payment defaults to the payment date (a correction), which leaves the row free to match again.
        $("reversal-date").min = d.status === "paid" ? d.paidOn ?? original : original;
        if (fresh || $("reversal-date").value === dateBaseline)
            $("reversal-date").value = dateBaseline = d.status === "paid" ? d.paidOn ?? original : today > original ? today : original;
        creditPanel(d, fresh);
        advancePanel(d, !fresh);
        filledFor = d.id;
        buttons();
        payment().catch((e) => say((e instanceof Error ? e.message : String(e))));
        journal().catch((e) => say((e instanceof Error ? e.message : String(e))));
    }
    // Undoing sits with its date, inside the one fold.
    $("unmatch").onclick = guard(async () => {
        const d = current(), date = $("reversal-date").value;
        if (!d?.paidOn || !date || date < d.paidOn)
            throw new Error("Set the reversal date to the payment date or later.");
        if (!confirm(`Undo the payment of ${d.paidOn}, reversal dated ${date}?`))
            return;
        await postJson(`/api/documents/${d.id}/unmatch`, { date });
        dateBaseline = date;
        say("Payment undone.");
        await refresh();
    });
    // Payment panel for the selected invoice: confirm one possible bank row, or undo the payment.
    async function payment() {
        const d = current(), box = $("payment");
        box.replaceChildren();
        if (d?.status === "paid") {
            box.append(el("p", `Paid on ${d.paidOn}.`));
        }
        else if (d?.status === "posted") {
            const candidates = await api(`/api/documents/${d.id}/payment-candidates`);
            if (selected !== d.id)
                return;
            box.replaceChildren(el("h3", "Payment"), ...(candidates.length ? [] : [el("p", "No bank row for exactly what is still owed, in this currency, dated from the invoice date and any credit note (rows before an earlier undo are excluded).", "hint")]));
            for (const c of candidates) {
                const b = el("button", `Match ${c.date} · ${c.currency} ${c.amount} · ${c.description}${c.namesVendor ? " (names vendor)" : ""}`, "wide");
                b.type = "button";
                b.onclick = guard(async () => {
                    if (!confirm(`Record this bank row as the payment?\n${c.date} ${c.currency} ${c.amount} ${c.description}`))
                        return;
                    await postJson(`/api/documents/${d.id}/match`, { bankId: c.id, revision: c.revision });
                    say("Payment recorded.");
                    await refresh();
                }, { reloadOnError: true });
                box.append(b);
            }
        }
    }
    // The double-entry legs behind this document, so a status is never the only evidence.
    async function journal() {
        const d = current();
        $("legs-box").hidden = true;
        $("legs").replaceChildren();
        if (!d || d.status === "received" || d.status === "reviewed")
            return;
        const legs = await api(`/api/documents/${d.id}/journal`);
        if (selected !== d.id)
            return;
        $("legs").replaceChildren(...legs.map((l) => row(el("td", l.date, "mono"), el("td", `${l.code} ${l.name}`), el("td", l.memo), el("td", l.debit, "num"), el("td", l.credit, "num"))));
        $("legs-box").hidden = legs.length === 0;
    }
    form.oninput = () => { say(""); buttons(); };
    form.elements.expenseAccount.onchange = () => { categoryTyped = true; };
    form.elements.currency.onchange = () => { currencyTyped = true; };
    // A known supplier brings the currency and category of their last invoice, so neither is typed twice.
    form.elements.vendor.onchange = () => {
        if (current()?.status !== "received")
            return;
        const same = (v) => v.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
        const last = state.docs.filter((x) => x.review && x.id !== selected && same(x.review.vendor) === same(form.elements.vendor.value))
            .sort((a, b) => b.review.date.localeCompare(a.review.date))[0];
        if (!last)
            return;
        if (!currencyTyped)
            form.elements.currency.value = last.review.currency;
        if (!categoryTyped)
            form.elements.expenseAccount.value = last.review.expenseAccount;
    };
    for (const [name, value] of [["show-todo", "todo"], ["show-all", "all"]])
        $(name).onclick = () => {
            filter = value;
            $("show-todo").setAttribute("aria-pressed", String(filter === "todo"));
            $("show-all").setAttribute("aria-pressed", String(filter === "all"));
            revealed = null;
            list();
        };
    credit.oninput = () => say("");
    credit.onsubmit = guard(async () => {
        const id = selected, body = Object.fromEntries([...credit.elements].filter((f) => f.name).map((f) => [f.name, f.value]));
        const invoice = state.docs.find((x) => x.id === body.invoice);
        if (!invoice)
            throw new Error("Choose the invoice this credit note is for.");
        if (!confirm(`Record credit note ${body.number} for ${invoice.review.currency} ${body.amount} against ${label(invoice)}?`))
            return;
        await postJson(`/api/documents/${id}/credit-note`, body);
        if (selected === id)
            clearCredit();
        say("Credit note recorded.");
        await refresh();
    }, { reloadOnError: false });
    $("credit-reverse").onclick = guard(async () => {
        const date = $("credit-reversal-date").value;
        if (!confirm(`Reverse this credit note, dated ${date}?`))
            return;
        await postJson(`/api/documents/${selected}/credit-note/reverse`, { date });
        say("Credit note reversed.");
        await refresh();
    });
    form.onsubmit = guard(async () => {
        const id = selected, sent = values();
        await postJson(`/api/documents/${id}/review`, Object.fromEntries(new FormData(form)));
        if (selected === id)
            baseline = sent;
        say("Review saved. Check it against the original, then post.");
        await refresh();
    });
    $("post").onclick = guard(async () => {
        if (form.reportValidity && !form.reportValidity())
            return;
        let savedAs = null; // the version this press saved, if it saved one
        if (formEdited() || current().status === "received") {
            const id = selected, sent = values();
            savedAs = (await postJson(`/api/documents/${id}/review`, Object.fromEntries(new FormData(form)))).version;
            baseline = sent;
            await refresh();
        }
        const r = current().review;
        if (savedAs !== null && r.version !== savedAs)
            throw new Error("This review was changed elsewhere while saving. Check what is shown, then post again.");
        if (!confirm(`Post ${r.currency} ${r.amount} from ${r.vendor}, invoice ${r.number}? This cannot be edited afterwards.`))
            return;
        await postJson(`/api/documents/${selected}/post`, { reviewVersion: r.version });
        say("Posted.");
        await refresh();
    }, { reloadOnError: true });
    const reverse = guard(async () => {
        const date = $("reversal-date").value;
        if (!confirm(`Reverse this posting dated ${date}? The invoice number stays used; a correction needs a new number.`))
            return;
        await postJson(`/api/documents/${selected}/reverse`, { date });
        dateBaseline = date;
        say("Reversed.");
        await refresh();
    }, { reloadOnError: true });
    $("reverse").onclick = () => {
        const input = $("reversal-date");
        if (!input.value || input.value < input.min)
            return say("Choose a reversal date on or after the invoice date.");
        return reverse();
    };
    return {
        hasDraft,
        /** The document `by` places along the list from the open one, for J and K. */
        neighbour(by) {
            const shown = listed(), at = shown.findIndex((d) => d.id === selected);
            return shown[at < 0 ? 0 : at + by]?.id;
        },
        discard: () => { filledFor = null; applyFields = null; undoDates.clear(); },
        open(id) {
            if (id !== selected)
                filledFor = null;
            // On a narrow screen list and document share the page: start a document at its top, and come back to the same place.
            const moved = id !== selected && typeof matchMedia === "function" && matchMedia("(max-width: 47.99rem)").matches;
            if (moved && !selected)
                listScroll = scrollY;
            selected = id;
            render();
            if (moved)
                scrollTo(0, id ? 0 : listScroll);
        },
        // `?undo=` names one applied advance: unfold its reversal. Called once the page is on screen, or focus would not take.
        reveal(search) {
            const wanted = undoFolds.get(new URLSearchParams(search).get("undo") ?? "");
            if (!wanted)
                return;
            wanted.line.open = true;
            wanted.line.scrollIntoView?.({ block: "center" });
            wanted.undo.focus?.();
        },
        render,
        title: () => (current() ? label(current()) : "Document"),
    };
}
