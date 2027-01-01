// Public client, authorization code + PKCE. Only a host-approved issuer can be contacted.
// The pending-confirm exchange stays opt-in until checked against the provider.
import {randomBytes,createHash,generateKeyPairSync,createPublicKey,verify} from "node:crypto";
import {existsSync,readFileSync,writeFileSync,renameSync,lstatSync} from "node:fs";
import {join} from "node:path";
import {UserError} from "./books.ts";
import {parseStrictJson} from "../../../packages/ledger/src/strict-json.ts";
const b64=()=>randomBytes(32).toString("base64url");
const sha=(s:string)=>createHash("sha256").update(s).digest("base64url");
const decode=(s:string):any=>parseStrictJson(Buffer.from(s,"base64url").toString("utf8"),{maxDepth:8,maxBytes:65536});
function requireOk(ok:unknown):asserts ok {if(!ok)throw new UserError("OpenPassword verification failed",403)}
type Identity={issuer:string;client_id:string;subject:string;redirect_uri:string};
type Pending={nonce:string;verifier:string;secret:string;expires:number;identity:Identity};
export class IdentityProvider{
 private file:string;
 private allowed:string;
 private get:typeof fetch;
 private redirect:string;
 private pending=new Map<string,Pending>();
 private enrollment?:{pid:string;pub:string;expires:number;counter:string;valid:()=>boolean};
 private enabled:boolean;
 constructor(dir:string,origin:string,allowed:string,get=fetch,local=false){
 this.file=join(dir,"identity.json");this.get=get;this.allowed=allowed;this.redirect=origin+"/login/callback";
 this.enabled=existsSync(this.file);
 if(allowed){
 if(get===globalThis.fetch)throw new Error("Live OpenPassword SSO is gated pending interoperability review");
 const u=new URL(allowed);
 requireOk(u.origin===allowed&&(u.protocol==="https:"||local&&u.protocol==="http:"&&u.hostname==="127.0.0.1"));
 }
 if(this.enabled)this.identity();
 }
 available(){return !!this.allowed&&this.get!==globalThis.fetch}
 active(){return this.enabled}
 identity():Identity{
 const stat=lstatSync(this.file);requireOk(stat.isFile()&&!(stat.mode&0o077));
 const m=JSON.parse(readFileSync(this.file,"utf8"));
 requireOk(m.issuer===this.allowed&&!!m.issuer&&m.redirect_uri===this.redirect&&typeof m.client_id==="string"&&!!m.client_id&&typeof m.subject==="string"&&!!m.subject);
 return m;
 }
 binding(){return this.active()?sha(JSON.stringify(this.identity())):""}
 private async request(url:string,body?:object|URLSearchParams){
 const u=new URL(url);
 requireOk(u.origin===this.allowed&&!u.username&&!u.password&&!u.hash);
 try{
 const form=body instanceof URLSearchParams;
 const r=await this.get(url,{redirect:"error",signal:AbortSignal.timeout(10000),...(body?{method:"POST",headers:{"content-type":form?"application/x-www-form-urlencoded":"application/json"},body:form?body.toString():JSON.stringify(body)}:{})});
 requireOk(r.ok);let n=0;const chunks=[];
 for await(const b of r.body!){n+=b.length;requireOk(n<=262144);chunks.push(b)}
 return parseStrictJson(Buffer.concat(chunks).toString("utf8"),{maxBytes:262144,maxDepth:10}) as any;
 }catch{throw new UserError("OpenPassword unavailable or refused the exchange",503)}
 }
 private async discovery(){
 const d=await this.request(this.allowed+"/.well-known/openid-configuration");
 requireOk(d.issuer===this.allowed);
 for(const endpoint of [d.authorization_endpoint,d.token_endpoint,d.jwks_uri]){
 const u=new URL(endpoint);requireOk(u.origin===this.allowed&&!u.username&&!u.password&&!u.hash)
 }
 return d;
 }
 async claim(invite:string,valid:()=>boolean){
 requireOk(!this.enabled&&this.allowed&&valid()&&/^op1\.[\w-]+$/.test(invite));
 const v=decode(invite.slice(4));requireOk(v.v===1n&&v.iss===this.allowed&&typeof v.pid==="string"&&typeof v.t==="string"&&v.t.length>=16);
 await this.discovery();
 const pub=generateKeyPairSync("x25519").publicKey.export({format:"jwk"}).x!;
 const result=await this.request(this.allowed+"/oidc/pair/claim",{pid:v.pid,t:v.t,app_name:"OpenDynamics",redirect_uri:this.redirect,client_type:"public",app_pubkey:pub});
 requireOk(valid()&&result.status==="pending_confirm"&&/^[0-9a-fA-F]{6}$/.test(result.counter_code));
 this.enrollment={pid:v.pid,pub,expires:Date.now()+300000,counter:result.counter_code,valid};
 return {issuer:this.allowed,redirect_uri:this.redirect,counter_code:result.counter_code};
 }
 async finalize(counter:string){
 const e=this.enrollment;requireOk(!this.enabled&&e&&e.valid()&&e.expires>Date.now()&&counter===e.counter);
 const result=await this.request(this.allowed+"/oidc/pair/finalize",{pid:e.pid,app_pubkey:e.pub,redirect_uri:this.redirect});
 requireOk(!this.enabled&&e===this.enrollment&&e.valid()&&e.expires>Date.now()&&result.status==="approved"&&result.issuer===this.allowed&&result.redirect_uri===this.redirect&&typeof result.client_id==="string"&&result.client_id&&typeof result.subject==="string"&&result.subject);
 const next=this.file+"."+b64();
 writeFileSync(next,JSON.stringify({issuer:this.allowed,client_id:result.client_id,subject:result.subject,redirect_uri:this.redirect}),{mode:0o600,flag:"wx",flush:true});
 renameSync(next,this.file);this.enabled=true;this.enrollment=undefined;return {connected:true};
 }
 async begin(){
 const identity=this.identity(),d=await this.discovery(),state=b64(),nonce=b64(),verifier=b64(),secret=b64();
 for(const [k,v] of this.pending)if(v.expires<=Date.now())this.pending.delete(k);
 requireOk(this.pending.size<256);
 this.pending.set(state,{nonce,verifier,secret,expires:Date.now()+300000,identity});
 const url=new URL(d.authorization_endpoint);
 url.search=new URLSearchParams({client_id:identity.client_id,scope:"openid",response_type:"code",redirect_uri:this.redirect,state,nonce,code_challenge:sha(verifier),code_challenge_method:"S256"}).toString();
 return {url:url.href,secret};
 }
 async finish(state:string,secret:string,code:string){
 const p=this.pending.get(state);this.pending.delete(state);
 requireOk(p&&p.secret===secret&&p.expires>Date.now()&&code);
 const d=await this.discovery(),id=p.identity;
 const answer=await this.request(d.token_endpoint,new URLSearchParams({client_id:id.client_id,redirect_uri:this.redirect,code_verifier:p.verifier,code,grant_type:"authorization_code"}));
 requireOk(typeof answer.id_token==="string"&&/^[\w-]+\.[\w-]+\.[\w-]+$/.test(answer.id_token));
 const [head,claims,sig]=answer.id_token.split("."),h=decode(head);
 requireOk(h.alg==="RS256"&&typeof h.kid==="string"&&!h.crit);
 const keys=(await this.request(d.jwks_uri)).keys.filter((k:any)=>k.kid===h.kid&&k.kty==="RSA"&&(!k.use||k.use==="sig")&&(!k.alg||k.alg==="RS256"));
 requireOk(keys.length===1);
 const key=createPublicKey({key:keys[0],format:"jwk"});
 requireOk(key.asymmetricKeyDetails!.modulusLength!>=2048&&verify("RSA-SHA256",Buffer.from(head+"."+claims),key,Buffer.from(sig,"base64url")));
 const v=decode(claims),now=BigInt(Math.floor(Date.now()/1000));
 requireOk(v.iss===id.issuer&&v.sub===id.subject&&v.aud===id.client_id&&(!v.azp||v.azp===id.client_id)&&v.nonce===p.nonce&&typeof v.exp==="bigint"&&v.exp>now&&typeof v.iat==="bigint"&&v.iat<=now+60n&&v.iat>=now-360n&&(v.nbf===undefined||typeof v.nbf==="bigint"&&v.nbf<=now+60n));
 requireOk(this.binding()===sha(JSON.stringify(id))&&p.expires>Date.now());
 return this.binding();
 }
}
