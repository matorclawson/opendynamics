import {confirmRequest} from "../apps/api/src/recovery.ts";
import {writeFileSync,mkdtempSync,readFileSync,rmSync} from "node:fs";
import {spawn} from "node:child_process";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {once} from "node:events";
import {setTimeout as delay} from "node:timers/promises";
import assert from "node:assert/strict";
const cases=JSON.parse(readFileSync(new URL("./http-cases.json",import.meta.url)));
const binary=process.env.OD_BIN??resolve(process.env.CARGO_TARGET_DIR??"target","debug/opendynamics");
import {authenticator} from "../apps/api/test/authenticator.ts";
const native=process.env.OD_NATIVE_BIN;
async function run(cmd,args,enrolled=false,rust=false){
 const dir=mkdtempSync(join(tmpdir(),"od-http-")), port=33000+Math.floor(Math.random()*10000);
 const env={...process.env,OPENDYNAMICS_DATA:dir,OPENDYNAMICS_PORT:String(port),OPENDYNAMICS_PREVIEW_PORT:String(port+1)};
 const key=authenticator();
 delete env.OD_TEST_NATIVE;
 if(rust){writeFileSync(join(dir,".native-fixture"),"disposable",{mode:0o600});env.OD_TEST_NATIVE="1";env.PATH=dir;}
 if(enrolled){
   const credential=key.create("fixture","http://localhost:"+port);


   writeFileSync(join(dir,"passkeys.json"),JSON.stringify({userId:"test",credentials:[{id:key.id,publicKey:credential.publicKey,counter:0,name:"fixture",added:"now"}]}),{mode:0o600});
 }
 const child=spawn(cmd,[...args,"server"],{env,stdio:["ignore","ignore","inherit"]});
 const done=once(child,"exit");
 const url=surface=>"http://127.0.0.1:"+(port+Number(surface==="originals"));
 try{
   for(let i=0;i<150;i++){
     assert.equal(child.exitCode,null);
     if(await fetch(url("app")+"/health").then(r=>r.ok,()=>false))break;
     await delay(40);
   }
   if(enrolled){
     const auth=async(name,body,status=200)=>{
       const r=await fetch(url("app")+"/api/auth/"+name,{method:"POST",headers:{"x-opendynamics":"1","content-type":"application/json"},body:JSON.stringify(body),signal:AbortSignal.timeout(5000)});
       const value=await r.json();assert.equal(r.status,status,JSON.stringify(value));return value;
     };
     const challenge=async()=>{
       const v=await auth("sign-in-options",{});
       assert.equal(v.rpId,"localhost");assert.deepEqual(v.credentials,[key.id]);return v.challenge;
     };
     const origin="http://localhost:"+port;
     for(const over of [{origin:"https://other.invalid"},{rp:"other.invalid"},{type:"webauthn.create"},{flags:1},{flags:4},{challenge:"unissued"}]){
       await auth("sign-in",key.get(await challenge(),origin,over),403);
     }
     const proof=key.get(await challenge(),origin,{counter:7});
     const {token}=await auth("sign-in",proof);
     await auth("sign-in",proof,403);
     await auth("sign-in",key.get(await challenge(),origin,{counter:7}),403);
     assert.equal(JSON.parse(readFileSync(join(dir,"passkeys.json"))).credentials[0].counter,7);
     for(const [value,ok] of [[token,true],[token+"a",false]]){
       const result=await fetch(url("app")+"/api/auth",{headers:{authorization:"Bearer "+value}});
       assert.equal((await result.json()).signedIn,ok);
     }
     const headers={authorization:"Bearer "+token,"x-opendynamics":"1","content-type":"application/json"};
     const signedOut=await fetch(url("app")+"/api/auth/sign-out",{method:"POST",headers,body:"{}"});
     assert.equal(signedOut.status,200);
     assert.equal((await (await fetch(url("app")+"/api/auth",{headers})).json()).signedIn,false);
     const waiting=await auth("recover-start",{});
     const pair={secret:waiting.secret,token:confirmRequest(dir,waiting.challenge).token};
     await auth("recover-options",{...pair,secret:"wrong"},403);
     const options=await auth("recover-options",pair);
     const next=authenticator();
     const reset={...pair,...next.create(options.challenge,origin),name:"replacement"};
     const recovered=await auth("recover",reset);assert(recovered.token);
     await auth("recover",reset,403);
     const stored=JSON.parse(readFileSync(join(dir,"passkeys.json")));
     assert.deepEqual(stored.credentials.map(x=>x.id),[next.id]);
     assert.equal(stored.history.at(-1).event,"sign-in recovered from the machine");
     return;
   }
   const results=[];
   for(const [surface,method,path,status,fields,headers,body] of cases){
     const r=await fetch(url(surface)+path,{method,headers,body,redirect:"manual",signal:AbortSignal.timeout(5000)});
     const value=await r.json();
     assert.equal(r.status,status,JSON.stringify([surface,path,value]));
     const selected=Object.fromEntries(Object.keys(fields).map(k=>[k,value[k]]));
     assert.deepEqual(selected,fields,path);
     for(const [key,expected] of [["cache-control","no-store"],["x-content-type-options","nosniff"],["referrer-policy","no-referrer"]])assert.equal(r.headers.get(key),expected);
     results.push([r.status,r.headers.get("content-type"),selected]);
   }
   return results;
 }finally{child.kill();await done;rmSync(dir,{recursive:true,force:true})}
}
const source=[process.execPath,["../apps/api/src/cli.ts"]];
const reference=await run(...source);
await run(...source,true);
for(const [cmd,rust] of [[binary,false],...(native?[[native,true]]:[])]){
 assert.deepEqual(reference,await run(cmd,[],false,rust));
 await run(cmd,[],true,rust);
 console.log("PASS",cases.length,"dual-port HTTP cases and ES256 login, origin, RP, flags, replay, persistent counter, recovery, session and logout checks against",rust?"native Rust":"compatibility binary");
}
