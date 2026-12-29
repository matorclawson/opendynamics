// Settings → Security (name and passkeys) and Settings → Updates. The server without sign-in has no list, and then there is no card.
import { $, api, el, keepSession, postJson, say } from "../../shell/dom.js";
import { addPasskey, plain, prove } from "../../shell/signin.js";

// What each answer of the check means, in words.
const told = {
  "no-key": () => "No release key is pinned here, so no release can be verified and none was asked for.",
  none: () => "There is no release yet.",
  unverified: (r) => `The latest release, ${r.tag}, cannot be trusted: ${r.reason}.`,
  current: (r) => `Up to date. The latest verified release is ${r.latest.version}, released ${r.latest.released_at.slice(0, 10)}.`,
  newer: (r) => `${r.latest.version} is available, released ${r.latest.released_at.slice(0, 10)}.`,
};

export function createSettings({ state, guard, renamed }) {
  // Not guarded: the check changes nothing and may wait on a slow network, so only its own button waits.
  $("update-check").onclick = async () => {
    if ($("update-check").disabled) return;
    $("update-check").disabled = true;
    $("update-result").textContent = "Checking…";
    try {
      const result = await postJson("/api/updates/check", {});
      $("update-result").textContent = told[result.state](result);
    } catch (e) {
      $("update-result").textContent = e.message;
    } finally {
      $("update-check").disabled = false;
    }
  };
  const passkey = async (work) => { try { await work(); } catch (e) { throw plain(e); } };
  // Each change has a dialog of its own, holding the one thing it changes. What went wrong is said inside it: the
  // page's own message line is behind the dialog.
  const forms = ["passkey-new", "passkey-rename", "username-form"];
  const ask = (id, field, value) => {
    $(id).elements[field].value = value;
    $(`${id}-error`).textContent = "";
    $(`${id}-dialog`).showModal();
  };
  const submits = (id, work) => {
    $(id).onsubmit = guard(async () => {
      $(`${id}-error`).textContent = "";
      try { await work($(id).elements); } catch (e) { $(`${id}-error`).textContent = e.message; }
    });
    $(`${id}-cancel`).onclick = () => $(`${id}-dialog`).close();
  };
  const done = (id, message) => { $(`${id}-dialog`).close(); say(message); };
  addEventListener("popstate", () => { for (const id of forms) $(`${id}-dialog`).close(); });
  let renaming;
  // Only on an installed server, where something waits to run the upgrade.
  async function upgrades() {
    if (!state.installable) return;
    $("update-server").hidden = false;
    $("update-hint").textContent = "Checking asks GitHub for the latest release. Installing stops OpenDynamics, keeps a backup of the books, and puts the old version back if the new one does not answer.";
    let history;
    try { history = await api("/api/updates/history"); } catch (e) {
      $("update-history").replaceChildren(el("li", `The history could not be loaded: ${e.message}`));
      return;
    }
    $("update-install").disabled = history.waiting || history.running;
    $("update-asked").textContent = history.running ? "An upgrade is running. If this stays for many minutes, a run was cut off: see the server."
      : history.waiting ? "An upgrade has been asked for and has not started." : "";
    const line = ({ at, event, from, to, why }) => el("li", `${at.slice(0, 16).replace("T", " ")} UTC · ${[from, to].filter(Boolean).join(" → ")} · ${event}${why ? `: ${why}` : ""}`);
    $("update-history").replaceChildren(...(history.runs.length ? history.runs.map(line) : [el("li", "No upgrade has run yet.")]));
  }
  $("update-refresh").onclick = guard(upgrades);
  $("update-install").onclick = guard(async () => {
    if (!confirm("Install the newest verified release? OpenDynamics stops while it upgrades, and you sign in again.")) return;
    await passkey(async () => postJson("/api/updates/install", await prove()));
    say("Asked. If there is a newer release OpenDynamics restarts; open this page again in a minute to see what happened.");
    await upgrades();
  });
  async function open() {
    let list;
    try { list = await api("/api/auth/passkeys"); } catch (e) {
      if (e.status === 404) return; // this server has no sign-in
      // Nothing stale stays up: say what failed and offer to ask again.
      $("security").hidden = false;
      $("passkeys").replaceChildren();
      $("passkey-note").textContent = `The passkeys could not be loaded: ${e.message}`;
      $("passkey-add").hidden = true;
      // The name does not depend on the list, and can still be changed.
      $("username-value").textContent = $("who-name").textContent;
      $("passkey-retry").hidden = false;
      return;
    }
    $("security").hidden = false;
    $("passkey-retry").hidden = true;
    $("passkey-add").hidden = false;
    $("passkey-note").textContent = list.length === 1 ? "The only passkey cannot be removed. Add another first, then remove this one." : "";
    $("username-value").textContent = $("who-name").textContent;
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
      const rename = el("button", "Rename");
      rename.type = "button";
      rename.onclick = () => { renaming = id; ask("passkey-rename", "name", name); };
      const li = document.createElement("li");
      li.append(el("span", `${name}${current ? " (used for this sign-in)" : ""} · added ${added.slice(0, 10)}`), rename, remove);
      return li;
    }));
  }
  $("username-edit").onclick = () => ask("username-form", "username", $("who-name").textContent);
  submits("username-form", async (fields) => {
    const username = fields.username.value.trim();
    await passkey(async () => postJson("/api/auth/username", { username, ...await prove() }));
    renamed(username);
    $("username-value").textContent = username;
    done("username-form", "Username changed.");
  });
  submits("passkey-rename", async (fields) => {
    const name = fields.name.value;
    await passkey(async () => postJson("/api/auth/rename", { passkey: renaming, name, ...await prove() }));
    done("passkey-rename", "Passkey renamed.");
    await open();
  });
  $("passkey-retry").onclick = guard(open);
  $("passkey-add").onclick = () => ask("passkey-new", "name", "");
  submits("passkey-new", async (fields) => {
    await passkey(() => addPasskey(fields.name.value));
    done("passkey-new", "Passkey added.");
    await open();
  });
  $("sign-out").onclick = guard(async () => {
    await postJson("/api/auth/sign-out", {});
    keepSession("");
    location.reload();
  });
  return { open, upgrades };
}
