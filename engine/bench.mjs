// Run against a dedicated synthetic fixture only. Both timings include engine startup and verification.
import {Books} from "../apps/api/src/books.ts";
import {spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import assert from "node:assert/strict";
const dir=process.argv[2];
if(process.argv[3]==="node"){
 const b=new Books(dir);
 process.stdout.write(b.accountantPack("2026-01-01","2026-12-31"));
 b.close();
}else{
 const times={node:[],rust:[]};
 let digest;
 for(let i=0;i<6;i++)for(const mode of i%2?["rust","node"]:["node","rust"]){
 const start=performance.now();
 const args=mode==="node"?[process.execPath,[import.meta.filename,dir,"node"]]:["./target/release/opendynamics",["pack",dir,"2026-01-01","2026-12-31"]];
 const result=spawnSync(...args,{maxBuffer:200_000_000});
 const elapsed=Math.round(performance.now()-start);
 assert.equal(result.status,0,result.stderr.toString());
 const hash=createHash("sha256").update(result.stdout).digest("hex");
 digest??=hash;assert.equal(digest,hash);
 console.log(i,mode,elapsed,result.stdout.length,hash);
 if(i)times[mode].push(elapsed);
 }
 for(const [name,samples] of Object.entries(times))console.log(name,"median ms",samples.sort((a,b)=>a-b)[2]);
}
