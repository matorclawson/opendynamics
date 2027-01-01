import {spawn} from "node:child_process";
import {createHash,randomInt} from "node:crypto";
import {createReadStream,createWriteStream,mkdtempSync,rmSync,statSync} from "node:fs";
import {join} from "node:path";
import {once} from "node:events";
import {pipeline} from "node:stream/promises";
import type {ServerResponse} from "node:http";
import {UserError} from "./books.ts";
let active=0;
export async function streamPack(res:ServerResponse,dir:string,from:string,to:string,attest?:(hash:string,status:number,size:number)=>void){
 if(active>=4){res.setHeader("retry-after",String(randomInt(1,5)));throw new UserError("export capacity reached",503)}
 const work=mkdtempSync(join(dir,".export-")),path=join(work,"pack.zip");
 active++;
 try{
 const child=spawn(process.env.OD_EXECUTABLE!,["pack",dir,from,to],{stdio:["ignore","pipe","ignore"]});
 const hash=createHash("sha256");child.stdout.on("data",b=>hash.update(b));
 const [[code]]=await Promise.all([once(child,"close"),pipeline(child.stdout,createWriteStream(path,{flags:"wx",mode:0o600,flush:true}))]);
 if(code!==0)throw new UserError("pack failed integrity checks or could not be staged",422);
 const digest=hash.digest("hex"),size=statSync(path).size;attest?.(digest,200,size);
 res.writeHead(200,{"content-type":"application/zip","content-length":size,"cache-control":"no-store, no-transform","content-disposition":"attachment; filename=accountant-pack.zip","x-content-type-options":"nosniff","x-content-sha256":digest});
 await pipeline(createReadStream(path),res);
 }catch(e){if(!res.headersSent)throw e}
 finally{active--;rmSync(work,{recursive:true,force:true})}
}
