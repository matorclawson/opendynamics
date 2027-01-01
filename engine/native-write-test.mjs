// No production paths, enrollments or secrets. Node is the independent oracle.
import {connect} from "node:net";
import {Books} from "../apps/api/src/books.ts";
import {Devices} from "../apps/api/src/devices.ts";
import {authenticator} from "../apps/api/test/authenticator.ts";
import {createHash,generateKeyPairSync,createPrivateKey,createPublicKey,randomBytes,sign,verify} from "node:crypto";
import {chmodSync,mkdtempSync,readFileSync,writeFileSync,rmSync} from "node:fs";
import {DatabaseSync} from "node:sqlite";
import {join} from "node:path";
import {once} from "node:events";
import {spawn} from "node:child_process";
import {tmpdir} from "node:os";
import {setTimeout as delay} from "node:timers/promises";
import assert from "node:assert/strict";
const dir=mkdtempSync(join(tmpdir(),"od-writes-")),file=name=>join(dir,name);
const port=31000+Math.floor(Math.random()*10000),origin="http://127.0.0.1:"+port;
const hash=x=>createHash("sha256").update(x).digest("hex");
const keys=generateKeyPairSync("ed25519"),pub=keys.publicKey.export({format:"der",type:"spki"}).subarray(-32);
const key=hash(pub);
let child,done,host;
const sockets=[];
async function start(){
 child=spawn(process.env.OD_NATIVE_BIN,["server"],{env:{OD_TEST_BINARY:process.env.OD_TEST_BINARY,PATH:dir,OD_TEST_NATIVE:"1",OPENDYNAMICS_PORT:String(port),OPENDYNAMICS_PREVIEW_PORT:String(port+1),OPENDYNAMICS_DATA:dir},stdio:["ignore","ignore","inherit"]});
 done=once(child,"exit");
 for(let i=0;i<200;i++){
   assert.equal(child.exitCode,null);
   if(await fetch(origin+"/health").then(r=>r.ok,()=>false))return;
   await delay(40);
 }
 throw Error("server timeout");
}
function request(command,options,body=""){
 const body_sha256=hash(body);
 const meta=Buffer.from(JSON.stringify({body_sha256,command,options,key,nonce:randomBytes(24).toString("base64"),time:String(Math.floor(Date.now()/1000))})).toString("base64");
 const signed=["ac.zeo.opendynamics.request.v1",origin,"POST","/api/agent",meta,body_sha256].join("\n");
 const proof=sign(null,Buffer.from(signed),keys.privateKey).toString("base64");
 return async(status=200)=>{
 if(status==="pause"){
   const sock=connect(port,"127.0.0.1");sockets.push(sock);await once(sock,"connect");
   sock.write(["POST /api/agent HTTP/1.1","Host: 127.0.0.1:"+port,"Content-Length: 0","x-opendynamics: 1","x-od-command: "+meta,"x-od-proof: "+proof,"",""].join("\r\n"));
   let data=Buffer.alloc(0);
   while(!data.includes("\r\n\r\n")){
     const [chunk]=await once(sock,"data",{signal:AbortSignal.timeout(30000)});
     data=Buffer.concat([data,chunk]);
   }
   sock.pause();
   const headers=data.toString("latin1").split("\r\n\r\n")[0];
   assert.match(headers,/^HTTP\/1.1 200/);assert(Number(headers.match(/content-length: (\d+)/i)[1])>7000000);
   return sock;
 }
 const r=await fetch(origin+"/api/agent",{method:"POST",headers:{"x-opendynamics":"1","x-od-command":meta,"x-od-proof":proof},body,signal:AbortSignal.timeout(30000)});
 const bytes=Buffer.from(await r.arrayBuffer());
 assert.equal(r.status,status,command+" "+bytes.subarray(0,160));
 if(status===403||status===503)return;
 const pack=command==="reports pack"&&status===200;
 let sig=r.headers.get("x-od-response");
 if(pack){
   assert.equal(r.headers.get("x-od-response-bytes"),String(bytes.length));
   assert.equal(r.headers.get("x-content-sha256"),hash(bytes));
   assert(sig.startsWith("v2."));sig=sig.slice(3);
 }
 const message=[pack?"ac.zeo.opendynamics.pack.v2":"ac.zeo.opendynamics.response.v1",meta,status,...(pack?[bytes.length]:[]),hash(bytes)].join("\n");
 assert(verify(null,Buffer.from(message),host,Buffer.from(sig,"base64")));
 return pack?bytes:JSON.parse(bytes);
 };
}
const b=new Books(dir);
try{
 const auth=authenticator();
 writeFileSync(file(".native-fixture"),"disposable",{mode:0o600});
 writeFileSync(file("passkeys.json"),JSON.stringify({userId:"fixture",credentials:[{id:auth.id,publicKey:auth.create("x","x").publicKey,counter:0,added:"now",name:"fixture"}]}),{mode:0o600});
 new Devices(dir).close();
 host=createPublicKey(createPrivateKey({key:readFileSync(file("host_identity.ed25519")),format:"der",type:"pkcs8"}));
 const devices=new DatabaseSync(file("devices.sqlite"));
 devices.prepare("INSERT INTO devices VALUES(?,'fixture','reader',?,'now',NULL,'active')").run(key,pub.toString("base64"));
 const {id}=b.addDocument(Buffer.concat([Buffer.from("%PDF-1.4\nfixture"),Buffer.alloc(7*1024*1024,65)]));
 b.review(id,{vendor:"Example",number:"123",date:"2026-01-01",currency:"GBP",amount:"100.00",expenseAccount:"office"});
 b.agentWrite("seed","seed","test",b.agentVersion(),"seed","seed",()=>true);
 for(const f of ["operations.sqlite","books.sqlite"])chmodSync(file(f),0o600);
 await start();
 const expected=b.agentVersion(),options={"expected-version":expected,"request-id":"p1"};
 const payload=JSON.stringify({document_id:id,review_version:1,currency:"GBP",amount_minor:"10000"});
 const post=()=>request("entries post",options,payload);
 await post()(403);
 devices.exec("UPDATE devices SET role='bookkeeper'");
 const onceOnly=post();
 const replies=await Promise.all([onceOnly(),...Array.from({length:11},()=>post()())]);
 for(const r of replies)assert.deepEqual(r,replies[0]);
 console.log("PASS twelve concurrent signed requests share one durable result");
 assert.equal(replies[0].book_version,b.agentVersion());
 await onceOnly(403);
 await request("entries post",options,payload+" ")(409);
 child.kill();await done;await start();
 await onceOnly(403);assert.deepEqual(await post()(),replies[0]);
 const bank=(version,fee)=>request("bank import",{"expected-version":version,"request-id":"i1"},"ID,Date completed (UTC),State,Description,Amount,Fee,Payment currency\na,2026-01-02,COMPLETED,Example,-100.15,"+fee+",GBP\n");
 await bank(expected,"0.15")(409);
 await bank(b.agentVersion(),"")(422);
 const v=b.agentVersion();
 const paused=await Promise.all(Array.from({length:4},()=>request("reports pack",{from:"2026-01-01",to:"2026-01-31"})("pause")));
 const slow=connect(port,"127.0.0.1");sockets.push(slow);await once(slow,"connect");
 slow.write("GET /health HTTP/1.1\r\nHost: 127.0.0.1:"+port+"\r\n");
 const closed=once(slow,"close",{signal:AbortSignal.timeout(12000)});
 slow.resume();
 const startMs=performance.now();
 const ping=await fetch(origin+"/health",{signal:AbortSignal.timeout(5000)});assert.equal(ping.status,200);await ping.text();
 const healthMs=performance.now()-startMs;
 const imported=await bank(v,"0.15")();
 assert(paused.every(s=>!s.destroyed&&s.bytesRead<1000000));
 console.log("PASS four stalled >7 MB responses, health and signed import",JSON.stringify({health_ms:healthMs,total_ms:performance.now()-startMs}));
 for(const s of paused)s.destroy();
 await closed;
 console.log("PASS incomplete header timeout");
 assert.deepEqual(imported.result,{added:1,unchanged:0});assert.equal(imported.book_version,b.agentVersion());
 assert.deepEqual(b.importRevolut(Buffer.from("ID,Date completed (UTC),State,Description,Amount,Fee,Payment currency\na,2026-01-02,COMPLETED,Example,-100.15,0.15,GBP\n")),{added:0,unchanged:1});
 const range={from:"2026-01-01",to:"2026-01-31"};
 const pack=await request("reports pack",range)();
 assert(pack.equals(b.accountantPack(range.from,range.to)));
 const ops=new DatabaseSync(file("operations.sqlite"),{readOnly:true});
 for(const table of ["receipt","outbox"])assert.equal(ops.prepare("SELECT count(*) n FROM "+table+" WHERE device_key=?").get(key).n,2);
 ops.close();
 const mixed="ID,Date completed (UTC),State,Description,Amount,Fee,Payment currency\nb,,PENDING,Pending,-10.00,,GBP\nc,2026-01-02,REVERTED,Returned,-10.00,,GBP\nd,2026-01-02,COMPLETED,Zero,-10.00,0.00,GBP\n";
 const inserted=await request("bank import",{"expected-version":b.agentVersion(),"request-id":"mix"},mixed)();
 assert.equal(inserted.result.added,3);
 const rows=b.bankTransactions();
 assert.equal(rows.find(x=>x.id==="b").fee,null);assert.equal(rows.find(x=>x.id==="c").fee,null);
 assert.equal(rows.find(x=>x.id==="d").fee,"0.00");
 const retryPack=request("reports pack",range);
 const mixedPack=await retryPack();assert(mixedPack.equals(b.accountantPack(range.from,range.to)));
 await retryPack(403);
 devices.exec("UPDATE devices SET status='revoked'");await post()(403);devices.close();
 console.log("PASS native signed device roles, nonce, concurrent retry, restart, stale CAS, receipt/outbox, bank import, v2 ZIP byte parity and revocation");
}finally{for(const s of sockets)s.destroy();if(child){child.kill();await done}b.close();rmSync(dir,{recursive:true,force:true})}
