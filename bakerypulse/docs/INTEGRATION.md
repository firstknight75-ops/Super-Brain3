# عقد التكامل: ERP وSuper Brain

## 0. مبدأ الملكية

| المرجع | يملك |
|---|---|
| **ERP الشركة** | خطة الإنتاج، أوامر التصنيع، الوصفات المعتمدة، المواد والتشغيلات، التكاليف المعيارية، الفواتير، القيود، الإقفال المالي |
| **BakeryPulse** | الدفعة، تشغيلات المواد، الاستهلاك، الإنتاج المطابق/المحجوز/المعاد تشغيله، الهدر، التوقف، الفحوص، الحجز، التكلفة التشغيلية وفق سياسة المصنع |
| **Super Brain** | القضية، الأدلة، الاعتماد، التكليف، المتابعة، قياس الأثر، حوكمة القرار |

لا يكتب BakeryPulse في جداول ERP أو Super Brain. كل تبادل عبر HTTP بعقود وإصدارات ومفاتيح منع تكرار.

## 1. Super Brain — ما فُحص فعليًا

فُحص كود Super Brain و`openapi.json` واختباراته، ثم شُغّل خادم حقيقي على `127.0.0.1:7070` وأُتمت دورة كاملة. المسارات المستخدمة:

| المسار | الغرض | الهوية |
|---|---|---|
| `GET /api/v1/health` | صحة الخدمة | مفتاح التطبيق |
| `POST /api/v1/access/login` | جلسة حساب خدمة | مفتاح التطبيق + مستخدم/كلمة مرور |
| `POST /api/v1/observations` | رصد انحراف أو إثبات أو قياس | جلسة `ingest` |
| `GET /api/v1/cycle` | قراءة القضايا والمهام والحالة | جلسة `approve` |
| `POST /api/v1/cycle` | approve / assign / proof / measure / retry | جلسة الدور المناسب |
| `POST /api/v1/cases/:id/scenario?operation=manufacturing` | محرك السيناريو | جلسة `approve` |

### الهوية والفصل

كل طلب يحمل:

```http
x-super-brain-client: bakerypulse
x-super-brain-key: <سر الخادم>
Cookie: <جلسة الحساب>
```

- `SUPER_BRAIN_CLIENT_KEY` هو هوية **التطبيق**، وليس هوية المعتمد.
- `SUPER_BRAIN_ACCOUNTS` يحمل جلسات خدمة منفصلة: `ingest` لإنشاء الرصد، `approve` للقراءة والاعتماد والسيناريو والقياس، `proof.sales` و`proof.finance` لإثبات التنفيذ.
- المستخدم البشري الذي ضغط الإجراء يُسجل في `audit_log` المحلي مع `requestId`، بينما تبقى جلسة Super Brain جلسة خدمة. هذا يمنع تخزين كلمات مرور الأشخاص في BakeryPulse.
- `SUPER_BRAIN_ROLE_MAP` يحدد أي جلسة تُستخدم لدور BakeryPulse. الافتراضي: `executive→approve`, `finance→proof.finance`, `production/operator→proof.sales`.
- الجلسات تُخزن في ذاكرة الخادم فقط لمدة 10 دقائق، ولا تُكتب في القاعدة أو السجل.

### تدفق الرصد إلى الإغلاق

