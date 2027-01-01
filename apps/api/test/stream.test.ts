import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,readdirSync,rmSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {ServerResponse,IncomingMessage} from "node:http";
import {Socket} from "node:net";
import {streamPack} from "../src/stream.ts";

test("export admission is bounded and failed jobs release all slots",async t=>{
 const dir=mkdtempSync(join(tmpdir(),"od-exports-")),before=process.env.OD_EXECUTABLE;
 process.env.OD_EXECUTABLE="/usr/bin/false";
 t.after(()=>{
   if(before===undefined)delete process.env.OD_EXECUTABLE;
   else process.env.OD_EXECUTABLE=before;
   rmSync(dir,{recursive:true,force:true});
 });
 const res=new ServerResponse(new IncomingMessage(new Socket()));
 const run=()=>streamPack(res,dir,"2026-01-01","2026-01-31");
 const jobs=Array.from({length:4},()=>assert.rejects(run(),{status:422}));
 await assert.rejects(run(),{status:503});
 assert.match(String(res.getHeader("retry-after")),/^[1-4]$/);
 await Promise.all(jobs);
 await assert.rejects(run(),{status:422});
 assert.deepEqual(readdirSync(dir),[]);
});
