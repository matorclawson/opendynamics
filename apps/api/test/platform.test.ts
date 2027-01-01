import test from "node:test";
import assert from "node:assert/strict";
import {generateKeyPairSync,sign} from "node:crypto";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {mkdtempSync,readFileSync,writeFileSync,mkdirSync,rmSync,symlinkSync} from "node:fs";
import {gzipSync,gunzipSync} from "node:zlib";
import {build,archive} from "../../../scripts/platform-release.ts";
import {checkPlatform,platforms,binary,parsePlatform} from "../src/platform.ts";
test("four platform bundle, strict manifest, tamper and archive policy",async t=>{
 const root=mkdtempSync(join(tmpdir(),"platform-")),out=join(root,"dist");
 const env={...process.env};t.after(()=>{process.env=env;rmSync(root,{recursive:true,force:true})});
 const {privateKey,publicKey}=generateKeyPairSync("ed25519");
 const key=join(root,"key");writeFileSync(key,publicKey.export({type:"spki",format:"pem"}));process.env.OPENDYNAMICS_RELEASE_KEY=key;delete process.env.OPENDYNAMICS_INSTALL;
 for(const platform of platforms){mkdirSync(join(root,platform));writeFileSync(join(root,platform,"opendynamics"),platform)}
 build(root,out,"1.2.3","a".repeat(12),"2026-12-30T00:00:00Z",privateKey);
 const check=()=>checkPlatform("0.1.0",out);
 const v=await check();assert.equal(v.verified,true);assert.equal(v.state,"newer");
 const p=join(out,"MANIFEST.json"),bytes=readFileSync(p),m=JSON.parse(bytes.toString());
 for(const bad of [{...m,product:"other"},{...m,x:1},{...m,artifacts:m.artifacts.slice(1)},{...m,artifacts:[m.artifacts[0],...m.artifacts.slice(0,3)]}]){
 const b=Buffer.from(JSON.stringify(bad));writeFileSync(p,b);writeFileSync(p+".sig",sign(null,b,privateKey).toString("base64"));await assert.rejects(check);
 }
 assert.throws(()=>parsePlatform(Buffer.from(bytes.toString().replace("{",'{ "product":"bad", '))));
 writeFileSync(p,bytes);await assert.rejects(check,/signature/);
 writeFileSync(p+".sig",sign(null,bytes,privateKey).toString("base64"));
 const file=join(out,m.artifacts.find((a:any)=>a.platform===v.platform).file);
 writeFileSync(file,"bad");await assert.rejects(check,/digest/);
 rmSync(file);symlinkSync(key,file);await assert.rejects(check);
 for(const offset of [0,156,345,2000]){
 const tar=gunzipSync(archive(Buffer.from("test")));tar[offset]=50;
 assert.throws(()=>binary(gzipSync(tar)));
 }
});

import {activate} from "../../../deploy/platform-activation.ts";
import {Books} from "../src/books.ts";
import {readlinkSync,readdirSync,chmodSync} from "node:fs";
test("controller rehearsal gates approval, verifies before switching and retains failed books on rollback",async t=>{
 const work=mkdtempSync(join(tmpdir(),"activation-")),out=join(work,"bundle"),root=join(work,"app"),dataDir=join(work,"data");
 const env={...process.env};t.after(()=>{process.env=env;chmodSync(join(root,"releases","1.2.3"),0o755);rmSync(work,{recursive:true,force:true})});
 const {privateKey,publicKey}=generateKeyPairSync("ed25519");
 const key=join(work,"key");writeFileSync(key,publicKey.export({type:"spki",format:"pem"}));process.env.OPENDYNAMICS_RELEASE_KEY=key;delete process.env.OPENDYNAMICS_INSTALL;
 for(const p of platforms){mkdirSync(join(work,p));writeFileSync(join(work,p,"opendynamics"),p)}
 build(work,out,"1.2.3","a".repeat(12),"2026-12-30T00:00:00Z",privateKey);
 const prior=join(root,"releases","1.0.0");mkdirSync(prior,{recursive:true});
 writeFileSync(join(prior,"RELEASE.json"),JSON.stringify({version:"1.0.0",commit:"b".repeat(12),released_at:"2026-12-01T00:00:00Z"}));
 symlinkSync("releases/1.0.0",join(root,"current"));
 const b=new Books(dataDir);b.addDocument(Buffer.from("%PDF-test"));b.close();
 const checked=await checkPlatform("1.0.0",out);
 let stops=0;
 const base={root,dataDir,logs:join(work,"logs"),manifest:checked.manifest_sha256!,bundle:out,service:{stop(){stops++},start(){},async answers(r:any){return r.version==="1.0.0"}}};
 await assert.rejects(activate({...base,approved:()=>false}),/unapproved/);assert.equal(stops,0);
 await assert.rejects(activate({...base,approved:()=>true}),/running again/);
 assert.equal(readlinkSync(join(root,"current")),"releases/1.0.0");
 assert(readdirSync(dataDir).some(p=>p.startsWith("books.sqlite.failed-")));
 const restored=new Books(dataDir);assert.equal(restored.documents().length,1);restored.close();
});
