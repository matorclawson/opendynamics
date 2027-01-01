import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {generateKeyPairSync,sign,randomBytes} from "node:crypto";
import {Devices,digest} from "../src/devices.ts";
import {Books} from "../src/books.ts";
test("pair finish retry, signature binding, durable replay window, expiry and revocation",t=>{
 const root=mkdtempSync(join(tmpdir(),"od-device-"));
 let now=Date.now(),d=new Devices(root,()=>now);
 const books=new Books(root);
 t.after(()=>{books.close();d.close();rmSync(root,{recursive:true,force:true})});
 const {privateKey,publicKey}=generateKeyPairSync("ed25519"),origin="https://books.example.com";
 const key=Buffer.from(publicKey.export({format:"jwk"}).x!,"base64url");
 const input={device_id:"seat",role:"reader",pubkey_b64:key.toString("base64"),client_version:"1"};
 const p=d.start(input,origin),id=p.enrollment_id;
 const {code_2}=d.approve(p.request_code,origin,{confirm(){},sessionCheck:()=>()=>true} as any,{} as any,{},origin);
 const sig=(msg:string)=>sign(null,Buffer.from(msg),privateKey).toString("base64");
 const finish={enrollment_id:id,code_2,sig:sig("ac.zeo.opendynamics.pair.v1"+id+code_2+origin)};
 assert.throws(()=>d.finish({...finish,code_2:"bad"},origin));assert.throws(()=>d.finish(finish,"other"));
 assert.deepEqual(d.finish(finish,origin),d.finish(finish,origin));assert.equal(d.list().length,1);
 const request=()=>{
  const m=Buffer.from(JSON.stringify({command:"status",options:{},key:digest(key),nonce:randomBytes(24).toString("base64"),time:String(Math.floor(now/1000))})).toString("base64");
  const s=sig(["ac.zeo.opendynamics.request.v1",origin,"POST","/api/agent",m,digest("")].join("\n"));
  return (body="")=>d.execute(books,origin,m,s,Buffer.from(body),{});
 };
 const r=request();assert.throws(()=>r("changed"));r();assert.throws(()=>r(),/replayed/);
 d.close();d=new Devices(root,()=>now);assert.throws(()=>r(),/replayed/);
 const stale=request(),pending=d.start({...input,device_id:"another"},origin);now+=300001;
 assert.throws(()=>d.inspect(pending.request_code,origin));assert.throws(()=>stale());
 d.revoke(digest(key));d.close();d=new Devices(root,()=>now);assert.throws(()=>request()());
});

import {chmodSync,unlinkSync,writeFileSync} from "node:fs";
import {DatabaseSync} from "node:sqlite";
import {backup,restore} from "../src/backup.ts";

test("host key survives restart and refuses unsafe permissions, substitution and loss",t=>{
 const root=mkdtempSync(join(tmpdir(),"od-pin-"));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const key=join(root,"host_identity.ed25519");
 let registry=new Devices(root);
 const expected=registry.response("nonce",200,digest("body"));registry.close();
 registry=new Devices(root);
 assert.equal(registry.response("nonce",200,digest("body")),expected);
 assert.notEqual(registry.response("nonce",409,digest("body")),expected);
 registry.close();
 chmodSync(key,0o644);assert.throws(()=>new Devices(root),/unsafe/);
 chmodSync(key,0o600);
 writeFileSync(key,generateKeyPairSync("ed25519").privateKey.export({format:"der",type:"pkcs8"}));
 assert.throws(()=>new Devices(root),/changed/);
 unlinkSync(key);assert.throws(()=>new Devices(root),/missing/);
});

for(const file of ["books.sqlite","operations.sqlite"])test("agent and backup refuse WAL on "+file,t=>{
 const root=mkdtempSync(join(tmpdir(),"od-wal-"));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 let books=new Books(root);
 books.agentWrite("seat","key","test",books.agentVersion(),"one","hash",()=>true);
 books.close();
 const db=new DatabaseSync(join(root,file));db.exec("PRAGMA journal_mode=WAL");db.close();
 books=new Books(root);
 try{
  assert.throws(()=>books.agentWrite("seat","key","test",books.agentVersion(),"two","other",()=>assert.fail()),/rollback journaling/);
  assert.throws(()=>backup(root,join(root,"copy")),/rollback journaling/);
 }finally{books.close()}
});

test("restored books remember required receipts across reopen",t=>{
 const root=mkdtempSync(join(tmpdir(),"od-ops-"));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const books=new Books(root);
 books.agentWrite("seat","key","test",books.agentVersion(),"one","hash",()=>true);
 const copy=join(root,"copy"),back=join(root,"back");
 backup(root,copy);restore(copy,back);books.close();
 unlinkSync(join(back,"operations.sqlite"));
 assert.throws(()=>backup(back,join(root,"bad")),/missing receipt/);
 const reopened=new Books(back);
 try{assert.throws(()=>reopened.agentWrite("seat","key","test",reopened.agentVersion(),"one","hash",()=>assert.fail()),/missing receipt/)}
 finally{reopened.close()}
});

test("cached versions observe external inserts below the maximum rowid and local writes",t=>{
 const root=mkdtempSync(join(tmpdir(),"od-cache-")), books=new Books(root);
 const db=new DatabaseSync(join(root,"books.sqlite"));
 t.after(()=>{db.close();books.close();rmSync(root,{recursive:true,force:true})});
 const insert=db.prepare("INSERT INTO bank_import(rowid,company_id,sha256,source,imported_at) VALUES(?,'dreamhuggers',printf('%064d',?),x'01','now')");
 insert.run(100,1);
 const bank=books.bankVersion(),global=books.agentVersion();
 assert.equal(books.bankVersion(),bank);
 insert.run(50,2);
 assert.equal(db.prepare("SELECT max(rowid) AS high FROM bank_import").get()!.high,100);
 const second=books.bankVersion(),changed=books.agentVersion();
 assert.notEqual(second,bank);
 assert.notEqual(changed,global);
 books.addDocument(Buffer.from("%PDF-1.4\nx"));
 assert.equal(books.bankVersion(),second);
 assert.notEqual(books.agentVersion(),changed);
});

test("status pins one WAL snapshot across a sibling commit, then observes the new version",t=>{
 const root=mkdtempSync(join(tmpdir(),"od-wal-")), books=new Books(root);
 const db=new DatabaseSync(join(root,"books.sqlite"));
 t.after(()=>{books.close();db.close();rmSync(root,{recursive:true,force:true})});
 db.exec("PRAGMA journal_mode=WAL");
 const before=books.agentStatus();
 const read=books["readBank"].bind(books);
 let once=true;
 books["readBank"]=(stamp?:string)=>{
   if(once){
     once=false;
     db.exec("INSERT INTO bank_import VALUES('dreamhuggers',printf('%064d',3),x'01','now')");
   }
   return read(stamp);
 };
 assert.deepEqual(books.agentStatus(),before);
 db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
 const after=books.agentStatus();
 assert.notEqual(after.book_version,before.book_version);
 assert.notEqual(after.bank_stream_version,before.bank_stream_version);
});
