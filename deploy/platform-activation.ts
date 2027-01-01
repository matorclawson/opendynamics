// Adapter for the external controller. Never included in the application binary.
// The controller must hold its host lease and isolate traffic through the health gate.
import {checkPlatform} from "../apps/api/src/platform.ts";
import {compare} from "../apps/api/src/updates.ts";
import {upgrade,type Service} from "../apps/api/src/upgrade.ts";
import {join} from "node:path";
import {mkdirSync,writeFileSync,chmodSync,openSync,fsyncSync,closeSync} from "node:fs";
import {trustKey} from "../apps/api/src/platform.ts";
export async function activate(opts:{root:string;dataDir:string;logs:string;service:Service;manifest:string;approved:()=>boolean;bundle?:string}){
 if(!opts.approved())throw Error("unapproved host");
 const key=trustKey();if(!key)throw Error("missing trust key");
 return upgrade({...opts,key,backups:join(opts.dataDir,"backups"),stage:async(_,running,root)=>{
 let staged;
 await checkPlatform(running,opts.bundle,fetch,(bytes,m,hash)=>{
 if(!opts.approved()||hash!==opts.manifest||compare(m.version,running)<=0)throw Error("unapproved release");
 const directory=join(root,m.version),release={version:m.version,commit:m.commit,released_at:m.released_at};
 mkdirSync(directory,{mode:0o755});
 writeFileSync(join(directory,"opendynamics"),bytes,{flag:"wx",mode:0o555,flush:true});
 writeFileSync(join(directory,"RELEASE.json"),JSON.stringify(release),{flag:"wx",mode:0o444,flush:true});
 chmodSync(directory,0o555);
 for(const p of [directory,root]){const fd=openSync(p,"r");try{fsyncSync(fd)}finally{closeSync(fd)}}
 staged={...release,directory};
 });
 if(!staged||!opts.approved())throw Error("activation blocked");
 return staged;
 }});
}
