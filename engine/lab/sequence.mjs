// Run the actual application operations on disposable connections across DDL.
import {Books} from "../../apps/api/src/books.ts";
import {DatabaseSync} from "node:sqlite";
import {mkdtempSync,readFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import assert from "node:assert/strict";
const root=mkdtempSync(join(tmpdir(),"od-watermark-"));
const b=new Books(root),db=new DatabaseSync(join(root,"books.sqlite"));
try{
 b.agentWrite("seat","device","fixture",b.agentVersion(),"seed","seed-hash",()=>true);
 db.prepare("ATTACH DATABASE ? AS prior").run(join(root,"operations.sqlite"));
 db.exec("BEGIN IMMEDIATE;"+readFileSync(new URL("./0013-draft.sql",import.meta.url),"utf8")+"COMMIT");
 const check=n=>{
   for(const table of ["stream_watermark","bank_event_count"])
     assert.equal(db.prepare("SELECT revision FROM "+table+" WHERE company_id='dreamhuggers'").get().revision,n);
 };
 check(0);
 db.exec("BEGIN IMMEDIATE; INSERT INTO bank_import VALUES('dreamhuggers',printf('%064d',1),x'01','now'); ROLLBACK");
 check(0);
 const {id}=b.addDocument(Buffer.from("%PDF-1.4\nfixture"));
 b.review(id,{vendor:"Vendor",number:"one",date:"2026-01-01",currency:"GBP",amount:"12.34",expenseAccount:"office"});
 b.post(id,1n);check(0);
 const csv=Buffer.from("ID,Date completed (UTC),State,Description,Amount,Fee,Payment currency\np,2026-01-03,COMPLETED,Vendor,-12.34,0,GBP\n");
 b.importRevolut(csv);check(2);b.importRevolut(csv);check(2);
 b.match(id,"p",1n);check(3);
 b.unmatch(id,"2026-01-04");check(4);
 console.log("PASS 0013 lab rollback, independent posting, import/retry, match and undo against event counts");
}finally{db.close();b.close();rmSync(root,{recursive:true,force:true})}
