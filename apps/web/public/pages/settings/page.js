// The passkey card under Settings. The server without sign-in has no list, and then there is no card.
import { $, api, el, keepSession, postJson, say } from "../../shell/dom.js";
import { addPasskey, plain, prove } from "../../shell/signin.js";

export function createSettings({ guard }) {
  const passkey = async (work) => { try { await work(); } catch (e) { throw plain(e); } };
  async function open() {
    let list;
    try { list = await api("/api/auth/passkeys"); } catch (e) {
      if (e.status === 404) return; // this server has no sign-in
      // Nothing stale stays up: say what failed and offer to ask again.
      $("security").hidden = false;
      $("passkeys").replaceChildren();
      $("passkey-note").textContent = `The passkeys could not be loaded: ${e.message}`;
      $("passkey-new").hidden = true;
      $("passkey-retry").hidden = false;
      return;
    }
    $("security").hidden = false;
    $("passkey-retry").hidden = true;
    $("passkey-new").hidden = false;
    $("passkey-note").textContent = list.length === 1 ? "The only passkey cannot be removed. Add another first, then remove this one." : "";
    $("passkeys").replaceChildren(...list.map(({ id, name, added, current }) => {
      const remove = el("button", "Remove");
      remove.type = "button";
      remove.disabled = list.length === 1;
      remove.onclick = guard(async () => {
        if (!confirm(`Remove “${name}”? It will no longer sign you in.${current ? " You will be signed out." : ""}`)) return;
        await passkey(async () => postJson("/api/auth/remove", { remove: id, ...await prove() }));
        say("Passkey removed.");
        // Removing the one this session was opened with signs out; the next request shows the sign-in card.
        await open();
      });
      const li = document.createElement("li");
      li.append(el("span", `${name}${current ? " (used for this sign-in)" : ""} · added ${added.slice(0, 10)}`), remove);
      return li;
    }));
  }
  $("passkey-retry").onclick = guard(open);
  $("passkey-new").onsubmit = guard(async () => {
    const field = $("passkey-new").elements.name;
    await passkey(() => addPasskey(field.value));
    field.value = "";
    say("Passkey added.");
    await open();
  });
  $("sign-out").onclick = guard(async () => {
    await postJson("/api/auth/sign-out", {});
    keepSession("");
    location.reload();
  });
  return { open };
}
