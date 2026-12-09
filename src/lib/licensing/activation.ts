import {AccessError} from "@/lib/access/server";
import {serviceGroups} from "./features.mjs";
import type {AppUser} from "@/lib/dcb/types";
import {applyActivation,licenseStatus,prepareInstallation,registrationInfo} from "./server.mjs";

function owner(actor:AppUser){
  if(actor.role!=="gm")throw new AccessError(403,"إدارة ترخيص الشركة للمالك أو المدير العام.");
  if(!licenseStatus().required)throw new AccessError(409,"إدارة التفعيل متاحة في التشغيل التجاري.");
}
export function activationDetails(actor:AppUser){
  owner(actor);
  let registration;
  try{registration=registrationInfo();}catch(error){
    if(!(error instanceof Error&&"code" in error&&error.code==="ENOENT")&&process.env.SEZAR_LICENSE_DIR)
      throw new AccessError(409,"تعذرت قراءة تسجيل التثبيت. راجع إعدادات خادم الشركة.");
  }
  return {registration,license:licenseStatus(),companyPreset:process.env.SEZAR_LICENSE_COMPANY};
}
export function updateActivation(actor:AppUser,input:Record<string,unknown>){
  owner(actor);
  try{
    if(input.action==="register"){
      const name=typeof input.name==="string"?input.name.trim():"";
      const company=typeof input.company==="string"?input.company.trim().toLowerCase():"";
      if(!name||name.length>120||!company)throw new Error("راجع اسم الشركة ومعرّفها.");
      prepareInstallation(process.env,{name,company});
    }else if(input.action==="activate"&&typeof input.code==="string"){
      const scope=input.scope;
      if(scope!==undefined&&(typeof scope!=="string"||(scope!=="app"&&!Object.hasOwn(serviceGroups,scope))))
        throw new Error("Activation code belongs to another section.");
      applyActivation(input.code.trim(),process.env,scope as string|undefined);
    }
    else throw new Error("راجع بيانات التفعيل.");
  }catch(error){
    const reason=error instanceof Error?error.message:"";
    const messages:Record<string,string>={
      "Activation code belongs to another section.":"هذا الكود يخص التطبيق أو مجموعة خدمات أخرى.",
      "Activation code belongs to another installation.":"كود التفعيل صادر لشركة أو تثبيت آخر.",
      "The activation code has expired.":"انتهت صلاحية الكود.",
      "The activation code is not valid yet.":"لم يبدأ سريان الكود. تحقق من ساعة الخادم.",
      "Activation revision must be newer than the installed revision.":"هذا الإصدار قديم أو مطبّق بالفعل.",
      "This installation is already registered to another company.":"هذا التثبيت مرتبط بشركة أخرى.",
      "Company does not match the configured identifier.":"معرّف الشركة يختلف عن المعرف المثبّت على الخادم.",
      "Invalid activation signature.":"توقيع الكود لا يطابق المفتاح العام المثبّت. استخدم كودًا أصدرته أداة الماستر بالمفتاح الخاص المقابل.",
      "Invalid activation code.":"ألصق كود التفعيل كاملاً من أداة الماستر. يبدأ بـ sezar1.",
      "Invalid activation payload.":"بيانات كود التفعيل غير صالحة. أعد إصداره من أداة الماستر.",
      "Issuer public key file is missing.":"ملف المفتاح العام غير موجود. ضع issuer-public.pem في المسار الذي تعرضه نافذة تشغيل الشركة بجوار Public key location.",
      "Cannot read issuer public key.":"تعذّرت قراءة المفتاح العام. تحقّق من مسار الملف وصلاحية القراءة لحساب تشغيل التطبيق.",
      "Invalid issuer public key.":"ملف المفتاح العام غير صالح. اختر issuer-public.pem الذي نزلته من أداة الماستر.",
      "Set SEZAR_LICENSE_PUBLIC_KEY to an absolute path.":"مسار المفتاح العام غير مضبوط. استخدم مشغّل الشركة أو اضبط SEZAR_LICENSE_PUBLIC_KEY بمسار مطلق.",
      "Installation registration is missing.":"لم يُسجّل هذا التثبيت بعد. أنشئ كود تسجيل الشركة أولاً.",
      "This installation uses an integrated service plan. Apply a new application code.":"أرسل كوداً جديداً للباقة الكاملة.",
    };
    throw new AccessError(422,messages[reason]??"تعذّر إتمام التفعيل. تحقق من البيانات والكود والمفتاح العام على الخادم.");
  }
  return activationDetails(actor);
}
