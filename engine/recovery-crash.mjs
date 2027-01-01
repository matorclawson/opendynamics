import {confirmRequest} from "../apps/api/src/recovery.ts";
import {authenticator} from "../apps/api/test/authenticator.ts";
import {Devices} from "../apps/api/src/devices.ts";
import {DatabaseSync} from "node:sqlite";
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from "node:fs";
import {spawn,spawnSync} from "node:child_process";
import {once} from "node:events";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import assert from "node:assert/strict";
for(const stage of ["before","intent","revoked","replaced"]){
 const dir=mkdtempSync(join(tmpdir(),"od-intent-")),file=n=>join(dir,n);
 const port=30000+Math.floor(Math.random()*12000);
 const env={OD_TEST_BINARY:process.env.OD_TEST_BINARY,OPENDYNAMICS_PORT:String(port),OPENDYNAMICS_PREVIEW_PORT:String(port+1),PATH:dir,OD_TEST_NATIVE:"1",OPENDYNAMICS_DATA:dir};
 const run=(phase="")=>spawn(process.env.OD_NATIVE_BIN,["server"],{env:{...env,OD_TEST_RECOVERY_CRASH:phase},stdio:"ignore"});
 const url="http://127.0.0.1:"+port;
 let child,done;
 async function start(phase){
   child=run(phase);done=once(child,"exit");
   for(let i=0;i<200;i++){
     assert.equal(child.exitCode,null);
     if(await fetch(url+"/health").then(r=>r.ok,()=>false))return;
     await delay(40);
   }
   throw Error("startup timeout");
 }
 async function post(path,v,status=200){
  const r=await fetch(url+"/api/auth/"+path,{method:"POST",headers:{"x-opendynamics":"1","content-type":"application/json"},body:JSON.stringify(v),signal:AbortSignal.timeout(10000)});
  assert.equal(r.status,status);return r.json();
 }
 const read=()=>JSON.parse(readFileSync(file("passkeys.json")));
 const query=(name,sql)=>{const db=new DatabaseSync(file(name));try{return db.prepare(sql).get()}finally{db.close()}};
 try{
  const old=authenticator(),fresh=authenticator(),origin="http://localhost:"+port;
  writeFileSync(file(".native-fixture"),"disposable",{mode:0o600});
  writeFileSync(file("passkeys.json"),JSON.stringify({userId:"fixture",credentials:[{id:old.id,publicKey:old.create("x",origin).publicKey,counter:0,added:"now",name:"test"}]}),{mode:0o600});
  new Devices(dir).close();query("devices.sqlite","INSERT INTO devices VALUES('test','test','reader','fixture','now',NULL,'active')");
  await start(stage);
  const other=spawnSync(process.env.OD_NATIVE_BIN,["server"],{env:{...env,OPENDYNAMICS_PORT:String(port+2),OPENDYNAMICS_PREVIEW_PORT:String(port+3)},encoding:"utf8",timeout:5000});
  assert.equal(other.status,1);assert.match(other.stderr,/lock|blocked|WouldBlock/i);
  const req=await post("recover-start",{}),pair={secret:req.secret,token:confirmRequest(dir,req.challenge).token};
  const opt=await post("recover-options",pair);
  await assert.rejects(post("recover",{...pair,name:"new",...fresh.create(opt.challenge,origin)}),/fetch failed|socket|reset/i);
  const [exit,signal]=await done;
  if(process.env.OD_TEST_BINARY)assert.equal(exit,134);else assert.equal(signal,"SIGABRT");
  assert.equal(read().credentials[0].id,stage==="replaced"?fresh.id:old.id);
  if(stage==="intent"){
   const original=readFileSync(file("passkeys.json"));
   const changed=JSON.parse(original);changed.username="external";
   writeFileSync(file("passkeys.json"),JSON.stringify(changed));
   const conflict=spawnSync(process.env.OD_NATIVE_BIN,["server"],{env,encoding:"utf8",timeout:5000});
   assert.equal(conflict.status,1);assert.match(conflict.stderr,/conflicting/);
   assert.equal(read().username,"external");writeFileSync(file("passkeys.json"),original);
  }
  await start();
  if(stage==="before"){
    const freshOptions=await post("recover-options",pair);
    await post("recover",{...pair,name:"new",...fresh.create(freshOptions.challenge,origin)});
  }
  await post("recover-options",pair,403);
  assert.equal(read().credentials[0].id,fresh.id);
  assert.equal(read().history.length,1);
  assert.equal(query("devices.sqlite","SELECT status FROM devices").status,"revoked");
  assert.equal(query("recovery.sqlite","SELECT count(*) n FROM recovery_intent").n,0);
  child.kill();await done;await start();
  const login=await post("sign-in-options",{});
  assert.deepEqual(login.credentials,[fresh.id]);
  assert((await post("sign-in",fresh.get(login.challenge,origin))).token);
  console.log("PASS credential lease, interrupted recovery and restart",stage);
 }finally{if(child){child.kill();await done}rmSync(dir,{recursive:true,force:true})}
}
