import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {Books} from "../src/books.ts";
test("mixed import keeps raw bytes, isolates unknown fees and reads each cached import once",()=>{
 const dir=mkdtempSync(join(tmpdir(),"od-fees-"));
 const b=new Books(dir),db=new DatabaseSync(join(dir,"books.sqlite"));
 const prepare=DatabaseSync.prototype.prepare;
 let reads=0;
 try{
  const csv=Buffer.from("ID,Date completed (UTC),State,Description,Amount,Fee,Payment currency\na,,PENDING,One,-12.00,,GBP\nb,2026-01-02,REVERTED,Two,-14.00,,GBP\nc,2026-01-02,COMPLETED,Three,-14.00,0.00,GBP\n");
  assert.deepEqual(b.importRevolut(csv),{added:3,unchanged:0});
  assert.deepEqual(b.importRevolut(csv),{added:0,unchanged:3});
  assert(csv.equals(db.prepare("SELECT source FROM bank_import").get().source));
  assert.throws(()=>b.importRevolut(Buffer.from(csv.toString().replace("PENDING","COMPLETED").replace("a,,","a,2026-01-01,"))),/unreported Fee/);
  assert.equal(db.prepare("SELECT count(*) n FROM bank_import").get().n,1);
  DatabaseSync.prototype.prepare=function(sql){if(sql.startsWith("SELECT source FROM bank_import"))reads++;return prepare.call(this,sql)};
  for(let i=0;i<10;i++){
   const rows=b.bankTransactions();
   assert.equal(rows.length,3);
   for(const row of rows){
    assert.equal(row.fee,row.id==="c"?"0.00":null);
    if(row.id!=="c")assert.equal(row.canRecordAdvance,false);
   }
  }
  assert.equal(reads,1);
  assert(b.accountantPack("2026-01-01","2026-01-31").includes("fee unreported"));
  assert.equal(reads,2);
 }finally{DatabaseSync.prototype.prepare=prepare;db.close();b.close();rmSync(dir,{recursive:true,force:true})}
});