1. **الكشف** — `detectBatchDeviations` يقارن تكلفة الدفعة/الكرتونة أو الهدر بخط الأساس المعتمد (تكلفة معيارية أو متوسط الخط). يُنشئ `deviations` ويضع رصدًا في `sb_outbox` بمفتاح `sb-observation:<deviationId>`.
2. **الإرسال** — `POST /api/integration/brain/sync` يرسل الرصد بجلسة `ingest`. إن نجح، يحدّث `deviations.status=case_linked` ويستدعي `syncCase`.
3. **فتح القضية** — Super Brain يفتح قضية أو يربط بالموضوع `cash`. يعيد `caseId`. يخزن BakeryPulse `sb_cases` و`decision_links` مع الدفعة والانحراف.
4. **السيناريو** — `POST /api/cases/:id/scenario` يستدعي محرك Super Brain. يرسل وقائع الدفعة ومرجع التكلفة. يحسب Super Brain خمسة بدائل (خطة، تحويل خط، وردية إضافية، صيانة، مورد)، ويحفظ اللقطة ويُرجع `run_id` وإصدار القضية. عند تعذّر الحساب يرد الطلب بالخطأ ويستمر التشغيل المحلي. عند الاعتماد يُرسل المعرّف نفسه؛ تُرفض اللقطة القديمة أو البديل المانع أو الميزانية الأقل من كلفته. قياس الأثر المالي لبديل التصنيع هو صافي الأثر وفق دليل مستقل.
5. **الاعتماد** — `approve` بميزانية ومستهدف وملاحظة. يُحفظ في `decision_links.decision` مع لقطة السيناريو.
6. **التكليف** — `assign` بمهام لكل دور ومالك وموعد.
7. **الإثبات** — `proof` من `production.lead` (دور sales) و`finance.lead` (دور finance). كل إثبات يحتاج مرجعًا فريدًا.
8. **القياس** — `measure` بنوافذ 1/3/7. يرسل BakeryPulse الرصد بفترة موثقة، ثم ينفذ القياس بجلسة `approve` لأن Super Brain يسمح بالقياس لمالك القضية. يُحفظ الفاعل الحقيقي (المالية) في تدقيق BakeryPulse، ويُحفظ `measurement` و`impact_value` في رابط القرار.
9. **الإغلاق** — عند بلوغ النافذة النهائية وتحقق الأثر تُغلق القضية. إن لم يتحقق يبقى الباب لدورة تصحيح `retry` تحفظ المحاولة السابقة.

### قيود المحركات والفجوات

- محرك السيناريو في Super Brain يحتاج مدخلات موثقة (سلسلة الطلب، قيود المسارات، أسعار). بدونه يعيد `INVALID_INPUT`، وهذا يظهر صراحةً في الواجهة ولا يُخفى.
- القياس الرسمي يحتاج جلسة مالك القضية؛ لذلك يستخدم BakeryPulse جلسة `approve` للقياس مع حفظ الفاعل المحلي. هذا قرار موثق في الكود.
- Super Brain يرفض مرجع إثبات أو قياس مستخدمًا سابقًا. يجب أن تكون مراجع المستندات فريدة.
- نوافذ القياس تعتمد تواريخ التنفيذ. اختبار القبول يعدّل `cases.assignedAt` و`case_tasks.completedAt` في قاعدة دورة الاختبار إلى تاريخ قبل 8 أيام حتى ينفذ 1/3/7 فورًا؛ الخدمة نفسها لا تُختبر بمحاكاة.
- لا تُستخدم واجهات Super Brain غير المتحققة (مثل أي توسيع جديد) في هذا الإصدار. أي توسيع مستقبلي يجب أن يضيف عقدًا مختبَرًا وعميلًا متوافقًا.

### outbox ومنع التكرار

- `sb_outbox` يحفظ `event_key` فريدًا لكل انحراف أو رصد. `flushOutbox` يعالج 20 حدثًا في الدفعة.
- فشل 502/503 يبقي الحالة `pending` لإعادة المحاولة؛ الرفض المنطقي يصبح `failed` مع `last_error`.
- إعادة المزامنة لا تنشئ قضية جديدة لنفس الموضوع؛ اختبار `superbrain.test.mjs` يثبت ثبات عدد القضايا بعد مزامنة ثانية.
- عند تعذر Super Brain يستمر تسجيل الإنتاج والجودة محليًا، ويظهر الرصد كـ«بانتظار المزامنة». لا يُعلن اعتماد قرار لم يقبله Super Brain.

## 2. ERP — العقد الحالي

### محوّل HTTP

