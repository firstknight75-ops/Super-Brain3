import {renderPurchasing} from "./purchasing.js";
import {api, store, go, can, submitEvent, flushOfflineQueue, offlineCount, offlineEvents} from "./store.js";
import {esc, money, integer, decimal, pct, at, shortDay, badge, toast, openModal, closeModal,
  field, empty, pageHeader, progress, detailRow, signed, uomLabel} from "./ui.js";
import {renderQuality, renderInventory, renderMaintenance, renderCosting, renderCases, renderCase, renderStrategy,
  renderAccess, renderImport} from "./pages.js";
import {renderSchedule, renderProfitability, renderSpc, renderGolden, renderForecast} from "./insights.js";

const NAV = [
  {route: "pulse", label: "نبض المعمل", ico: "◉", permission: "batch.read"},
  {route: "plan", label: "الخطة والأوامر", ico: "▤", permission: "plan.read"},
  {route: "schedule", label: "الجدولة", ico: "▥", permission: "plan.read"},
  {route: "batches", label: "تشغيل الدفعات", ico: "◈", permission: "batch.read"},
  {route: "quality", label: "الجودة والحجز", ico: "✓", permission: "batch.read"},
  {route: "spc", label: "ضبط العمليات SPC", ico: "∿", permission: "quality.check"},
  {route: "golden", label: "الدفعة الذهبية", ico: "★", permission: "batch.read"},
  {route: "inventory", label: "المخازن والتتبع", ico: "▦", permission: "inventory.read"},
  {route: "maintenance", label: "الصيانة والطاقة", ico: "⚙", permission: "maintenance.read"},
  {route: "forecast", label: "تنبؤ الصيانة", ico: "⚠", permission: "maintenance.read"},
  {route: "costing", label: "التكلفة والمطابقة", ico: "₪", permission: "cost.read"},
  {route: "purchasing", label: "مطابقة المشتريات", ico: "↔", permission: "cost.read"},
  {route: "profitability", label: "ربحية الطلبات", ico: "↗", permission: "cost.read"},
  {route: "cases", label: "قضايا القرار", ico: "◬", permission: "decision.read"},
  {route: "strategy", label: "الاستراتيجية", ico: "◭", permission: "strategy.read"},
  {route: "import", label: "استيراد ERP", ico: "⇩", permission: "import.data"},
  {route: "access", label: "الصلاحيات والتكامل", ico: "⚿", permission: "sync.read"},
];

const DEMO = [
  ["gm", "الإدارة"], ["planner", "التخطيط"], ["production.lead", "الإنتاج"], ["operator.bisc", "المشغّل"],
  ["quality.lead", "الجودة"], ["warehouse.lead", "المخزن"], ["maintenance.lead", "الصيانة"],
  ["finance.lead", "المالية"], ["tech.admin", "تقنية"],
];

const view = () => document.getElementById("view");

function crumbs(parts) {
  document.getElementById("crumb").innerHTML = parts.map((part, index) =>
    index === parts.length - 1 ? `<h1>${esc(part)}</h1>` : `<p class="muted tiny">${esc(part)}</p>`).join("");
}

function showLogin(message = "") {
  document.getElementById("app").hidden = true;
  document.getElementById("login").hidden = false;
  document.getElementById("login-error").textContent = message;
  const chips = document.getElementById("demo-chips");
  if (!chips.dataset.ready) {
    chips.innerHTML = DEMO.map(([user, role]) => `<button type="button" class="chip" data-user="${user}">${role}</button>`).join("");
    chips.dataset.ready = "1";
    chips.addEventListener("click", event => {
      const button = event.target.closest("[data-user]");
      if (!button) return;
      document.getElementById("login-username").value = button.dataset.user;
      document.getElementById("login-password").value = "BakeryPulse!1";
      document.getElementById("login-password").focus();
    });
  }
}

function showApp() {
  document.getElementById("login").hidden = true;
  document.getElementById("app").hidden = false;
  const user = store.user;
  document.getElementById("user-name").textContent = user.name;
  document.getElementById("user-role").textContent = user.roleLabel;
  document.getElementById("user-initial").textContent = user.name.slice(0, 1);
  document.getElementById("site-name").textContent = store.bootstrap?.site?.name ?? "";
  document.getElementById("role-badge").textContent = user.roleLabel;
  const nav = document.getElementById("nav");
  nav.innerHTML = NAV.filter(item => can(item.permission)).map(item =>
    `<a href="#/${item.route}" data-route="${item.route}"><span class="ico">${item.ico}</span>${item.label}</a>`).join("");
  tickClock();
  setInterval(tickClock, 30_000).unref?.();
  refreshSync();
  flushOfflineQueue().then(result => {
    if (result.accepted || result.duplicates) {
      toast(`زامن ${integer(result.accepted + result.duplicates)} حدثًا محليًا`, "ok");
      route();
    }
    if (result.rejected) toast(`أحداث تحتاج مراجعة · ${integer(result.rejected)}. بقيت محفوظة على الجهاز.`, "warn");
    refreshSync();
  }).catch(() => {});
}

window.addEventListener("online", () => {
  if (!store.user) return;
  flushOfflineQueue().then(result => {
    if (result.accepted || result.duplicates) {
      toast(`زامن ${integer(result.accepted + result.duplicates)} حدثًا بعد عودة الاتصال`, "ok");
      route();
    }
    if (result.rejected) toast(`أحداث تحتاج مراجعة · ${integer(result.rejected)}. بقيت محفوظة على الجهاز.`, "warn");
    refreshSync();
  }).catch(() => {});
});
window.addEventListener("bp:queue-changed", () => { if (store.user) refreshSync(); });

function tickClock() {
  const clock = document.getElementById("factory-clock");
  if (clock) clock.textContent = at(new Date().toISOString());
}

document.getElementById("sync-pill")?.addEventListener("click", () => {
  if (!store.user) return;
  const events = offlineEvents();
  openModal({title:"أحداث الجهاز",submitLabel:"مزامنة الأحداث المعلّقة",
    body:events.length ? `<ul>${events.map(event =>
      `<li>${esc(event.kind)} · ${esc(at(event.occurredAt))} · ${esc(event.rejection ?? "بانتظار المزامنة")}</li>`).join("")}</ul>`
      : "<p>لا أحداث محفوظة لهذا الحساب على الجهاز.</p>",
    onSubmit:async () => {
      const result = await flushOfflineQueue();
      toast(`أُرسل ${integer(result.accepted + result.duplicates)} · محفوظ محليًا ${integer(offlineCount())}`, "ok");
      closeModal();
      await refreshSync();
    }});
});

document.getElementById("scan-form")?.addEventListener("submit", async event => {
  event.preventDefault();
  const input = document.getElementById("scan-code");
  const code = input.value.trim();
  if (!code) return;
  try {
    const result = await api(`/api/scan?code=${encodeURIComponent(code)}`);
    input.value = "";
    if (result.type === "batch") {
      toast(`دفعة ${result.batch.code}`, "ok");
      go(`batches/${result.batch.id}`);
    } else if (result.type === "carton") {
      toast(`كرتونة ${result.carton.code} · ${result.batch.code}${result.carton.shipment_document ? ` · شحنة ${result.carton.shipment_document}` : ""}`, "ok");
      go(`batches/${result.batch.id}`);
    } else if (result.type === "work_order") {
      toast(`أمر تصنيع ${result.workOrder.code}`, "ok");
      go("plan");
    } else {
      toast(`تشغيلة ${result.lot.lot_code} · ${integer(result.batches.length)} دفعة مرتبطة`, "ok");
      go("inventory");
    }
  } catch (error) {
    toast(error.message, "danger");
    input.select();
  }
});

async function refreshSync() {
  const pill = document.getElementById("sync-pill");
  if (!pill || !can("sync.read")) return;
  try {
    const status = await api("/api/integration/status");
    const pending = status.outbox.pending;
    const rejected = status.erpQueue.rejected;
    const local = offlineCount();
    const brain = status.superBrain.health.ok ? "Super Brain متصل" : "Super Brain غير متاح";
    pill.textContent = `${local ? `${integer(local)} حدث محلي · ` : ""}${pending ? `${integer(pending)} بانتظار المزامنة · ` : ""}${rejected ? `${rejected} ERP مرفوض · ` : ""}${brain}`;
    pill.classList.toggle("warn", local > 0 || pending > 0 || rejected > 0 || !status.superBrain.health.ok);
  } catch {
    const local = offlineCount();
    pill.textContent = local ? `دون اتصال · ${integer(local)} حدث محفوظ محليًا` : "حالة المزامنة غير متاحة";
    pill.classList.add("warn");
  }
}

