import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {generateKeyPairSync,sign,createHash} from "node:crypto";
import {IdentityProvider} from "../src/oidc.ts";
const encode=(v:any)=>Buffer.from(JSON.stringify(v)).toString("base64url");
test("owner-bound pairing, public PKCE, signed ID token, single-use exchange and outage",async t=>{
 const root=mkdtempSync(join(tmpdir(),"od-sso-"));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const issuer="https://identity.example.com",app="https://books.example.com",redirect_uri=app+"/login/callback";
 const {publicKey,privateKey}=generateKeyPairSync("rsa",{modulusLength:2048});
 let query:URLSearchParams,sub="owner",offline=false;
 const get=async(url:string,init:any)=>{
 if(offline)throw Error();
 const json=Response.json.bind(Response);
 if(url===issuer+"/.well-known/openid-configuration")return json({issuer,authorization_endpoint:issuer+"/authorize",token_endpoint:issuer+"/token",jwks_uri:issuer+"/keys"});
 if(url===issuer+"/oidc/pair/claim"){
 const body=JSON.parse(init.body);assert.equal(body.redirect_uri,redirect_uri);assert.equal(body.client_type,"public");assert(body.app_pubkey);
 return json({status:"pending_confirm",counter_code:"00aabb"});
 }
 if(url===issuer+"/oidc/pair/finalize")return json({status:"approved",issuer,redirect_uri,subject:"owner",client_id:"od"});
 if(url===issuer+"/keys")return json({keys:[{...publicKey.export({format:"jwk"}),kid:"one"}]});
 assert.equal(url,issuer+"/token");
 const verifier=new URLSearchParams(init.body).get("code_verifier")!;
 assert.equal(createHash("sha256").update(verifier).digest("base64url"),query.get("code_challenge"));
 const now=Math.floor(Date.now()/1000);
 const payload=encode({alg:"RS256",kid:"one"})+"."+encode({iss:issuer,aud:"od",sub,iat:now,exp:now+60,nonce:query.get("nonce")});
 return json({id_token:payload+"."+sign("RSA-SHA256",Buffer.from(payload),privateKey).toString("base64url")});
 };
 assert.throws(()=>new IdentityProvider(root,app,issuer),/gated/);
 const id=new IdentityProvider(root,app,issuer,get as any);
 const invite=(iss:string)=>"op1."+encode({v:1,iss,pid:"x",t:"secret".repeat(4)});
 await assert.rejects(id.claim(invite("http://127.0.0.1"),()=>true));
 const c=await id.claim(invite(issuer),()=>true);await assert.rejects(id.finalize("abcdef"));await id.finalize(c.counter_code);
 const start=async()=>{const r=await id.begin();query=new URL(r.url).searchParams;return ()=>id.finish(query.get("state")!,r.secret,"code")};
 const once=await start();assert.equal(await once(),id.binding());await assert.rejects(once());
 sub="someone-else";await assert.rejects((await start())());offline=true;await assert.rejects(id.begin());assert(id.active());
});
