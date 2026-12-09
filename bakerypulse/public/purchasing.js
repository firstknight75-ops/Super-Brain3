import {api, store, go} from "./store.js";
import {esc, integer, decimal, badge, empty, pageHeader, shortDay, uomLabel, toast, money} from "./ui.js";

const todayIso = () => new Intl.DateTimeFormat("en-CA", {timeZone: "Asia/Baghdad"}).format(new Date());
const addDays = (iso, days) => {
  const date = new Date(`${iso}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};
const query = key => store.query?.get(key) ?? "";
const isIsoDate = value => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
};

const flagLabels = {
  not_received: "لم يُستلم بعد",
  overdue: "متأخر (غير مستلم)",
  late_receipt: "وصل متأخر",
  short_delivered: "نقص استلام",
  over_delivered: "استلام زائد",
  quality_rejection: "رفض جودة",
  quantity_mismatch: "كميات غير متوازنة",
  missing_receipt: "بلا استلام",
  missing_invoice: "بلا فاتورة",
  over_invoiced: "فاتورة تزيد على المستلم",
  unbilled_receipt: "استلام غير مفوتر",
  price_variance: "فرق سعر",
  currency_mismatch: "اختلاف عملة",
  receipt_order_mismatch: "كمية الاستلام تخالف الأمر",
};
const flagTones = {
  not_received: "danger", overdue: "danger", late_receipt: "warn",
  short_delivered: "warn", over_delivered: "warn", quality_rejection: "danger",
  quantity_mismatch: "danger", missing_receipt: "danger", missing_invoice: "warn",
  over_invoiced: "danger", unbilled_receipt: "warn", price_variance: "danger",
  currency_mismatch: "danger", receipt_order_mismatch: "warn",
};

function flags(row) {
  return (row.flags ?? []).map(flag =>
    badge(flagTones[flag] ?? "neutral", flagLabels[flag] ?? flag)).join(" ");
}

function status(row) {
  return row.flags?.length ? flags(row) : badge("ok", "سليم");
}

function matchStatus(row) {
  return row.flags?.length ? flags(row) : badge("ok", "مطابق");
}

function invoiceStatus(line) {
  if (line.creditNote) return badge("neutral", "إشعار دائن");
  const marks = [];
  if (!line.currencyMatches) marks.push(badge("danger", "اختلاف عملة"));
  if (line.overTolerance) marks.push(badge("danger", "فرق سعر"));
  return marks.length ? marks.join(" ") : badge("ok", "مطابق");
}

function pct(value) {
  return value === null || value === undefined ? "—" : `${decimal(value)}%`;
}

const arabicUnitPrice = new Intl.NumberFormat("ar-IQ", {maximumFractionDigits: 4});
const unitPrice = value => value === null || value === undefined
  ? "—" : arabicUnitPrice.format(Number(value));
const amount = (value, currency) => currency && currency !== "IQD"
  ? `${decimal(value)} ${esc(currency)}`
  : money(value);

/* One order line can hold invoice money in more than one currency. Each amount stays
   on its own line, and an amount in another currency is marked, never added up. */
function currencyValues(values, key, orderCurrency) {
  if (!values?.length) return "—";
  return values.map(row => {
    const foreign = row.currency !== orderCurrency;
    return `<div class="currency-line${foreign ? " off-currency" : ""}">${amount(row[key], row.currency)}${foreign
      ? ` <span class="tiny">غير عملة الأمر</span>` : ""}</div>`;
  }).join("");
}

function lateText(row) {
  if (!row.received) return row.lateDays > 0 ? `متأخر ${integer(row.lateDays)} يومًا` : "في الموعد";
  return row.lateDays > 0 ? `${integer(row.lateDays)} يومًا` : "في الموعد";
}

function stageTabs(stage) {
  return `<div class="tabs" id="purchase-tabs">
    ${[[1, "استلام الموردين"], [2, "المطابقة المالية"]].map(([value, label]) =>
      `<button type="button" data-stage="${value}" class="${stage === value ? "active" : ""}">${label}</button>`).join("")}
  </div>`;
}

function filterCard(stage, from, to) {
  return `<div class="card" style="margin-bottom:14px">
    <div class="actions" style="align-items:end">
      <label class="field" style="margin:0">من<input type="text" maxlength="10" dir="ltr" class="mono" id="purchase-from" value="${esc(from)}" placeholder="YYYY-MM-DD" autocomplete="off" aria-label="من (YYYY-MM-DD)" /></label>
      <label class="field" style="margin:0">إلى<input type="text" maxlength="10" dir="ltr" class="mono" id="purchase-to" value="${esc(to)}" placeholder="YYYY-MM-DD" autocomplete="off" aria-label="إلى (YYYY-MM-DD)" /></label>
      <button class="btn primary" id="purchase-apply">تطبيق</button>
      <span class="tiny muted">${stage === 2
        ? "التواريخ بصيغة ISO (YYYY-MM-DD). تُفلتر أوامر الشراء حسب تاريخ الاستحقاق مع فواتير الفترة نفسها."
        : "التواريخ بصيغة ISO (YYYY-MM-DD). تُفلتر التسليمات حسب تاريخ الاستحقاق. المطابقة منفصلة عن مطابقة البيع."}</span>
    </div>
  </div>`;
}

/* Phase 1: the ERP receipt leg only. No prices, no invoices. */
function phaseOne(data) {
  const rows = data.lines ?? [];
  const flagged = rows.filter(row => row.acceptance?.blocked);
  const lateReceived = rows.filter(row => row.received && row.lateDays > 0).length;
  const pending = rows.filter(row => !row.received).length;
  const otherFlags = rows.filter(row => row.received && row.lateDays === 0 && row.acceptance?.blocked);
  const qualityRejected = otherFlags.filter(row => row.flags?.includes("quality_rejection")).length;
  const shortDelivered = otherFlags.filter(row => !row.flags?.includes("quality_rejection")
    && row.flags?.includes("short_delivered")).length;
  const otherFlagged = otherFlags.length - qualityRejected - shortDelivered;
  const totals = data.totals ?? {};
  return `
    <div class="kpis purchase-kpis" style="margin-bottom:14px">
      <div class="kpi brand"><div class="label">التسليمات</div><div class="value">${integer(totals.deliveries)}</div>
        <div class="hint">${shortDay(data.from)} — ${shortDay(data.to)}</div></div>
      <div class="kpi"><div class="label">المطلوب ← المستلم</div><div class="value">${integer(totals.delivered)}</div>
        <div class="hint">من ${integer(totals.ordered)} مطلوبًا · توريد ${pct(totals.fillRatePct)}</div></div>
      <div class="kpi ${totals.rejected ? "danger" : "ok"}"><div class="label">مرفوض</div><div class="value">${integer(totals.rejected)}</div>
        <div class="hint">نسبة الرفض ${pct(totals.rejectionPct)} من المستلم</div></div>
      <div class="kpi ${flagged.length ? "warn" : "ok"}"><div class="label">بحاجة متابعة</div><div class="value">${integer(flagged.length)}</div>
        <div class="hint" id="purchase-followup-hint" title="كل صف يُحسب مرة واحدة؛ الصف المتأخر والمرفوض يُحسب ضمن المتأخر.">${integer(lateReceived)} متأخر · ${integer(qualityRejected)} رفض جودة · ${integer(shortDelivered)} نقص استلام · ${integer(pending)} غير مستلم${otherFlagged ? ` · ${integer(otherFlagged)} أخرى` : ""}</div></div>
    </div>
    <div class="card" style="margin-bottom:14px">
      <div class="card-title"><h2>تسليمات الموردين</h2><span class="tiny muted">${integer(rows.length)} بندًا</span></div>
      ${rows.length ? `<div class="table-wrap"><table class="purchase-table"><thead><tr>
        <th class="purchase-doc">المستند</th><th>المورد / الصنف</th><th>الاستحقاق / الوصول</th><th>المطلوب</th><th>المستلم</th><th>المقبول</th><th>المرفوض</th><th>نسبة الرفض</th><th class="purchase-late">التأخر</th><th>الحالة</th>
      </tr></thead><tbody>${rows.map(row => `<tr>
        <td class="purchase-doc mono small">${esc(row.document)}</td>
        <td>${esc(row.supplier)}<div class="tiny muted">${esc(row.item)} · ${esc(uomLabel(row.uom))}</div></td>
        <td class="small">${shortDay(row.dueDate)}<div class="tiny muted">${row.receivedDate ? shortDay(row.receivedDate) : "لم يُستلم"}</div></td>
        <td class="numeric">${integer(row.ordered)}</td>
        <td class="numeric">${integer(row.delivered)}</td>
        <td class="numeric">${integer(row.accepted)}</td>
        <td class="numeric">${integer(row.rejected)}</td>
        <td class="numeric">${pct(row.rejectionPct)}</td>
        <td class="purchase-late small">${lateText(row)}</td>
        <td>${status(row)}</td>
      </tr>`).join("")}</tbody></table></div>` : empty("لا توجد تسليمات في الفترة.")}
    </div>
    <div class="card">
      <div class="card-title"><h2>قاعدة القراءة</h2></div>
      <ul class="tiny muted" style="margin:0; padding-inline-start:18px">
        <li>التأخر = تاريخ الوصول − تاريخ الاستحقاق؛ للتسليم غير المستلم يُحسب حتى تاريخ اليوم.</li>
        <li>نسبة الرفض = المرفوض ÷ المستلم. نسبة التوريد = المستلم ÷ المطلوب.</li>
        <li>«بحاجة متابعة» تضم النقص والزيادة ورفض الجودة وعدم توازن الكميات والتأخر.</li>
      </ul>
      <p class="tiny muted" style="margin-top:8px">${esc(data.policy)}</p>
    </div>`;
}

/* Phase 2: read-only match of order price and currency against supplier invoice lines. */
function phaseTwo(data) {
  const lines = data.lines ?? [];
  const invoiceLines = data.invoiceLines ?? [];
  const unmatched = data.unmatchedInvoices ?? [];
  const currencyTotals = data.totalsByCurrency ?? [];
  const totals = data.totals ?? {};
  return `
    <div class="kpis purchase-kpis" style="margin-bottom:14px">
      <div class="kpi brand"><div class="label">أوامر الشراء</div><div class="value">${integer(totals.orders)}</div>
        <div class="hint">${integer(currencyTotals.length)} عملة</div></div>
      <div class="kpi ok"><div class="label">مطابقة</div><div class="value">${integer(totals.matched)}</div>
        <div class="hint">بلا أعلام</div></div>
      <div class="kpi ${totals.flagged ? "warn" : "ok"}"><div class="label">بحاجة مراجعة</div><div class="value">${integer(totals.flagged)}</div>
        <div class="hint">سعر أو عملة أو كمية</div></div>
      <div class="kpi ${unmatched.length ? "danger" : "ok"}"><div class="label">فواتير بلا أمر</div><div class="value">${integer(unmatched.length)}</div>
        <div class="hint">لا تُطابق بصمت</div></div>
    </div>

    <div class="card" style="margin-bottom:14px">
      <div class="card-title"><h2>المجاميع حسب العملة</h2><span class="tiny muted">لا تُجمع عملات مختلفة في رقم واحد</span></div>
      ${currencyTotals.length ? `<div class="table-wrap"><table class="purchase-table" id="purchase-currency-totals"><thead><tr>
        <th>العملة</th><th>أوامر</th><th>قيمة الأوامر</th><th>قيمة الفواتير</th><th>إشعارات دائن</th><th>صافي الفواتير</th><th>الفرق</th><th>بحاجة مراجعة</th>
      </tr></thead><tbody>${currencyTotals.map(row => `<tr>
        <td class="mono">${esc(row.currency)}</td>
        <td class="numeric">${integer(row.orders)}</td>
        <td class="numeric">${amount(row.orderedValue, row.currency)}</td>
        <td class="numeric">${amount(row.invoiceValue, row.currency)}${row.foreignInvoiceValue
          ? `<div class="tiny muted">${amount(row.foreignInvoiceValue, row.currency)} من أوامر بعملة أخرى</div>` : ""}</td>
        <td class="numeric">${amount(row.creditValue, row.currency)}</td>
        <td class="numeric">${amount(row.netInvoiceValue, row.currency)}</td>
        <td class="numeric" title="صافي فواتير العملة نفسها − قيمة الأوامر">${row.difference === null
          ? "—" : amount(row.difference, row.currency)}</td>
        <td class="numeric">${integer(row.flagged)}</td>
      </tr>`).join("")}</tbody></table></div>` : empty("لا توجد قيم في الفترة.")}
    </div>

    <div class="card" style="margin-bottom:14px">
      <div class="card-title"><h2>أسطر الفواتير مقابل سعر الأمر</h2><span class="tiny muted">${integer(invoiceLines.length)} سطرًا</span></div>
      ${invoiceLines.length ? `<div class="table-wrap"><table class="purchase-table" id="purchase-invoice-lines"><thead><tr>
        <th class="purchase-doc">الفاتورة</th><th class="purchase-doc">أمر الشراء</th><th>المورد / الصنف</th><th>الكمية</th><th>سعر الفاتورة</th><th>سعر الأمر</th><th>فرق السعر</th><th>الحالة</th>
      </tr></thead><tbody>${invoiceLines.map(line => `<tr>
        <td class="purchase-doc mono small">${esc(line.document)}</td>
        <td class="purchase-doc mono small">${esc(line.code)}</td>
        <td>${esc(line.supplier)}<div class="tiny muted">${esc(line.item)}</div></td>
        <td class="numeric">${integer(line.quantity)}</td>
        <td class="numeric">${line.creditNote ? "—" : `${unitPrice(line.unitPrice)} ${esc(line.currency)}`}</td>
        <td class="numeric">${unitPrice(line.poUnitPrice)} ${esc(line.poCurrency)}</td>
        <td class="numeric">${line.variancePct === null ? "—" : `${decimal(line.variancePct)}%`}</td>
        <td>${invoiceStatus(line)}</td>
      </tr>`).join("")}</tbody></table></div>` : empty("لا توجد فواتير في الفترة.")}
    </div>

    <div class="card" style="margin-bottom:14px">
      <div class="card-title"><h2>بنود أوامر الشراء</h2><span class="tiny muted">${integer(lines.length)} بندًا</span></div>
      ${lines.length ? `<div class="table-wrap"><table class="purchase-table" id="purchase-orders"><thead><tr>
        <th class="purchase-doc">أمر الشراء</th><th>المورد / الصنف</th><th>سعر الأمر</th><th>المستلم</th><th>المفوتر</th><th>إشعارات دائن</th><th>صافي الفواتير</th><th>الحالة</th>
      </tr></thead><tbody>${lines.map(row => `<tr>
        <td class="purchase-doc mono small">${esc(row.code)}</td>
        <td>${esc(row.supplier)}<div class="tiny muted">${esc(row.item)} · ${esc(uomLabel(row.uom))}</div></td>
        <td class="numeric">${unitPrice(row.poUnitPrice)} ${esc(row.currency)}</td>
        <td class="numeric">${integer(row.receivedQty)}</td>
        <td class="numeric">${integer(row.invoiceQty)}</td>
        <td class="numeric">${currencyValues(row.invoiceValues, "creditValue", row.currency)}</td>
        <td class="numeric">${currencyValues(row.invoiceValues, "netInvoiceValue", row.currency)}</td>
        <td>${matchStatus(row)}</td>
      </tr>`).join("")}</tbody></table></div>` : empty("لا توجد أوامر شراء في الفترة.")}
    </div>

    <div class="card" style="margin-bottom:14px">
      <div class="card-title"><h2>فواتير بلا أمر شراء مطابق</h2><span class="tiny muted">${integer(unmatched.length)} فاتورة</span></div>
      ${unmatched.length ? `<div class="table-wrap"><table class="purchase-table" id="purchase-unmatched"><thead><tr>
        <th class="purchase-doc">الفاتورة</th><th class="purchase-doc">أمر الشراء</th><th>المورد / الصنف</th><th>التاريخ</th><th>الكمية</th><th>القيمة</th><th>السبب</th>
      </tr></thead><tbody>${unmatched.map(row => `<tr>
        <td class="purchase-doc mono small">${esc(row.document)}</td>
        <td class="purchase-doc mono small">${esc(row.poCode)}</td>
        <td>${esc(row.supplier)}<div class="tiny muted">${esc(row.item)}</div></td>
        <td class="small">${shortDay(row.date)}</td>
        <td class="numeric">${integer(row.quantity)}</td>
        <td class="numeric">${amount(row.amount, row.currency)}</td>
        <td class="small">${esc(row.reason)}</td>
      </tr>`).join("")}</tbody></table></div>` : empty("لا توجد فواتير بلا أمر في الفترة.")}
    </div>

    <div class="card">
      <div class="card-title"><h2>قاعدة المطابقة</h2></div>
      <ul class="tiny muted" style="margin:0; padding-inline-start:18px">
        <li>سعر الأمر هو السعر المعتمد؛ سعر الفاتورة = المبلغ ÷ الكمية. هامش السعر 2% بحد أدنى وحدة نقدية واحدة.</li>
        <li>لا تحويل عملات: يجب أن تساوي عملة الفاتورة عملة أمر الشراء للاعتماد التلقائي.</li>
        <li>المجاميع تُعرض حسب العملة فقط. فاتورة بعملة تخالف عملة الأمر تبقى في عملتها وتُعلَّم «غير عملة الأمر»، ولا تُجمع مع عملة الأمر في رقم واحد.</li>
        <li>عمود «الفرق» يقارن صافي فواتير العملة نفسها بقيمة الأوامر بالعملة نفسها فقط.</li>
        <li>الشاشة للقراءة: لا تنشئ أو تعدّل أمر شراء أو فاتورة؛ التصحيح في ERP.</li>
      </ul>
      <p class="tiny muted" style="margin-top:8px">${esc(data.policy)}</p>
    </div>`;
}

export async function renderPurchasing(target) {
  const from = query("from") || addDays(todayIso(), -30);
  const to = query("to") || addDays(todayIso(), 7);
  const stage = query("stage") === "2" ? 2 : 1;
  const data = await api(stage === 2
    ? `/api/commercial/purchase?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`
    : `/api/commercial/deliveries?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
  const note = stage === 2
    ? `<div class="warnbox" style="margin-bottom:14px" id="purchase-demo-banner">بيانات تجريبية: أوامر الشراء وفواتير المورد من نسخة العرض المحلية حتى تفعيل تغذية ERP.</div>
       <div class="hintbox" style="margin-bottom:14px" id="purchase-stage-note">
         <strong>المرحلة الثانية: المطابقة المالية.</strong>
         تُقارن أسعار أوامر الشراء وعملاتها بأسطر فواتير المورد، وتُعرض المجاميع حسب العملة. القراءة فقط: لا تُنشئ الشاشة أو تعدّل أمر شراء أو فاتورة.
       </div>`
    : `<div class="hintbox" style="margin-bottom:14px" id="purchase-stage-note">
         <strong>المرحلة الأولى: الاستلام فقط.</strong>
         تُقرأ هذه الشاشة من <span class="mono">supplier_deliveries</span>، وهي بيانات ERP الفعلية (المطلوب/المستلم/المقبول/المرفوض).
         لا تقرأ أوامر الشراء ولا فواتير المورد، ولذلك لا تعرض سعرًا ولا عملة ولا مطابقة مالية؛ تلك مرحلة لاحقة تحتاج توسيع عقد ERP.
       </div>`;
  target.innerHTML = `
    ${pageHeader(stage === 2 ? "مطابقة الشراء — المرحلة الثانية" : "مطابقة الشراء — المرحلة الأولى",
      stage === 2
        ? "أمر شراء مقابل استلام مقابل فاتورة مورد: السعر والعملة والكمية — قراءة فقط، دون أي مسار كتابة"
        : "الاستلام من supplier_deliveries وحدها: المطلوب مقابل المستلم والمقبول والمرفوض، والتأخر ونسبة الرفض — دون أوامر شراء أو فواتير مورد",
      "")}
    ${stageTabs(stage)}
    ${note}
    ${filterCard(stage, from, to)}
    ${stage === 2 ? phaseTwo(data) : phaseOne(data)}
  `;

  target.querySelectorAll("#purchase-tabs [data-stage]").forEach(button => {
    button.addEventListener("click", () => {
      const next = button.dataset.stage === "2" ? 2 : 1;
      if (next === stage) return;
      go(`purchasing?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}${next === 2 ? "&stage=2" : ""}`);
    });
  });

  target.querySelector("#purchase-apply")?.addEventListener("click", () => {
    const fromInput = target.querySelector("#purchase-from")?.value;
    const toInput = target.querySelector("#purchase-to")?.value;
    if (!isIsoDate(fromInput) || !isIsoDate(toInput) || fromInput > toInput) {
      toast("استخدم تاريخًا صحيحًا بصيغة YYYY-MM-DD.", "warn"); return;
    }
    go(`purchasing?from=${encodeURIComponent(fromInput)}&to=${encodeURIComponent(toInput)}${stage === 2 ? "&stage=2" : ""}`);
  });
}
