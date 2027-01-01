// Linux profiling utility. Use a synthetic recovery request only. No token logging.
import {spawnSync} from "node:child_process";
import {mkdtempSync,rmSync,existsSync} from "node:fs";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {fileURLToPath} from "node:url";
import assert from "node:assert/strict";
import {openRequest} from "../../apps/api/src/recovery.ts";
const main=fileURLToPath(new URL("../../apps/api/src/main.ts",import.meta.url));
const preload=fileURLToPath(new URL("./startup-hook.mjs",import.meta.url));
for (const mode of ["bad-origin","bad-code","confirmed"]){
 const samples=[];
 for(let i=0;i<6;i++){
  const dir=mkdtempSync(join(tmpdir(),"od-startup-"));
  try{
   const env={...process.env,OPENDYNAMICS_DATA:dir};
   delete env.OPENDYNAMICS_URL;delete env.OPENDYNAMICS_PREVIEW_URL;
   if(mode==="bad-origin")env.OPENDYNAMICS_URL="https://example.invalid";
   const args=mode==="bad-origin"?[]:["auth","reset",mode==="bad-code"?"nothing":openRequest(dir,"fixture").challenge];
   if(process.env.SYNC_PROBE)env.LD_PRELOAD=resolve(process.env.SYNC_PROBE);
   const t=performance.now();
   const r=spawnSync(process.execPath,["--import",preload,main,...args],{env,encoding:"utf8",timeout:20000});
   const elapsed=performance.now()-t;
   if(r.status===null)console.error({mode,i,elapsed,signal:r.signal,error:r.error?.code,markers:r.stderr.split("\n").filter(l=>l.startsWith("OD_"))});
   assert.equal(r.status,mode==="confirmed"?0:1,r.stderr);
   assert(!existsSync(join(dir,"books.sqlite")));
   const row=JSON.parse(r.stderr.match(/OD_PHASE (.*)/)[1]);
   samples.push({...row,wall_ms:+elapsed.toFixed(2),syncs:Number(r.stderr.match(/sync calls (\d+)/)?.[1]??-1)});
  }finally{rmSync(dir,{force:true,recursive:true})}
 }
 console.log(JSON.stringify({mode,samples}));
}
