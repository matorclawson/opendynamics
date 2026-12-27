// The passkey card under Settings. The server without sign-in has no list, and then there is no card.
import { $, api, el, keepSession, postJson, say } from "../../shell/dom.js";
import { addPasskey, plain, prove } from "../../shell/signin.js";

export function createSettings({ guard }) {
  const passkey = async (work) => { try { await work(); } catch (e) { throw plain(e); } };
  async function open() {
    let list;
    try { list = await api("/api/auth/passkeys"); } catch { return; }
    $("security").hidden = false;
    $("passkeys").replaceChildren(...list.map(({ id, added }) => {
      const remove = el("button", "Remove");
      remove.type = "button";
      remove.disabled = list.length === 1;
      remove.onclick = guard(async () => {
        if (!confirm("Remove this passkey? It will no longer sign you in.")) return;
        await passkey(async () => postJson("/api/auth/remove", { remove: id, ...await prove() }));
        say("Passkey removed.");
        // Removing the one this session was opened with signs out; the next request shows the sign-in card.
        await open();
      });
      const li = document.createElement("li");
      li.append(el("span", `Added ${added.slice(0, 10)} · …${id.slice(-6)}`, "mono"), remove);
      return li;
    }));
  }
  $("passkey-add").onclick = guard(async () => {
    await passkey(addPasskey);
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
