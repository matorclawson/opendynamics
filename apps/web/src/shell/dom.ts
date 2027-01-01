type Control=HTMLInputElement|HTMLSelectElement|HTMLButtonElement;
export type Form=HTMLFormElement & {elements: HTMLFormControlsCollection & Record<string,Control> & Iterable<Control>};
type SelectId<T extends string> = T extends 'nav-activity'|'nav-inbox'|'nav-bank'|'nav-reports'|'nav-settings'|'original'|'export'|'pack' ? HTMLElementTagNameMap["a"] :
T extends 'shortcuts'|'scrim'|'menu'|'search'|'theme'|'retry'|'signin-go'|'reset-start'|'activity-retry'|'show-todo'|'show-all'|'inbox-more'|'zoom'|'save'|'post'|'credit-reverse'|'reverse'|'unmatch'|'only-paying'|'confirm-all'|'bank-more'|'advances-more'|'this-year'|'last-year'|'opening-add'|'device-approve'|'oidc-finalize'|'offline-generate'|'offline-close'|'sign-out'|'passkey-add'|'passkey-retry'|'username-edit'|'update-check'|'update-install'|'update-refresh'|'passkey-new-cancel'|'passkey-rename-cancel'|'opening-cancel'|'username-form-cancel' ? HTMLElementTagNameMap["button"] :
T extends 'file'|'credit-find'|'credit-reversal-date'|'reversal-date'|'csv'|'device-code'|'oidc-invite'|'palette-q' ? HTMLElementTagNameMap["input"] :
T extends 'signin-form'|'reset-form'|'form'|'credit-form'|'range'|'device-form'|'oidc-form'|'passkey-new'|'passkey-rename'|'opening-form'|'username-form' ? Form :
T extends 'as-credit'|'reversal'|'legs-box' ? HTMLElementTagNameMap["details"] :
T extends 'offline-dialog'|'palette'|'category-picker'|'help'|'passkey-new-dialog'|'passkey-rename-dialog'|'opening-dialog'|'username-form-dialog' ? HTMLElementTagNameMap["dialog"] :
HTMLElement;
// All server and document text is rendered with textContent only.
export const $ = <T extends string>(id:T) => document.getElementById(id) as SelectId<T>;

// The session token lives in this origin's storage, port included; without storage it lasts as long as the page.
let held = "";
const stored = () => { try { return localStorage.getItem("od-session") ?? held; } catch { return held; } };
export function keepSession(token:string) {
  held = token;
  try { if (token) localStorage.setItem("od-session", token); else localStorage.removeItem("od-session"); } catch { /* kept in the page */ }
}

async function send(path:string, options:RequestInit = {}) {
  const token = stored();
  const res = await fetch(path, { ...options, headers: { "x-opendynamics": "1", ...(token && { authorization: `Bearer ${token}` }), ...options.headers } });
  // The session ended (the server restarted, or it ran out): start again at the sign-in card.
  if (res.status === 401) { keepSession(""); location.reload(); }
  return res;
}
// What stands between the page and the server may answer in its own words; a parser's complaint about them says nothing.
const read = (res:Response) => res.json().catch(() => { throw Object.assign(new Error(`The server could not be understood (status ${res.status}).`), { status: res.status }); });
export async function download(path:string, name:string) {
  const res = await send(path);
  if (!res.ok) throw new Error((await read(res)).error);
  const href = URL.createObjectURL(await res.blob());
  Object.assign(document.createElement("a"), { href, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(href), 60_000);
}
export async function api<T=unknown>(path:string, options:RequestInit = {}):Promise<T> {
  const res = await send(path, options);
  const data = await read(res);
  if (!res.ok) throw Object.assign(new Error(data.error), { status: res.status });
  return decodeAccounting(path,data,options.method) as T;
}
export const postJson = <T=unknown>(path:string, body:unknown) => api<T>(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body,(_k,v)=>typeof v==="bigint"?v.toString():v) });
// Every button is a ZEO switch.
export const el = <K extends keyof HTMLElementTagNameMap>(tag:K, text="", cls?:string) => Object.assign(document.createElement(tag), { textContent: text, className: tag === "button" ? `zeo-btn ${cls ?? ""}`.trim() : cls ?? "" });
// Thousands separators for reading; amounts sent to the server stay plain.
export const grouped = (amount:string) => amount.replace(/\d+(?=\.\d\d$)/, (n) => n.replace(/\B(?=(\d{3})+$)/g, ","));
export const say = (text:string) => { $("msg").textContent = text; };
export const row = (...cells:Node[]) => { const tr = document.createElement("tr"); tr.append(...cells); return tr; };
// Choices that would read the same get the bank row id, so each can be told apart.
export const distinct = <T>(items:T[], text:(x:T)=>string, id:(x:T)=>string) => {
  const all = items.map(text);
  return items.map((x, i) => (all.indexOf(all[i]) === all.lastIndexOf(all[i]) ? all[i] : `${all[i]} · row ${id(x)}`));
};
// A long list is drawn a page at a time; the button at its end draws the next one as it comes into view.
export function paged(button:HTMLElement, draw:(n:number)=>void, size = 100) {
  let shown = size, total = 0;
  const paint = () => { draw(Math.min(shown, total)); button.hidden = shown >= total; };
  button.onclick = () => { shown += size; paint(); };
  if (typeof IntersectionObserver === "function")
    new IntersectionObserver(([e]) => { if (e.isIntersecting && !button.hidden) button.click(); }, { rootMargin: "200px" }).observe(button);
  return { render(count:number, atLeast = 0) { total = count; while (shown < atLeast) shown += size; paint(); } };
}

