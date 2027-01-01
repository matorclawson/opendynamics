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
export async function prove(options) {
    const o = options ?? await postJson("/api/auth/sign-in-options", {});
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
    ? { where: "in the OpenDynamics folder on this computer", command: `npm run opendynamics -- auth reset ${challenge}` }
    : { where: "on the server (these are the paths of the documented install)", command: `sudo -u ac-zeo-opendynamics env OPENDYNAMICS_DATA=/var/lib/ac.zeo/ac.zeo.opendynamics /opt/ac.zeo/bin/opendynamics auth reset ${challenge}` });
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
        const raw = token.value.trim();
        const proof = { secret: request.secret, token: raw.startsWith("od1.") ? (await postJson("/api/auth/offline-redeem", { secret: request.secret, challenge: request.challenge, code: raw })).token : raw };
        try {
            const made = await create(await postJson("/api/auth/recover-options", proof));
            keepSession((await postJson("/api/auth/recover", { ...made, ...proof, name: name.value })).token);
        }
        catch (e) {
            throw plain(e);
        }
        location.replace("/activity");
    });
}
// The browser's own words for a cancelled or timed-out prompt are a paragraph of specification.
export const plain = (e) => (e instanceof Error && e.name === "NotAllowedError" ? new Error("The passkey prompt was closed. Try again.") : e);
// Resolves once this browser is signed in.
export async function signIn(guard) {
    let state;
    try {
        state = await api("/api/auth");
    }
    catch {
        return;
    } // the load that follows reports an unreachable server
    if (state.oidc) {
        if (location.pathname === "/login/callback") {
            const params = new URLSearchParams(location.search), secret = sessionStorage.getItem("od-oidc");
            sessionStorage.removeItem("od-oidc");
            history.replaceState({}, "", "/login/callback");
            try {
                const result = await postJson("/api/oidc/exchange", { secret, state: params.get("state"), code: params.get("code") });
                keepSession(result.token);
                location.replace("/activity");
            }
            catch {
                say("OpenPassword sign-in failed. Start a new sign-in from the home page.");
            }
            return new Promise(() => { });
        }
        if (state.signedIn)
            return;
        $("signin").hidden = false;
        $("signin-title").textContent = "Sign in with OpenPassword";
        $("signin-code").hidden = $("signin-name").hidden = $("signin-lost").hidden = true;
        $("signin-go").textContent = "Continue with OpenPassword";
        $("signin-form").onsubmit = guard(async () => {
            const { secret, url } = await postJson("/api/oidc/start", {});
            sessionStorage.setItem("od-oidc", secret);
            location.assign(url);
        });
        return new Promise(() => { });
    }
    if (location.pathname === "/login/reset") {
        if (state.signedIn)
            return void location.replace("/settings/security");
        $("file").disabled = true;
        $("search").disabled = true;
        reset(guard);
        return new Promise(() => { }); // nothing of the books loads until a new page does
    }
    if (state.signedIn)
        return;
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
            try {
                await (first ? enroll($("signin-form").elements.code.value.trim(), $("signin-form").elements.name.value) : use());
            }
            catch (e) {
                throw plain(e);
            }
            say("");
            $("signin").hidden = true;
            $("search").disabled = false;
            done();
        });
    });
}
