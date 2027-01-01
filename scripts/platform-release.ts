// Input files have already passed the native signing and notarization gates.
import {createHash,createPrivateKey,sign} from "node:crypto";
import {readFileSync,writeFileSync,mkdirSync} from "node:fs";
import {join} from "node:path";
import {gzipSync} from "node:zlib";
import {platforms,parsePlatform,binary} from "../apps/api/src/platform.ts";
import {product,manifestSchema} from "../apps/api/src/release.ts";
export function archive(exe:Buffer){
 const header=Buffer.alloc(512);
 const oct=(offset:number,n:number,value:number)=>header.write(value.toString(8).padStart(n-1,"0")+"\0",offset,n,"ascii");
 header.write("opendynamics");oct(100,8,0o555);oct(108,8,0);oct(116,8,0);oct(124,12,exe.length);oct(136,12,0);
 header.fill(32,148,156);header[156]=48;header.write("ustar\x0000",257);oct(148,7,header.reduce((a,b)=>a+b,0));
 return gzipSync(Buffer.concat([header,exe,Buffer.alloc((512-exe.length%512)%512+1024)]));
}
export function build(src:string,out:string,version:string,commit:string,released_at:string,key:ReturnType<typeof createPrivateKey>){
 if(key.asymmetricKeyType!=="ed25519")throw Error("Ed25519 required");
 const hash=(b:Buffer)=>createHash("sha256").update(b).digest("hex");
 const files=new Map<string,Buffer>();
 const artifacts=platforms.map(platform=>{
 const bytes=archive(readFileSync(join(src,platform,"opendynamics")));binary(bytes);
 const file=`opendynamics-${version}-${platform}.tar.gz`;
 files.set(file,bytes);
 return {platform,file,sha256:hash(bytes),bytes:bytes.length};
 });
 const manifest=Buffer.from(JSON.stringify({schema:manifestSchema,product,version,commit,released_at,artifacts},null,2)+"\n");
 parsePlatform(manifest);
 files.set("MANIFEST.json",manifest);files.set("MANIFEST.json.sig",Buffer.from(sign(null,manifest,key).toString("base64")+"\n"));
 mkdirSync(out,{mode:0o700});
 for(const [name,b] of files)writeFileSync(join(out,name),b,{flag:"wx"});
 writeFileSync(join(out,"SHA256SUMS"),[...files].map(([name,b])=>hash(b)+"  "+name+"\n").join(""),{flag:"wx"});
}
if(process.argv[1]===import.meta.filename){
 const [src,out,v,commit,date]=process.argv.slice(2);
 build(src,out,v,commit,date,createPrivateKey(readFileSync(0)));
}
