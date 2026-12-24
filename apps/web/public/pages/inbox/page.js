// Inbox and one document: original, review, posting, payment and the journal legs behind it.
import { $, api, el, postJson, row, say } from "../../shell/dom.js";

// Unreviewed documents have no vendor yet, so arrival time, type and a piece of the ID tell them apart.
export function label(d) {
  if (d.review) return `${d.review.vendor} ${d.review.number} · ${d.review.currency} ${d.review.amount}`;
  const at = new Date(d.receivedAt).toLocaleString("sv").slice(0, 16);
  return `${d.mediaType === "application/pdf" ? "PDF" : "Image"} received ${at} · ${d.id.slice(0, 6)}`;
}

export function createInbox({ state, guard, refresh }) {
  const form = $("form");
  // The draft is whatever differs from what was last filled in from the books or saved.
  let selected = null, filledFor = null, shownOriginal = null, baseline = "", dateBaseline = "";
  const current = () => state.docs.find((d) => d.id === selected);
  const values = () => JSON.stringify([...form.elements].filter((f) => f.name).map((f) => f.value));
  const formEdited = () => values() !== baseline;
  const hasDraft = () => filledFor !== null && filledFor === selected && (formEdited() || $("reversal-date").value !== dateBaseline);

  function buttons() {
    const d = current();
    if (!d) return;
    const open = d.status === "received" || d.status === "reviewed";
    for (const f of form.elements) f.disabled = !open;
    $("post").disabled = d.status !== "reviewed" || formEdited();
    $("reverse").disabled = d.status !== "posted";
    $("reversal-date").disabled = d.status !== "posted" && d.status !== "paid";
    $("reversal").hidden = d.status !== "posted" && d.status !== "paid";
    $("unsaved").hidden = !formEdited();
  }

  function list() {
    $("inbox").replaceChildren(...state.docs.map((d) => {
      const a = el("a", "", "item");
      a.href = `/inbox/${d.id}`;
      a.setAttribute("data-link", "");
      a.setAttribute("aria-current", d.id === selected ? "page" : "false");
      a.append(el("span", label(d), "item-name"), el("span", d.status, `stamp ${d.status}`));
      const li = document.createElement("li");
      li.append(a);
      return li;
    }));
    $("inbox-empty").hidden = state.docs.length > 0;
  }

  function render() {
    list();
    const d = current();
    $("page-inbox").setAttribute("data-open", String(Boolean(selected)));
    $("detail").hidden = !d;
    $("missing").hidden = !selected || Boolean(d);
    $("pick").hidden = Boolean(selected);
    if (!d) return;
    // Originals come from a separate origin so their content cannot reach the API.
    const src = `${location.protocol}//${location.hostname}:${state.previewPort}/documents/${d.id}`;
    if (shownOriginal !== d.id) {
      const view = document.createElement(d.mediaType === "application/pdf" ? "iframe" : "img");
      // Fit the page to the frame and keep the thumbnail rail shut, so the invoice is what fills the view.
      view.src = view.tagName === "IFRAME" ? `${src}#navpanes=0&view=FitH` : src;
      view[view.tagName === "IMG" ? "alt" : "title"] = "Original document";
      $("preview").replaceChildren(view);
      shownOriginal = d.id;
    }
    $("original").href = src;
    $("doc-title").textContent = label(d);
    $("doc-status").textContent = d.status;
    $("doc-status").className = `stamp ${d.status}`;
    const fresh = filledFor !== d.id;
    // A reload must never overwrite what the operator typed.
    if (fresh || !formEdited()) {
      form.reset();
      if (d.review) for (const [k, v] of Object.entries(d.review)) if (form.elements[k]) form.elements[k].value = v;
      baseline = values();
    }
    // A reversal may not predate the original; default to today or the invoice date, whichever is later.
    const original = d.review?.date ?? "";
    const today = new Date().toLocaleDateString("sv");
    // Undoing a payment defaults to the payment date (a correction), which leaves the row free to match again.
    $("reversal-date").min = d.status === "paid" ? d.paidOn : original;
    if (fresh || $("reversal-date").value === dateBaseline)
      $("reversal-date").value = dateBaseline = d.status === "paid" ? d.paidOn : today > original ? today : original;
    filledFor = d.id;
    buttons();
    payment().catch((e) => say(e.message));
    journal().catch((e) => say(e.message));
  }

  // Payment panel for the selected invoice: confirm one possible bank row, or undo the payment.
  async function payment() {
    const d = current(), box = $("payment");
    box.replaceChildren();
    if (d?.status === "paid") {
      const undo = el("button", "Undo payment");
      undo.type = "button";
      undo.onclick = guard(async () => {
        const date = $("reversal-date").value;
        if (!date || date < d.paidOn) throw new Error("Set the reversal date to the payment date or later.");
        if (!confirm(`Undo the payment of ${d.paidOn}, reversal dated ${date}?`)) return;
        await postJson(`/api/documents/${d.id}/unmatch`, { date });
        dateBaseline = date;
        say("Payment undone.");
        await refresh();
      });
      box.append(el("p", `Paid on ${d.paidOn}.`), undo);
    } else if (d?.status === "posted") {
      const candidates = await api(`/api/documents/${d.id}/payment-candidates`);
      if (selected !== d.id) return;
      box.replaceChildren(el("h3", "Payment"), ...(candidates.length ? [] : [el("p", "No bank row with this exact amount and currency, dated from the invoice date (rows before an earlier undo are excluded).", "hint")]));
      for (const c of candidates) {
        const b = el("button", `Match ${c.date} · ${c.currency} ${c.amount} · ${c.description}${c.namesVendor ? " (names vendor)" : ""}`, "wide");
        b.type = "button";
        b.onclick = guard(async () => {
          if (!confirm(`Record this bank row as the payment?\n${c.date} ${c.currency} ${c.amount} ${c.description}`)) return;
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
    if (!d || d.status === "received" || d.status === "reviewed") return;
    const legs = await api(`/api/documents/${d.id}/journal`);
    if (selected !== d.id) return;
    $("legs").replaceChildren(...legs.map((l) =>
      row(el("td", l.date, "mono"), el("td", `${l.code} ${l.name}`), el("td", l.memo), el("td", l.debit, "num"), el("td", l.credit, "num"))));
    $("legs-box").hidden = legs.length === 0;
  }

  form.oninput = () => { say(""); buttons(); };
  form.onsubmit = guard(async () => {
    const id = selected, sent = values();
    await postJson(`/api/documents/${id}/review`, Object.fromEntries(new FormData(form)));
    if (selected === id) baseline = sent;
    say("Review saved. Check it against the original, then post.");
    await refresh();
  });
  $("post").onclick = guard(async () => {
    const r = current().review;
    if (!confirm(`Post ${r.currency} ${r.amount} from ${r.vendor}, invoice ${r.number}? This cannot be edited afterwards.`)) return;
    await postJson(`/api/documents/${selected}/post`, { reviewVersion: r.version });
    say("Posted.");
    await refresh();
  }, { reloadOnError: true });
  const reverse = guard(async () => {
    const date = $("reversal-date").value;
    if (!confirm(`Reverse this posting dated ${date}? The invoice number stays used; a correction needs a new number.`)) return;
    await postJson(`/api/documents/${selected}/reverse`, { date });
    dateBaseline = date;
    say("Reversed.");
    await refresh();
  }, { reloadOnError: true });
  $("reverse").onclick = () => {
    const input = $("reversal-date");
    if (!input.value || input.value < input.min) return say("Choose a reversal date on or after the invoice date.");
    return reverse();
  };

  return {
    hasDraft,
    discard: () => { filledFor = null; },
    open(id) {
      if (id !== selected) filledFor = null;
      selected = id;
      render();
    },
    render,
    title: () => (current() ? label(current()) : "Document"),
  };
}
