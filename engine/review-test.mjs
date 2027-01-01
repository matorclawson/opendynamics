import {createHash} from "node:crypto";
import {Books} from "../apps/api/src/books.ts";
import {DatabaseSync} from "node:sqlite";
import {spawnSync} from "node:child_process";
import {mkdtempSync,rmSync,writeFileSync} from "node:fs";
import {join,resolve} from "node:path";
import {tmpdir} from "node:os";
import assert from "node:assert/strict";
const bin=resolve(process.env.CARGO_TARGET_DIR??"target","debug/opendynamics");
const root=mkdtempSync(join(tmpdir(),"od-review-"));
const b=new Books(root);
try{
 const d=new DatabaseSync(join(root,"books.sqlite"));
 d.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
 for(let i=0;i<400;i++){
   const code=String(8000+i);
   d.prepare("INSERT INTO account VALUES('dreamhuggers',?,?,?,'expense')").run(code,code,"Bucket "+code);
   d.prepare("INSERT INTO journal_line VALUES('dreamhuggers','wide',?,?,?,?)").run(i+1,code,i%2,1-i%2);
 }
 d.exec("INSERT INTO journal_entry VALUES('dreamhuggers','wide',1,'GBP','2026-01-01','wide',NULL); COMMIT");
 d.close();
 for(const from of ["2026-01-01","2026-01-02"]){
   const to="2026-01-31";
   const out=spawnSync("/bin/sh",["-c",'ulimit -n 32 || exit 1; exec "$@"',"test",bin,"pack",root,from,to],{maxBuffer:8*1024*1024});
   assert.equal(out.status,0,out.stderr.toString());
   assert(out.stdout.equals(b.accountantPack(from,to)));
 }
 console.log("PASS 400 account buckets under 32 descriptors, current and brought-forward ZIP parity");
 const bytes=Buffer.from("%PDF-1.4\nreview");
 const {id}=b.addDocument(bytes);
 b.review(id,{vendor:"Example",number:"10",date:"2026-01-01",currency:"GBP",amount:"100.00",expenseAccount:"office"});
 b.post(id,1n);
 const csv=rows=>Buffer.from("ID,Date completed (UTC),State,Description,Amount,Fee,Payment currency\n"+rows);
 b.importRevolut(csv("a,2026-01-02,COMPLETED,Example,-100.15,0.15,GBP\nb,2026-01-03,COMPLETED,Example,-100.16,0.15,GBP\n"));
 const rule={company:"dreamhuggers",vendor_key:"example",expense_account_id:"office",descriptor:"Example",currency:"GBP",revision:1,max_bps:50,max_fee_minor:50,gross_cap_minor:100};
 const preview=(input=rule)=>spawnSync(bin,["preview","settlements",root,"--stdin-json"],{input:JSON.stringify(input),encoding:"utf8"});
 const hash=x=>createHash("sha256").update(x).digest("hex");
 function decode(text){
   const lines=text.split("\n");assert.equal(lines.pop(),"");
   const summary=JSON.parse(lines.pop());assert.equal(summary.type,"summary");
   assert.equal(summary.digest,hash(JSON.stringify(summary.manifest)));
   assert.equal(summary.manifest.total_rows,lines.length);
   assert.equal(summary.manifest.full_rows_sha256,hash(lines.map(x=>x+"\n").join("")));
   summary.manifest.rows=lines.map(x=>{const item=JSON.parse(x);assert.equal(item.type,"item");return item});
   return summary;
 }
 const review=()=>{const result=preview();assert.equal(result.status,0,result.stderr);return decode(result.stdout)};
 const first=review();
 assert.deepEqual(first,review());
 assert.equal(first.manifest.authorized,false);
 assert.equal(first.manifest.review_candidates,1);
 assert.equal(first.manifest.exceptions,1);
 assert.equal(first.manifest.rows[0].invoice.document_id,id);
 assert.notEqual(preview({...rule,items:[]}).status,0);
 assert.notEqual(preview({...rule,expense_account_id:"bank"}).status,0);
 b.importRevolut(csv("c,2026-01-04,COMPLETED,Example,-100.15,0.15,GBP\n"));
 const again=review();assert.notEqual(first.digest,again.digest);
 assert.equal(again.manifest.review_candidates,0);
 assert.equal(again.manifest.exceptions,3);
 assert.equal(first.manifest.verified_csvs,1);
 assert.equal(again.manifest.verified_originals,1);
 for(const day of ["01","08"]){
   const doc=b.addDocument(Buffer.from("%PDF-1.4\nrecurring"+day)).id;
   b.review(doc,{vendor:"Example",number:"May"+day,date:"2026-05-"+day,currency:"GBP",amount:"200.00",expenseAccount:"office"});
   b.post(doc,1n);
 }
 b.importRevolut(csv("d,2026-05-02,COMPLETED,Example,-200.15,0.15,GBP\ne,2026-05-09,COMPLETED,Example,-200.15,0.15,GBP\n"));
 assert.equal(review().manifest.review_candidates,0);
 const short=decode(preview({...rule,max_settlement_lag_days:3}).stdout);
 assert.equal(short.manifest.review_candidates,2);
 assert.notEqual(preview({...rule,max_settlement_lag_days:61}).status,0);
 console.log("PASS recurring bills, ambiguous overlapping edges, bounded lag and distinct evidence checks");
 const added=b.addDocument(Buffer.from("%PDF-1.4\nfee")).id;
 b.review(added,{vendor:"Example",number:"other",date:"2026-05-01",currency:"GBP",amount:"200.15",expenseAccount:"office"});
 b.post(added,1n);
 const feeRule={...rule,max_settlement_lag_days:3};
 assert.equal(decode(preview(feeRule).stdout).manifest.review_candidates,2);
 b.importRevolut(csv(Array.from({length:300},(_,i)=>"zz"+i+",2026-05-02,COMPLETED,Example,-200.15,0.15,GBP\n").join("")));
 const large=decode(preview(feeRule).stdout).manifest;
 assert.equal(large.rows.length,305);assert.equal(large.rows.at(-1).type,"item");assert.equal(large.total_rows,305);
 assert.equal(large.review_candidates,1);assert.equal(large.exceptions,304);
 assert.match(large.full_rows_sha256,/^[a-f0-9]{64}$/);
 console.log("PASS explicit fee disambiguation, 305 legs with verified NDJSON and full-scope decisions");
 const unknown=csv("missing,2026-05-02,COMPLETED,Example,-200.15,,GBP\n");
 assert.throws(()=>b.importRevolut(unknown));assert.equal(review().manifest.total_rows,305);
 const {readRevolutCsv}=await import("../packages/connectors/src/revolut-csv.ts");
 const leg=readRevolutCsv(unknown)[0],old=new DatabaseSync(join(root,"books.sqlite"));
 old.prepare("INSERT INTO bank_import VALUES('dreamhuggers',?,?,'now')").run(hash(unknown),unknown);
 old.prepare("INSERT INTO bank_transaction VALUES('dreamhuggers','revolut-csv',?,'GBP',1,?,?,'COMPLETED','2026-05-02',-20015,0,'Example')").run(leg.upstreamId,hash(unknown),leg.contentSha256);
 old.close();
 const missing=review().manifest.rows.find(x=>x.bank_id===leg.upstreamId);
 assert.equal(missing.fee_minor,null);assert.equal(missing.decision,"unreported fee");
 const legacyPack=spawnSync(bin,["pack",root,"2026-05-01","2026-05-31"]);
 assert.equal(legacyPack.status,0,legacyPack.stderr.toString());
 assert(legacyPack.stdout.includes("fee unreported"));
 assert(legacyPack.stdout.equals(b.accountantPack("2026-05-01","2026-05-31")));
 const full=preview().stdout;
 assert.throws(()=>decode(full.split("\n").filter((_,i)=>i!==256).join("\n")));
 assert.throws(()=>decode(full.replace("unreported fee","reported fee")));
 assert.throws(()=>decode(full.slice(0,full.lastIndexOf("\n{"))+"\n"));
 console.log("PASS historical blank fee quarantined, pack parity and missing/edited/truncated stream rejection");
 writeFileSync(join(root,"objects",first.manifest.rows[0].invoice.sha256),"damaged");
 assert.match(preview().stderr,/damaged original/);
 console.log("PASS snapshot scope, digest, account refusal, one-penny exception, competing claims and evidence corruption");
}finally{b.close();rmSync(root,{recursive:true,force:true})}
