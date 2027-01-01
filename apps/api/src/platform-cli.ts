import {hostReady} from "./host-policy.ts";
import {join} from "node:path";
import {renameSync,lstatSync} from "node:fs";
import {checkPlatform} from "./platform.ts";
import {readFileSync} from "node:fs";
import {note} from "./install.ts";
const args=process.argv.slice(3);
const logs=process.env.OPENDYNAMICS_LOGS;
const {version}=JSON.parse(readFileSync(new URL("../package.json",import.meta.url),"utf8"));
try{
 if(!args.length&&hostReady()){
   const dir="/var/lib/ac.zeo/ac.zeo.opendynamics",file=join(dir,"upgrade.request");
   const st=lstatSync(file);if(!st.isFile()||st.size>4096)throw new Error("invalid request");
   const request=JSON.parse(readFileSync(file,"utf8"));
   const latest=await checkPlatform(version);
   if(!hostReady()||!latest.verified||latest.state!=="newer"||latest.manifest_sha256!==request.verified?.manifest_sha256)throw new Error("release changed");
   renameSync(file,join(dir,"nonlinear.request"));
   if(logs)note(logs,{at:new Date().toISOString(),event:"handed to Nonlinear",to:latest.latest.version});
   process.exit(0);
 }
 const local=args[0]==="--dry-run"&&args[1]==="--bundle"&&args.length===3;
 if(!local&&!(args.length===1&&["--dry-run","--check"].includes(args[0]))){
 throw new Error("Activation requires an approved Nonlinear host profile. Use upgrade --check or upgrade --dry-run --bundle DIR.");
 }
 const result=await checkPlatform(version,local?args[2]:undefined);
 if(!result.verified)throw new Error("no trusted release key");
 if(logs)note(logs,{at:new Date().toISOString(),event:"verified",to:result.latest.version});
 console.log(JSON.stringify({...result,activation:"blocked"}));
}catch(e){
 if(logs)note(logs,{at:new Date().toISOString(),event:"verification refused"});
 console.error(JSON.stringify({error:(e as Error).message}));process.exitCode=6;
}
