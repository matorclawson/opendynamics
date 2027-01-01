import {lstatSync,readFileSync,realpathSync} from "node:fs";
import {join} from "node:path";
import {homedir} from "node:os";
export function layout(system:boolean,platform=process.platform,home=homedir()){
 const mac=platform==="darwin",app="ac.zeo.opendynamics";
 const data=system?(mac?"/private/var/db/ac.zeo/opendynamics":"/var/lib/ac.zeo/"+app):join(home,mac?"Library/Application Support/"+app:".local/share/ac.zeo/opendynamics");
 return {product:app,data,backups:join(data,"backups"),user:system?(mac?"_zs-opendynamics":"ac-zeo-opendynamics"):null,
 config:system?(mac?"/Library/Application Support/ac.zeo/opendynamics":"/etc/ac.zeo/apps/"+app):join(home,".config/ac.zeo/opendynamics"),
 bin:join(system?"/opt/ac.zeo/bin":join(home,mac?"Library/Application Support/ac.zeo/bin":".local/share/ac.zeo/bin"),"opendynamics"),
 releases:join(system?"/opt/ac.zeo/apps/"+app:data,"releases"),
 logs:system?(mac?"/Library/Logs/ac.zeo/opendynamics":"/var/log/ac.zeo/opendynamics"):join(home,mac?"Library/Logs/ac.zeo/opendynamics":".local/state/ac.zeo/opendynamics/logs")};
}
// Only the host controller can provision this capability. No CLI switch grants it.
export function hostReady(){
 if(process.env.OPENDYNAMICS_INSTALL!=="/opt/ac.zeo/apps/ac.zeo.opendynamics"||process.env.OPENDYNAMICS_BUNDLE)return false;
 try{
 const file="/etc/ac.zeo/host-profile.lock.json",s=lstatSync(file);
 if(!s.isFile()||realpathSync(file)!==file||s.uid!==0||(s.mode&0o022))return false;
 const profile=JSON.parse(readFileSync(file,"utf8"));
 return profile.drift==="clean"&&profile.products?.["ac.zeo.opendynamics"]?.activation==="nonlinear";
 }catch{return false}
}