```http
POST {ERP_BASE_URL}/api/v1/production/actual
content-type: application/json
x-client-id: bakerypulse
x-api-key: <ERP_API_KEY>
idempotency-key: actual:<batchCode>:costv<version>:qty<qty>
```

```json
{
  "refKey": "actual:B-BISC-20261207-001:costv1:qty11520",
  "operation": "actual_production",
  "payload": {
    "batchCode": "B-BISC-20261207-001",
    "workOrder": "WO-BISC-101",
    "itemCode": "BISC-CHOC",
    "itemName": "بسكويت شوكولاتة ٤٠غ",
    "lineCode": "BISC-L1",
    "customerCode": "CUS-GRP",
    "customerName": "مجموعة أسواق",
    "actualQty": 11520,
    "goodQty": 11520,
    "reservedQty": 0,
    "reworkQty": 0,
    "wasteQty": 240,
    "cartons": 480,
    "costPerCarton": 4623.9,
    "totalCost": 2219472,
    "costVersion": 1,
    "costStatus": "documented",
    "unit": "piece",
    "flags": {"qualityHold": false, "costVerified": true},
    "periodEnd": "2026-12-07T..."
  }
}
```

الرد المتوقع:

```json
{"status": "accepted", "documentRef": "ERP-ACT-0001"}
```

أو رفض منطقي:

```json
{"status": "rejected", "code": "ERP-LOCK-01", "error": "قفل مؤقت..."}
```

- `2xx` مع `status=accepted` → قبول.
- `2xx` مع `status=rejected` → رفض نهائي يحتاج تصحيحًا وإعادة محاولة.
- أي `HTTP` آخر → `pending_send`، ويُعاد الإرسال لاحقًا بنفس `idempotency-key`.
- لا تُرسل الحركة نفسها مرتين: `ref_key` في `erp_submissions` فريد، والمحوّل يحمل المفتاح نفسه.

### محوّل mock

محوّل اختبار داخلي يرفض أول محاولة لكل مفتاح بالرمز `ERP-LOCK-01`، ثم يقبل إعادة المحاولة ويعيد `ERP-ACT-####`. يرفض أيضًا الكمية الصفرية، والكمية المحجوزة، والتكلفة غير المعتمدة. هذا يثبت مسار الرفض/الإعادة/المطابقة دون نظام شركة.

### ما ينتظر ERP الحقيقي

