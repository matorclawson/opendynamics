import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, timingSafeEqual, verify } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { lstatSync,writeFileSync,fsyncSync,linkSync,unlinkSync,fstatSync,closeSync, constants, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { UserError, type Books } from "./books.ts";
import { parseStrictJson } from "../../../packages/ledger/src/strict-json.ts";
import type { Passkeys } from "./passkey.ts";
import type { IncomingMessage } from "node:http";

export const digest = (b:string|Buffer)=>createHash("sha256").update(b).digest("hex");
const random=(n:number)=>randomBytes(n).toString("hex");
const spec=JSON.parse(readFileSync(new URL("../../../docs/commands.json",import.meta.url),"utf8"));
const roles=spec.roles as string[];
const deny=(message="device authorization refused"):never=>{throw new UserError(message,403)};
const strict=(b:Buffer,limit=65536)=>{
 try{return parseStrictJson(new TextDecoder("utf-8",{fatal:true}).decode(b),{maxBytes:limit,maxDepth:4}) as Record<string,unknown>}
 catch{throw new UserError("invalid JSON")}
};
export function exact(o:unknown,keys:string[]){
 if(!o||typeof o!=="object"||Array.isArray(o)||Object.keys(o).length!==keys.length||!keys.every(k=>Object.hasOwn(o,k)))throw new UserError("unexpected fields");
}
type Pending={device_id:string;role:string;pubkey_b64:string;pubkey_fingerprint:string;origin:string;until:number;one:string;two?:Buffer;approved?:()=>boolean;attempts:number;complete?:{hash:string;reply:object}};
type Row={device_id:string;role:string;pub:string;key_id:string;status:string};
function publicKey(key:string){
 if(!/^[A-Za-z0-9+/]{43}=$/.test(key)||Buffer.from(key,"base64").toString("base64")!==key)deny();
 return createPublicKey({key:{kty:"OKP",crv:"Ed25519",x:Buffer.from(key,"base64").toString("base64url")},format:"jwk"});
}
// The device registry pins the original host identity. A missing or
// substituted secret on an enrolled installation is a recovery operation.
function loadIdentity(dir:string,db:DatabaseSync){
 const path=join(dir,"host_identity.ed25519");
 const pin=db.prepare("SELECT fingerprint FROM host_identity WHERE id=1").get();
 if(!lstatSync(path,{throwIfNoEntry:false})){
   if(pin)throw Error("host identity missing");
   const tmp=path+"."+random(16);
   const secret=generateKeyPairSync("ed25519").privateKey.export({format:"der",type:"pkcs8"});
   writeFileSync(tmp,secret,{mode:0o600,flag:"wx",flush:true});
   try{linkSync(tmp,path)}finally{unlinkSync(tmp)}
   const fd=openSync(dir,"r");try{fsyncSync(fd)}finally{closeSync(fd)}
 }
 const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{
   const m=fstatSync(fd);
   if(!m.isFile()||m.nlink!==1||m.size>1024||m.uid!==process.getuid!()||(m.mode&0o777)!==0o600)throw Error("unsafe host identity");
   const privateKey=createPrivateKey({key:readFileSync(fd),format:"der",type:"pkcs8"});
   if(privateKey.asymmetricKeyType!=="ed25519")throw Error("wrong host key type");
   const publicKey=createPublicKey(privateKey);
   const fingerprint=digest(Buffer.from(publicKey.export({format:"jwk"}).x!,"base64url"));
   if(pin&&pin.fingerprint!==fingerprint)throw Error("host identity changed");
   if(!pin)db.prepare("INSERT INTO host_identity VALUES(1,?)").run(fingerprint);
   return {privateKey,publicKey,fingerprint};
 }finally{closeSync(fd)}
}
export class Devices {
 private db:DatabaseSync;
 private pending=new Map<string,Pending>();
 private signer:ReturnType<typeof loadIdentity>;
 private now:()=>number;
 constructor(dir:string,now=Date.now){
 this.now=now;
 const p=join(dir,"devices.sqlite");
 closeSync(openSync(p,constants.O_CREAT|constants.O_RDWR|constants.O_NOFOLLOW,0o600));
 this.db=new DatabaseSync(p);
 this.db.exec(`PRAGMA synchronous=FULL;
 CREATE TABLE IF NOT EXISTS host_identity(id INTEGER PRIMARY KEY CHECK(id=1),fingerprint TEXT NOT NULL) STRICT;
 CREATE TABLE IF NOT EXISTS devices(key_id TEXT PRIMARY KEY,device_id TEXT NOT NULL,role TEXT NOT NULL,pub TEXT NOT NULL,enrolled_at TEXT NOT NULL,last_seen_at TEXT,status TEXT NOT NULL) STRICT;
 CREATE UNIQUE INDEX IF NOT EXISTS active_name ON devices(device_id) WHERE status='active';
 CREATE TABLE IF NOT EXISTS nonce(key_id TEXT,nonce TEXT,expires INTEGER,PRIMARY KEY(key_id,nonce)) STRICT;
 CREATE TABLE IF NOT EXISTS revocations(actor_key TEXT, revoked_key TEXT PRIMARY KEY, at TEXT) STRICT;
 CREATE INDEX IF NOT EXISTS ttl ON nonce(expires);`);
 try{this.signer=loadIdentity(dir,this.db)}catch(e){this.db.close();throw e}
 }
 response(meta:string,status:number,hash:string,size?:number){
   const proof=(size===undefined?["ac.zeo.opendynamics.response.v1",meta,String(status),hash]:
      ["ac.zeo.opendynamics.pack.v2",meta,String(status),String(size),hash]).join("\n");
   return sign(null,Buffer.from(proof),this.signer.privateKey).toString("base64");

 }
 close(){this.db.close()}
 list(){return this.db.prepare("SELECT device_id,role,key_id AS pubkey_fingerprint,enrolled_at,last_seen_at,status FROM devices ORDER BY enrolled_at DESC").all()}
 revoke(fp:string){const n=this.db.prepare("UPDATE devices SET status='revoked' WHERE key_id=?").run(fp);if(!n.changes)deny();return {revoked:true}}
 revokeAll(){this.db.exec("UPDATE devices SET status='revoked'");this.pending.clear()}
 start(o:Record<string,string>,origin:string){
 for(const [k,p] of this.pending)if(p.until<=this.now())this.pending.delete(k);
 if(this.pending.size>=128)throw new UserError("pairing queue full",429);
 if(!/^[a-zA-Z0-9_-]{1,64}$/.test(o.device_id)||!roles.includes(o.role)||!o.client_version)throw new UserError("invalid device identity");
 publicKey(o.pubkey_b64);
 const id=random(24),fp=digest(Buffer.from(o.pubkey_b64,"base64")),until=this.now()+300000,one=random(8);
 this.pending.set(id,{device_id:o.device_id,role:o.role,pubkey_b64:o.pubkey_b64,pubkey_fingerprint:fp,origin,until,one,attempts:0});
 return {enrollment_id:id,request_code:one,expires_at:new Date(until).toISOString(),pubkey_fingerprint:fp,signer:Buffer.from(this.signer.publicKey.export({format:"jwk"}).x!,"base64url").toString("base64")};
 }
 inspect(code:string,origin:string){
 const pair=[...this.pending].find(([,p])=>p.one===code&&p.until>this.now()&&(p.origin===origin||(origin.startsWith("http://127.0.0.1:")&&p.origin===origin.replace("127.0.0.1","[::1]")))&&!p.two);
 if(!pair)return deny("unknown or expired request");
 const [enrollment_id,p]=pair;
 return {enrollment_id,device_id:p.device_id,role:p.role,pubkey_fingerprint:p.pubkey_fingerprint,host_fingerprint:this.signer.fingerprint,origin:p.origin};
 }
 approve(code:string,origin:string,pass:Passkeys,req:IncomingMessage,proof:any,ownerOrigin:string){
 const view=this.inspect(code,origin);
 const p=this.pending.get(view.enrollment_id)!;
 pass.confirm(ownerOrigin,proof,JSON.stringify(view),req);
 const code_2=random(16);
 p.two=Buffer.from(digest(code_2),"hex");p.approved=pass.sessionCheck(req);
 return {code_2};
 }
 finish(o:Record<string,string>,origin:string){
 const {enrollment_id:id,code_2:code,sig}=o,p=this.pending.get(id);
 if(!p||p.origin!==origin||p.until<=this.now()||!p.two||!p.approved?.())return deny();
 const hash=digest(JSON.stringify([id,code,sig]));
 if(p.complete){
 if(p.complete.hash!==hash||!this.active(p.pubkey_fingerprint))return deny();
 return p.complete.reply;
 }
 if(++p.attempts>10||!timingSafeEqual(p.two,Buffer.from(digest(code),"hex"))||
 !verify(null,Buffer.from("ac.zeo.opendynamics.pair.v1"+id+code+origin),publicKey(p.pubkey_b64),Buffer.from(sig,"base64")))return deny();
 const enrolled_at=new Date(this.now()).toISOString();
 const receipt=JSON.stringify({device_id:p.device_id,role:p.role,origin,enrolled_at,key_id:p.pubkey_fingerprint,host_fingerprint:this.signer.fingerprint,enrollment_id:id});
 const reply={receipt,signature:sign(null,Buffer.from(receipt),this.signer.privateKey).toString("base64")};
 try{this.db.prepare("INSERT INTO devices VALUES(?,?,?,?,?,NULL,'active')").run(p.pubkey_fingerprint,p.device_id,p.role,p.pubkey_b64,enrolled_at)}
 catch(e){if(((e as any).errcode&255)===19)throw new UserError("device name or key already used",409);throw new UserError("enrollment storage unavailable",503)}
 p.complete={hash,reply};return reply;
 }
 private active(key:string){return this.db.prepare("SELECT * FROM devices WHERE key_id=? AND status='active'").get(key) as Row|undefined}
 execute(books:Books,origin:string,meta:string,sig:string,body:Buffer,health:object){
 const m=strict(Buffer.from(meta,"base64"),8192) as any;
 exact(m,["command","options","key","time","nonce",...(Object.hasOwn(m??{},"body_sha256")?["body_sha256"]:[])]);
 if(Object.hasOwn(m,"body_sha256")&&m.body_sha256!==digest(body))return deny();
 if(![m.key,m.command,m.nonce,m.time].every(v=>typeof v==="string")||!/^\d{10}$/.test(m.time)||Math.abs(Number(m.time)*1000-this.now())>60000||!/^[a-zA-Z0-9+/]{32}$/.test(m.nonce))return deny();
 const d=this.active(m.key);
 const proof=["ac.zeo.opendynamics.request.v1",origin,"POST","/api/agent",meta,digest(body)].join("\n");
 if(!d||!verify(null,Buffer.from(proof),publicKey(d.pub),Buffer.from(sig,"base64")))return deny();
 const cmd=spec.commands.find((c:any)=>c.name===m.command);
 if(!cmd||!roles.includes(cmd.role)||roles.indexOf(d.role)<roles.indexOf(cmd.role))return deny("role does not allow this operation");
 const o=m.options;
 if(!o||typeof o!=="object"||Array.isArray(o))throw new UserError("invalid options");
 const skip=["profile","file","out","stdin-json","json"];
 const allowed=[...cmd.flags,...cmd.args].filter(k=>!skip.includes(k));
 if(!Object.keys(o).every(k=>allowed.includes(k)&&(k==="unmatched"?o[k]===true:typeof o[k]==="string"&&o[k].length>0&&o[k].length<=1024))||
 ![...cmd.required,...cmd.args].every(k=>skip.includes(k)||Object.hasOwn(o,k)))throw new UserError("invalid command arguments");
 this.db.prepare("DELETE FROM nonce WHERE expires<=?").run(this.now());
 if(!this.db.prepare("INSERT OR IGNORE INTO nonce VALUES(?,?,?)").run(d.key_id,m.nonce,this.now()+125000).changes)return deny("replayed request");
 this.db.prepare("UPDATE devices SET last_seen_at=? WHERE key_id=?").run(new Date(this.now()).toISOString(),d.key_id);
 const version=()=>books.agentVersion();
 const c=m.command;
 if(c==="devices list"||c==="devices revoke"){
   this.db.exec("BEGIN IMMEDIATE");
   try{
     const items=this.list();
     const revision=digest(JSON.stringify(items.map(({pubkey_fingerprint,status})=>[pubkey_fingerprint,status]).sort()));
     if(c==="devices list"){
       this.db.exec("COMMIT");
       return {items,device_version:revision};
     }
     if(o["expected-version"]!==revision)throw new UserError("device list changed",409);
     if(!this.active(o.fingerprint))throw new UserError("device unavailable",409);
     this.db.prepare("INSERT INTO revocations VALUES(?,?,?)").run(d.key_id,o.fingerprint,new Date(this.now()).toISOString());
     const result=this.revoke(o.fingerprint);
     this.db.exec("COMMIT");
     return result;
   }catch(e){if(this.db.isTransaction)this.db.exec("ROLLBACK");throw e}
 }
 if(c==="logout")return this.revoke(d.key_id);
 if(c==="whoami"||c==="status")return {...health,device_id:d.device_id,role:d.role,key_id:d.key_id,status:"active",origin,...books.agentStatus()};
 if(cmd.required.includes("expected-version")){
 const hash=digest(JSON.stringify([books.company,d.key_id,c,o,digest(body)]));
 const scope=()=>{
   if(c==="docs upload")return books.uploadVersion();
   if(c==="bank import")return books.bankVersion();
   if(c==="entries reverse")return books.entityVersion("entry",o.id);
   if(c==="bank match")return books.entityVersion("document",o.document);
   if(c==="entries post"){
     const id=strict(body)?.document_id;
     if(typeof id==="string")return books.entityVersion("document",id);
   }
   throw new UserError("unsupported version scope",409);
 };
 return books.agentWrite(d.device_id,d.key_id,c,o["expected-version"],o["request-id"]??hash,hash,()=>mutate(books,c,o,body),o.reason,scope);
 }
 const from=o.from??"0001-01-01",to=o.to??o["as-of"]??"9999-12-31";
 if(c==="docs verify"){const file=books.content(o.id);return {sha256:digest(file.bytes),verified:true}}
 if(c==="docs show")return {...(books.documents().find(x=>x.id===o.id)??missing()),entity_version:books.entityVersion("document",o.id)};
 if(c==="entries show")return {...(books.entries(from,to,undefined,o.id)[0]??missing()),entity_version:books.entityVersion("entry",o.id)};
 if(c.startsWith("reports ")){
 const name=c.slice(8);
 if(name==="pack")return process.env.OD_EXECUTABLE?books.packRequest(from,to):books.accountantPack(from,to);
 if(o.format&&!["json","csv"].includes(o.format))throw new UserError("invalid format");
 const csv=books.reportFile(name,from,to);
 return o.format==="csv"?csv:{book_version:version(),items:parseCsv(csv)};
 }
 if(o.status&&!["all","posted","unresolved"].includes(o.status))throw new UserError("invalid status");
 const items=c==="docs list"?books.documents().filter(x=>!o.status||o.status==="all"||(["received","reviewed"].includes(x.status)===(o.status==="unresolved"))):
 c==="entries list"?books.entries(from,to,o.account):c==="bank list"?books.bankTransactions().filter(x=>!o.unmatched||!x.usedAs):deny();
 const limit=Number(o.limit??100),cursor=Number(o.cursor??0);
 if(!Number.isSafeInteger(cursor)||cursor<0||!Number.isSafeInteger(limit)||limit<1||limit>500)throw new UserError("invalid page");
 return {book_version:version(),items:items.slice(cursor,cursor+limit),next_cursor:cursor+limit<items.length?String(cursor+limit):null};
 }
}
function missing():never{throw new UserError("record not found",404)}
function mutate(b:Books,c:string,o:any,bytes:Buffer){
 if(c==="docs upload"){
 const doc=b.addDocument(bytes);
 const fields=["vendor","invoice-no","currency","amount","date"];
 const draft=Object.fromEntries([...fields,"expense-account"].filter(k=>o[k]).map(k=>[k,o[k]]));
 if(!doc.duplicate&&o["expense-account"]&&fields.every(k=>o[k])){
 const review=b.review(doc.id,{vendor:o.vendor,number:o["invoice-no"],currency:o.currency,amount:o.amount,date:o.date,expenseAccount:o["expense-account"]});
 return {...doc,review};
 }
 return {...doc,draft};
 }
 if(c==="bank import"){
 if(o.account&&o.account!=="1000")throw new UserError("only bank account 1000 is supported");
 if(bytes.length>5242880)throw new UserError("file too large",413);
 return b.importRevolut(bytes);
 }
 if(c==="entries post"){
 const p=strict(bytes);
 exact(p,["document_id","review_version","amount_minor","currency"]);
 if(typeof p.document_id!=="string"||typeof p.currency!=="string")throw new UserError("invalid posting");
 for(const field of ["review_version","amount_minor"]){
   const value=p[field];
   if(typeof value==="string"&&/^[1-9][0-9]{0,18}$/.test(value))p[field]=BigInt(value);
   else if(typeof value!=="bigint"||value>9007199254740991n)throw new UserError("use a decimal string for large integers");
   if(p[field]<1n||p[field]>9223372036854775807n)throw new UserError("invalid posting integer");
 }
 b.confirmAmount(p.document_id,p.review_version,p.amount_minor,p.currency);
 return b.post(p.document_id,p.review_version);
 }
 if(c==="entries reverse"){
 if(!o.reason.trim())throw new UserError("reversal reason required");
 return b.reverseEntry(o.id,o.date);
 }
 if(c==="bank match"){
 if(!/^[1-9]\d{0,18}$/.test(o.revision))throw new UserError("invalid bank revision");
 return b.match(o.document,o.id,BigInt(o.revision));
 }
 return deny();
}
// Parse only the application's own quoted, CRLF-terminated report dialect.
function parseCsv(csv:string){
 const rows:string[][]=[];let row:string[]=[],value="",quoted=false;
 for(let i=0;i<csv.length;i++){
 const ch=csv[i];
 if(ch==='"'){if(quoted&&csv[i+1]==='"'){value+='"';i++}else quoted=!quoted}
 else if(!quoted&&(ch===","||ch==="\r")){row.push(value);value="";if(ch==="\r"){rows.push(row);row=[];i++}}
 else value+=ch;
 }
 const keys=rows.shift()??[];
 return rows.map(r=>Object.fromEntries(keys.map((key,i)=>[key,r[i]])));
}
