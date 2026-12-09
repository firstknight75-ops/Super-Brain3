import {api, store, go} from "./store.js";
import {esc, integer, decimal, badge, empty, pageHeader, shortDay, uomLabel, toast} from "./ui.js";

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
};
const flagTones = {
  not_received: "danger", overdue: "danger", late_receipt: "warn",
  short_delivered: "warn", over_delivered: "warn", quality_rejection: "danger",
  quantity_mismatch: "danger",
};

function flags(row) {
  return (row.flags ?? []).map(flag =>
    badge(flagTones[flag] ?? "neutral", flagLabels[flag] ?? flag)).join(" ");
}

function status(row) {
  return row.flags?.length ? flags(row) : badge("ok", "سليم");
}

function pct(value) {
  return value === null || value === undefined ? "—" : `${decimal(value)}%`;
}

function lateText(row) {
  if (!row.received) return row.lateDays > 0 ? `متأخر ${integer(row.lateDays)} يومًا` : "في الموعد";
  return row.lateDays > 0 ? `${integer(row.lateDays)} يومًا` : "في الموعد";
}

export async function renderPurchasing(target) {
  const from = query("from") || addDays(todayIso(), -30);
  const to = query("to") || addDays(todayIso(), 7);
  const data = await api(`/api/commercial/deliveries?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
  const rows = data.lines ?? [];
  const flagged = rows.filter(row => row.acceptance?.blocked);
  const lateReceived = rows.filter(row => row.received && row.lateDays > 0).length;
  const pending = rows.filter(row => !row.received).length;
  const otherFlags = rows.filter(row => row.received && row.lateDays === 0 && row.acceptance?.blocked);
  const qualityRejected = otherFlags.filter(row => row.flags?.includes("quality_rejection")).length;
  const shortDelivered = otherFlags.filter(row => !row.flags?.includes("quality_rejection")
    && row.flags?.includes("short_delivered")).length;
  const totals = data.totals ?? {};

  target.innerHTML = `
    ${pageHeader("مطابقة الشراء — المرحلة الأولى", "الاستلام من supplier_deliveries وحدها: المطلوب مقابل المستلم والمقبول والمرفوض، والتأخر ونسبة الرفض — دون أوامر شراء أو فواتير مورد", "")}
    <div class="hintbox" style="margin-bottom:14px" id="purchase-stage-note">
      <strong>المرحلة الأولى: الاستلام فقط.</strong>
      تُقرأ هذه الشاشة من <span class="mono">supplier_deliveries</span>، وهي بيانات ERP الفعلية (المطلوب/المستلم/المقبول/المرفوض).
      لا تقرأ أوامر الشراء ولا فواتير المورد، ولذلك لا تعرض سعرًا ولا عملة ولا مطابقة مالية؛ تلك مرحلة لاحقة تحتاج توسيع عقد ERP.
    </div>
    <div class="card" style="margin-bottom:14px">
      <div class="actions" style="align-items:end">
        <label class="field" style="margin:0">من<input type="text" inputmode="text" maxlength="10" dir="ltr" class="mono" id="purchase-from" value="${esc(from)}" placeholder="YYYY-MM-DD" pattern="[0-9]{4}-[0-9]{2}-[0-9]{2}" autocomplete="off" aria-label="من (YYYY-MM-DD)" title="YYYY-MM-DD" /></label>
        <label class="field" style="margin:0">إلى<input type="text" inputmode="text" maxlength="10" dir="ltr" class="mono" id="purchase-to" value="${esc(to)}" placeholder="YYYY-MM-DD" pattern="[0-9]{4}-[0-9]{2}-[0-9]{2}" autocomplete="off" aria-label="إلى (YYYY-MM-DD)" title="YYYY-MM-DD" /></label>
        <button class="btn primary" id="purchase-apply">تطبيق</button>
        <span class="tiny muted">التواريخ بصيغة ISO (YYYY-MM-DD). تُفلتر التسليمات حسب تاريخ الاستحقاق. المطابقة منفصلة عن مطابقة البيع.</span>
      </div>
    </div>
    <div class="kpis purchase-kpis" style="margin-bottom:14px">
      <div class="kpi brand"><div class="label">التسليمات</div><div class="value">${integer(totals.deliveries)}</div>
        <div class="hint">${shortDay(data.from)} — ${shortDay(data.to)}</div></div>
      <div class="kpi"><div class="label">المطلوب ← المستلم</div><div class="value">${integer(totals.delivered)}</div>
        <div class="hint">من ${integer(totals.ordered)} مطلوبًا · توريد ${pct(totals.fillRatePct)}</div></div>
      <div class="kpi ${totals.rejected ? "danger" : "ok"}"><div class="label">مرفوض</div><div class="value">${integer(totals.rejected)}</div>
        <div class="hint">نسبة الرفض ${pct(totals.rejectionPct)} من المستلم</div></div>
      <div class="kpi ${flagged.length ? "warn" : "ok"}"><div class="label">بحاجة متابعة</div><div class="value">${integer(flagged.length)}</div>
        <div class="hint" id="purchase-followup-hint" title="كل صف يُحسب مرة واحدة؛ الصف المتأخر والمرفوض يُحسب ضمن المتأخر.">${integer(lateReceived)} متأخر · ${integer(qualityRejected)} رفض جودة · ${integer(shortDelivered)} نقص استلام · ${integer(pending)} غير مستلم</div></div>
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
    </div>
  `;

  target.querySelector("#purchase-apply")?.addEventListener("click", () => {
    const fromInput = target.querySelector("#purchase-from")?.value;
    const toInput = target.querySelector("#purchase-to")?.value;
    if (!isIsoDate(fromInput) || !isIsoDate(toInput) || fromInput > toInput) {
      toast("استخدم تاريخًا صحيحًا بصيغة YYYY-MM-DD.", "warn"); return;
    }
    go(`purchasing?from=${encodeURIComponent(fromInput)}&to=${encodeURIComponent(toInput)}`);
  });
}
