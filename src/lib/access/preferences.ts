export const languages = {ar:"العربية",ckb:"کوردی (سۆرانی)",en:"English"} as const;
export type Language = keyof typeof languages;
export const defaultPreferences = {language:"ar" as Language,reduceMotion:false};

export const accountCopy = {
  ar:{settings:"إعدادات",profile:"الملف الشخصي",name:"الاسم الظاهر",username:"اسم الدخول",language:"لغة الواجهة",motion:"تقليل الحركة",save:"حفظ التغييرات",saved:"حُفظت إعداداتك.",password:"تغيير كلمة المرور",logout:"تسجيل الخروج",menu:"القائمة",pages:"ظهور الصفحات",limited:"تُطبّق اللغة على الإعدادات والتنقّل الأساسي. محتوى صفحات العمل بالعربية."},
  ckb:{settings:"ڕێکخستنەکان",profile:"پرۆفایل",name:"ناوی پیشاندراو",username:"ناوی بەکارهێنەر",language:"زمانی ڕووکار",motion:"کەمکردنەوەی جووڵە",save:"پاشەکەوتکردنی گۆڕانکارییەکان",saved:"ڕێکخستنەکانت پاشەکەوت کران.",password:"گۆڕینی تێپەڕەوشە",logout:"چوونەدەرەوە",menu:"لیستە",pages:"پیشاندانی پەڕەکان",limited:"زمان بۆ ڕێکخستنەکان و ڕێنیشاندەری سەرەکی کار دەکات. ناوەڕۆکی پەڕەکانی کار بە عەرەبییە."},
  en:{settings:"Settings",profile:"Profile",name:"Display name",username:"Username",language:"Interface language",motion:"Reduce motion",save:"Save changes",saved:"Settings saved.",password:"Change password",logout:"Sign out",menu:"Menu",pages:"Page visibility",limited:"Language applies to settings and primary navigation. Work page content is in Arabic."},
} as const;

const primaryLabels:Record<string,[string,string]>={
  me:["My work","کاری من"],
  "command-room":["Command room","ژووری بەڕێوەبردن"],
  cases:["Cases","کەیسەکان"],
  deviations:["Deviations","لادانەکان"],
  inventory:["Inventory and transfers","کۆگا و گواستنەوە"],
  collection:["Collections and credit","کۆکردنەوە و قەرز"],
  "field-execution":["Execution tracking","بەدواداچوونی جێبەجێکردن"],
  offers:["Commercial offers","ئۆفەرە بازرگانییەکان"],
  raid:["Governance register","تۆماری حوکمڕانی"],
  strategy:["Strategy and targets","ستراتیژ و ئامانجەکان"],
  portfolio:["Strategic portfolio","پۆرتفۆلیۆی ستراتیژی"],
  "company-map":["Company map","نەخشەی کۆمپانیا"],
  "plan-kpis":["Budget and sales targets","بودجە و ئامانجەکانی فرۆشتن"],
  "mind-lab":["Decision lab","تاقیگەی بڕیار"],
  ask:["Ask Me","لە من بپرسە"],
  "weekly-report":["Weekly report","ڕاپۆرتی هەفتانە"],
  memory:["Decision history","مێژووی بڕیارەکان"],
  "data-center":["Data imports","هاوردەکردنی داتا"],
  rules:["Detection rules","یاساکانی دۆزینەوە"],
  settings:["Account administration","بەڕێوەبردنی هەژمارەکان"],
  today:["Today","ئەمڕۆ"],
  operations:["Operations","کارگێڕی"],
  analysis:["Analysis and decisions","شیکاری و بڕیارەکان"],
  system:["System","سیستەم"],
};

export function navigationLabel(key:string,original:string,language:Language){
  return language==="ar"?original:primaryLabels[key]?.[language==="en"?0:1]??original;
}
