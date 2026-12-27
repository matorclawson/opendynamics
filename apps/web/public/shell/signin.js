// The sign-in card. Nothing of the books is asked for until the server says this browser is signed in.
import { $, api, postJson, say } from "./dom.js";

const encode = (buffer) => btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const decode = (text) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const answer = ({ rawId, response }) => ({ id: encode(rawId), clientDataJSON: encode(response.clientDataJSON) });

async function enroll(code) {
  const o = await postJson("/api/auth/enroll-options", { code });
  const made = await navigator.credentials.create({ publicKey: {
    challenge: decode(o.challenge),
    rp: { id: o.rpId, name: "OpenDynamics" },
    user: { id: decode(o.userId), name: "owner", displayName: "Owner" },
    pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
    authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
    attestation: "none",
  } });
  await postJson("/api/auth/enroll", {
    ...answer(made), code,
    authenticatorData: encode(made.response.getAuthenticatorData()),
    publicKey: encode(made.response.getPublicKey()),
  });
}

async function use() {
  const o = await postJson("/api/auth/sign-in-options", {});
  const got = await navigator.credentials.get({ publicKey: {
    challenge: decode(o.challenge),
    rpId: o.rpId,
    allowCredentials: o.credentials.map((id) => ({ type: "public-key", id: decode(id) })),
    userVerification: "required",
  } });
  await postJson("/api/auth/sign-in", { ...answer(got), authenticatorData: encode(got.response.authenticatorData), signature: encode(got.response.signature) });
}

// Resolves once this browser is signed in.
export async function signIn(guard) {
  let state;
  try { state = await api("/api/auth"); } catch { return; } // the load that follows reports an unreachable server
  if (state.signedIn) return;
  const first = !state.enrolled;
  $("signin-title").textContent = first ? "Create your passkey" : "Sign in";
  $("signin-hint").textContent = first
    ? "Enter the setup code shown in the terminal that started OpenDynamics, then create a passkey."
    : "Your books are protected by a passkey.";
  $("signin-code").hidden = !first;
  $("signin-go").textContent = first ? "Create passkey" : "Use passkey";
  $("file").disabled = true;
  $("search").disabled = true;
  $("signin").hidden = false;
  await new Promise((done) => {
    $("signin-form").onsubmit = guard(async () => {
      try { await (first ? enroll($("signin-form").elements.code.value.trim()) : use()); } catch (e) {
        // The browser's own words for a cancelled or timed-out prompt are a paragraph of specification.
        throw e.name === "NotAllowedError" ? new Error("The passkey prompt was closed. Try again.") : e;
      }
      say("");
      $("signin").hidden = true;
      $("search").disabled = false;
      done();
    });
  });
}
