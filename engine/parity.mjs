import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import crypto from "node:crypto";
import {syncBuiltinESMExports} from "node:module";
import {mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync, copyFileSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {fileURLToPath} from "node:url";
import {Books} from "../apps/api/src/books.ts";
import {backup,restore,verify} from "../apps/api/src/backup.ts";
import {openDatabase,migrate,schemaFingerprint} from "../packages/store/src/index.ts";
process.chdir(fileURLToPath(new URL(".",import.meta.url)));
const root=mkdtempSync(join(tmpdir(),"od-parity-")), data=join(root,"data");
const exe=process.env.OD_BIN??"./target/debug/opendynamics";
const sha=b=>crypto.createHash("sha256").update(b).digest("hex");
function run(ok,...args){
 const p=spawnSync(exe,args,{env:{...process.env,OPENDYNAMICS_DATA:data},maxBuffer:100_000_000});
 if(p.error) throw p.error;
 assert.equal(p.signal,null);
 assert.equal(p.status,ok?0:1,args+" "+p.stderr);
 return ok?p.stdout:p.stderr.toString();
}
const rust=(...args)=>run(true,...args);
const refuse=(...args)=>run(false,...args);
function golden(name,bytes){
 const file="golden/"+name;
 if(process.argv.includes("--record"))writeFileSync(file,bytes);
 assert.equal(sha(readFileSync(file)),sha(bytes),name);
}
let uuid=0;
crypto.randomUUID=()=>"00000000-0000-4000-8000-"+String(++uuid).padStart(12,"0");
syncBuiltinESMExports();
try{
 const db=openDatabase(":memory:");
 db.exec('CREATE TABLE "雪😀" ("ñ" TEXT)');
 golden("unicode.txt",schemaFingerprint(db)+"\n");
 db.exec('DROP TABLE "雪😀"');migrate(db);
 db.exec(`INSERT INTO company VALUES ('dreamhuggers','SGD');
 INSERT INTO account VALUES ('dreamhuggers','software','6100','Software & cloud','expense'),('dreamhuggers','payables','2000','Accounts payable','liability');
 INSERT INTO document VALUES('dreamhuggers','d',printf('%064d',1),'application/pdf',5,'now');
 INSERT INTO expense_extraction VALUES('dreamhuggers','d',1,'{}','now');
 INSERT INTO expense_review VALUES('dreamhuggers','d',1,1,'local-owner','now','vendor','number','2026-01-01','EUR',9223372036854775807,'software','payables');`);
 for(const [sql,message] of JSON.parse(readFileSync("golden/refusals.json"))){
 db.exec("BEGIN IMMEDIATE");assert.throws(()=>db.exec(sql),{message});db.exec("ROLLBACK");
 }
 db.close();
 const sql="../packages/store/migrations", subset=join(root,"prefix");
 mkdirSync(subset);
 const list=readdirSync(sql).filter(n=>n.endsWith(".sql")).sort();
 assert.equal(list.length,12);
 const fps=[];
 for(const name of list){
 copyFileSync(join(sql,name),join(subset,name));
 const file=join(root,name+".sqlite");
 const db=openDatabase(file);
 migrate(db,subset);
 fps.push(schemaFingerprint(db));db.close();
 const result=rust("migrate-copy",file).toString().trim();
 const back=openDatabase(file);
 assert.deepEqual(migrate(back),[]);
 assert.equal(schemaFingerprint(back),result);back.close();
 }
 golden("prefixes.json",JSON.stringify(fps,null,2)+"\n");
 const empty=join(root,"empty");
 writeFileSync(empty,"");
 assert.equal(rust("migrate-copy",empty).toString().trim(),fps.at(-1));
 for(const sql of ["CREATE TABLE extra(a)","DELETE FROM schema_migration WHERE seq=3","UPDATE schema_migration SET sha256='bad' WHERE seq=1","INSERT INTO schema_migration VALUES(13,'future','x')","PRAGMA application_id=12","DROP TABLE schema_migration"]){
 const file=join(root,"bad");copyFileSync(empty,file);
 const db=openDatabase(file);db.exec(sql);
 assert.throws(()=>migrate(db));db.close();
 const before=sha(readFileSync(file));refuse("migrate-copy",file);
 assert.equal(sha(readFileSync(file)),before);
 }
 console.log("12 prefixes, new file and 6 migration refusals passed");
 const b=new Books(data);
 const check=(name,from="2026-01-01",to="2026-12-31")=>{
 const expected=b.accountantPack(from,to);
 golden(name+".zip",expected);
 const got=rust("pack",data,from,to);
 assert.equal(sha(got),sha(expected),name);
 assert(got.equals(expected));
 console.log(name,got.length,sha(got));
 };
 check("empty");
 b.setOpeningBalances({date:"2025-12-31",currency:"EUR",balances:{bank:"1000.00",payables:"100.00"}});
 const csv="ID,Date completed (UTC),State,Description,Amount,Fee,Payment currency\n";
 b.importRevolut(Buffer.from(csv+"dep,2026-01-05,COMPLETED,Acme,-60,0,EUR\nopen,2026-01-08,COMPLETED,Opening,-20,0,EUR\nrest,2026-01-20,COMPLETED,Acme,-50,0,EUR\nz,2026-02-01,COMPLETED,X,-8,0,EUR\n"));
 b.categorize("z","EUR",1n,"travel");
 b.payOpening({bankId:"open",currency:"EUR",revision:1n});
 const a=b.recordAdvance({bankId:"dep",currency:"EUR",revision:1n,vendor:"Acme"}).advanceId;
 const upload=tag=>b.addDocument(Buffer.from("%PDF-1.4\n% "+tag+"\n")).id;
 function invoice(number,vendor="Acme",currency="EUR",amount="100"){
 const id=upload(number);
 b.review(id,{vendor,number,date:"2026-01-10",currency,amount,expenseAccount:"software"});
 b.post(id,1n);return id;
 }
 const id=invoice("1");
 b.applyAdvance(a,{invoice:id,amount:"50",date:"2026-01-10"});
 b.match(id,"rest",1n);
 const other=invoice("@x","=Café, \"雪\"","MXN");
 b.creditNote(upload("cn"),{invoice:other,number:"C",date:"2026-02-02",amount:"10"});
 upload("loose");
 const undo=invoice("2","Acme","USD");
 b.reverse(undo,"2026-03-01");
 check("mixed");check("prior","2025-01-01","2026-01-11");
 b.importRevolut(Buffer.from(csv+"rest,2026-01-20,COMPLETED,Acme changed,-51,0,EUR\n"));
 check("changed");check("forward","2026-02-01","2026-12-31");
 check("later","2027-01-01","2027-12-31");
 refuse("pack",data,"2025-02-29","2026-03-01");
 refuse("pack",data,"2026-02-01","2026-01-01");
 if(process.env.OD_PROBE){const p=spawnSync(process.env.OD_PROBE,[join(data,"books.sqlite"),join(root,"projection")],{stdio:"inherit"});assert.equal(p.status,0);}
 const node=join(root,"node"),rs=join(root,"rust");
 backup(data,node);rust("verify",node);
 rust("backup",rs);verify(rs);
 rust("restore",node,node+"-restore");restore(rs,rs+"-restore");
 for(const dir of [node+"-restore",rs+"-restore"]){
 assert.equal(rust("check",dir).toString().trim(),fps.at(-1));
 assert(rust("pack",dir,"2026-01-01","2026-12-31").equals(readFileSync("golden/changed.zip")));
 }
 refuse("restore",node,data);refuse("backup",rs);
 const file=join("objects",sha(Buffer.from("%PDF-1.4\n% 1\n")));
 writeFileSync(join(data,file),"damaged");refuse("pack",data,"2026-01-01","2026-12-31");
 writeFileSync(join(node,file),"damaged");refuse("verify",node);
 writeFileSync(join(rs,"books.sqlite"),"damaged");refuse("verify",rs);
 b.close();
 console.log("Cross-runtime backup, verification, restore and corruption refusals passed");
}finally{rmSync(root,{recursive:true,force:true})}
