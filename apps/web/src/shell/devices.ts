import type {Guard, Options} from "../types.js";
import {$,api,postJson,el,say} from "./dom.js";
import {prove} from "./signin.js";
export function devices(guard:Guard){
 let pending:{code:string;options:Options}|null=null;
 const reset=()=>{
   pending=null;
   $("device-code").value="";
   $("device-preview").textContent="";
   $("device-secret").textContent="";
   $("device-approve").hidden=true;
 };
 $("device-form").onsubmit=guard(async()=>{
   const code=$("device-code").value.trim();
   reset();
   const {view,options}=await postJson<{view:{origin:string;device_id:string;role:string;pubkey_fingerprint:string;host_fingerprint:string};options:Options}>("/api/devices/inspect",{request_code:code});
   pending={code,options};
   $("device-preview").textContent=[view.origin,view.device_id,view.role,"Device "+view.pubkey_fingerprint,"Host "+view.host_fingerprint].join("\n");
   $("device-approve").hidden=false;
 });
 $("device-approve").onclick=guard(async()=>{
   if(!pending)return;
   const {code,options}=pending;
   reset();
   const result=await postJson<{code_2:string}>("/api/devices/approve",{request_code:code,...await prove(options)});
   $("device-secret").textContent="Enter this once in the waiting CLI — "+result.code_2;
   setTimeout(reset,300000);
 });
 async function list(){
   const target=$("devices-list");target.replaceChildren();
   const items=await api<{device_id:string;role:string;status:string;enrolled_at:string;last_seen_at:string;pubkey_fingerprint:string}[]>("/api/devices");
   if(!items.length)target.append(el("p","No devices paired yet."));
   for(const d of items){
     const item=el("div","","card zeo-card");
     item.append(el("h2",d.device_id+" · "+d.role),el("p",d.status+" · Paired "+d.enrolled_at+" · Last seen "+(d.last_seen_at??"never")),el("code",d.pubkey_fingerprint));
     if(d.status==="active"){
       const button=el("button","Revoke");
       button.onclick=guard(async()=>{await postJson("/api/devices/revoke",{key_id:d.pubkey_fingerprint});await list();say("Device revoked.")});
       item.append(button);
     }
     target.append(item);
   }
 }
 return {reset,list};
}
