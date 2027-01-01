import {DatabaseSync} from "node:sqlite";
const start=performance.now(),exec=DatabaseSync.prototype.exec;
console.error("OD_HOOK",start);
let first=null,ms=0,calls=0;
DatabaseSync.prototype.exec=function(...args){
 const t=performance.now();if(first===null){first=t;console.error("OD_FIRST_EXEC",t)}calls++;
 try{return Reflect.apply(exec,this,args)}finally{ms+=performance.now()-t}
};
process.on("exit",()=>console.error("OD_PHASE",JSON.stringify({hook_ms:+start.toFixed(2),first_exec_ms:first===null?null:+first.toFixed(2),exec_ms:+ms.toFixed(2),calls,exit_ms:+performance.now().toFixed(2)})));
