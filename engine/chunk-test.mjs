// Test transport only. Use the ephemeral fixture's host identity after shutdown.
import {createServer} from "node:http";
import {createPrivateKey,sign,createHash} from "node:crypto";
import {readFileSync,existsSync} from "node:fs";
import {once} from "node:events";
import {join} from "node:path";
import {spawn} from "node:child_process";
import assert from "node:assert/strict";
export async function chunkTest({data,bin,p,port,out,env}){
 const key=createPrivateKey({key:readFileSync(join(data,"host_identity.ed25519")),format:"der",type:"pkcs8"});
 const bytes=readFileSync(out),size=bytes.length,hash=createHash("sha256").update(bytes).digest("hex");
 let mode;
 const fixture=createServer((req,res)=>{
   req.resume();
   const meta=req.headers["x-od-command"];
   const proof=(...parts)=>sign(null,Buffer.from(parts.join("\n")),key).toString("base64");
   res.setHeader("content-type","application/zip");
   res.setHeader("x-content-sha256",hash);
   const sig="v2."+proof("ac.zeo.opendynamics.pack.v2",meta,200,size,hash);
   res.setHeader("x-od-response",mode==="legacy"?proof("ac.zeo.opendynamics.response.v1",meta,200,hash):mode==="duplicate"?[sig,sig]:sig);
   if(mode!=="missing")res.setHeader("x-od-response-bytes",size+Number(mode==="changed"));
   if(mode==="joined")res.setHeader("x-od-response-bytes",size+", "+size);
   if(mode==="padded")res.setHeader("x-od-response-bytes","0"+size);
   res.write(bytes.subarray(0,10));
   const tail=Buffer.from(bytes.subarray(10));
   if(mode==="corrupt")tail[0]^=1;
   res.end(mode==="short"?tail.subarray(1):mode==="long"?Buffer.concat([tail,Buffer.alloc(1)]):tail);
 });
 fixture.listen(port,"127.0.0.1");
 await once(fixture,"listening");
 try{
   for(mode of ["valid","short","long","corrupt","changed","missing","legacy","duplicate","joined","padded"]){
     const path=out+"."+mode;
     const cli=spawn(bin,["reports","pack","--from","2026-01-01","--to","2026-12-31","--out",path,"--profile",p,"--json"],{env,stdio:["ignore","ignore","inherit"]});
     assert.equal((await once(cli,"exit"))[0],mode==="valid"?0:6,mode);
     if(mode==="valid")assert.deepEqual(readFileSync(path),bytes);
     else assert(!existsSync(path));
   }
   console.log("PASS chunked ZIP, short, extra, corrupt, changed/missing sizes, legacy, duplicate and noncanonical headers");
 }finally{fixture.close()}
}
