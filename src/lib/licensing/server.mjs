import {createHash,randomUUID} from "node:crypto";
import {execFileSync} from "node:child_process";
import {readFileSync,mkdirSync,writeFileSync,renameSync,rmSync} from "node:fs";
import {dirname,isAbsolute,join} from "node:path";
import {features,serviceGroups} from "./features.mjs";
import {isActive,validIdentity,verifyCode} from "./codes.mjs";

let fingerprintSource;
function machine(){
  if(fingerprintSource)return fingerprintSource;
  if(process.platform==="win32"){
    const registry=execFileSync("reg.exe",["query","HKLM\\SOFTWARE\\Microsoft\\Cryptography","/v","MachineGuid","/reg:64"],{encoding:"utf8",windowsHide:true});
    fingerprintSource=registry.match(/MachineGuid\s+REG_SZ\s+([0-9a-f-]+)/i)?.[1];
  }else if(process.platform==="linux"){
    for(const file of ["/etc/machine-id","/var/lib/dbus/machine-id"]){
      try{fingerprintSource=readFileSync(/*turbopackIgnore: true*/ file,"utf8").trim();}catch{/* Try the distribution fallback. */}
      if(fingerprintSource)break;
    }
  }
  if(!fingerprintSource)throw new Error("Stable machine identity is unavailable.");
  return fingerprintSource;
}
function config(env){
  const folder=env.SEZAR_LICENSE_DIR;
  const keyPath=env.SEZAR_LICENSE_PUBLIC_KEY;
  if(!folder||!isAbsolute(folder))throw new Error("Set SEZAR_LICENSE_DIR to an absolute path.");
  return {folder,keyPath,company:env.SEZAR_LICENSE_COMPANY};
}
function identityFor(settings){
  const data=JSON.parse(readFileSync(join(settings.folder,"installation.json"),"utf8"));
  if(typeof data.id!=="string"||!/^[a-f0-9-]{36}$/i.test(data.id)||(settings.company&&data.company!==settings.company))
    throw new Error("Invalid installation identity.");
  const identity={company:data.company,installation:createHash("sha256").update("sezar:"+machine()+":"+data.id).digest("hex")};
  if(!validIdentity(identity))throw new Error("Invalid company identifier.");
  return identity;
}
export function prepareInstallation(env=process.env,details={}){
  const settings=config(env);
  const company=settings.company??details.company;
  const name=typeof details.name==="string"?details.name.trim():"";
  if(settings.company&&details.company&&details.company!==settings.company)throw new Error("Company does not match the configured identifier.");
  if(!validIdentity({company,installation:"0".repeat(64)}))throw new Error("Set a valid SEZAR_LICENSE_COMPANY.");
  mkdirSync(settings.folder,{recursive:true,mode:0o700});
  try{
    writeFileSync(join(settings.folder,"installation.json"),JSON.stringify({company,name,id:randomUUID()})+"\n",{flag:"wx",mode:0o600});
  }catch(error){if(error?.code!=="EEXIST")throw error;}
  const identity=identityFor(settings);
  if(identity.company!==company)throw new Error("This installation is already registered to another company.");
  return identity;
}

export function registrationInfo(env=process.env){
  const settings=config(env),identity=identityFor(settings);
  const stored=JSON.parse(readFileSync(join(settings.folder,"installation.json"),"utf8"));
  return {...identity,name:stored.name??"",registrationCode:"SEZAR-REG1."+Buffer.from(JSON.stringify({...identity,name:stored.name??""})).toString("base64url")};
}
function keyFor(settings){
  if(!settings.keyPath||!isAbsolute(settings.keyPath))throw new Error("Set SEZAR_LICENSE_PUBLIC_KEY to an absolute path.");
  try{
    return readFileSync(/*turbopackIgnore: true*/ settings.keyPath,"utf8");
  }catch(error){
    throw new Error(error?.code==="ENOENT"?"Issuer public key file is missing.":"Cannot read issuer public key.",{cause:error});
  }
}
function loadGrant(settings,scope,key,identity){
  return verifyCode(readFileSync(join(settings.folder,scope+".license"),"utf8").trim(),key,identity);
}

export function applyActivation(code,env=process.env,expectedScope){
  const settings=config(env);
  let identity;
  try{identity=identityFor(settings);}catch(error){
    if(error?.code==="ENOENT")throw new Error("Installation registration is missing.",{cause:error});
    throw error;
  }
  const key=keyFor(settings);
  const grant=verifyCode(code,key,identity);
  if(expectedScope!==undefined&&grant.scope!==expectedScope)throw new Error("Activation code belongs to another section.");
  if(grant.until<=Date.now())throw new Error("The activation code has expired.");
  if(grant.from>Date.now())throw new Error("The activation code is not valid yet.");
  if(Object.hasOwn(features,grant.scope)){
    let app;
    try{app=loadGrant(settings,"app",key,identity);}catch(error){if(error?.code!=="ENOENT")throw error;}
    if(app?.plan!==undefined)throw new Error("This installation uses an integrated service plan. Apply a new application code.");
  }
  const target=join(settings.folder,grant.scope+".license"),lock=target+".lock";
  writeFileSync(lock,String(process.pid),{flag:"wx",mode:0o600});
  const temporary=join(dirname(target),"."+randomUUID()+".license");
  try{
    let previous;
    try{previous=loadGrant(settings,grant.scope,key,identity);}catch(error){if(error?.code!=="ENOENT")throw error;}
    if(previous&&grant.revision<=previous.revision)
      throw new Error("Activation revision must be newer than the installed revision.");
    writeFileSync(temporary,code+"\n",{flag:"wx",mode:0o600});
    renameSync(temporary,target);
    return {scope:grant.scope,enabled:grant.enabled,until:grant.until,revision:grant.revision};
  }finally{
    rmSync(temporary,{force:true});
    rmSync(lock,{force:true});
  }
}

export function licenseStatus(env=process.env,now=Date.now()){
  const required=env.SEZAR_COMMERCIAL==="1"||env.SEZAR_LICENSE_REQUIRED==="1";
  if(!required)return {required:false,active:true,features:Object.keys(features)};
  try{
    const settings=config(env),identity=identityFor(settings),key=keyFor(settings);
    const installed=(scope)=>{
      try{return loadGrant(settings,scope,key,identity);}catch{return undefined;}
    };
    const app=installed("app");
    const active=!!app&&isActive(app,now);
    const granted=new Set();
    if(active){
      for(const scope of Object.keys(features)){
        const legacy=app.plan===undefined?installed(scope):undefined;
        if(app.plan?.some(item=>item.scope===scope&&now<item.until)||(legacy&&isActive(legacy,now)))granted.add(scope);
      }
    }
    const groups=Object.fromEntries(Object.entries(serviceGroups).map(([scope,definition])=>{
      const group=installed(scope);
      const enabled=!!group&&isActive(group,now);
      if(active&&group){
        for(const feature of definition.features){
          if(enabled)granted.add(feature);
          else granted.delete(feature);
        }
      }
      return [scope,{active:active&&enabled,enabled,until:group?.until,revision:group?.revision}];
    }));
    return {required:true,active,features:[...granted],groups,until:app?.until,revision:app?.revision,plan:app?.plan};
  }catch{return {required:true,active:false,features:[]};}
}
