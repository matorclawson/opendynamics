import { createHash,createPublicKey,verify } from "node:crypto";
import { constants,closeSync,openSync,fstatSync,readFileSync,lstatSync,realpathSync } from "node:fs";
import { join,resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { parseStrictJson } from "../../../packages/ledger/src/strict-json.ts";
import { compare,download } from "./updates.ts";
import { product,manifestSchema } from "./release.ts";

export const platforms=["linux-x86_64","linux-aarch64","darwin-x86_64","darwin-aarch64"];
const target=process.platform+"-"+({x64:"x86_64",arm64:"aarch64"} as any)[process.arch];
const sha=(b:Buffer)=>createHash("sha256").update(b).digest("hex");
function ensure(ok:unknown,why="invalid signed bundle"):asserts ok{if(!ok)throw new Error(why)}
function members(v:any,names:string[]){
 ensure(v&&typeof v==="object"&&!Array.isArray(v)&&Object.keys(v).length===names.length&&names.every(n=>Object.hasOwn(v,n)),"invalid manifest fields");
}
function local(file:string,max:number,trust=false){
 const fd=openSync(file,constants.O_NOFOLLOW|constants.O_RDONLY|constants.O_NONBLOCK);
 try{
 const s=fstatSync(fd);ensure(s.isFile()&&s.size>0&&s.size<=max,"unsafe release file");
 if(trust)ensure(s.uid===0&&!(s.mode&0o022)&&realpathSync(file)===resolve(file),"release trust key must be root owned and protected");
 return readFileSync(fd)
 }finally{closeSync(fd)}
}
export function trustKey(){
 const pinned="/etc/ac.zeo/trust/release-trust.pub";
 const legacy="/etc/ac.zeo/opendynamics/release-public.pem";
 const override=process.env.OPENDYNAMICS_RELEASE_KEY;
 const system=!!process.env.OPENDYNAMICS_INSTALL;
 for(const file of !system&&override?[override]:[pinned,legacy]){
 try{
 const key=createPublicKey(local(file,16384,system||file===pinned||file===legacy));
 ensure(key.asymmetricKeyType==="ed25519","expected Ed25519 key");return key;
 }catch(e){if((e as any).code!=="ENOENT")throw e}
 }
 return null;
}
export function parsePlatform(bytes:Buffer){
 const m:any=parseStrictJson(new TextDecoder("utf8",{fatal:true}).decode(bytes),{maxDepth:5,maxBytes:65536});
 members(m,["product","schema","version","commit","released_at","artifacts"]);
 ensure(m.product===product&&m.schema===manifestSchema,"wrong release identity");
 ensure(typeof m.version==="string"&&/^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(-[a-zA-Z0-9]+(\.[a-zA-Z0-9]+)*)?$/.test(m.version));
 ensure(typeof m.commit==="string"&&/^[a-f0-9]{12}$/.test(m.commit));
 ensure(typeof m.released_at==="string"&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{3})?Z$/.test(m.released_at)&&new Date(m.released_at).toISOString().slice(0,19)===m.released_at.slice(0,19));
 ensure(Array.isArray(m.artifacts)&&m.artifacts.length===4,"incomplete platform set");
 const set=new Set(platforms);
 for(const a of m.artifacts){
 members(a,["platform","file","bytes","sha256"]);
 ensure(set.delete(a.platform)&&a.file===`opendynamics-${m.version}-${a.platform}.tar.gz`,"invalid platform artifact");
 ensure(typeof a.bytes==="bigint"&&a.bytes>0n&&a.bytes<=134217728n&&typeof a.sha256==="string"&&/^[a-f0-9]{64}$/.test(a.sha256));
 }
 return m;
}
// Deliberately narrow USTAR subset. No filesystem extraction or archive-selected paths.
export function binary(bytes:Buffer){
 const tar=gunzipSync(bytes,{maxOutputLength:160*1024*1024}),h=tar.subarray(0,512);
 const oct=(i:number,n:number)=>{
 const s=h.subarray(i,i+n).toString("latin1").replace(/[\0 ]+$/,"");
 ensure(/^[0-7]+$/.test(s),"invalid tar integer");return parseInt(s,8);
 };
 ensure(h.length===512&&tar.length%512===0&&h.subarray(0,100).equals(Buffer.concat([Buffer.from("opendynamics"),Buffer.alloc(88)])),"unexpected archive name");
 ensure([0,48].includes(h[156])&&h.subarray(157,257).every(b=>!b)&&h.subarray(345).every(b=>!b),"links and prefixes refused");
 ensure(oct(148,8)===h.reduce((n,b,i)=>n+(i>=148&&i<156?32:b),0),"bad tar checksum");
 const size=oct(124,12);
 ensure(size>0&&tar.length>=512+Math.ceil(size/512)*512+1024&&tar.subarray(512+size).every(b=>!b),"invalid or multiple tar members");
 ensure((oct(100,8)&0o7111)===0o111,"unsafe executable permissions");
 return tar.subarray(512,512+size);
}
export async function checkPlatform(running:string,dir?:string,get=fetch,stage?:(exe:Buffer,release:any,hash:string)=>void){
 const key=trustKey();if(!key)return {state:"no-key"};
 if(dir)ensure(lstatSync(dir).isDirectory(),"bundle must be a directory");
 const base="https://github.com/rodriveracom/opendynamics/releases/";
 const read=(name:string,limit:number,tag?:string)=>dir?local(join(dir,name),limit):download(get,base+(tag?"download/v"+tag:"latest/download")+"/"+name,limit,120000);
 const bytes=await read("MANIFEST.json",65536),signature=(await read("MANIFEST.json.sig",256)).toString().trim();
 ensure(/^[a-zA-Z0-9+/]{86}==$/.test(signature)&&verify(null,bytes,key,Buffer.from(signature,"base64")),"manifest signature refused");
 const m=parsePlatform(bytes);
 const a=m.artifacts.find((f:any)=>f.platform===target);ensure(a,"unsupported platform");
 const archive=await read(a.file,Number(a.bytes),m.version);
 ensure(BigInt(archive.length)===a.bytes&&sha(archive)===a.sha256,"archive digest or size mismatch");
 const exe=binary(archive);
 stage?.(exe,m,sha(bytes));
 return {state:compare(m.version,running)>0?"newer":"current",latest:{version:m.version,commit:m.commit,released_at:m.released_at},platform:target,manifest_sha256:sha(bytes),sha256:a.sha256,binary_sha256:sha(exe),verified:true};
}
