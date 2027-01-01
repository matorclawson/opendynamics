// Destructive only inside a new temporary directory. Does not accept a data path.
import {Books} from "../../apps/api/src/books.ts";
import {DatabaseSync} from "node:sqlite";
import {mkdtempSync,readFileSync,rmSync,statSync} from "node:fs";
import {Worker,isMainThread,parentPort,workerData} from "node:worker_threads";
import {once} from "node:events";
import {tmpdir} from "node:os";
import {join} from "node:path";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
const sql=readFileSync(new URL("./0013-draft.sql",import.meta.url),"utf8");

const quantile=(xs,p)=>+xs.slice().sort((a,b)=>a-b)[Math.ceil(xs.length*p)-1].toFixed(3);
const control="SELECT count(*) AS revision FROM bank_import WHERE company_id='dreamhuggers'";
function verify(db,query){
 assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check,"ok");
 assert.equal(db.prepare("PRAGMA foreign_key_check").all().length,0);
 assert.equal(db.prepare("SELECT count(*) AS n FROM receipt").get().n,db.prepare("SELECT count(*) AS n FROM outbox").get().n);
 assert.equal(db.prepare("SELECT count(*) AS n FROM receipt r LEFT JOIN outbox o USING(device_key,request) WHERE o.hash IS NOT r.hash").get().n,0);
 assert.equal(db.prepare(query).get().revision,db.prepare("SELECT revision FROM bank_event_count").get().revision);
}
if(!isMainThread){
 const {file,flag,role,copy}=workerData;
 const db=new DatabaseSync(file,{readOnly:true});
 db.exec("PRAGMA busy_timeout=5000");
 // Use the same polling query for the trigger-cost control. Only one company here.
 const read=db.prepare(workerData.poll), times=[];
 parentPort.postMessage("ready");
 Atomics.wait(flag,0,0,30000);
 if(role==="snapshot"){
   db.prepare("VACUUM INTO ?").run(copy);
 }else{
   let prev=0;
   do{
     const start=performance.now(),n=read.get().revision;
     times.push(performance.now()-start);
     assert(n>=prev);prev=n;
     Atomics.wait(flag,0,1,1);
   }while(Atomics.load(flag,0)===1);
 }
 db.close();parentPort.postMessage(times);
}else for(const [triggers,indexed] of [[false,false],[true,false],[true,true]])for(const interval of [32,1000]){
 const query=triggers?"SELECT revision FROM stream_watermark WHERE company_id='dreamhuggers'":control;
 const poll=indexed?query:"SELECT count(*) AS revision FROM bank_import";
 const root=mkdtempSync(join(tmpdir(),"od-lab-")),file=join(root,"books.sqlite"),copy=join(root,"copy.sqlite");
 const flag=new Int32Array(new SharedArrayBuffer(4));
 const workers=[];
 try{
   const b=new Books(root);
   b.agentWrite("seat","device","fixture",b.agentVersion(),"seed","seed-hash",()=>true);
   b.close();
   const db=new DatabaseSync(file);
   db.exec("PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000");
   db.exec("WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<100000) INSERT INTO bank_import SELECT 'dreamhuggers',printf('%064d',i),x'01','now' FROM ids");
   db.prepare("ATTACH DATABASE ? AS prior").run(join(root,"operations.sqlite"));
   db.exec("BEGIN IMMEDIATE;"+sql+"ROLLBACK");
   assert.equal(db.prepare("SELECT count(*) n FROM sqlite_schema WHERE name='receipt'").get().n,0);
   const start=performance.now();
   db.exec("BEGIN IMMEDIATE;"+sql);
   for(const table of ["receipt","outbox"])for(const [a,b] of [["prior","main"],["main","prior"]])
     assert(!db.prepare("SELECT * FROM "+a+"."+table+" EXCEPT SELECT * FROM "+b+"."+table).get());
   if(!triggers)for(const {name} of db.prepare("SELECT name FROM sqlite_schema WHERE type='trigger' AND (name GLOB 'bump_*' OR name='seed_company')").all())db.exec("DROP TRIGGER "+name);
   db.exec("COMMIT; DETACH DATABASE prior");
   const migrationMs=+(performance.now()-start).toFixed(3);
   assert.equal(db.prepare("PRAGMA journal_mode=WAL").get().journal_mode,"wal");
   db.exec("PRAGMA wal_autocheckpoint="+interval);
   verify(db,query);
   const results=[],ready=[];
   for(const role of ["read","read","read","read","snapshot"]){
     const w=new Worker(new URL(import.meta.url),{workerData:{role,file,copy,flag,poll}});
     workers.push(w);ready.push(once(w,"message").then(()=>{results.push(once(w,"message"))}));
   }
   await Promise.all(ready);
   const bank=db.prepare("INSERT INTO bank_import VALUES('dreamhuggers',?,?,'now')");
   const receipt=db.prepare("INSERT INTO receipt VALUES('seat','device',?,'import',?,'','{}','now')");
   const outbox=db.prepare("INSERT INTO outbox(device_key,request,hash) VALUES('device',?,?)");
   const times=[];let peak=0;
   for(let i=0;i<300;i++){
     if(i===0){Atomics.store(flag,0,1);Atomics.notify(flag,0)}
     const req=String(i),raw=Buffer.from(req+","+("vendor,".repeat(600))),hash=createHash("sha256").update(raw).digest("hex");
     const t=performance.now();
     db.exec("BEGIN IMMEDIATE");
     bank.run(hash,raw);receipt.run(req,hash);outbox.run(req,hash);db.exec("COMMIT");
     times.push(performance.now()-t);peak=Math.max(peak,statSync(file+"-wal").size);
   }
   Atomics.store(flag,0,2);Atomics.notify(flag,0);
   const reads=(await Promise.all(results)).flat(2);
   assert.equal(db.prepare(query).get().revision,100300);
   verify(db,query);db.close();
   const backup=new DatabaseSync(copy,{readOnly:true});verify(backup,query);
   const snapshotRevision=backup.prepare(query).get().revision;
   assert.equal(backup.prepare("SELECT count(*) n FROM receipt").get().n,snapshotRevision-99999);
   backup.close();
   console.log(JSON.stringify({triggers,indexed,interval,migrationMs,reads:reads.length,readP99:quantile(reads,.99),writes:times.length,writeP50:quantile(times,.5),writeP99:quantile(times,.99),peakWalBytes:peak,snapshotRevision}));
 }finally{await Promise.all(workers.map(w=>w.terminate()));rmSync(root,{recursive:true,force:true})}
}
