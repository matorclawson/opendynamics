// Synthetic read-path measurement. Includes real bank queries and classification.
import {Books} from "../../apps/api/src/books.ts";
import {mkdtempSync,rmSync} from "node:fs";
import {DatabaseSync} from "node:sqlite";
import {tmpdir} from "node:os";
import {join} from "node:path";
import assert from "node:assert/strict";
const root=mkdtempSync(join(tmpdir(),"od-fees-"));
const b=new Books(root);
const prepare=DatabaseSync.prototype.prepare;
let loads=0,bytes=0;
try {
 for(let i=0;i<4;i++){
  const rows=Array.from({length:250},(_,j)=>[i+"-"+j,"2026-05-01","COMPLETED","Vendor",-10,"0.00","GBP","X".repeat(2048)].join(","));
  const data=Buffer.from("ID,Date completed (UTC),State,Description,Amount,Fee,Payment currency,Metadata\n"+rows.join("\n")+"\n");
  bytes+=data.length;
  b.importRevolut(data);
 }
 DatabaseSync.prototype.prepare=function(sql){if(sql.startsWith("SELECT source FROM bank_import"))loads++;return prepare.call(this,sql)};
 const times=[];
 for(let i=0;i<6;i++){
  const start=performance.now(),prior=loads;
  const rows=b.bankTransactions();
  times.push({ms:+(performance.now()-start).toFixed(2),source_reads:loads-prior});
  assert.equal(rows.length,1000);
  assert(rows.every(r=>r.fee==="0.00"));
 }
 console.log(JSON.stringify({bytes,rows:1000,times}));
} finally {DatabaseSync.prototype.prepare=prepare;b.close();rmSync(root,{recursive:true,force:true})}