async function route() {
  if (!store.user) return;
  const hash = location.hash.replace(/^#\/?/, "") || "pulse";
  const [path, search] = hash.split("?");
  const [section, id] = path.split("/");
  store.query = new URLSearchParams(search ?? "");
  store.route = section;
  document.querySelectorAll("#nav a").forEach(link => link.classList.toggle("active", link.dataset.route === section));
  document.getElementById("sidebar").classList.remove("open");
  const target = view();
  target.innerHTML = `<div class="card"><p class="muted">جارٍ تحميل ${esc(section)}…</p></div>`;
  try {
    if (section === "pulse") await renderPulse(target);
    else if (section === "plan") await renderPlan(target);
    else if (section === "schedule") await renderSchedule(target, {refresh: route});
    else if (section === "purchasing") await renderPurchasing(target);
    else if (section === "profitability") await renderProfitability(target, {refresh: route});
    else if (section === "spc") await renderSpc(target, {refresh: route});
    else if (section === "golden") await renderGolden(target, {refresh: route});
    else if (section === "forecast") await renderForecast(target);
    else if (section === "batches" && id) await renderBatch(target, id);
    else if (section === "batches") await renderBatches(target);
    else if (section === "quality") await renderQuality(target, {refresh: route});
    else if (section === "inventory") await renderInventory(target, {refresh: route});
    else if (section === "maintenance") await renderMaintenance(target, {refresh: route});
    else if (section === "costing") await renderCosting(target, {refresh: route});
    else if (section === "cases" && id) await renderCase(target, id, {refresh: route});
    else if (section === "cases") await renderCases(target, {refresh: route});
    else if (section === "strategy") await renderStrategy(target, {refresh: route});
    else if (section === "access") await renderAccess(target, {refresh: route});
    else if (section === "import") await renderImport(target, {refresh: route});
    else { target.innerHTML = empty("الصفحة غير موجودة."); }
  } catch (error) {
    target.innerHTML = `<div class="card"><div class="errorbox">${esc(error.message)}</div>
      <div class="actions" style="margin-top:12px"><button class="btn" id="retry">إعادة المحاولة</button></div></div>`;
    document.getElementById("retry")?.addEventListener("click", route);
  }
  window.scrollTo({top: 0, behavior: "smooth"});
}

/* ------------------------------- pulse ------------------------------- */
function setupShiftBoard(panel) {
  const {lines,shifts,today,shiftPilotLine} = store.bootstrap;
  const allowed = lines.filter(line => !shiftPilotLine || line.id === shiftPilotLine)
    .filter(line => store.user.role === "executive" ||
    ((!store.user.siteId || line.site_id === store.user.siteId) &&
      (!store.user.lineIds.length || store.user.lineIds.includes(line.id))));
  if (!allowed.length) { panel.hidden = true; return; }
  panel.innerHTML = `<h2>برج الاستثناءات وتسليم الوردية</h2>
    <label class="field">خط الإنتاج<select>${allowed.map(line =>
      `<option value="${esc(line.id)}">${esc(line.name)}</option>`).join("")}</select></label>
    <div data-shift-results></div>`;
  const select = panel.querySelector("select");
  const result = panel.querySelector("[data-shift-results]");
  const names = {ccp:"حجز وقائي CCP",ccp_missing:"فحص CCP مطلوب",hold:"حجز جودة", quality:"فحص فاشل", late:"دفعة متأخرة",
    missing:"ملف ERP متأخر", incomplete:"بيانات ERP ناقصة",
    mismatch:"فروق مطابقة ERP", reference_unavailable:"مرجع ERP غير متاح"};
  const entries = rows => rows.map(row =>
    `<li>${esc(names[row.kind] ?? row.kind)} · ${esc(row.subject)} · ${esc(row.owner)}
      ${row.dueAt ? ` · ${esc(row.dueAt)}` : ""}
      ${row.differences ? ` · فروق ${row.differences}` : ""}
      ${row.missing != null ? ` · مفقود ${row.missing} · غير صالح ${row.invalid}` : ""}</li>`).join("");
  let revision = 0;
  async function draw() {
    const current = ++revision;
    const line = select.value;
    const send = body => api("/api/factory-shifts",{method:"POST",body:{...body,line}});
    result.textContent = "جارٍ تحميل الاستثناءات…";
    try {
      const {exceptions,handovers} = await send({action:"review"});
      if (current !== revision) return;
      result.innerHTML = `${exceptions.length ? `<ul>${entries(exceptions)}</ul>` : "<p>لا استثناءات مفتوحة.</p>"}
        ${handovers.some(row => !row.recipient) ? "" : `<form>
          <label class="field">الوردية<select name="shift" required>${shifts.filter(shift =>
            shift.site_id === allowed.find(item => item.id === line)?.site_id).map(shift =>
              `<option value="${esc(shift.id)}">${esc(shift.name)}</option>`).join("")}</select></label>
          <label class="field">تاريخ الوردية<input type="date" name="date" value="${esc(today)}" required></label>
          <label class="field">ملاحظات التسليم<textarea name="note" maxlength="2000"></textarea></label>
          <button class="btn primary">توقيع التسليم</button></form>`}
        ${handovers.map(row => `<details><summary>${esc(row.shift)} · ${row.recipient ? "تم الإقرار" : "بانتظار الإقرار"}</summary>
          <p>${esc(row.note)}</p><p>وقت التوقيع ${esc(row.signed_at)}${row.acknowledged_at ? ` · الإقرار ${esc(row.acknowledged_at)}` : ""}</p>
          ${row.summary ? `<p>مجموع مدد أحداث التوقف ${integer(row.summary.downtimeMinutes)} دقيقة</p>
            <ul>${row.summary.outputs.map(item => `<li>${esc(STATUS_LABELS[item.kind] ?? item.kind)} · ${integer(item.quantity)} ${esc(item.unit)}</li>`).join("")}</ul>` : ""}
          <ul>${entries(row.snapshot)}</ul>
          ${!row.recipient && row.signer !== store.user.id ? `<button class="btn" data-ack="${esc(row.id)}">إقرار الاستلام</button>` : ""}</details>`).join("")}`;
      const submit = async (button,body) => {
        button.disabled = true;
        try { await send(body); if (current === revision) await draw(); }
        catch (error) { toast(error.message,"error"); button.disabled = false; }
      };
      const form = result.querySelector("form");
      form?.addEventListener("submit",event => {
        event.preventDefault();
        void submit(event.submitter,{action:"sign",...Object.fromEntries(new FormData(form))});
      });
      result.querySelectorAll("[data-ack]").forEach(button => button.addEventListener("click",() =>
        void submit(button,{action:"acknowledge",handoverId:button.dataset.ack})));
    } catch (error) {
      if (current === revision) result.textContent = error.message;
    }
  }
  select.addEventListener("change",draw);
  void draw();
}

async function renderPulse(target) {
  const [pulseData, kpiData] = await Promise.all([api("/api/pulse"), api("/api/kpis")]);
  crumbs(["BakeryPulse", "نبض المعمل"]);
  const t = pulseData.today;
  const loss = pulseData.losses.worstVariance;
  const kpi = key => kpiData.kpis.find(item => item.key === key);
  target.innerHTML = `
    <div class="spread" style="margin-bottom:14px">
      <div><h1>نبض المعمل — ${esc(pulseData.date)}</h1>
        <p class="muted small">${esc(store.bootstrap.site.name)} · ${integer(pulseData.today.batches)} دفعة اليوم، ${integer(t.running)} قيد التشغيل</p></div>
      <div class="actions">
        <button class="btn" id="open-plan">الخطة</button>
        <button class="btn primary" id="open-new-batch">تشغيل دفعة جديدة</button>
      </div>
    </div>
    ${["production","executive"].includes(store.user.role) ? `<section id="shift-board" class="card"></section>` : ""}
    <div class="kpis">
      <div class="kpi brand"><div class="label">الفعالية الكلية OEE</div><div class="value">${pct(t.oee)}</div>
        <div class="hint">إتاحة ${pct(kpi("availability")?.value)} · أداء ${pct(kpi("performance")?.value)}</div></div>
      <div class="kpi gold"><div class="label">تكلفة الكرتونة المطابقة</div><div class="value">${integer(t.costPerCarton)} <small>د.ع</small></div>
        <div class="hint">${kpi("cost_per_carton")?.completeness ?? 0}% اكتمال بيانات</div></div>
      <div class="kpi ${(t.costVariance ?? 0) > 0 ? "danger" : "ok"}"><div class="label">فرق التكلفة (٣٠ يوم)</div>
        <div class="value">${signed(t.costVariance)} <small>د.ع</small></div><div class="hint">مقابل المعيار المعتمد</div></div>
      <div class="kpi warn"><div class="label">الهدر</div><div class="value">${pct(t.wastePct)}</div>
        <div class="hint">${integer(kpi("good_units")?.value)} وحدة مطابقة</div></div>
      <div class="kpi ${pulseData.sync.openHolds ? "danger" : "ok"}"><div class="label">كميات محجوزة</div>
        <div class="value">${integer(kpi("held_units")?.value)}</div><div class="hint">${pulseData.sync.openHolds} حجز نشط</div></div>
      <div class="kpi brand"><div class="label">قضايا القرار</div><div class="value">${pulseData.losses.openCases}</div>
        <div class="hint">${pulseData.losses.awaitingApproval} بانتظار اعتماد</div></div>
    </div>

    <div class="grid side" style="margin-top:16px">
      <div class="stack">
        <div class="card">
          <div class="card-title"><h2>أين نخسر اليوم</h2>${loss ? badge("danger", "انحراف مفتوح") : badge("ok", "داخل الحد")}</div>
          ${loss ? `<div class="row" style="align-items:flex-start;gap:18px">
            <div style="flex:1 1 240px">
              <div class="muted small">أكبر فرق تكلفة</div>
              <div style="font-size:2rem;font-weight:800;color:var(--danger)">${signed(loss.variance)} <small>د.ع</small></div>
              <p class="small">الدفعة <a href="#/batches/${esc(loss.batch)}" class="mono">${esc(loss.batch)}</a> · تكلفة الكرتونة ${money(loss.costPerCarton)}</p>
              <div class="actions"><button class="btn" id="open-loss-batch">فتح الدفعة</button>
                <button class="btn primary" id="open-case">قضية القرار</button></div>
            </div>
            <div style="flex:1 1 240px">
              <div class="hintbox">السلسلة: <strong>تقرير التكلفة</strong> ← دفعة ← حدث تشغيلي ← قضية Super Brain ← قرار ← أثر مقاس.
              افتح القضية لمراجعة البدائل والاعتماد.</div>
            </div></div>`
          : `<div class="okbox">كل الدفعات المقفلة داخل حد الأهمية (٢٪) اليوم.</div>`}
        </div>
        <div class="card">
          <div class="card-title"><h2>قرارات تنتظر الاعتماد</h2><a href="#/cases" class="btn sm">كل القضايا</a></div>
          ${pulseData.losses.decisions.length ? `<div class="table-wrap"><table>
            <thead><tr><th>القضية</th><th>المرحلة</th><th>المستهدف</th><th>الميزانية</th><th></th></tr></thead>
            <tbody>${pulseData.losses.decisions.map(item => `<tr>
              <td><a href="#/cases/${esc(item.caseId)}">${esc(item.title)}</a></td>
              <td>${badge(item.stage)}</td><td class="numeric">${money(item.expected)}</td>
              <td class="numeric">${money(item.budget)}</td>
              <td><a class="btn sm" href="#/cases/${esc(item.caseId)}">مراجعة</a></td></tr>`).join("")}</tbody>
          </table></div>` : empty("لا توجد قضايا مفتوحة.", "سيُنشئ BakeryPulse قضية عند تجاوز الانحراف للحد المعتمد.")}
        </div>
        <div class="card">
          <div class="card-title"><h2>مؤشرات الإنتاج</h2><span class="tiny muted">محسوبة من البسط والمقام</span></div>
          <div class="table-wrap"><table>
            <thead><tr><th>المؤشر</th><th>القيمة</th><th>التعريف</th><th>الاكتمال</th></tr></thead>
            <tbody>${kpiData.kpis.map(item => `<tr>
              <td>${esc(item.label)}</td>
              <td class="numeric">${item.unit === "ratio" ? pct(item.value) : item.unit === "IQD" ? signed(item.value) : integer(item.value)}</td>
              <td class="small muted">${esc(item.definition)}</td>
              <td class="small">${item.completeness}%</td></tr>`).join("")}</tbody>
          </table></div>
        </div>
      </div>
      <div class="stack">
        <div class="card">
          <div class="card-title"><h2>إنذارات المعمل</h2><span class="badge neutral">${pulseData.alerts.length}</span></div>
          ${pulseData.alerts.length ? pulseData.alerts.map(alert => `<div class="alert ${alert.severity}" style="margin-bottom:8px">
            <span class="marker"></span><div><strong>${esc(alert.title)}</strong>
            <span class="tiny muted">${esc(alert.reason ?? "")}${alert.at ? ` · ${at(alert.at)}` : ""}</span></div></div>`).join("")
          : `<div class="okbox">لا إنذارات مفتوحة.</div>`}
        </div>
        <div class="card">
          <div class="card-title"><h2>الخطوط</h2><a class="btn sm" href="#/plan">الخطة</a></div>
          ${pulseData.lines.map(line => `<div style="margin-bottom:10px">
            <div class="spread"><strong>${esc(line.name)}</strong><span class="small muted">OEE ${pct(line.oee)}</span></div>
            ${progress(line.oee ?? 0)}
            <div class="row small muted" style="margin-top:4px"><span>تكلفة ${integer(line.costPerCarton)} د.ع/كرتونة</span>
            <span>هدر ${pct(line.wastePct)}</span><span>محجوز ${integer(line.held)}</span></div></div>`).join("")}
        </div>
        <div class="card">
          <div class="card-title"><h2>حالة التزامن</h2><button class="btn sm" id="sync-now">مزامنة الآن</button></div>
          ${detailRow("بانتظار Super Brain", integer(pulseData.sync.pendingSuperBrain))}
          ${detailRow("ERP مرفوض / تسوية", integer(pulseData.sync.rejectedErp))}
          ${detailRow("حجوزات نشطة", integer(pulseData.sync.openHolds))}
          <p class="tiny muted" style="margin-top:8px">التسجيل يستمر محليًا عند انقطاع الاتصال، وتُرسل الأحداث بمفاتيح فريدة عند عودته.</p>
        </div>
      </div>
    </div>`;

  const shiftPanel = document.getElementById("shift-board");
  if (shiftPanel) setupShiftBoard(shiftPanel);
  document.getElementById("open-plan")?.addEventListener("click", () => go("plan"));
  document.getElementById("open-new-batch")?.addEventListener("click", newBatchModal);
  document.getElementById("open-loss-batch")?.addEventListener("click", () => go(`batches/${loss.batch}`));
  document.getElementById("open-case")?.addEventListener("click", async () => {
    const cases = await api("/api/cases");
    const match = cases.find(item => item.batch?.code === loss.batch || item.deviation?.code);
    if (match) go(`cases/${match.id}`);
    else go("cases");
  });
  document.getElementById("sync-now")?.addEventListener("click", async () => {
    try {
      const result = await api("/api/integration/brain/sync", {method: "POST"});
      toast(`أُرسل ${result.sent ?? 0} رصد · بانتظار ${result.pending ?? 0}`, "ok");
      refreshSync(); route();
    } catch (error) { toast(error.message, "error"); }
  });
}

/* ------------------------------- plan ------------------------------- */
async function renderPlan(target) {
  const data = await api("/api/plan?ready=1");
  crumbs(["BakeryPulse", "الخطة والأوامر"]);
  target.innerHTML = `
    ${pageHeader("الخطة والأوامر", `${data.orders.length} أمر تصنيع بين ${data.from} و${data.to}`,
      `<button class="btn primary" id="new-batch">تشغيل دفعة</button>`)}
    <div class="card">
      <div class="card-title"><h2>أوامر التصنيع والجاهزية</h2><span class="tiny muted">تُفحص المواد والتغليف والخط والوردية والماكينة قبل البدء</span></div>
      <div class="table-wrap"><table>
        <thead><tr><th>الأمر</th><th>الصنف</th><th>الخط</th><th>المخطط</th><th>المُشغّل</th><th>الموعد</th><th>ERP</th><th>الجاهزية</th><th></th></tr></thead>
        <tbody>${data.orders.map(order => {
          const ready = data.readiness?.find(item => item.workOrder === order.code);
          const blockers = ready?.blockers ?? [];
          return `<tr>
            <td><span class="mono">${esc(order.code)}</span><div class="tiny muted">${esc(order.plan_code ?? "")}</div></td>
            <td>${esc(order.item_name)}</td><td>${esc(order.line_name)}</td>
            <td class="numeric">${integer(order.qty_planned)}</td>
            <td class="numeric">${integer(order.batched_qty)}</td>
            <td>${esc(order.due_date)}</td><td>${badge(order.erp_status === "released" ? "ok" : "warn", order.erp_status)}</td>
            <td>${ready ? (ready.ready ? badge("ok", "جاهزة") : badge("danger", `${blockers.length} قيد`)) : "—"}</td>
            <td class="actions-cell">
              <button class="btn sm" data-check="${esc(order.id)}" data-qty="${order.qty_planned - order.batched_qty}">فحص</button>
              <button class="btn sm primary" data-start="${esc(order.id)}" data-qty="${order.qty_planned - order.batched_qty}">تشغيل</button>
            </td></tr>`;
        }).join("")}</tbody>
      </table></div>
    </div>
    <div class="card" style="margin-top:14px">
      <div class="card-title"><h2>خطط اليوم والأسبوع</h2></div>
      ${data.plans.length ? `<div class="table-wrap"><table><thead><tr><th>الخطة</th><th>التاريخ</th><th>الحالة</th><th>المصدر</th></tr></thead>
        <tbody>${data.plans.map(plan => `<tr><td class="mono">${esc(plan.code)}</td><td>${esc(plan.plan_date)}</td>
        <td>${badge(plan.status === "released" ? "ok" : "neutral", plan.status)}</td><td>${esc(plan.source)}</td></tr>`).join("")}</tbody>
      </table></div>` : empty("لا توجد خطط مستوردة بعد.", "استخدم استيراد ERP لتحميل خطة الإنتاج.")}
    </div>`;

  document.getElementById("new-batch")?.addEventListener("click", newBatchModal);
  target.querySelectorAll("[data-check]").forEach(button => button.addEventListener("click", async () => {
    const qty = Math.max(1, Number(button.dataset.qty || 1));
    try {
      const check = await api(`/api/work-orders/${button.dataset.check}/readiness?qty=${qty}`);
      openModal({title: `جاهزية ${check.workOrder.code}`, submitLabel: "تشغيل الدفعة", wide: true,
        body: readinessBody(check), onSubmit: async values => {
          await createBatch({workOrderId: check.workOrder.id, plannedQty: values.qty, shiftId: values.shiftId,
            recipeVersionId: values.recipeVersionId, overrideReason: values.overrideReason});
        }});
      fillShiftAndRecipe(check);
    } catch (error) { toast(error.message, "error"); }
  }));
  target.querySelectorAll("[data-start]").forEach(button => button.addEventListener("click", () =>
    newBatchModal(button.dataset.start, Math.max(1, Number(button.dataset.qty || 1)))));
}

function readinessBody(check) {
  return `
    <div class="form-grid">
      ${field("الكمية المخططة", "qty", {type: "number", value: check.plannedQty, required: true, min: 1})}
      ${field("الوردية", "shiftId", {options: store.bootstrap.shifts.map(shift => [shift.id, `${shift.code} · ${shift.name}`]), value: check.shift?.id})}
      ${field("نسخة الوصفة السارية", "recipeVersionId", {
        options: store.bootstrap.recipes.filter(recipe => recipe.item_id === check.workOrder.item_id)
          .map(recipe => [recipe.version_id, `${recipe.code} · إصدار ${recipe.version}${recipe.status === "approved" ? " (معتمد)" : ""}`]),
        value: check.recipeVersion?.id})}
    </div>
    ${check.blockers.length ? `<div class="errorbox"><strong>قيود تمنع البدء:</strong>
      <ul>${check.blockers.map(item => `<li>${esc(item.label)}</li>`).join("")}</ul></div>` : `<div class="okbox">كل متطلبات الجاهزية مستوفاة.</div>`}
    ${check.warnings.length ? `<div class="warnbox"><strong>تنبيهات:</strong><ul>${check.warnings.map(item => `<li>${esc(item.label)}</li>`).join("")}</ul></div>` : ""}
    <div class="hintbox"><strong>المواد المطلوبة:</strong>
      <table style="margin-top:6px"><thead><tr><th>المادة</th><th>مطلوب</th><th>متاح</th><th>الفئة</th></tr></thead>
      <tbody>${check.materials.map(material => `<tr><td>${esc(material.name)}</td>
        <td class="numeric">${decimal(material.required)} ${esc(uomLabel(material.uom))}</td>
        <td class="numeric">${decimal(material.available)}</td><td>${esc(material.category ?? "")}</td></tr>`).join("")}</tbody></table></div>
    ${field("سبب تجاوز الجاهزية (عند الحاجة)", "overrideReason", {type: "textarea", required: false,
      help: "يُسجل في سجل التدقيق ويحتاج 12 محرفًا على الأقل."})}`;
}

function fillShiftAndRecipe(check) { /* values are preselected in markup */ }

async function newBatchModal(workOrderId, plannedQty) {
  let workOrders = [];
  try { workOrders = (await api("/api/plan")).orders.filter(order => order.erp_status === "released"); }
  catch (error) { toast(error.message, "error"); return; }
  if (!workOrders.length) { toast("لا توجد أوامر جاهزة للتشغيل. استورد الخطة أولًا.", "warn"); return; }
  const selected = workOrders.find(order => order.id === workOrderId) ?? workOrders[0];
  openModal({title: "تشغيل دفعة إنتاج", wide: true, submitLabel: "إنشاء الدفعة",
    hint: "تُربط الدفعة بأمر التصنيع ونسخة الوصفة السارية عند البدء.",
    body: `<div class="form-grid">
        ${field("أمر التصنيع", "workOrderId", {required: true, value: selected.id,
          options: workOrders.map(order => [order.id, `${order.code} · ${order.item_name} · ${order.line_name}`])})}
        ${field("الكمية المخططة", "plannedQty", {type: "number", required: true, min: 1, value: plannedQty ?? selected.qty_planned - selected.batched_qty})}
        ${field("الوردية", "shiftId", {options: store.bootstrap.shifts.map(shift => [shift.id, `${shift.code} · ${shift.name}`])})}
      </div>
      <div class="hintbox">قبل البدء يفحص الخادم المواد والتغليف والخط والماكينة والوردية، ويعيد قائمة القيود.</div>
      ${field("ملاحظة", "note", {required: false})}
      ${field("سبب تجاوز الجاهزية إن لزم", "overrideReason", {type: "textarea", required: false})}`,
    onSubmit: async values => createBatch(values)});
}

async function createBatch(values) {
  const batch = await api("/api/batches", {method: "POST", body: {
    workOrderId: values.workOrderId, plannedQty: Number(values.plannedQty),
    shiftId: values.shiftId || undefined, note: values.note || undefined,
    overrideReason: values.overrideReason || undefined,
  }});
  toast(`أُنشئت الدفعة ${batch.code}`, "ok");
  go(`batches/${batch.id}`);
}

/* ------------------------------- batches ------------------------------- */
async function renderBatches(target) {
  const [batches, bootstrap] = await Promise.all([api("/api/batches"), Promise.resolve(store.bootstrap)]);
  crumbs(["BakeryPulse", "تشغيل الدفعات"]);
  target.innerHTML = `
    ${pageHeader("تشغيل الدفعات", "الدفعة هي السجل المحوري: أمر، وصفة، خط، وردية، مواد، إنتاج، جودة، تكلفة",
      `<button class="btn primary" id="new">دفعة جديدة</button>`)}
    <div class="card">
      <div class="table-wrap"><table>
        <thead><tr><th>الدفعة</th><th>الصنف</th><th>الخط</th><th>الحالة</th><th>المخطط</th><th>المطابق</th><th>المحجوز</th><th>تكلفة الكرتونة</th><th>الموعد</th></tr></thead>
        <tbody>${batches.map(batch => `<tr>
          <td><a class="mono" href="#/batches/${batch.id}">${esc(batch.code)}</a><div class="tiny muted">${esc(batch.work_order_code)}</div></td>
          <td>${esc(batch.item_name)}</td><td>${esc(batch.line_code)}</td><td>${badge(batch.status)}</td>
          <td class="numeric">${integer(batch.planned_qty)}</td><td class="numeric">${integer(batch.good_qty)}</td>
          <td class="numeric">${batch.open_holds ? badge("danger", integer(batch.reserved_qty)) : "—"}</td>
          <td class="numeric">${batch.cost_per_carton === null ? "—" : integer(batch.cost_per_carton)}</td>
          <td>${esc(batch.due_date)}</td></tr>`).join("")}</tbody>
      </table></div>
    </div>`;
  document.getElementById("new")?.addEventListener("click", () => newBatchModal());
}

async function renderBatch(target, id) {
  const batch = await api(`/api/batches/${id}`);
  // Lineage is additive: without it the page still renders the batch.
  const lineage = await api(`/api/batches/${id}/lineage`).catch(() => null);
  const tab = store.batchTab ?? "overview";
  crumbs(["BakeryPulse", "تشغيل الدفعات", batch.code]);
  const t = batch.totals;
  const cost = batch.cost;
  const actions = [];
  if (batch.status === "prepared" && can("batch.execute")) actions.push(`<button class="btn primary lg" data-transition="start">بدء التشغيل</button>`);
  if (batch.status === "running" && can("batch.execute")) actions.push(`<button class="btn lg" data-transition="pause">إيقاف مؤقت</button>`);
  if (batch.status === "paused" && can("batch.execute")) actions.push(`<button class="btn primary lg" data-transition="resume">استئناف</button>`);
  if (["running", "paused"].includes(batch.status) && can("batch.finish")) actions.push(`<button class="btn gold lg" data-transition="finish">إنهاء</button>`);
  if (batch.status === "finished" && can("batch.finish")) actions.push(`<button class="btn lg" data-transition="review">اعتماد المراجعة</button>`);
  if (batch.status === "reviewed" && can("batch.close")) actions.push(`<button class="btn primary lg" data-transition="close">إقفال تشغيلي</button>`);
  if (batch.status === "closed" && can("batch.close")) actions.push(`<button class="btn sm" data-transition="reopen">إعادة فتح موثقة</button>`);

  target.innerHTML = `
    ${pageHeader(batch.code, `${batch.item_name} · ${batch.line_name} · ${batch.shift_code} · وصفة ${batch.recipe_code} إصدار ${batch.recipe_version}`,
      actions.join(""))}
    <div class="row" style="margin-bottom:14px">
      ${badge(batch.status)} ${batch.held ? badge("danger", `حجز نشط ${integer(batch.activeHoldQty)}`) : ""}
      <span class="pill">أمر ${esc(batch.work_order_code)}</span>
      <span class="pill">وردية ${esc(batch.shift_code)}</span>
      <span class="pill">وصفة v${batch.recipe_version} · ${shortDay(batch.recipe_approved_at)}</span>
      <span class="pill">المستهدف ${integer(batch.planned_qty)} وحدة</span>
      ${batch.erp_ref ? `<span class="pill mono">${esc(batch.erp_ref)}</span>` : ""}
    </div>
    <div class="kpis" style="margin-bottom:14px">
      <div class="kpi ok"><div class="label">إنتاج مطابق</div><div class="value">${integer(t.good)}</div><div class="hint">${integer(t.good / batch.units_per_carton)} كرتونة</div></div>
      <div class="kpi ${batch.held ? "danger" : ""}"><div class="label">محجوز</div><div class="value">${integer(batch.activeHoldQty)}</div><div class="hint">${batch.holds.filter(h => h.status === "held").length} حجز</div></div>
      <div class="kpi warn"><div class="label">هدر وكسر</div><div class="value">${integer(t.waste + t.breakage)}</div>
        <div class="hint">${pct((t.waste + t.breakage) / Math.max(1, t.good + t.waste))}</div></div>
      <div class="kpi brand"><div class="label">إعادة تشغيل</div><div class="value">${integer(t.rework)}</div><div class="hint">${batch.reworkLinks.length} ربط</div></div>
      <div class="kpi gold"><div class="label">تكلفة الكرتونة</div><div class="value">${cost?.cost_per_carton ? integer(cost.cost_per_carton) : "—"}</div>
        <div class="hint">${cost ? badge(cost.status) : "غير محسوبة"}</div></div>
      <div class="kpi ${(cost?.variance_total ?? 0) > 0 ? "danger" : "ok"}"><div class="label">فرق التكلفة</div>
        <div class="value">${cost ? signed(cost.variance_total) : "—"}</div><div class="hint">المعيار ${cost ? money(cost.standard_total) : "—"}</div></div>
    </div>
    ${splitMergeCard(batch, lineage)}
    <div class="tabs" id="batch-tabs">
      ${[["overview", "التنفيذ"], ["materials", "المواد"], ["outputs", "الإنتاج والهدر"], ["downtime", "التوقفات"],
        ["quality", "الجودة والحجز"], ["cost", "التكلفة"], ["decision", "القرار والتتبع"]]
        .map(([key, label]) => `<button data-tab="${key}" class="${tab === key ? "active" : ""}">${label}</button>`).join("")}
    </div>
    <div id="batch-panel"></div>`;

  document.querySelectorAll("[data-tab]").forEach(button => button.addEventListener("click", () => {
    store.batchTab = button.dataset.tab; renderBatch(target, id);
  }));
  document.querySelectorAll("[data-transition]").forEach(button => button.addEventListener("click", () =>
    transition(batch, button.dataset.transition)));
  document.getElementById("split-batch")?.addEventListener("click", () => splitBatchModal(batch));
  document.getElementById("merge-batch")?.addEventListener("click", () => mergeBatchModal(batch));

  const panel = document.getElementById("batch-panel");
  if (tab === "overview") { panel.innerHTML = batchOverview(batch); ensureBindings(batch, id); }
  if (tab === "materials") { panel.innerHTML = batchMaterials(batch); bindMaterials(batch, id); }
  if (tab === "outputs") { panel.innerHTML = batchOutputs(batch); bindOutputs(batch, id); }
  if (tab === "downtime") { panel.innerHTML = batchDowntime(batch); bindDowntime(batch, id); }
  if (tab === "quality") {
    // CCP is additive: if the monitor is unavailable the quality tab still works.
    const ccp = await api(`/api/batches/${id}/ccp`).catch(() => null);
    panel.innerHTML = batchQuality(batch, ccp); bindQuality(batch, id);
  }
  if (tab === "cost") { panel.innerHTML = batchCost(batch); bindCost(batch, id); }
  if (tab === "decision") { panel.innerHTML = batchDecision(batch); bindDecision(batch, id); }
}

/** Split/merge entry point and lineage of a batch, shown on every batch page. */
function splitMergeCard(batch, lineage) {
  const editable = batch.status === "prepared" && can("batch.create");
  const nodes = lineage?.nodes ?? [];
  const hasLineage = nodes.length > 1;
  const groups = [...(lineage?.splitGroups ?? []).map(group =>
    `<div class="split-list"><span>تقسيم ${esc(group.parentCode ?? "—")}</span>
      <strong>${integer(group.original)} → ${integer(group.retained)} + ${integer(group.children.length)} أجزاء</strong></div>`),
  ...(lineage?.mergeGroups ?? []).map(group =>
    `<div class="split-list"><span>دمج في ${esc(group.targetCode ?? "—")}</span>
      <strong>${integer(group.before)} + ${integer(group.sources.length)} دفعة = ${integer(group.total)}</strong></div>`)].join("");
  return `<div class="card" style="margin-bottom:14px">
    <div class="card-title"><h2>تقسيم ودمج الدفعات</h2>
      <div class="actions">
        ${hasLineage ? badge(lineage.balanced ? "ok" : "danger",
          lineage.balanced ? "الكميات متوازنة" : "اختلال في الكميات") : ""}
        ${editable ? `<button class="btn" id="split-batch">تقسيم الدفعة</button>
          <button class="btn" id="merge-batch">دمج دفعات</button>` : ""}
      </div></div>
    ${editable
      ? `<div class="hintbox" style="margin-bottom:10px">التقسيم والدمج متاحان قبل بدء التشغيل فقط؛ تسجيل أي مادة أو إنتاج أو فحص يُقفلهما للحفاظ على دقة التتبع.</div>`
      : hasLineage ? "" : `<p class="muted small">لا يوجد تقسيم أو دمج لهذه الدفعة، ولا يمكن تعديلها في حالتها الحالية.</p>`}
    ${hasLineage ? `<div class="table-wrap"><table>
      <thead><tr><th>الدفعة</th><th>الحالة</th><th>المخطط</th><th>الكمية النافذة</th></tr></thead>
      <tbody>${nodes.map(node => `<tr>
        <td>${node.id === batch.id ? `<strong class="mono">${esc(node.code)}</strong> <span class="tiny muted">هذه الدفعة</span>`
          : `<a class="mono" href="#/batches/${esc(node.id)}">${esc(node.code)}</a>`}</td>
        <td>${badge(node.status)}</td><td class="numeric">${decimal(node.plannedQty)}</td>
        <td class="numeric">${decimal(node.effectiveQty)}${node.status === "merged"
          ? `<div class="tiny muted">محوّلة إلى الدفعة الهدف</div>` : ""}</td></tr>`).join("")}</tbody></table></div>
      ${groups}` : ""}
  </div>`;
}

function splitBatchModal(batch) {
  const planned = Number(batch.planned_qty);
  let parts = 2;
  const partRow = (index, value = "") => `<label class="field">${index === 1
      ? "الجزء الأول (يبقى في هذه الدفعة)" : `الجزء ${integer(index)}`}
      <input name="qty${index}" type="number" min="0.001" step="any" required data-part="${index}" value="${value}" /></label>`;
  const form = openModal({title: `تقسيم الدفعة — ${batch.code}`, submitLabel: "تنفيذ التقسيم", wide: true,
    hint: `الكمية المخططة ${integer(planned)} ${uomLabel(batch.item_uom)} · مجموع الأجزاء يجب أن يساويها تمامًا، والجزء الأول يبقى في الدفعة الأصلية.`,
    body: `        <div class="hintbox" style="margin-bottom:10px">الأجزاء الأخرى تُنشأ كدفعات جديدة برموز
        <span class="mono" style="white-space:nowrap">${esc(batch.code)}-S1</span>،
        <span class="mono" style="white-space:nowrap">${esc(batch.code)}-S2</span> … وتبقى مرتبطة بالأصل في سجل التتبع.</div>
      <div class="form-grid" id="split-parts">${partRow(1, planned)}${partRow(2)}</div>
      <div class="row" style="margin-top:10px;align-items:center">
        <button type="button" class="btn sm" id="split-add">إضافة جزء</button>
        <span class="tiny muted" id="split-sum"></span></div>
      ${field("سبب التقسيم", "reason", {type: "textarea", required: false,
        placeholder: "توزيع على ورديتين، فصل دفعة تجريبية…"})}`,
    onSubmit: async values => {
      const quantities = Object.entries(values)
        .filter(([key, value]) => /^qty\d+$/.test(key) && String(value).trim() !== "")
        .map(([, value]) => Number(value));
      if (quantities.length < 2) throw new Error("أدخل جزأين على الأقل.");
      if (quantities.some(value => !(value > 0))) throw new Error("كل جزء يحتاج كمية أكبر من صفر.");
      const total = quantities.reduce((sum, value) => sum + value, 0);
      if (Math.abs(total - planned) > 0.01) {
        throw new Error(`مجموع الأجزاء ${decimal(total)} لا يساوي الكمية المخططة ${decimal(planned)}.`);
      }
      const result = await api(`/api/batches/${batch.id}/split`, {method: "POST",
        body: {quantities, reason: values.reason || undefined}});
      toast(`قُسمت الدفعة إلى ${integer(quantities.length)} أجزاء`, "ok");
      await reloadBatch(result.parent?.id ?? batch.id);
    }});
  const total = () => [...form.querySelectorAll("[data-part]")]
    .reduce((sum, input) => sum + (Number(input.value) || 0), 0);
  const showTotal = () => {
    const node = document.getElementById("split-sum");
    if (!node) return;
    const value = total();
    const diff = Math.round((value - planned) * 1000) / 1000;
    node.textContent = `المجموع ${decimal(value)} من ${decimal(planned)}${diff === 0 ? " — مطابق" : ` — الفرق ${decimal(diff)}`}`;
  };
  form.addEventListener("input", showTotal);
  document.getElementById("split-add")?.addEventListener("click", () => {
    parts += 1;
    document.getElementById("split-parts")?.insertAdjacentHTML("beforeend", partRow(parts));
    showTotal();
  });
  showTotal();
}

async function mergeBatchModal(batch) {
  const batches = await api("/api/batches");
  // Keep the server as the final authority: only show prepared batches that
  // match every merge key the server checks (work order, line, shift, recipe
  // version). The list endpoint exposes those keys as ids (and sometimes as
  // codes), so compare ids first and fall back to codes when an id is absent.
  const sameMergeKey = (row, key, fallback) =>
    (row?.[key] ?? row?.[fallback]) === (batch?.[key] ?? batch?.[fallback]);
  const candidates = batches.filter(row => row.id !== batch.id && row.status === "prepared"
    && sameMergeKey(row, "work_order_id", "work_order_code")
    && sameMergeKey(row, "line_id", "line_code")
    && sameMergeKey(row, "shift_id", "shift_code")
    && sameMergeKey(row, "recipe_version_id", "recipe_version"));
  if (!candidates.length) {
    toast("لا توجد دفعات مجهزة أخرى على نفس أمر التصنيع لدمجها.", "warn");
    return;
  }
  openModal({title: `دمج دفعات — ${batch.code}`, submitLabel: "تنفيذ الدمج", wide: true,
    hint: "الدمج يجمع كميات الدفعات المجهزة على نفس الأمر والخط والوردية ونسخة الوصفة، وتُحفظ المصادر بحالة «مدموجة» في سجل التتبع.",
    body: `<div class="hintbox" style="margin-bottom:10px">الدفعة الحالية ${esc(batch.code)} مشمولة في الدمج بمقدار ${integer(batch.planned_qty)} وحدة.</div>
      <div class="table-wrap"><table>
        <thead><tr><th style="width:52px">تضمين</th><th>الدفعة</th><th>الصنف</th><th>المخطط</th></tr></thead>
        <tbody>${candidates.map(row => `<tr>
          <td style="width:52px"><input type="checkbox" name="batch_${esc(row.id)}" value="${esc(row.id)}" aria-label="تضمين ${esc(row.code)}" /></td>
          <td class="mono">${esc(row.code)}</td><td>${esc(row.item_name)}</td>
          <td class="numeric">${integer(row.planned_qty)}</td></tr>`).join("")}</tbody></table></div>
      ${field("الدفعة الهدف (تبقى وتستقبل الكميات)", "targetId", {required: true,
        options: [[batch.id, `${batch.code} — هذه الدفعة`], ...candidates.map(row => [row.id, row.code])], value: batch.id})}
      ${field("سبب الدمج", "reason", {type: "textarea", required: true,
        placeholder: "توحيد دفعات صغيرة قبل بدء التشغيل"})}`,
    onSubmit: async values => {
      const batchIds = [batch.id, ...Object.entries(values)
        .filter(([key]) => key.startsWith("batch_")).map(([, value]) => value)];
      if (batchIds.length < 2) throw new Error("اختر دفعة واحدة على الأقل بجانب الدفعة الحالية.");
      const result = await api("/api/batches/merge", {method: "POST",
        body: {batchIds, targetId: values.targetId, reason: values.reason}});
      toast(`دُمجت ${integer(result.merged.length)} دفعة في ${result.target.code}`, "ok");
      await reloadBatch(result.target.id);
    }});
}

function batchOverview(batch) {
  const t = batch.totals;
  return `<div class="grid side">
    <div class="stack">
      <div class="card"><div class="card-title"><h2>تسجيل سريع</h2><span class="tiny muted">مناسب للجهاز اللوحي</span></div>
        <div class="actions">
          <button class="btn lg" id="quick-output">تسجيل إنتاج</button>
          <button class="btn lg" id="quick-material">صرف/استهلاك مادة</button>
          <button class="btn lg" id="quick-downtime">تسجيل توقف</button>
          <button class="btn lg" id="quick-check">فحص جودة</button>
        </div></div>
      <div class="card"><div class="card-title"><h2>بيانات الدفعة</h2></div>
        <dl class="kv">
          <dt>أمر التصنيع</dt><dd class="mono">${esc(batch.work_order_code)}</dd>
          <dt>الكمية المخططة</dt><dd>${integer(batch.planned_qty)} ${esc(uomLabel(batch.item_uom))}</dd>
          <dt>الوصفة السارية</dt><dd>${esc(batch.recipe_code)} · إصدار ${batch.recipe_version} (${shortDay(batch.recipe_approved_at)})</dd>
          <dt>الخط والوردية</dt><dd>${esc(batch.line_name)} · ${esc(batch.shift_name)}</dd>
          <dt>البدء</dt><dd>${at(batch.started_at)}</dd>
          <dt>الإنهاء</dt><dd>${at(batch.ended_at)}</dd>
          <dt>الإقفال</dt><dd>${at(batch.closed_at)}</dd>
          <dt>دقة التتبع</dt><dd>${batch.trace.traceLevel === "lot" ? "تشغيلة مادة (Lot)" : "دفعة"}</dd>
          <dt>الموعد</dt><dd>${esc(batch.due_date)}</dd>
        </dl>
        ${batch.note ? `<div class="hintbox" style="margin-top:10px">${esc(batch.note)}</div>` : ""}
      </div>
      <div class="card"><div class="card-title"><h2>سجل الأحداث</h2><span class="tiny muted">آخر ١٢ حركة</span></div>
        <div class="timeline">${[
          ...batch.materials.map(row => ({at: row.occurred_at, title: `مادة ${row.kind === "issue" ? "مصروفة" : row.kind === "consume" ? "مستهلكة" : "مرتجعة"}: ${row.item_name}`, note: `${decimal(row.qty)} ${uomLabel(row.uom)} · ${row.lot_code ?? "بلا تشغيلة"}`})),
          ...batch.outputs.map(row => ({at: row.occurred_at, title: `إنتاج: ${row.kind === "good" ? "مطابق" : row.kind === "waste" ? "هدر" : row.kind === "rework" ? "إعادة تشغيل" : row.kind === "breakage" ? "كسر" : "محجوز"}`, note: `${decimal(row.qty)} وحدة${row.reason_code ? " · " + row.reason_code : ""}`})),
          ...batch.downtime.map(row => ({at: row.started_at, title: `توقف: ${row.machine_name ?? ""}`, note: `${row.reason_code} · ${integer(row.minutes)} دقيقة`})),
          ...batch.checks.map(row => ({at: row.checked_at, title: `فحص ${row.parameter}`, note: `${decimal(row.value)} ${row.unit} · ${row.result === "pass" ? "ناجح" : "فاشل"}`})),
        ].sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 12).map(row =>
          `<div class="item done"><span class="marker"></span><div><h4>${esc(row.title)}</h4>
            <p>${esc(row.note)} · ${at(row.at)}</p></div></div>`).join("") || `<p class="muted small">لا أحداث بعد.</p>`}
        </div></div>
    </div>
    <div class="stack">
      <div class="card"><div class="card-title"><h2>توازن الدفعة</h2></div>
        ${detailRow("مخطط", integer(batch.planned_qty))}
        ${detailRow("مطابق", integer(t.good))}
        ${detailRow("محجوز", integer(batch.activeHoldQty))}
        ${detailRow("إعادة تشغيل", integer(t.rework))}
        ${detailRow("هدر وكسر", integer(t.waste + t.breakage))}
        <div style="margin-top:8px">${progress(t.good / Math.max(1, batch.planned_qty))}</div>
        <p class="tiny muted">الكمية المطابقة القابلة للمطابقة = المطابق − المحجوز.</p></div>
      <div class="card"><div class="card-title"><h2>حالة الجودة</h2><a class="btn sm" href="#/quality">الجودة</a></div>
        ${batch.checks.length ? batch.checks.slice(-4).map(check => `<div class="split-list">
          <span>${esc(check.parameter)} ${badge(check.result)}</span><strong>${decimal(check.value)} ${esc(check.unit)}</strong></div>`).join("")
          : `<p class="muted small">لا فحوص مسجلة.</p>`}
        ${batch.holds.length ? batch.holds.filter(hold => hold.status === "held").map(hold => `<div class="warnbox" style="margin-top:8px">
          حجز ${integer(hold.qty)} · ${esc(hold.reason_code)}<br><small>${esc(hold.note ?? "")}</small></div>`).join("") : ""}
      </div>
    </div>
  </div>`;
}

function ensureBindings(batch, id) {
  document.getElementById("quick-output")?.addEventListener("click", () => outputModal(batch));
  document.getElementById("quick-material")?.addEventListener("click", () => materialModal(batch));
  document.getElementById("quick-downtime")?.addEventListener("click", () => downtimeModal(batch));
  document.getElementById("quick-check")?.addEventListener("click", () => checkModal(batch));
}

function batchMaterials(batch) {
  ensureBindings(batch, batch.id);
  const rows = batch.materials;
  return `<div class="card">
    <div class="card-title"><h2>تشغيلات المواد والاستهلاك</h2>
      <button class="btn primary sm" id="add-material">تسجيل حركة مادة</button></div>
    <div class="hintbox" style="margin-bottom:10px">الكمية المحجوزة تمنع الصرف والاستهلاك عبر BakeryPulse. التتبع لكل تشغيلة مادة (Lot) مرتبط بأمر الشراء والصلاحية.</div>
    ${rows.length ? `<div class="table-wrap"><table>
      <thead><tr><th>الوقت</th><th>المادة</th><th>الحركة</th><th>الكمية</th><th>التشغيلة</th><th>تكلفة الوحدة</th><th>المسح</th><th>التتبع</th></tr></thead>
      <tbody>${rows.map(row => `<tr>
        <td class="small">${at(row.occurred_at)}</td><td>${esc(row.item_name)}</td>
        <td>${badge(row.kind === "issue" ? "brand" : row.kind === "consume" ? "warn" : "ok",
          row.kind === "issue" ? "صرف" : row.kind === "consume" ? "استهلاك" : "إرجاع")}</td>
        <td class="numeric">${decimal(row.qty)} ${esc(uomLabel(row.uom))}</td>
        <td class="mono">${esc(row.lot_code ?? "—")}${row.expiry ? `<div class="tiny muted">صلاحية ${row.expiry}</div>` : ""}</td>
        <td class="numeric">${integer(row.unit_cost)}</td>
        <td class="mono tiny">${esc(row.scanned_code ?? "يدوي")}</td>
        <td>${badge(row.trace_level === "lot" ? "ok" : "neutral", row.trace_level === "lot" ? "تشغيلة" : "دفعة")}</td>
      </tr>`).join("")}</tbody></table></div>` : empty("لا مواد مسجلة.")}
  </div>`;
}

function batchOutputs(batch) {
  ensureBindings(batch, batch.id);
  return `<div class="card">
    <div class="card-title"><h2>الإنتاج والهدر وإعادة التشغيل</h2>
      <div class="actions"><button class="btn sm" id="reprocess">إعادة معالجة</button>
      <button class="btn primary sm" id="add-output">تسجيل إنتاج</button></div></div>
    <div class="table-wrap"><table><thead><tr><th>الوقت</th><th>النوع</th><th>الكمية</th><th>الكرتونات</th><th>السبب</th><th>المستوى</th></tr></thead>
      <tbody>${batch.outputs.map(row => `<tr><td class="small">${at(row.occurred_at)}</td>
        <td>${badge(row.kind === "good" ? "ok" : row.kind === "waste" || row.kind === "breakage" ? "danger" : "warn",
          row.kind === "good" ? "مطابق" : row.kind === "waste" ? "هدر" : row.kind === "breakage" ? "كسر" : row.kind === "rework" ? "إعادة تشغيل" : "محجوز")}</td>
        <td class="numeric">${integer(row.qty)}</td><td class="numeric">${decimal(row.cartons)}</td>
        <td>${esc(row.reason_code ?? "—")}</td><td>${esc(row.trace_level)}</td></tr>`).join("")
        || `<tr><td colspan="6" class="muted">لا إنتاج مسجل.</td></tr>`}</tbody></table></div>
    ${batch.reworkLinks.length ? `<div class="hintbox" style="margin-top:10px"><strong>روابط إعادة المعالجة:</strong>
      ${batch.reworkLinks.map(link => `<div class="split-list"><span>${esc(link.from_code)} → ${esc(link.to_code)}</span>
      <strong>${integer(link.qty)} وحدة · ${money(link.cost_carried)}</strong></div>`).join("")}
      <p class="tiny">التكلفة المحمولة تُعرض منفصلة ولا تُضاف مرة ثانية إلى كلفة المواد.</p></div>` : ""}
  </div>`;
}

function batchDowntime(batch) {
  ensureBindings(batch, batch.id);
  return `<div class="card">
    <div class="card-title"><h2>أوقات التوقف</h2><button class="btn primary sm" id="add-downtime">تسجيل توقف</button></div>
    ${batch.downtime.length ? `<div class="table-wrap"><table><thead><tr><th>البداية</th><th>النهاية</th><th>الدقائق</th><th>الماكينة</th><th>السبب</th></tr></thead>
      <tbody>${batch.downtime.map(row => `<tr><td class="small">${at(row.started_at)}</td><td class="small">${at(row.ended_at)}</td>
      <td class="numeric">${integer(row.minutes)}</td><td>${esc(row.machine_name ?? "—")}</td><td>${esc(row.reason_code)}</td></tr>`).join("")}</tbody></table></div>`
      : empty("لا توقفات مسجلة.")}
    <div class="hintbox" style="margin-top:10px">التوقف يرفع تكلفة التحميل ويخفض الإتاحة في OEE. استئناف الخط بعد توقف يختلف عن إعادة معالجة منتج.</div>
  </div>`;
}

function batchQuality(batch, ccp = null) {
  ensureBindings(batch, batch.id);
  return `<div class="grid side">
    ${ccpCard(batch, ccp)}
    <div class="card"><div class="card-title"><h2>الفحوص</h2><button class="btn primary sm" id="add-check">فحص جديد</button></div>
      ${batch.checks.length ? `<div class="table-wrap"><table><thead><tr><th>الوقت</th><th>الفحص</th><th>القيمة</th><th>النتيجة</th><th>الدليل</th><th>الفاحص</th></tr></thead>
        <tbody>${batch.checks.map(row => `<tr><td class="small">${at(row.checked_at)}</td><td>${esc(row.parameter)}</td>
        <td class="numeric">${decimal(row.value)} ${esc(row.unit)}</td><td>${badge(row.result)}</td>
        <td class="mono tiny">${esc(row.evidence_ref ?? "—")}</td><td class="tiny">${esc(row.checked_by.slice(0, 8))}</td></tr>`).join("")}</tbody></table></div>`
        : empty("لا فحوص.")}
    </div>
    <div class="card"><div class="card-title"><h2>الحجز والإفراج</h2>
      ${can("quality.hold") ? `<button class="btn danger sm" id="hold">حجز كمية</button>` : ""}</div>
      ${batch.holds.length ? batch.holds.map(hold => `<div style="border:1px solid var(--line);border-radius:10px;padding:10px;margin-bottom:8px">
        <div class="spread"><strong>${integer(hold.qty)} وحدة</strong>${badge(hold.status)}</div>
        <div class="small">${esc(hold.reason_code)} · ${at(hold.held_at)}</div>
        <p class="tiny muted">${esc(hold.note ?? "")}</p>
        ${hold.status === "held" && can("quality.release") ? `<button class="btn ok sm" data-release="${hold.id}">إفراج</button>` : ""}
        ${hold.released_at ? `<p class="tiny">أُفرج ${at(hold.released_at)} · ${esc(hold.release_note ?? "")}</p>` : ""}
      </div>`).join("") : empty("لا حجوزات.")}
      <div class="hintbox">الحجز يمنع الصرف عبر BakeryPulse ويُرسل إلى ERP؛ يبقى أثر الإفراج في سجل التدقيق مع الدليل والحساب المخول.</div>
    </div></div>`;
}

function batchCost(batch) {
  const cost = batch.cost;
  if (!cost) return empty("لم تُحسب التكلفة بعد.");
  const detail = cost.detail ?? {};
  return `<div class="grid side">
    <div class="stack">
      <div class="card"><div class="card-title"><h2>تكلفة الدفعة والكرتونة</h2>
        <div class="actions">${badge(cost.status)}
        ${can("cost.verify") ? `<button class="btn primary sm" id="verify-cost">اعتماد التكلفة</button>` : ""}
        ${can("batch.finish") ? `<button class="btn sm" id="recompute">إعادة الحساب</button>` : ""}</div></div>
        ${cost.reason ? `<div class="warnbox" style="margin-bottom:10px">${esc(cost.reason)}</div>` : ""}
        <div class="grid cols-2">
          <div>${detailRow("المواد", money(cost.material_cost))}${detailRow("العمالة", money(cost.labor_cost))}
            ${detailRow("الطاقة", money(cost.energy_cost))}${detailRow("تحميل التشغيل", money(cost.overhead_cost))}</div>
          <div>${detailRow("التكلفة الفعلية", `<strong>${money(cost.total_cost)}</strong>`)}
            ${detailRow("التكلفة المعيارية", money(cost.standard_total))}
            ${detailRow("الفرق", signed(cost.variance_total))}
            ${detailRow("كرتونات مطابقة", decimal(cost.cartons))}
            ${detailRow("تكلفة الكرتونة", cost.cost_per_carton ? `<strong>${money(cost.cost_per_carton)}</strong>` : "—")}</div>
        </div>
        <p class="tiny muted">الإصدار ${cost.version} · ${at(cost.computed_at)} · ${detail.currency ?? "IQD"}
        ${cost.verified_at ? ` · اعتمدت ${at(cost.verified_at)}` : ""}</p>
      </div>
      <div class="card"><div class="card-title"><h2>تفسير الفرق</h2><span class="tiny muted">البنود قابلة للجمع ولا تتكرر</span></div>
        <div class="bar-list">${(cost.variances ?? []).map(row => {
          const max = Math.max(...(cost.variances ?? []).map(item => Math.abs(item.amount)), 1);
          return `<div class="bar-row"><span>${esc(row.detail?.label ?? row.kind)}</span>
            <div class="bar"><span class="${row.amount >= 0 ? "pos" : "neg"}" style="width:${Math.abs(row.amount) / max * 100}%"></span></div>
            <strong class="numeric">${signed(row.amount)}</strong></div>`;
        }).join("")}</div>
        ${detail.waste ? `<div class="hintbox" style="margin-top:10px">الهدر: ${decimal(detail.waste.units)} وحدة، المسموح ${decimal(detail.waste.allowedUnits)}،
          الزائد ${decimal(detail.waste.excessUnits)} بقيمة ${money(detail.waste.excessValue)} — جزء من فرق الاستهلاك لا بند منفصل.</div>` : ""}
      </div>
    </div>
    <div class="stack">
      <div class="card"><div class="card-title"><h2>سطور المواد</h2></div>
        <div class="table-wrap"><table><thead><tr><th>المادة</th><th>فعلي</th><th>معياري</th><th>السعر</th><th>فرق</th></tr></thead>
        <tbody>${(detail.materialLines ?? []).map(row => `<tr><td>${esc(row.name)}<div class="tiny muted">${esc(row.code)}</div></td>
          <td class="numeric">${decimal(row.actualQty)}</td><td class="numeric">${decimal(row.standardQty)}</td>
          <td class="numeric">${integer(row.actualPrice)}</td>
          <td class="numeric">${signed(row.priceVariance + row.usageVariance)}</td></tr>`).join("")}</tbody></table></div>
      </div>
      <div class="card"><div class="card-title"><h2>الساعات والطاقة</h2></div>
        ${detailRow("ساعات منقضية", decimal(detail.hours?.elapsed))}
        ${detailRow("ساعات توقف", decimal(detail.hours?.idle))}
        ${detailRow("ساعات معيارية", decimal(detail.hours?.standard))}
        ${detailRow("كهرباء", `${decimal(detail.energy?.kwh)} kWh · ${detail.energy?.source === "meter" ? "قياس مباشر" : "موزعة"}`)}
        ${detail.energy?.allocationBasis ? `<p class="tiny muted">${esc(detail.energy.allocationBasis)}</p>` : ""}
      </div>
    </div></div>`;
}

function batchDecision(batch) {
  const deviations = batch.deviations ?? [];
  return `<div class="stack">
    <div class="card"><div class="card-title"><h2>مسار القرار</h2>
      ${can("decision.read") ? `<button class="btn primary sm" id="detect">كشف الانحراف وفتح القضية</button>` : ""}</div>
      ${deviations.length ? deviations.map(deviation => `<div class="hintbox" style="margin-bottom:10px">
        <div class="spread"><strong class="mono">${esc(deviation.code)}</strong>${badge(deviation.status === "case_linked" ? "approved" : "warn",
          deviation.status === "case_linked" ? "مرتبط بقضية" : "بانتظار المزامنة")}</div>
        <p class="small">${esc(deviation.note ?? "")}</p>
        <div class="row small"><span>الأساس ${decimal(deviation.baseline)}</span><span>الفعلي ${decimal(deviation.actual)}</span>
        <span>الأثر ${money(deviation.impact_amount)}</span></div>
        ${deviation.case ? `<a class="btn sm primary" href="#/cases/${esc(deviation.case.sb_case_id)}">فتح قضية Super Brain</a>` : ""}
      </div>`).join("") : `<p class="muted small">لا انحرافات مرصودة لهذه الدفعة. يُكشف الانحراف عند الإقفال أو يدويًا من هنا.</p>`}
      <div class="hintbox">الرصد يُحفظ في صندوق صادر بمفتاح فريد، ويُرسل إلى Super Brain عند توفر الاتصال. يتولى Super Brain القضية والأدلة والاعتماد.</div>
    </div>
    <div class="card"><div class="card-title"><h2>التتبع</h2><a class="btn sm" href="#/inventory">أدوات التتبع</a></div>
      ${detailRow("تشغيلات مرتبطة", integer(batch.materials.filter(row => row.lot_code).length))}
      ${detailRow("مستوى التتبع", batch.trace.traceLevel === "lot" ? "تشغيلة مادة" : "دفعة")}
      <div class="row" style="margin-top:8px"><button class="btn sm" id="trace-back">تتبع عكسي لهذه الدفعة</button></div>
    </div></div>`;
}

async function transition(batch, action) {
  if (action === "close") {
    openModal({title: "الإقفال التشغيلي", submitLabel: "إقفال الدفعة", wide: true,
      hint: "الإقفال التشغيلي يختلف عن التسوية المالية. يجب اكتمال المواد والإنتاج والفحوص وتفسير الفروق الجوهرية.",
      body: `${field("ملاحظة الإقفال / تفسير الفرق الجوهري", "note", {type: "textarea", required: false,
        help: "مطلوب إذا تجاوز الفرق ٢٪ من التكلفة المعيارية."})}
        ${field("مرجع الدليل", "evidence", {required: false})}`,
      onSubmit: async values => {
        const updated = await api(`/api/batches/${batch.id}/transition`, {method: "POST", body: {
          action, version: batch.version, note: values.note || undefined, evidence: values.evidence || undefined,
        }});
        toast("أُقفلت الدفعة وحُسبت التكلفة النهائية", "ok");
        if (updated.deviations?.length === 0) {
          try {
            const result = await api(`/api/batches/${batch.id}/deviations/detect`, {method: "POST"});
            if (result.deviations?.length) toast("رُصد انحراف وأُضيف إلى مسار القرار", "warn");
          } catch { /* detection is best-effort */ }
        }
        reloadBatch(batch.id);
      }});
    return;
  }
  try {
    await api(`/api/batches/${batch.id}/transition`, {method: "POST", body: {action, version: batch.version}});
    toast("تم تحديث حالة الدفعة", "ok");
    reloadBatch(batch.id);
  } catch (error) { toast(error.message, "error"); }
}

async function reloadBatch(id) {
  const target = view();
  await renderBatch(target, id);
}

async function materialModal(batch) {
  const items = (await api("/api/master/items")).filter(item => item.category !== "product");
  const selected = items[0];
  const lots = await api(`/api/master/lots?itemId=${selected.id}`);
  openModal({title: `حركة مادة — ${batch.code}`, submitLabel: "تسجيل الحركة", wide: true,
    body: `<div class="form-grid">
      ${field("نوع الحركة", "kind", {options: [["issue", "صرف إلى الدفعة"], ["consume", "استهلاك فعلي"], ["return", "إرجاع للمخزن"]], value: "consume"})}
      ${field("المادة", "itemId", {options: items.map(item => [item.id, `${item.code} · ${item.name}`]), value: selected.id})}
      ${field("الكمية", "qty", {type: "number", required: true, min: 0.001, step: "0.001"})}
      ${field("الوحدة", "uom", {value: selected.uom, options: [[selected.uom, uomLabel(selected.uom)]].concat(selected.uom === "piece" ? [] : [["g", uomLabel("g")]])})}
      ${field("تشغيلة المادة (Lot)", "lotId", {options: [["", "اختر التشغيلة"], ...lots.map(lot => [lot.id, `${lot.lot_code} · متاح ${decimal(lot.qty_on_hand)} · صلاحية ${lot.expiry ?? "—"}`])], required: true})}
      ${field("رمز المسح QR/باركود", "scannedCode", {required: false})}
      ${field("وقت الحدث", "occurredAt", {type: "datetime-local", required: false})}
    </div>
    <div class="hintbox">التتبع يتحدد تلقائيًا: مسح رمز مع تشغيلة يعطي دقة Lot، والإدخال اليدوي دون تشغيلة يعطي دقة دفعة.</div>`,
    onSubmit: async values => {
      const result = await submitEvent(`material.${values.kind === "issue" ? "issue" : "consume"}`, {
        batchId: batch.id, itemId: values.itemId, qty: Number(values.qty), uom: values.uom,
        lotId: values.lotId || undefined, scannedCode: values.scannedCode || undefined,
      }, values.occurredAt ? new Date(values.occurredAt).toISOString() : undefined);
      toast(result.queued ? "حُفظت حركة المادة محليًا وستُزامن عند عودة الاتصال" : "سُجلت حركة المادة", result.queued ? "warn" : "ok");
      if (!result.queued) reloadBatch(batch.id);
    }});
}

async function outputModal(batch) {
  openModal({title: `تسجيل إنتاج — ${batch.code}`, submitLabel: "تسجيل", wide: true,
    body: `<div class="form-grid">
      ${field("النوع", "kind", {options: [["good", "إنتاج مطابق"], ["waste", "هدر"], ["breakage", "كسر"], ["rework", "إعادة تشغيل"]], value: "good"})}
      ${field("الكمية (وحدة)", "qty", {type: "number", required: true, min: 0.001})}
      ${field("الكرتونات (إن عرفت)", "cartons", {type: "number", required: false, min: 0})}
      ${field("سبب الهدر/إعادة التشغيل", "reasonCode", {required: false, placeholder: "OVERBAKE, STARTUP-SCRAP…"})}
      ${field("مستوى التتبع", "traceLevel", {options: [["batch", "دفعة"], ["lot", "تشغيلة مادة"], ["carton", "كرتونة"], ["pallet", "طبليّة"]], value: "batch"})}
    </div>
    <div class="hintbox">الإنتاج المطابق هو ما يمكن مطابقته ماليًا. الكمية المحجوزة لا تُسجل هنا؛ تُدار عبر حجز الجودة.</div>`,
    onSubmit: async values => {
      const result = await submitEvent("output.record", {
        batchId: batch.id, kind: values.kind, qty: Number(values.qty),
        cartons: values.cartons ? Number(values.cartons) : undefined,
        reasonCode: values.reasonCode || undefined, traceLevel: values.traceLevel,
      });
      toast(result.queued ? "حُفظ الإنتاج محليًا وستُزامن عند عودة الاتصال" : "سُجل الإنتاج", result.queued ? "warn" : "ok");
      if (!result.queued) reloadBatch(batch.id);
    }});
}

async function downtimeModal(batch) {
  const machines = store.bootstrap.machines.filter(machine => machine.line_id === batch.line_id);
  openModal({title: `تسجيل توقف — ${batch.code}`, submitLabel: "تسجيل التوقف", wide: true,
    body: `<div class="form-grid">
      ${field("الماكينة", "machineId", {options: [["", "غير محددة"], ...machines.map(machine => [machine.id, `${machine.name} (${machine.criticality})`])]})}
      ${field("سبب التوقف", "reasonCode", {required: true, placeholder: "OVEN-TEMP-DRIFT"})}
      ${field("البداية", "startedAt", {type: "datetime-local", required: true})}
      ${field("النهاية", "endedAt", {type: "datetime-local", required: false, help: "اتركه فارغًا إذا كان التوقف مستمرًا."})}
    </div>`,
    onSubmit: async values => {
      const result = await submitEvent("downtime.record", {
        batchId: batch.id, machineId: values.machineId || undefined, reasonCode: values.reasonCode,
        startedAt: new Date(values.startedAt).toISOString(),
        endedAt: values.endedAt ? new Date(values.endedAt).toISOString() : undefined,
      });
      toast(result.queued ? "حُفظ التوقف محليًا وستُزامن عند عودة الاتصال" : "سُجل التوقف", result.queued ? "warn" : "ok");
      if (!result.queued) reloadBatch(batch.id);
    }});
}

async function checkModal(batch) {
  const specs = await api(`/api/quality/specs?itemId=${batch.item_id}`);
  openModal({title: `فحص جودة — ${batch.code}`, submitLabel: "تسجيل الفحص",
    body: `<div class="form-grid">
      ${field("المواصفة", "specId", {options: [["", "فحص حر"], ...specs.map(spec => [spec.id,
        `${spec.parameter} (${decimal(spec.min_value)}–${decimal(spec.max_value)} ${spec.unit})`])]})}
      ${field("اسم الفحص (للفحص الحر)", "parameter", {required: false})}
      ${field("القيمة", "value", {type: "number", required: true, step: "0.01"})}
      ${field("الوحدة", "unit", {required: false})}
      ${field("النتيجة", "result", {options: [["", "تُحسب من الحدود"], ["pass", "ناجح"], ["fail", "فاشل"]]})}
      ${field("مرجع الدليل", "evidenceRef", {required: false})}
    </div>
    ${field("ملاحظة", "note", {type: "textarea", required: false})}`,
    onSubmit: async values => {
      const result = await submitEvent("quality.check", {
        batchId: batch.id, specId: values.specId || undefined, parameter: values.parameter || undefined,
        value: Number(values.value), unit: values.unit || undefined,
        result: values.result || undefined, evidenceRef: values.evidenceRef || undefined, note: values.note || undefined,
      });
      toast(result.queued ? "حُفظ الفحص محليًا وستُزامن عند عودة الاتصال" : "سُجل الفحص", result.queued ? "warn" : "ok");
      if (!result.queued) reloadBatch(batch.id);
    }});
}

function bindMaterials(batch, id) {
  document.getElementById("add-material")?.addEventListener("click", () => materialModal(batch));
  document.getElementById("quick-material")?.addEventListener("click", () => materialModal(batch));
}

function bindOutputs(batch, id) {
  document.getElementById("add-output")?.addEventListener("click", () => outputModal(batch));
  document.getElementById("reprocess")?.addEventListener("click", async () => {
    const batches = await api("/api/batches");
    const targets = batches.filter(item => item.id !== batch.id && item.line_id === batch.line_id);
    openModal({title: "إعادة معالجة منتج", submitLabel: "ربط إعادة المعالجة",
      hint: "تُربط الكمية بالدفعة الأصلية والدفعة المستقبلة، وتُحمّل التكلفة مرة واحدة.",
      body: `${field("الدفعة المستقبلة", "toBatchId", {options: targets.map(item => [item.id, item.code]), required: true})}
        ${field("الكمية", "qty", {type: "number", required: true, min: 0.001})}`,
      onSubmit: async values => {
        await api(`/api/batches/${batch.id}/reprocess`, {method: "POST", body: {toBatchId: values.toBatchId, qty: Number(values.qty)}});
        toast("ربطت إعادة المعالجة", "ok");
        reloadBatch(batch.id);
      }});
  });
  document.getElementById("quick-output")?.addEventListener("click", () => outputModal(batch));
}

function bindDowntime(batch, id) {
  document.getElementById("add-downtime")?.addEventListener("click", () => downtimeModal(batch));
  document.getElementById("quick-downtime")?.addEventListener("click", () => downtimeModal(batch));
}

const CCP_STATE_LABELS = {ok:"منتظم", missing:"فحص غائب", overdue:"فحص متأخر", escalated:"تصعيد", failed:"تجاوز غير معالج"};
const CCP_STATE_TONES = {ok:"ok", missing:"warn", overdue:"warn", escalated:"danger", failed:"danger"};

function ccpCard(batch, ccp) {
  if (!ccp) return `<div class="card" style="grid-column:1/-1"><div class="card-title"><h2>مراقبة CCP</h2></div>
    ${empty("تعذّر تحميل حالة CCP لهذه الدفعة.", "أعد تحميل الصفحة؛ لا تتأثر بقية فحوص الجودة.")}</div>`;
  if (!ccp.plans.length) return `<div class="card" style="grid-column:1/-1"><div class="card-title"><h2>مراقبة CCP</h2></div>
    ${empty("لا خطة CCP مفعّلة لصنف هذه الدفعة.", "تُعتمد الخطط من خطة HACCP للمصنع.")}</div>`;
  const rows = ccp.plans.map(plan => {
    const last = plan.lastCheck;
    const verify = last?.verdict === "fail" && !last.verifiedAt && can("quality.release")
      ? `<button class="btn ok sm" data-ccp-verify="${esc(last.id)}">تحقق من المعالجة</button>` : "";
    const entry = can("quality.check") ? `<button class="btn sm" data-ccp-check="${esc(plan.planId)}">فحص</button>` : "";
    return `<tr>
      <td><span class="mono small">${esc(plan.code)}</span><div class="tiny muted">${esc(plan.parameter)} · v${integer(plan.planVersion)}</div></td>
      <td class="numeric small">${decimal(plan.limits.min)}–${decimal(plan.limits.max)} ${esc(plan.unit)}</td>
      <td class="numeric small">${integer(plan.frequencyMinutes)} د</td>
      <td class="small">${last ? `${decimal(last.value)} ${esc(plan.unit)} · ${badge(last.verdict)}<div class="tiny muted">${at(last.measuredAt)}</div>` : "—"}</td>
      <td class="small">${at(plan.nextDueAt)}${plan.minutesLate ? `<div class="tiny muted">تأخر ${integer(plan.minutesLate)} د</div>` : ""}</td>
      <td><span class="badge ${CCP_STATE_TONES[plan.state] ?? "neutral"}">${esc(CCP_STATE_LABELS[plan.state] ?? plan.state)}</span>
        ${plan.failedUnverified ? `<div class="tiny muted">${integer(plan.failedUnverified)} تجاوز بانتظار التحقق</div>` : ""}</td>
      <td>${entry} ${verify}</td>
    </tr>`;
  }).join("");
  return `<div class="card" style="grid-column:1/-1">
    <div class="card-title"><h2>مراقبة CCP</h2>
      <div class="actions"><span class="tiny muted">الوحدة والتواتر من الخطة المعتمدة</span>
      ${can("quality.check") ? `<button class="btn primary sm" id="add-ccp">تسجيل فحص CCP</button>` : ""}</div></div>
    ${ccp.blocksRelease ? `<div class="warnbox" style="margin-bottom:10px">الإفراج موقوف حتى استكمال المراقبة والتحقق من أي تجاوز.</div>` : ""}
    <div class="table-wrap"><table><thead><tr><th>الخطة</th><th>الحد</th><th>التواتر</th><th>آخر فحص</th><th>الاستحقاق</th><th>الحالة</th><th></th></tr></thead>
      <tbody>${rows}</tbody></table></div>
  </div>`;
}

function ccpCheckModal(batch, ccp, planId) {
  const plans = ccp?.plans ?? [];
  if (!plans.length) { toast("لا خطة CCP مفعّلة لصنف هذه الدفعة.", "warn"); return; }
  const selected = plans.find(plan => plan.planId === planId) ?? plans[0];
  openModal({title: `فحص CCP — ${batch.code}`, submitLabel: "تسجيل الفحص",
    hint: "القيمة والوحدة من خطة CCP المعتمدة. تجاوز الحد يحجز الدفعة تلقائيًا.",
    body: `${field("الخطة", "planId", {required: true, value: selected.planId,
        options: plans.map(plan => [plan.planId, `${plan.code} · ${plan.parameter} (${decimal(plan.limits.min)}–${decimal(plan.limits.max)} ${plan.unit})`])})}
      <div class="form-grid">
        ${field("القيمة المقاسة", "value", {type: "number", required: true, step: "0.01", help: `الوحدة: ${selected.unit}`})}
        ${field("وقت القياس (اتركه فارغًا للآن)", "measuredAt", {type: "datetime-local"})}
        ${field("مرجع الدليل أو الصورة", "evidenceRef", {required: false, placeholder: "CCP-PHOTO-01"})}
        ${field("مرجع الجهاز", "deviceRef", {required: false, placeholder: "OVEN-PROBE-1"})}
      </div>`,
    onSubmit: async values => {
      const result = await api(`/api/batches/${batch.id}/ccp-checks`, {method: "POST", body: {
        planId: values.planId, value: Number(values.value),
        measuredAt: values.measuredAt ? new Date(values.measuredAt).toISOString() : undefined,
        evidenceRef: values.evidenceRef || undefined, deviceRef: values.deviceRef || undefined,
      }});
      const unit = plans.find(plan => plan.planId === values.planId)?.unit ?? "";
      toast(result.verdict === "pass" ? `فحص CCP ناجح · ${decimal(result.check.value)} ${unit}`
        : `تجاوز حد CCP · ${decimal(result.check.value)} ${unit} · حجز تلقائي`, result.verdict === "pass" ? "ok" : "danger");
      reloadBatch(batch.id);
    }});
}

function ccpVerifyModal(batch, checkId) {
  openModal({title: "التحقق من معالجة تجاوز CCP", submitLabel: "تحقق واعتماد",
    hint: "يُحفظ إجراء المعالجة ومرجعه في سجل التدقيق قبل السماح بالإفراج.",
    body: `${field("إجراء المعالجة", "correctiveAction", {type: "textarea", required: true,
        help: "12 محرفًا على الأقل."})}
      ${field("مرجع التحقق", "verificationRef", {required: true, placeholder: "CCP-CAPA-01"})}`,
    onSubmit: async values => {
      await api(`/api/ccp-checks/${checkId}/verify`, {method: "POST",
        body: {correctiveAction: values.correctiveAction, verificationRef: values.verificationRef}});
      toast("تم التحقق من معالجة تجاوز CCP", "ok");
      reloadBatch(batch.id);
    }});
}

function bindQuality(batch, id) {
  document.getElementById("add-check")?.addEventListener("click", () => checkModal(batch));
  document.getElementById("add-ccp")?.addEventListener("click", async () => {
    const ccp = await api(`/api/batches/${batch.id}/ccp`);
    ccpCheckModal(batch, ccp);
  });
  document.querySelectorAll("[data-ccp-check]").forEach(button => button.addEventListener("click", async () => {
    const ccp = await api(`/api/batches/${batch.id}/ccp`);
    ccpCheckModal(batch, ccp, button.dataset.ccpCheck);
  }));
  document.querySelectorAll("[data-ccp-verify]").forEach(button =>
    button.addEventListener("click", () => ccpVerifyModal(batch, button.dataset.ccpVerify)));
  document.getElementById("quick-check")?.addEventListener("click", () => checkModal(batch));
  document.getElementById("hold")?.addEventListener("click", () => {
    openModal({title: `حجز دفعة ${batch.code}`, submitLabel: "حجز الكمية", danger: true,
      body: `${field("الكمية", "qty", {type: "number", required: true, min: 0.001, value: batch.totals.good - batch.activeHoldQty})}
        ${field("سبب الحجز", "reasonCode", {required: true, placeholder: "WEIGHT-LOW"})}
        ${field("ملاحظة الجودة", "note", {type: "textarea", required: true})}
        <div class="hintbox">سيُرسل الحجز إلى ERP، ويمنع الصرف والاستهلاك عبر BakeryPulse حتى الإفراج.</div>`,
      onSubmit: async values => {
        await api(`/api/batches/${batch.id}/holds`, {method: "POST", body: {
          qty: Number(values.qty), reasonCode: values.reasonCode, note: values.note}});
        toast("حُجزت الكمية", "warn");
        reloadBatch(batch.id);
      }});
  });
  document.querySelectorAll("[data-release]").forEach(button => button.addEventListener("click", () => {
    openModal({title: "الإفراج عن حجز", submitLabel: "إفراج بدليل", danger: false,
      body: `${field("سبب الإفراج", "note", {type: "textarea", required: true, help: "12 محرفًا على الأقل."})}
        ${field("مرجع الدليل (فحص/معايرة)", "evidence", {required: true})}`,
      onSubmit: async values => {
        await api(`/api/holds/${button.dataset.release}/release`, {method: "POST", body: {note: values.note, evidence: values.evidence}});
        toast("أُفرج عن الحجز وسُجل الأثر", "ok");
        reloadBatch(batch.id);
      }});
  }));
}

function bindCost(batch, id) {
  document.getElementById("verify-cost")?.addEventListener("click", () => {
    openModal({title: "اعتماد تكلفة الدفعة", submitLabel: "اعتماد",
      body: `${field("ملاحظة المالية", "note", {type: "textarea", required: false})}`,
      onSubmit: async values => {
        await api(`/api/batches/${batch.id}/cost/verify`, {method: "POST", body: {note: values.note || undefined}});
        toast("اعتُمدت التكلفة", "ok");
        reloadBatch(batch.id);
      }});
  });
  document.getElementById("recompute")?.addEventListener("click", async () => {
    try {
      await api(`/api/batches/${batch.id}/cost/recompute`, {method: "POST", body: {reason: "إعادة حساب يدوية"}});
      toast("أُعيد حساب التكلفة", "ok");
      reloadBatch(batch.id);
    } catch (error) { toast(error.message, "error"); }
  });
}

function bindDecision(batch, id) {
  document.getElementById("detect")?.addEventListener("click", async () => {
    try {
      const result = await api(`/api/batches/${batch.id}/deviations/detect`, {method: "POST"});
      if (!result.deviations.length) toast("لا انحراف يتجاوز الحد المعتمد.", "warn");
      else toast("رُصد انحراف. حالة المزامنة: " + (result.sync?.sent ? "أُرسل" : "بانتظار"), "ok");
      reloadBatch(batch.id);
    } catch (error) { toast(error.message, "error"); }
  });
  document.getElementById("trace-back")?.addEventListener("click", () => {
    store.traceCode = batch.code;
    go("inventory");
  });
}

/* ------------------------------- boot ------------------------------- */
async function boot() {
  document.getElementById("login-form").addEventListener("submit", async event => {
    event.preventDefault();
    const username = document.getElementById("login-username").value;
    const password = document.getElementById("login-password").value;
    try {
      const result = await api("/api/auth/login", {method: "POST", body: {username, password}});
      store.user = result.user;
      store.bootstrap = await api("/api/bootstrap");
      showApp();
      if (!location.hash) location.hash = "#/pulse";
      await route();
    } catch (error) {
      document.getElementById("login-error").textContent = error.message;
    }
  });
  document.getElementById("logout")?.addEventListener("click", async () => {
    try { await api("/api/auth/logout", {method: "POST"}); } catch { /* ignore */ }
    store.user = null; store.bootstrap = null;
    showLogin("تم تسجيل الخروج.");
  });
  document.getElementById("menu-toggle")?.addEventListener("click", () =>
    document.getElementById("sidebar").classList.toggle("open"));
  window.addEventListener("hashchange", route);
  window.addEventListener("bp:unauthorized", () => { store.user = null; showLogin("انتهت الجلسة. سجّل الدخول."); });

  try {
    store.bootstrap = await api("/api/bootstrap");
    store.user = store.bootstrap.user;
    if (!store.user) throw new Error("no session");
    showApp();
    await route();
  } catch (error) {
    showLogin(error.status === 401 ? "" : error.message);
  }
}

boot();