// Decode financial boundaries before updating page state. Version keys are
// opaque CAS tokens. Major units remain formatted decimal text in the UI.
function invalid():never {throw new Error("Invalid accounting response. Reload before continuing.")}
function object(x:unknown):Record<string,unknown>{
 if(!x||typeof x!=="object"||Array.isArray(x))invalid();
 return x as Record<string,unknown>;
}
function list(x:unknown){
 if(!Array.isArray(x))invalid();
 return x.map(object);
}
function textFields(row:Record<string,unknown>,...names:string[]){
 for(const name of names)if(typeof row[name]!=="string")invalid();
}
function decimal(x:unknown){
 if(typeof x!=="string"||! /^-?(0|[1-9][0-9]*)\.[0-9]{2}$/.test(x)||x==="-0.00")invalid();
}
function counter(x:unknown){
 if(typeof x==="number"&&Number.isSafeInteger(x)&&x>0)return;
 if(typeof x!=="string"||! /^[1-9][0-9]{0,18}$/.test(x)||BigInt(x)>9223372036854775807n)invalid();
}
export function minor(x:unknown):bigint{
 if(typeof x==="number"&&Number.isSafeInteger(x)&&!Object.is(x,-0))return BigInt(x);
 if(typeof x!=="string"||! /^(0|-?[1-9][0-9]{0,18})$/.test(x))invalid();
 const n=BigInt(x);
 if(n< -9223372036854775808n||n>9223372036854775807n)invalid();
 return n;
}
export function decodeAccounting(url:string,data:unknown,method="GET"){
 const path=url.split("?")[0];
 const walk=(v:unknown,depth=0)=>{
   if(depth>32)invalid();
   if(typeof v==="number"&&(!Number.isSafeInteger(v)||Object.is(v,-0)))invalid();
   if(v&&typeof v==="object")for(const [k,x] of Object.entries(v)){
     if(k==="fee_minor"&&x===null)continue;
     if(k.endsWith("_minor"))(v as Record<string,unknown>)[k]=minor(x);
     else walk(x,depth+1);
   }
 };
 walk(data);
 if(method==="POST"){
   if(path.endsWith("/review"))counter(object(data).version);
   return data;
 }
 if(path==="/api/documents")for(const doc of list(data)){
   textFields(doc,"id","mediaType","receivedAt","status");
   if(!["received","reviewed","posted","reversed","paid","settled","credited","credit-note"].includes(String(doc.status)))invalid();
   if(doc.review!==null){
     const r=object(doc.review);textFields(r,"vendor","number","currency","date","expenseAccount");decimal(r.amount);counter(r.version);
   }else if(!["received","credit-note"].includes(String(doc.status)))invalid();
   for(const key of ["credited","applied","supplierHolds"])if(doc[key]!=null)decimal(doc[key]);
   if(doc.creditNote!=null)decimal(object(doc.creditNote).amount);
 }
 if(path==="/api/bank"||path.endsWith("/payment-candidates"))for(const row of list(data)){
   textFields(row,"id","currency","description");decimal(row.amount);counter(row.revision);
   if(path==="/api/bank"){
     textFields(row,"state");
     if(row.fee!==null)decimal(row.fee);
     if(row.openingPayment!=null)decimal(object(row.openingPayment).amount);
   }
 }
 if(path==="/api/advances")for(const a of list(data)){
   textFields(a,"id","currency","vendor");decimal(a.amount);decimal(a.remaining);
   for(const p of list(a.applications))decimal(p.amount);
 }
 if(path==="/api/opening-balances")for(const r of list(data))for(const n of Object.values(object(r.balances)))decimal(n);
 if(path==="/api/trial-balance")for(const r of list(data)){textFields(r,"currency","code","name");decimal(r.net)}
 if(path==="/api/reports/expenses")for(const name of ["ledger","bankOutflows"])for(const r of list(object(data)[name])){
   textFields(r,"currency","account");decimal(r.total);
 }
 if(path.endsWith("/journal"))for(const r of list(data))for(const k of ["debit","credit"])if(r[k]!=="")decimal(r[k]);
 return data;
}
