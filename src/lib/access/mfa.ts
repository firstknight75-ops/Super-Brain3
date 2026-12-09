import {createCipheriv,createDecipheriv,createHmac,randomBytes,timingSafeEqual} from "node:crypto";
import {readFileSync} from "node:fs";

const alphabet="ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const period=30_000;
let cachedKey:Buffer|undefined;

export function mfaKey(){
  if(cachedKey)return cachedKey;
  const value=(process.env.SEZAR_MFA_KEY_FILE?readFileSync(process.env.SEZAR_MFA_KEY_FILE,"utf8"):process.env.SEZAR_MFA_KEY||"").trim();
  if(!/^[a-f0-9]{64}$/i.test(value))throw new Error("Configure SEZAR_MFA_KEY_FILE or SEZAR_MFA_KEY with a 32-byte hexadecimal key.");
  return cachedKey=Buffer.from(value,"hex");
}
export function newSecret(){
  const secret=randomBytes(20);
  let accumulator=0,bits=0,label="";
  for(const byte of secret){
    accumulator=(accumulator<<8)|byte;
    bits+=8;
    while(bits>=5){bits-=5;label+=alphabet[(accumulator>>>bits)&31];}
  }
  return {secret,label};
}
export function encryptSecret(secret:Buffer,account:string){
  const iv=randomBytes(12);
  const cipher=createCipheriv("aes-256-gcm",mfaKey(),iv);
  cipher.setAAD(Buffer.from(account));
  const encrypted=Buffer.concat([cipher.update(secret),cipher.final()]);
  return Buffer.concat([iv,cipher.getAuthTag(),encrypted]).toString("base64");
}
export function decryptSecret(value:string,account:string){
  const data=Buffer.from(value,"base64");
  const cipher=createDecipheriv("aes-256-gcm",mfaKey(),data.subarray(0,12));
  cipher.setAAD(Buffer.from(account));
  cipher.setAuthTag(data.subarray(12,28));
  return Buffer.concat([cipher.update(data.subarray(28)),cipher.final()]);
}
export function totpStep(secret:Buffer,code:string,now:number,lastStep:number){
  if(!/^\d{6}$/.test(code))return null;
  const current=Math.floor(now/period);
  for(const step of [current-1,current,current+1]){
    if(step<=lastStep||step<0)continue;
    const counter=Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(step));
    const digest=createHmac("sha1",secret).update(counter).digest();
    const offset=digest.at(-1)!&15;
    const expected=String((digest.readUInt32BE(offset)&0x7fffffff)%1_000_000).padStart(6,"0");
    if(timingSafeEqual(Buffer.from(expected),Buffer.from(code)))return step;
  }
  return null;
}
export function generateRecoveryCodes(){
  return Array.from({length:10},()=>randomBytes(12).toString("hex").toUpperCase().match(/.{4}/g)!.join("-"));
}
export function recoveryDigest(account:string,value:string){
  const code=value.toUpperCase().replace(/[-\s]/g,"");
  if(!/^[A-F0-9]{24}$/.test(code))return null;
  return createHmac("sha256",mfaKey()).update("recovery:"+account+":"+code).digest("hex");
}
