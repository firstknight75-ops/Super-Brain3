import {api, store, can, go} from "./store.js";
import {esc, money, integer, decimal, pct, at, shortDay, badge, toast, openModal, closeModal,
  field, empty, pageHeader, progress, detailRow, signed} from "./ui.js";

const todayIso = () => new Intl.DateTimeFormat("en-CA", {timeZone: "Asia/Baghdad"}).format(new Date());
const addDays = (iso, days) => {
  const date = new Date(`${iso}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};
const query = key => store.query?.get(key) ?? "";
const number = value => new Intl.NumberFormat("ar-IQ", {maximumFractionDigits: 1}).format(Number(value ?? 0));
const ARABIC_DIGITS = "٠١٢٣٤٥٦٧٨٩";
const arabicDigits = value => String(value).replace(/\d/g, digit => ARABIC_DIGITS[Number(digit)]);
const clockMin = minutes => {
  const value = ((Number(minutes) % 1440) + 1440) % 1440;
  return `${arabicDigits(String(Math.floor(value / 60)).padStart(2, "0"))}:${arabicDigits(String(value % 60).padStart(2, "0"))}`;
};

/* =============================== scheduling =============================== */
export async function renderSchedule(target) {
  const days = Number(query("days") || 7);
  const data = await api(`/api/schedule?days=${days}`);
  const late = new Set(data.lateOrders.map(row => row.code));
  target.innerHTML = `
    ${pageHeader("الجدولة محدودة الطاقة", "تسلسل أوامر التصنيع حسب الاستحقاق على الخطوط، مع حجب الصيانة المفتوحة وإظهار التأخر والنقص",
      `<label class="field" style="margin:0">أفق الجدولة
        <select id="schedule-days">${[3, 7, 14].map(value => `<option value="${value}" ${value === days ? "selected" : ""}>${integer(value)} أيام</option>`).join("")}</select>
      </label>`)}
    <div class="kpis" style="margin-bottom:14px">
      <div class="kpi brand"><div class="label">إشغال الخطوط</div><div class="value">${data.totals.utilizationPct === null ? "—" : `${decimal(data.totals.utilizationPct)}%`}</div>
        <div class="hint">${integer(data.assignments.length)} مهمة مجدولة</div></div>
      <div class="kpi ok"><div class="label">وحدات مجدولة</div><div class="value">${integer(data.totals.scheduledUnits)}</div>
        <div class="hint">${integer(data.totals.scheduledOrders)} أمرًا</div></div>
      <div class="kpi ${data.totals.lateOrders ? "danger" : "ok"}"><div class="label">أوامر متأخرة</div><div class="value">${integer(data.totals.lateOrders)}</div>
        <div class="hint">تتجاوز موعد الاستحقاق</div></div>
      <div class="kpi ${data.totals.remainingUnits ? "warn" : "ok"}"><div class="label">غير مجدول</div><div class="value">${integer(data.totals.remainingUnits)}</div>
        <div class="hint">خارج أفق الطاقة الحالي</div></div>
    </div>
    <div class="grid side">
      <div class="stack">
        <div class="card"><div class="card-title"><h2>مهام الخطوط</h2><span class="tiny muted">${shortDay(data.from)} — ${shortDay(data.to)}</span></div>
          ${data.assignments.length ? `<div class="table-wrap"><table><thead><tr><th>اليوم</th><th>الخط</th><th>الأمر</th><th>الصنف</th><th>الكمية</th><th>من</th><th>إلى</th><th>الحالة</th></tr></thead>
            <tbody>${data.assignments.map(row => `<tr>
              <td class="small">${shortDay(row.day)}</td><td>${esc(row.line)}</td>
              <td class="mono small">${esc(row.orderCode)}</td><td>${esc(row.item)}</td>
              <td class="numeric">${integer(row.qty)}</td><td class="small">${at(row.startAt)}</td><td class="small">${at(row.endAt)}</td>
              <td>${row.late || late.has(row.orderCode) ? badge("danger", "متأخر") : badge("ok", "ضمن الأفق")}</td>
            </tr>`).join("")}</tbody></table></div>` : empty("لا مهام قابلة للجدولة في هذا الأفق.", "وسّع الأفق أو راجع أوامر التصنيع المفتوحة.")}
        </div>
        ${data.lateOrders.length ? `<div class="card"><div class="card-title"><h2>أوامر تتجاوز الاستحقاق</h2></div>
          ${data.lateOrders.map(row => `<div class="split-list"><span class="mono small">${esc(row.code)} · ${esc(row.line)}</span>
            <strong>${badge("danger", `ينتهي ${at(row.endAt)}`)}</strong></div>`).join("")}</div>` : ""}
        ${data.unscheduled.length ? `<div class="card"><div class="card-title"><h2>كميات بلا طاقة كافية</h2></div>
          ${data.unscheduled.map(row => `<div class="split-list"><span class="mono small">${esc(row.code)} · ${esc(row.line)}</span>
            <strong class="numeric">${integer(row.remainingQty)} وحدة</strong></div>`).join("")}</div>` : ""}
      </div>
      <div class="stack">
        <div class="card"><div class="card-title"><h2>طاقة الخطوط</h2></div>
          ${data.lines.map(line => `<div style="margin-bottom:12px">
            <div class="spread"><strong>${esc(line.name)}</strong><span class="numeric small">${decimal(line.utilizationPct ?? 0)}%</span></div>
            ${progress((line.utilizationPct ?? 0) / 100)}
            <div class="tiny muted">${integer(line.scheduledUnits)} وحدة · ${decimal(line.scheduledHours)} ساعة · حجب صيانة ${decimal(line.maintenanceBlockHours)} ساعة</div>
            <div class="tiny muted">نوافذ الورديات: ${(line.shiftWindows ?? []).map(window => `${clockMin(window.startMinute)}–${clockMin(window.endMinute)}`).join("، ") || "—"}</div>
          </div>`).join("")}
        </div>
        <div class="card"><div class="card-title"><h2>افتراضات الجدولة</h2></div>
          <ul class="small">${data.assumptions.map(text => `<li>${esc(text)}</li>`).join("")}</ul>
          <div class="hintbox">الجدولة عرض تخطيطي؛ لا تنشئ دفعات ولا تحجز مواد. اعتمادها التشغيلي يتطلب تأكيد أزمنة التغيير من المصنع.</div>
        </div>
      </div>
    </div>`;
  document.getElementById("schedule-days")?.addEventListener("change", event => {
    go(`schedule?days=${encodeURIComponent(event.target.value)}`);
  });
}

/* =============================== profitability =============================== */
const matchLabels = {matched: "مطابقة مكتملة", unbilled: "غير مفوترة", short_shipped: "شحن ناقص",
  over_invoiced: "فاتورة تتجاوز الشحنة", over_shipped: "كمية زائدة", price_variance: "فرق سعر", partial: "مطابقة جزئية"};
const matchTones = {matched: "ok", unbilled: "warn", short_shipped: "warn", over_invoiced: "danger",
  over_shipped: "danger", price_variance: "warn", partial: "neutral"};
const flagLabels = {short_shipped: "شحن ناقص", unbilled: "غير مفوترة", over_invoiced: "فاتورة > شحنة",
  over_shipped: "شحن > طلب", price_variance: "فرق سعر", missing_cost: "تكلفة ناقصة"};

export async function renderProfitability(target) {
  const from = query("from") || addDays(todayIso(), -30);
  const to = query("to") || addDays(todayIso(), 7);
  const data = await api(`/api/commercial/profitability?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
  target.innerHTML = `
    ${pageHeader("ربحية الطلبات والعملاء", "مطابقة ثلاثية بين الطلب والشحنة والفاتورة، مع تكلفة الوحدة وائتمان النواتج الثانوية", "")}
    <div class="card" style="margin-bottom:14px">
      <div class="actions" style="align-items:end">
        <label class="field" style="margin:0">من<input type="date" id="profit-from" value="${esc(from)}" /></label>
        <label class="field" style="margin:0">إلى<input type="date" id="profit-to" value="${esc(to)}" /></label>
        <button class="btn primary" id="profit-apply">تطبيق</button>
        <span class="tiny muted">الهامش = إيراد الفواتير المطابقة − تكلفة الوحدة × الكمية المفوترة ± ائتمان النواتج.</span>
      </div>
    </div>
    <div class="kpis" style="margin-bottom:14px">
      <div class="kpi brand"><div class="label">إيراد الفواتير</div><div class="value">${money(data.totals.revenue)}</div>
        <div class="hint">${integer(data.totals.orders)} طلبًا في الفترة</div></div>
      <div class="kpi gold"><div class="label">تكلفة المبيعات</div><div class="value">${money(data.totals.cogs)}</div>
        <div class="hint">بعد ائتمان النواتج الثانوية</div></div>
      <div class="kpi ${data.totals.margin < 0 ? "danger" : "ok"}"><div class="label">الهامش التقديري</div><div class="value">${money(data.totals.margin)}</div>
        <div class="hint">${data.totals.marginPct === null ? "—" : `${decimal(data.totals.marginPct)}%`} من الإيراد</div></div>
      <div class="kpi warn"><div class="label">فواتير غير مرتبطة</div><div class="value">${integer(data.unmatchedInvoices.length)}</div>
        <div class="hint">لا شحنة طلب مرتبطة بها</div></div>
    </div>
    <div class="grid side">
      <div class="stack">
        <div class="card"><div class="card-title"><h2>ربحية الطلبات</h2><span class="tiny muted">${shortDay(data.from)} — ${shortDay(data.to)}</span></div>
          ${data.orders.length ? `<div class="table-wrap"><table><thead><tr><th>الطلب</th><th>العميل</th><th>الصنف</th><th>طلب/شحن/فاتورة</th><th>الإيراد</th><th>الهامش التقديري</th><th>المطابقة</th></tr></thead>
            <tbody>${data.orders.map(row => `<tr>
              <td class="mono small">${esc(row.orderCode)}<div class="tiny muted">${esc(row.poRef ?? "—")}</div></td>
              <td>${esc(row.customer)}</td><td>${esc(row.item)}</td>
              <td class="numeric small">${integer(row.orderedQty)} / ${integer(row.shippedQty)} / ${integer(row.invoicedQty)}</td>
              <td class="numeric">${money(row.revenue)}</td>
              <td class="numeric">${row.margin === null ? "—" : money(row.margin)}${row.marginPct === null ? "" : `<div class="tiny">${decimal(row.marginPct)}%</div>`}</td>
              <td>${badge(matchTones[row.match.status] ?? "neutral", matchLabels[row.match.status] ?? row.match.status)}
                ${row.match.flags.length ? `<div class="tiny muted">${row.match.flags.map(flag => esc(flagLabels[flag] ?? flag)).join(" · ")}</div>` : ""}</td>
            </tr>`).join("")}</tbody></table></div>` : empty("لا طلبات في هذه الفترة.", "وسّع المدى أو أنشئ طلبًا من واجهة الطلبات.")}
        </div>
        <div class="card"><div class="card-title"><h2>فواتير بلا شحنة طلب</h2></div>
          ${data.unmatchedInvoices.length ? `<div class="table-wrap"><table><thead><tr><th>الفاتورة</th><th>التاريخ</th><th>العميل</th><th>الصنف</th><th>الكمية</th><th>الإيراد</th></tr></thead>
            <tbody>${data.unmatchedInvoices.map(row => `<tr><td class="mono">${esc(row.document)}</td><td class="small">${shortDay(row.date)}</td>
              <td>${esc(row.customer ?? "—")}</td><td>${esc(row.item)}</td><td class="numeric">${integer(row.quantity)}</td>
              <td class="numeric">${money(row.revenue)}</td></tr>`).join("")}</tbody></table></div>`
            : `<p class="muted small">كل الفواتير مرتبطة بشحنات طلبات.</p>`}
        </div>
      </div>
      <div class="stack">
        <div class="card"><div class="card-title"><h2>ربحية العملاء</h2></div>
          <div class="table-wrap"><table><thead><tr><th>العميل</th><th>طلبات</th><th>الهامش التقديري</th><th>النسبة</th></tr></thead>
            <tbody>${data.customers.map(row => `<tr><td>${esc(row.customer)}<div class="tiny muted">${row.flaggedOrders ? `${integer(row.flaggedOrders)} طلبًا بملاحظات` : "مطابقة كاملة"}</div></td>
              <td class="numeric">${integer(row.orders)}</td><td class="numeric">${money(row.margin)}</td>
              <td class="numeric">${row.marginPct === null ? "—" : `${decimal(row.marginPct)}%`}</td></tr>`).join("")}</tbody></table></div>
        </div>
        <div class="card"><div class="card-title"><h2>سياسة التقييم</h2></div>
          <p class="small">${esc(data.policy)}</p>
          <div class="hintbox">الكمية المشحونة وغير المفوترة لا تُعامَل كإيراد محقق؛ يبقى الهامش تقديريًا حتى ربط الشحنة بالدفعات وتكاليفها المعتمدة.</div>
        </div>
      </div>
    </div>`;
  document.getElementById("profit-apply")?.addEventListener("click", () => {
    const nextFrom = document.getElementById("profit-from").value;
    const nextTo = document.getElementById("profit-to").value;
    if (!nextFrom || !nextTo || nextFrom > nextTo) { toast("حدّد مدى تاريخ صحيحًا.", "warn"); return; }
    go(`profitability?from=${encodeURIComponent(nextFrom)}&to=${encodeURIComponent(nextTo)}`);
  });
}

/* =============================== SPC =============================== */
// Fixed canvas: the plot keeps its own margins and a right-hand label gutter,
// so the drawing scales uniformly and never stretches horizontally.
const SPC = {width: 752, height: 214, left: 44, right: 588, top: 20, bottom: 172, gutter: 674};

function spcSvg(chart) {
  const points = chart.points;
  if (!points.length) return empty("لا عينات لهذه المواصفة بعد.", "سجّل عينة من الزر أعلاه لبدء المخطط.");
  const lines = [chart.stats.mean, chart.stats.ucl, chart.stats.lcl, chart.spec.min, chart.spec.max]
    .filter(value => value !== null && value !== undefined);
  const values = points.map(point => point.value);
  let min = Math.min(...values, ...lines);
  let max = Math.max(...values, ...lines);
  if (min === max) { min -= 1; max += 1; }
  const pad = (max - min) * 0.08;
  min -= pad; max += pad;
  const plotWidth = SPC.right - SPC.left;
  const x = index => points.length === 1 ? SPC.left + plotWidth / 2 : SPC.left + index * (plotWidth / (points.length - 1));
  const y = value => SPC.bottom - ((value - min) / (max - min)) * (SPC.bottom - SPC.top);

  // One entry per reference line; labels are stacked top-down so close values
  // never print on top of each other inside the gutter.
  const reference = [
    {value: chart.spec.max, className: "spc-limit", label: "حد المواصفة الأعلى"},
    {value: chart.stats.ucl, className: "spc-control", label: "UCL"},
    {value: chart.stats.mean, className: "spc-mean", label: "المتوسط"},
    {value: chart.stats.lcl, className: "spc-control", label: "LCL"},
    {value: chart.spec.min, className: "spc-limit", label: "حد المواصفة الأدنى"},
  ].filter(item => item.value !== null && item.value !== undefined)
    .map(item => ({...item, lineY: y(item.value)}))
    .sort((a, b) => a.lineY - b.lineY);
  reference.forEach((item, index) => {
    const floor = index === 0 ? SPC.top + 4 : reference[index - 1].labelY + 13;
    item.labelY = Math.max(item.lineY + 3.4, floor);
  });
  const overflow = (reference.at(-1)?.labelY ?? 0) - (SPC.height - 12);
  if (overflow > 0) reference.forEach(item => { item.labelY -= overflow; });

  const rule = item => `<line class="${item.className}" x1="${SPC.left}" x2="${SPC.right}"
        y1="${item.lineY.toFixed(1)}" y2="${item.lineY.toFixed(1)}" />
      ${Math.abs(item.labelY - item.lineY) > 4
        ? `<line class="spc-leader" x1="${SPC.right}" x2="${SPC.right + 8}" y1="${item.lineY.toFixed(1)}" y2="${(item.labelY - 3).toFixed(1)}" />`
        : ""}
      <text class="spc-label" x="${SPC.gutter}" y="${item.labelY.toFixed(1)}" text-anchor="middle">${esc(item.label)} <tspan class="spc-num" dir="ltr">${number(item.value)}</tspan></text>`;
  return `<div class="spc-chart" role="img" aria-label="مخطط SPC لـ ${esc(chart.spec.parameter)} (${esc(chart.spec.unit)})">
    <svg viewBox="0 0 ${SPC.width} ${SPC.height}" preserveAspectRatio="xMidYMid meet">
      <line class="spc-axis" x1="${SPC.left}" x2="${SPC.right}" y1="${SPC.bottom}" y2="${SPC.bottom}" />
      ${reference.map(rule).join("")}
      ${points.map((point, index) => `<circle cx="${x(index).toFixed(1)}" cy="${y(point.value).toFixed(1)}" r="${point.outOfControl ? 4.6 : 3.2}"
        class="spc-point ${point.outOfControl ? "out" : ""}"><title>${esc(shortDay(point.measuredAt))} · ${number(point.value)} ${esc(point.unit)}</title></circle>`).join("")}
    </svg>
  </div>`;
}

export async function renderSpc(target, ctx) {
  const kpis = await api("/api/kpis");
  const items = kpis.filters.items;
  const itemId = query("item") || items[0]?.id;
  const specs = itemId ? await api(`/api/quality/specs?itemId=${encodeURIComponent(itemId)}`) : [];
  let specId = query("spec") || null;
  let chart = specId ? await api(`/api/spc?specId=${encodeURIComponent(specId)}`) : null;
  if (!chart && specs.length) {
    // Default to a spec that already has samples, otherwise fall back to the first.
    for (const spec of specs) {
      const candidate = await api(`/api/spc?specId=${encodeURIComponent(spec.id)}`);
      if (!specId || candidate.samples > 0) { specId = spec.id; chart = candidate; }
      if (candidate.samples > 0) break;
    }
    if (!chart) { specId = specs[0].id; chart = await api(`/api/spc?specId=${encodeURIComponent(specId)}`); }
  }
  const stats = chart?.stats;
  const capabilityTone = chart?.capability.status === "capable" ? "ok" : chart?.capability.status === "marginal" ? "warn" : "danger";
  target.innerHTML = `
    ${pageHeader("ضبط العمليات الإحصائي SPC", "مخطط الأفراد والمتحرك للوزن والتعبئة مع Cp/Cpk وحدود المواصفة المعتمدة",
      specId ? `<button class="btn primary" id="spc-sample">تسجيل عينة</button>` : "")}
    <div class="card" style="margin-bottom:14px"><div class="actions" style="align-items:end">
      <label class="field" style="margin:0">الصنف<select id="spc-item">${items.map(item => `<option value="${esc(item.id)}" ${item.id === itemId ? "selected" : ""}>${esc(item.name)}</option>`).join("")}</select></label>
      <label class="field" style="margin:0">المواصفة<select id="spc-spec" ${specs.length ? "" : "disabled"}>${specs.length ? specs.map(spec => `<option value="${esc(spec.id)}" ${spec.id === specId ? "selected" : ""}>${esc(spec.parameter)} (${esc(spec.unit)})</option>`).join("") : `<option>لا مواصفة لهذا الصنف</option>`}</select></label>
      <span class="tiny muted">${chart ? `${integer(chart.samples)} عينة · الحد ${decimal(chart.spec.min)}–${decimal(chart.spec.max)} ${esc(chart.spec.unit)}` : "اختر صنفًا ومواصفة."}</span>
    </div></div>
    ${chart ? `
      <div class="kpis" style="margin-bottom:14px">
        <div class="kpi brand"><div class="label">المتوسط</div><div class="value">${stats.mean === null ? "—" : decimal(stats.mean)}</div><div class="hint">${esc(chart.spec.unit)} · سيجما ${stats.sigma === null ? "—" : decimal(stats.sigma)}</div></div>
        <div class="kpi ${capabilityTone}"><div class="label">قدرة العملية Cpk</div><div class="value">${stats.cpk === null ? "—" : decimal(stats.cpk)}</div>
          <div class="hint">${esc(chart.capability.note)}</div></div>
        <div class="kpi ${stats.cp === null ? "warn" : "ok"}"><div class="label">Cp</div><div class="value">${stats.cp === null ? "—" : decimal(stats.cp)}</div>
          <div class="hint">${integer(chart.findings.length)} نقطة تحتاج مراجعة</div></div>
        <div class="kpi ${chart.enoughSamples ? "ok" : "warn"}"><div class="label">العينات</div><div class="value">${integer(chart.samples)}</div>
          <div class="hint">${chart.enoughSamples ? "عدد كافٍ للحساب" : `الحد الأدنى ${integer(chart.minimumSamples)}`}</div></div>
      </div>
      <div class="grid side">
        <div class="card"><div class="card-title"><h2>مخطط ${esc(chart.spec.parameter)}</h2><span class="tiny muted">حدود ٣ سيجما من البيانات</span></div>
          ${spcSvg(chart)}
          <div class="hintbox">${esc(chart.note)}</div>
          ${chart.findings.length ? `<div class="warnbox" style="margin-top:8px"><strong>نقاط تحتاج تحقيقًا:</strong>
            ${chart.findings.map(item => `#${arabicDigits(item.index)} (${decimal(item.value)}) — ${item.rules.map(rule => esc(rule)).join("، ")}`).join(" · ")}</div>` : ""}
        </div>
        <div class="stack">
          <div class="card"><div class="card-title"><h2>آخر العينات</h2></div>
            <div class="table-wrap"><table><thead><tr><th>#</th><th>الدفعة</th><th>القيمة</th><th>الوقت</th><th>الحالة</th></tr></thead>
              <tbody>${chart.points.slice(-10).reverse().map(point => `<tr><td class="numeric">${arabicDigits(point.index)}</td>
                <td class="mono small">${esc(point.batchCode ?? "يدوي")}</td>
                <td class="numeric">${decimal(point.value)} ${esc(point.unit)}</td><td class="small">${at(point.measuredAt)}</td>
                <td>${point.outOfControl ? badge("danger", "خارج الحد") : badge("ok", "داخل الحد")}</td></tr>`).join("")}</tbody></table></div>
          </div>
          <div class="card"><div class="card-title"><h2>المواصفة</h2></div>
            ${detailRow("الفحص", esc(chart.spec.parameter))}
            ${detailRow("الحدود", `${decimal(chart.spec.min)} — ${decimal(chart.spec.max)} ${esc(chart.spec.unit)}`)}
            ${detailRow("خطة العينة", esc(chart.spec.samplePlan ?? "غير محددة"))}
            ${detailRow("إصدار المواصفة", integer(chart.spec.version))}
          </div>
        </div>
      </div>` : empty("لا مواصفة جودة لهذا الصنف.", "أضف المواصفة من الاستيراد ثم سجّل عينات.")}`;
  document.getElementById("spc-item")?.addEventListener("change", event => {
    go(`spc?item=${encodeURIComponent(event.target.value)}`);
  });
  document.getElementById("spc-spec")?.addEventListener("change", event => {
    go(`spc?item=${encodeURIComponent(itemId)}&spec=${encodeURIComponent(event.target.value)}`);
  });
  document.getElementById("spc-sample")?.addEventListener("click", () => {
    openModal({title: `عينة SPC — ${chart.spec.parameter}`, submitLabel: "تسجيل العينة",
      hint: `الوحدة ${chart.spec.unit} · الحد ${decimal(chart.spec.min)}–${decimal(chart.spec.max)}`,
      body: `${field("القيمة المقاسة", "value", {type: "number", step: "0.01", required: true})}
        ${field("وقت القياس (اختياري)", "measuredAt", {type: "datetime-local"})}`,
      onSubmit: async values => {
        await api("/api/spc/samples", {method: "POST", body: {
          specId, value: Number(values.value), measuredAt: values.measuredAt ? new Date(values.measuredAt).toISOString() : undefined,
        }});
        toast("سُجلت عينة SPC", "ok");
        ctx.refresh();
      }});
  });
}

/* =============================== golden batch =============================== */
export async function renderGolden(target, ctx) {
  const rows = await api("/api/golden");
  const itemId = query("item") || rows[0]?.itemId;
  const selected = rows.find(row => row.itemId === itemId) ?? rows[0];
  const prediction = selected?.golden
    ? await api(`/api/golden/predict?itemId=${encodeURIComponent(selected.itemId)}`) : null;
  target.innerHTML = `
    ${pageHeader("الدفعة الذهبية وتوقع العائد", "مرجع أفضل تشغيل معتمد لكل صنف، مقارنة ظروف متكافئة وتوقع عائد معلن الثقة",
      can("quality.release") ? `<button class="btn primary" id="golden-designate">اعتماد دفعة ذهبية</button>` : "")}
    <div class="card" style="margin-bottom:14px"><div class="actions" style="align-items:end">
      <label class="field" style="margin:0">الصنف<select id="golden-item">${rows.map(row => `<option value="${esc(row.itemId)}" ${row.itemId === selected?.itemId ? "selected" : ""}>${esc(row.item)}</option>`).join("")}</select></label>
      <span class="tiny muted">المقارنة بنفس نسخة الوصفة وكمية ضمن ±${integer(20)}%.</span>
    </div></div>
    ${!selected?.golden ? empty(`لا دفعة ذهبية معتمدة لصنف ${selected?.item ?? ""}.`, "اعتمد دفعة مراجعة أو مقفلة بلا حجز لتكون المرجع.") : `
      <div class="kpis" style="margin-bottom:14px">
        <div class="kpi gold"><div class="label">عائد الدفعة الذهبية</div><div class="value">${decimal(selected.golden.yieldPct)}%</div>
          <div class="hint">${esc(selected.golden.code)} · ${esc(selected.golden.line)}</div></div>
        <div class="kpi ok"><div class="label">الهدر</div><div class="value">${decimal(selected.golden.wastePct)}%</div>
          <div class="hint">${integer(selected.golden.good)} وحدة مطابقة</div></div>
        <div class="kpi brand"><div class="label">توقع العائد</div><div class="value">${prediction?.expectedYieldPct == null ? "—" : `${decimal(prediction.expectedYieldPct)}%`}</div>
          <div class="hint">نطاق ${prediction?.range ? `${decimal(prediction.range.low)}–${decimal(prediction.range.high)}%` : "غير متاح"}</div></div>
        <div class="kpi ${prediction?.confidence === "medium" ? "warn" : "neutral"}"><div class="label">ثقة التوقع</div>
          <div class="value">${prediction?.confidence === "medium" ? "متوسطة" : "منخفضة"}</div>
          <div class="hint">${prediction?.basis ? `${integer(prediction.basis.comparableRuns)} تشغيلة مماثلة` : "—"}</div></div>
      </div>
      <div class="grid side">
        <div class="stack">
          <div class="card"><div class="card-title"><h2>تشغيلات قابلة للمقارنة</h2><span class="tiny muted">${integer(selected.comparableBatches.length)} تشغيلة</span></div>
            ${selected.comparableBatches.length ? `<div class="table-wrap"><table><thead><tr><th>الدفعة</th><th>العائد</th><th>الفرق</th><th>الهدر</th><th>طاقة/1000</th><th>تكلفة الكرتونة</th><th>مقارنة</th></tr></thead>
              <tbody>${selected.comparableBatches.map(row => `<tr><td class="mono small">${esc(row.code)}</td>
                <td class="numeric">${decimal(row.yieldPct)}%</td>
                <td class="numeric">${signed(row.deltaPctPoints)}</td><td class="numeric">${decimal(row.wastePct)}%</td>
                <td class="numeric">${row.energyPer1000 === null ? "—" : decimal(row.energyPer1000)}</td>
                <td class="numeric">${row.costPerCarton ? money(row.costPerCarton) : "—"}</td>
                <td>${row.comparable ? badge("ok", "متكافئة") : badge("warn", "كمية مختلفة")}</td></tr>`).join("")}</tbody></table></div>`
              : empty("لا تشغيلات مماثلة بعد.")}
          </div>
          ${prediction ? `<div class="card"><div class="card-title"><h2>أساس التوقع</h2></div>
            ${detailRow("الدفعة المرجعية", esc(prediction.basis.goldenBatch))}
            ${detailRow("عائد المرجع", `${decimal(prediction.basis.goldenYieldPct)}%`)}
            ${detailRow("متوسط التشغيلات", prediction.basis.comparableAverageYieldPct === null ? "—" : `${decimal(prediction.basis.comparableAverageYieldPct)}%`)}
            <ul class="small">${prediction.caveats.map(text => `<li>${esc(text)}</li>`).join("")}</ul>
          </div>` : ""}
        </div>
        <div class="card"><div class="card-title"><h2>مرجع الاعتماد</h2></div>
          ${detailRow("الدفعة", esc(selected.golden.code))}
          ${detailRow("الصنف", esc(selected.golden.item))}
          ${detailRow("الخط", esc(selected.golden.line))}
          ${detailRow("نسخة الوصفة", integer(selected.golden.recipeVersion))}
          ${detailRow("الكمية المخططة", integer(selected.golden.plannedQty))}
          ${detailRow("تكلفة الكرتونة", selected.golden.costPerCarton ? money(selected.golden.costPerCarton) : "—")}
          ${detailRow("المعتمد في", at(selected.golden.approvedAt))}
          <div class="hintbox" style="margin-top:8px">${esc(selected.golden.reason)}</div>
        </div>
      </div>`}`;
  document.getElementById("golden-item")?.addEventListener("change", event => {
    go(`golden?item=${encodeURIComponent(event.target.value)}`);
  });
  document.getElementById("golden-designate")?.addEventListener("click", async () => {
    const batches = (await api("/api/batches")).filter(batch => ["reviewed", "closed"].includes(batch.status));
    openModal({title: "اعتماد دفعة ذهبية", submitLabel: "اعتماد", wide: true,
      hint: `يشترط دفعة مراجعة/مقفلة بلا حجز، وسببًا موثقًا لا يقل عن ${integer(12)} محرفًا.`,
      body: `${field("الدفعة", "batchId", {required: true,
        options: batches.map(batch => [batch.id, `${batch.code} · ${batch.item_name}`])})}
        ${field("سبب الاختيار", "reason", {type: "textarea", required: true, help: "مثال: أعلى عائد مطابق مع هدر أدنى في نفس نسخة الوصفة."})}`,
      onSubmit: async values => {
        await api("/api/golden", {method: "POST", body: {batchId: values.batchId, reason: values.reason}});
        toast("اعتُمدت الدفعة الذهبية", "ok");
        ctx.refresh();
      }});
  });
}

/* =============================== maintenance forecast =============================== */
const riskLabels = {critical: "حرج", high: "مرتفع", medium: "متوسط", low: "منخفض"};
const riskTones = {critical: "danger", high: "warn", medium: "neutral", low: "ok"};

export async function renderForecast(target) {
  const days = Number(query("days") || 90);
  const data = await api(`/api/maintenance/forecast?days=${days}`);
  target.innerHTML = `
    ${pageHeader("الصيانة التنبؤية", "ترتيب مخاطر المعدات من الأعطال والتوقفات والعمر والتغطية الوقائية، مع تصريح بحدود البيانات",
      `<label class="field" style="margin:0">نافذة السجل
        <select id="forecast-days">${[30, 90, 180].map(value => `<option value="${value}" ${value === days ? "selected" : ""}>${integer(value)} يوم</option>`).join("")}</select>
      </label>`)}
    <div class="kpis" style="margin-bottom:14px">
      <div class="kpi danger"><div class="label">خطر حرج</div><div class="value">${integer(data.summary.critical)}</div><div class="hint">يفضل إيقاف في أول نافذة</div></div>
      <div class="kpi warn"><div class="label">خطر مرتفع</div><div class="value">${integer(data.summary.high)}</div><div class="hint">خلال أسبوعين</div></div>
      <div class="kpi brand"><div class="label">معدات مرصودة</div><div class="value">${integer(data.summary.total)}</div><div class="hint">آخر ${integer(data.windowDays)} يومًا</div></div>
      <div class="kpi neutral"><div class="label">بيانات غير كافية</div><div class="value">${integer(data.summary.insufficientData)}</div><div class="hint">لا سجل أعطال كافٍ</div></div>
    </div>
    <div class="card"><div class="card-title"><h2>ترتيب المخاطر</h2><span class="tiny muted">درجة نسبية ${integer(0)}–${integer(100)}</span></div>
      ${data.equipment.length ? `<div class="table-wrap"><table><thead><tr><th>المعدة</th><th>الخط</th><th>الخطر</th><th>الدرجة</th><th>الدليل</th><th>النافذة</th><th>التوصية</th></tr></thead>
        <tbody>${data.equipment.map(row => `<tr>
          <td><strong>${esc(row.name)}</strong><div class="tiny muted mono">${esc(row.equipment)} · ${esc(row.machineCode)}</div></td>
          <td>${esc(row.line)}</td>
          <td>${badge(riskTones[row.riskLevel] ?? "neutral", riskLabels[row.riskLevel] ?? row.riskLevel)}</td>
          <td style="min-width:110px"><div class="spread"><strong class="numeric">${decimal(row.riskScore)}</strong><div style="flex:1;min-width:60px">${progress(row.riskScore / 100)}</div></div></td>
          <td class="tiny">أعطال ${integer(row.evidence.failures90)} · توقف ${decimal(row.evidence.downtimeHours90)} س
            ${row.evidence.daysSincePreventive === null ? " · لا صيانة وقائية مسجلة" : ` · وقائية قبل ${integer(row.evidence.daysSincePreventive)} يومًا`}
            ${row.evidence.openCorrective ? `<div class="muted">أمر مفتوح ${esc(row.evidence.openCorrective.code)}</div>` : ""}</td>
          <td class="small">خلال ${integer(row.recommendedWindowDays)} يومًا</td>
          <td class="small">${esc(row.recommendation)}<div class="tiny muted">${esc(row.dataQuality)}</div></td>
        </tr>`).join("")}</tbody></table></div>` : empty("لا معدات مسجلة.")}
      <div class="hintbox" style="margin-top:10px">${esc(data.note)}</div>
    </div>`;
  document.getElementById("forecast-days")?.addEventListener("change", event => {
    go(`forecast?days=${encodeURIComponent(event.target.value)}`);
  });
}
