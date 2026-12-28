// The sign-in card. Nothing of the books is asked for until the server says this browser is signed in.
import { $, api, keepSession, postJson, say } from "./dom.js";

const encode = (buffer) => btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const decode = (text) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const answer = ({ rawId, response }) => ({ id: encode(rawId), clientDataJSON: encode(response.clientDataJSON) });

// A new passkey for these books, as the server's options ask for it.
async function create(o) {
  const made = await navigator.credentials.create({ publicKey: {
    challenge: decode(o.challenge),
    rp: { id: o.rpId, name: "OpenDynamics" },
    user: { id: decode(o.userId), name: "owner", displayName: "Owner" },
    pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
    excludeCredentials: (o.credentials ?? []).map((id) => ({ type: "public-key", id: decode(id) })),
    authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
    attestation: "none",
  } });
  return { ...answer(made), authenticatorData: encode(made.response.getAuthenticatorData()), publicKey: encode(made.response.getPublicKey()) };
}

// A signature by an enrolled passkey, made now.
export async function prove() {
  const o = await postJson("/api/auth/sign-in-options", {});
  const got = await navigator.credentials.get({ publicKey: {
    challenge: decode(o.challenge),
    rpId: o.rpId,
    allowCredentials: o.credentials.map((id) => ({ type: "public-key", id: decode(id) })),
    userVerification: "required",
  } });
  return { ...answer(got), authenticatorData: encode(got.response.authenticatorData), signature: encode(got.response.signature) };
}

const enroll = async (code, name) => keepSession((await postJson("/api/auth/enroll", { ...await create(await postJson("/api/auth/enroll-options", { code })), code, name })).token);
const use = async () => keepSession((await postJson("/api/auth/sign-in", await prove())).token);
export const addPasskey = async (name) => postJson("/api/auth/add", { ...await create(await postJson("/api/auth/add-options", await prove())), name });

// What to type on the machine: a source checkout on this computer, or a server as deploy/README.md installs it.
export const resetCommand = (hostname, challenge) => (hostname === "localhost"
  ? { where: "in the OpenDynamics folder on this computer", command: `npm start -- auth reset ${challenge}` }
  : { where: "on the server (these are the paths of the documented install)", command: `sudo -u opendynamics env OPENDYNAMICS_DATA=/var/lib/ac.zeo/ac.zeo.opendynamics /usr/bin/node /opt/ac.zeo/apps/ac.zeo.opendynamics/current/apps/api/src/main.ts auth reset ${challenge}` });

// Back in with no passkey: a challenge shown here, a token from the machine, then a new passkey.
function reset(guard) {
  let request;
  $("reset").hidden = false;
  $("reset-start").onclick = guard(async () => {
    request = await postJson("/api/auth/recover-start", {});
    $("reset-minutes").textContent = String(request.minutes);
    const { where, command } = resetCommand(location.hostname, request.challenge);
    $("reset-where").textContent = where;
    $("reset-command").textContent = command;
    $("reset-start").hidden = true;
    $("reset-form").hidden = false;
  });
  $("reset-form").onsubmit = guard(async () => {
    const { token, name } = $("reset-form").elements;
    const proof = { secret: request.secret, token: token.value.trim() };
    try {
      const made = await create(await postJson("/api/auth/recover-options", proof));
      keepSession((await postJson("/api/auth/recover", { ...made, ...proof, name: name.value })).token);
    } catch (e) { throw plain(e); }
    location.replace("/activity");
  });
}

// The browser's own words for a cancelled or timed-out prompt are a paragraph of specification.
export const plain = (e) => (e.name === "NotAllowedError" ? new Error("The passkey prompt was closed. Try again.") : e);

// Resolves once this browser is signed in.
export async function signIn(guard) {
  let state;
  try { state = await api("/api/auth"); } catch { return; } // the load that follows reports an unreachable server
  if (location.pathname === "/login/reset") {
    if (state.signedIn) return void location.replace("/settings/security");
    $("file").disabled = true;
    $("search").disabled = true;
    reset(guard);
    return new Promise(() => {}); // nothing of the books loads until a new page does
  }
  if (state.signedIn) return;
  const first = !state.enrolled;
  $("signin-title").textContent = first ? "Create your passkey" : "Sign in";
  $("signin-hint").textContent = first
    ? "Enter the setup code shown in the terminal that started OpenDynamics, then create a passkey."
    : "Your books are protected by a passkey.";
  $("signin-code").hidden = $("signin-name").hidden = !first;
  $("signin-lost").hidden = first;
  $("signin-go").textContent = first ? "Create passkey" : "Use passkey";
  $("file").disabled = true;
  $("search").disabled = true;
  $("signin").hidden = false;
  await new Promise((done) => {
    $("signin-form").onsubmit = guard(async () => {
      try { await (first ? enroll($("signin-form").elements.code.value.trim(), $("signin-form").elements.name.value) : use()); } catch (e) { throw plain(e); }
      say("");
      $("signin").hidden = true;
      $("search").disabled = false;
      done();
    });
  });
}
