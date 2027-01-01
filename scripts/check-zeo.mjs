// Run under a leased, unprivileged runner from the checkout root.
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {readFileSync} from "node:fs";
const run=(cmd,...args)=>execFileSync(cmd,args,{encoding:"utf8"});
assert.notEqual(process.getuid(),0);
const cargo=JSON.parse(run("cargo","metadata","--locked","--no-deps","--format-version","1","--manifest-path","engine/Cargo.toml"));
assert.deepEqual(cargo.packages.flatMap(p=>p.targets.filter(t=>t.kind.includes("bin")).map(t=>t.name)),["opendynamics"]);
const forbidden=/ai\.ducktyper\.|org\.zeroemployee\.|\/etc\/opendynamics\b|\.config\/opendynamics\b|\.local\/bin\/|\bopendynamics(?:-client|-cli|d)\b/;
for(const f of run("git","ls-files","-z","deploy","engine/src","apps/api/src","apps/web/public","scripts").split("\0").filter(Boolean)){
 assert.doesNotMatch(readFileSync(f,"utf8"),forbidden,f);
}
console.log("PASS product namespace and one Rust binary");
