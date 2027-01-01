import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync,readdirSync} from "node:fs";
import {execFileSync} from "node:child_process";
import {layout} from "../src/host-policy.ts";
const root=new URL("../../../",import.meta.url);
const read=(name:string)=>readFileSync(new URL(name,root),"utf8");

test("the agent registry agrees with discovery and the host layout",()=>{
 const source=execFileSync(process.execPath,["scripts/commands.mjs","--stdout"],{cwd:root,encoding:"utf8"});
 assert.equal(source,read("docs/commands.json"));
 const {commands,binary,product}=JSON.parse(source);
 assert.equal(binary,"opendynamics");
 assert.equal(new Set(commands.map((c:any)=>c.name)).size,commands.length);
 for(const os of ["linux","darwin"] as const){
   for(const system of [true,false]){
     const paths=layout(system,os,"/home/test");
     assert.equal(product,paths.product);
     assert.match(paths.bin,/ac\.zeo\/bin\/opendynamics$/);
     assert.ok(paths.data.includes("ac.zeo"));
     assert.ok(paths.config.includes("ac.zeo"));
     assert.ok(paths.logs.endsWith("opendynamics")||paths.logs.endsWith("opendynamics/logs"));
   }
 }
 for(const name of readdirSync(new URL("deploy/",root)).filter(f=>/\.(service|path|plist)$/.test(f))){
   assert.ok(name.startsWith(product+".")||name.startsWith(product+"-upgrade."));
   const unit=read("deploy/"+name);
   assert.doesNotMatch(unit,/User=root|\.local\/bin|\.old\b|\.bak\b/);
   if(name.endsWith(".service")){
     assert.match(unit,/^User=ac-zeo-opendynamics$/m);
     assert.ok(unit.includes("ExecStart=/opt/ac.zeo/apps/"+product+"/current/"+binary+" "));
   }
 }
});
