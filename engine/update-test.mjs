import {build} from "../scripts/platform-release.ts";
import {platforms} from "../apps/api/src/platform.ts";
import {generateKeyPairSync} from "node:crypto";
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from "node:fs";
import {join,resolve} from "node:path";
import {tmpdir} from "node:os";
import {spawnSync} from "node:child_process";
import assert from "node:assert/strict";
const root=mkdtempSync(join(tmpdir(),"od-platform-"));
try{
const {privateKey,publicKey}=generateKeyPairSync("ed25519");
const key=join(root,"key"),dir=join(root,"bundle");
writeFileSync(key,publicKey.export({type:"spki",format:"pem"}));
for(const p of platforms){mkdirSync(join(root,p));writeFileSync(join(root,p,"opendynamics"),"synthetic "+p)}
build(root,dir,"1.2.3","a".repeat(12),"2026-12-30T00:00:00Z",privateKey);
const bin=resolve(process.env.CARGO_TARGET_DIR??"target","debug/opendynamics");
const env={...process.env,HOME:root,OPENDYNAMICS_RELEASE_KEY:key};
const run=(...args)=>spawnSync(bin,["upgrade",...args],{env,encoding:"utf8"});
const dry=()=>run("--dry-run","--bundle",dir);
const ok=dry();assert.equal(ok.status,0,ok.stderr);assert.equal(JSON.parse(ok.stdout).verified,true);
assert.equal(JSON.parse(ok.stdout).activation,"blocked");assert.notEqual(run().status,0);
writeFileSync(join(dir,"MANIFEST.json.sig"),"bad");assert.equal(dry().status,6);
console.log("PASS single binary --dry-run, manifest verification, tamper refusal, activation blocked");
}finally{rmSync(root,{recursive:true,force:true})}
