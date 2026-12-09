import {generateKeyPairSync,sign} from "node:crypto";
import {mkdtemp,writeFile} from "node:fs/promises";
import {join} from "node:path";
import {features} from "../src/lib/licensing/features.mjs";
import {applyActivation,prepareInstallation} from "../src/lib/licensing/server.mjs";

export async function licenseFixture(dir,{enable=Object.keys(features),active=true}={}){
  const folder=await mkdtemp(join(dir,"license-"));
  const keys=generateKeyPairSync("ed25519",{
    publicKeyEncoding:{format:"pem",type:"spki"},
    privateKeyEncoding:{format:"pem",type:"pkcs8"},
  });
  const env={SEZAR_LICENSE_DIR:folder,SEZAR_LICENSE_COMPANY:"test-company",SEZAR_LICENSE_PUBLIC_KEY:join(folder,"issuer-public.pem")};
  const identity=prepareInstallation(env);
  await writeFile(env.SEZAR_LICENSE_PUBLIC_KEY,keys.publicKey);
  const code=(scope,overrides={})=>{
    const grant={...identity,scope,revision:1,from:Date.now()-1000,until:Date.now()+300000,enabled:true,...overrides};
    const data="sezar1."+Buffer.from(JSON.stringify(grant)).toString("base64url");
    return data+"."+sign(null,Buffer.from(data),keys.privateKey).toString("base64url");
  };
  if(active)for(const scope of ["app",...enable])applyActivation(code(scope),env);
  return {env,identity,code};
}