- مسار تسجيل الدخول/التفويض الفعلي وبيانات حساب الاختبار.
- مواصفة حقول أمر التصنيع والوصفة والفواتير إن اختلفت عن CSV الحالي.
- عقد أوامر الشراء وفواتير المورد للمرحلة الثانية من مطابقة الشراء: مفتاح سطر الأمر، والسعر، والعملة، وحالة المستند. التفصيل في [`ERP-FEED.md`](./ERP-FEED.md#9-المرحلة-الثانية--عقد-أوامر-الشراء-وفواتير-المورد).
- عقد إلغاء/تصحيح حركة بعد قبولها، وكيف يعيد ERP المطابقة.
- فحص أن الحجز يظهر ويُحترم في **نقطة الصرف الفعلية** إن كان الصرف يتم من ERP. BakeryPulse يرسل `quality_hold` و`quality_release`، لكن فرض الحجز عند الصرف في ERP يحتاج تأكيد النظام.
- بيانات المصنع الحقيقية: الخطوط، السرعات، معايير الطاقة، نسب الهدر المسموحة، وأسعار المواد.

## 3. استيراد ERP عبر الملفات

طريقة التغذية اليومية (ملفات بساعة ثابتة أو مرآة قاعدة قراءة فقط)، والبيانات المطلوبة، وشروط القبول، وخطة التراجع محددة في [`docs/ERP-FEED.md`](./ERP-FEED.md). ما يلي هو عقد الحقول الحالي الذي يعتمد عليه ذلك التصميم.

كل نوع له حقول إلزامية واختيارية، ومعاينة تعرض الأخطاء لكل صف ومجاميع المطابقة. لا يُكتب شيء في المعاينة؛ التأكيد يحتاج رمزًا مربوطًا ببصمة الملف، وتغيير الملف يرفض بـ`PREVIEW_STALE`.

| النوع | المفتاح | الحقول الأساسية |
|---|---|---|
| `plan` | `planCode` + `workOrder` | `planDate,itemCode,lineCode,qty,dueDate,recipeCode,recipeVersion?,customerCode?` |
| `recipe` | `recipeCode` + `recipeVersion` + `componentCode` | `itemCode,yieldQty,unitsPerCarton,componentQty,uom,wastePct?,status?` |
| `materials` | `itemCode` + `lotCode` | `itemName,category,uom,standardCost,supplierCode?,receivedAt?,expiry?,qty,poRef?` |
| `standardCosts` | `itemCode` + `effectiveFrom` + السعر | `standardCost` |
| `invoices` | `document` | `itemCode,customerCode,date,quantity,revenue,channel?,isReturn?` |
| `deliveries` | `supplierCode` + `document` | `itemCode,dueDate,receivedAt,ordered,delivered,accepted,rejected` |
| `purchaseOrders` (المرحلة الثانية) | `code` (مفتاح سطر الأمر) | `poNumber,lineNo,supplierCode,itemCode,orderedQty,unitPrice,currency,poDate,dueDate,status` |
| `supplierInvoices` (المرحلة الثانية) | `document` + `lineNo` + `isCreditNote` | `poCode,supplierCode,itemCode,invoiceDate,quantity,unitPrice,netAmount,currency,isCreditNote,status` |

عقد المرحلة الثانية من مطابقة الشراء (أوامر الشراء وفواتير المورد بالسعر والعملة) محدد في §9 من [`ERP-FEED.md`](./ERP-FEED.md#9-المرحلة-الثانية--عقد-أوامر-الشراء-وفواتير-المورد). لا يُنفَّذ قبل اعتماد عينة ERP من المشتريات والمالية، ويبقى BakeryPulse قارئًا بلا مسار كتابة.

قواعد الاستيراد:

- الوصفة صف لكل مكوّن؛ إعادة الاستيراد تضيف المكوّن الناقص فقط ولا تعدّل كمية قائمة.
- استيراد الخطة لأمر موجود يحدّث الأمر ولا ينشئ نسخة ثانية.
- استيراد التشغيلة نفسها لا يكرر الكمية؛ يعيد `skipped`.
- الفاتورة بتاريخ مستقبلي أو عميل غير موجود تُرفض.
- كل استيراد مسجل في `import_runs` مع العدد والحالات والملف والبصمة.

## 4. أمن التكامل

- لا مفاتيح في الواجهة أو الكود أو Git. `.env` مستثنى، والأسرار في مدير أسرار الإنتاج.
- جلسات BakeryPulse كوكي `HttpOnly` و`SameSite=Strict`، وتُفرض على كل مسار ما عدا الصحة وتسجيل الدخول.
- الطلبات الكتابية من أصل غير موثوق تُرفض ما لم يكن الأصل في `BP_TRUSTED_ORIGINS`؛ لا تعتمد على `Origin` وحدها للحماية.
- كل إجراء حساس يمر عبر `requirePermission` + فحص نطاق الخط + `audit`.
- استجابات API `cache-control: no-store`.
- لا تُسجل أجسام الطلبات التي تحمل أسرارًا. السجلات تحتفظ بـ`requestId` والحالة والخطأ.

## 5. التحقق المطبق

- `npm test` — 18 اختبارًا محليًا عبر HTTP.
- `npm run test:superbrain` — دورة حقيقية ضد خادم Super Brain: رصد، قضية، سيناريو، اعتماد، تكليف، إثباتان، قياس 1/3/7، إغلاق بأثر 260,000، ثم مزامنة ثانية بلا قضية مكررة.
- اختبار Super Brain يحتاج `SUPER_BRAIN_*` وخادمًا يعمل؛ بدونه يُتخطى ويظل موثقًا كاختبار تكامل غير منفذ في تلك البيئة.
