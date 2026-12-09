import {createPublicKey,verify} from "node:crypto";
import {features,serviceGroups} from "./features.mjs";

const version="sezar1";
const tokenPart=/^[A-Za-z0-9_-]+$/;
const companyId=/^[a-z0-9][a-z0-9._-]{1,79}$/;
const fingerprint=/^[a-f0-9]{64}$/;

export function validIdentity(identity){
  return !!identity&&typeof identity.company==="string"&&companyId.test(identity.company)&&
    typeof identity.installation==="string"&&fingerprint.test(identity.installation);
}

function validate(grant){
  if(!validIdentity(grant)||!Number.isSafeInteger(grant.revision)||grant.revision<1||
     !Number.isSafeInteger(grant.from)||!Number.isSafeInteger(grant.until)||grant.until<=grant.from||
     typeof grant.enabled!=="boolean"||
     (grant.scope!=="app"&&!Object.hasOwn(features,grant.scope)&&!Object.hasOwn(serviceGroups,grant.scope)))throw new Error("Invalid activation payload.");
  if(grant.plan!==undefined){
    if(grant.scope!=="app"||!Array.isArray(grant.plan)||grant.plan.length>Object.keys(features).length)
      throw new Error("Invalid service plan.");
    const used=new Set();
    for(const item of grant.plan){
      if(!item||!Object.hasOwn(features,item.scope)||used.has(item.scope)||
         !Number.isSafeInteger(item.until)||item.until<=grant.from||item.until>grant.until)
        throw new Error("Invalid service plan.");
      used.add(item.scope);
    }
  }
  return grant;
}

export function verifyCode(code,pem,identity){
  if(typeof code!=="string"||code.length>8192)throw new Error("Invalid activation code.");
  const [prefix,body,signature,...extra]=code.split(".");
  if(prefix!==version||!tokenPart.test(body??"")||!tokenPart.test(signature??"")||extra.length)
    throw new Error("Invalid activation code.");
  let key;
  try{
    if(!pem.trimStart().startsWith("-----BEGIN PUBLIC KEY-----"))throw new Error("Expected a public PEM file.");
    key=createPublicKey(pem);
    if(key.asymmetricKeyType!=="ed25519")throw new Error("Expected an Ed25519 key.");
  }catch(error){throw new Error("Invalid issuer public key.",{cause:error});}
  if(!verify(null,Buffer.from(prefix+"."+body),key,Buffer.from(signature,"base64url")))
    throw new Error("Invalid activation signature.");
  const grant=validate(JSON.parse(Buffer.from(body,"base64url").toString("utf8")));
  if(grant.company!==identity.company||grant.installation!==identity.installation)
    throw new Error("Activation code belongs to another installation.");
  return grant;
}

export const isActive=(grant,now=Date.now())=>grant.enabled&&now>=grant.from&&now<grant.until;
