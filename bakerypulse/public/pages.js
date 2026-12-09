import {api, store, can, go} from "./store.js";
import {esc, money, integer, decimal, pct, at, shortDay, badge, toast, openModal, closeModal,
  field, empty, pageHeader, progress, detailRow, signed, STATUS_LABELS, uomLabel} from "./ui.js";

const todayIso = () => new Intl.DateTimeFormat("en-CA", {timeZone: "Asia/Baghdad"}).format(new Date());
const addDays = (iso, days) => {
  const date = new Date(`${iso}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};

/* =============================== quality =============================== */
export async function renderQuality(target, ctx) {
  const [quality, recalls, allergens] = await Promise.all([
    api("/api/quality"),
    can("trace.read") ? api("/api/recalls") : Promise.resolve([]),
    api("/api/quality/allergens").catch(() => []),
  ]);
  const batches = await api("/api/batches");
  target.innerHTML = `
    ${pageHeader("الجودة والحجز وسلامة الغذاء", "فحوص الاستلام والإنتاج وما قبل الإفراج، والحجز والإفراج، والتتبع والاستدعاء",
      can("recall.manage") ? `<button class="btn" id="lot-drill">تمرين موقوت من تشغيلة</button> <button class="btn primary" id="recall-new">تمرين استدعاء</button>` : "")}
    <div class="kpis" style="margin-bottom:14px">
      <div class="kpi ${quality.heldQty ? "danger" : "ok"}"><div class="label">كميات محجوزة</div>
        <div class="value">${integer(quality.heldQty)}</div><div class="hint">${quality.holds.length} حجز نشط</div></div>
      <div class="kpi warn"><div class="label">فحوص فاشلة</div><div class="value">${quality.failedChecks}</div>
        <div class="hint">تُمنع الإفراج قبل معالجة موثقة</div></div>
      <div class="kpi brand"><div class="label">فحوص مسجلة</div><div class="value">${quality.checks.length}</div>
        <div class="hint">آخر ٥٠ فحصًا</div></div>
      <div class="kpi gold"><div class="label">مسببات حساسية</div><div class="value">${allergens.length}</div>
        <div class="hint">أصناف معلّمة</div></div>
    </div>
    ${quality.ccp?.length ? `<section class="card"><h2>الحجز الوقائي CCP</h2>
      <ul>${quality.ccp.map(item => `<li>${esc(item.batch_code)} · ${esc(item.parameter)} · ${esc(item.value)} ${esc(item.unit)}
        · ${item.state === "pending" ? "بانتظار تقييم المحرك" : "انحراف مفتوح"}
        ${item.state === "deviation" && can("quality.release") ?
          `<button class="btn" data-resolve-ccp="${esc(item.check_id)}">توثيق المعالجة</button>` : ""}</li>`).join("")}</ul></section>` : ""}
    <div class="grid side">
      <div class="stack">
        <div class="card"><div class="card-title"><h2>حجوزات نشطة</h2><span class="tiny muted">الحجز يمنع الصرف عبر BakeryPulse</span></div>
          ${quality.holds.length ? `<div class="table-wrap"><table><thead><tr><th>الدفعة</th><th>الصنف</th><th>الكمية</th><th>السبب</th><th>الحجز</th><th>ERP</th><th></th></tr></thead>
            <tbody>${quality.holds.map(hold => `<tr>
              <td><a class="mono" href="#/batches/${hold.batch_id}">${esc(hold.batch_code)}</a></td>
              <td>${esc(hold.item_name)}</td><td class="numeric">${integer(hold.qty)}</td>
              <td>${esc(hold.reason_code)}<div class="tiny muted">${esc(hold.note ?? "")}</div></td>
              <td class="small">${at(hold.held_at)}</td>
              <td>${badge(hold.erp_sync_state, hold.erp_sync_state === "accepted" ? "مُزامن" : hold.erp_sync_state === "pending" ? "بانتظار" : hold.erp_sync_state)}</td>
              <td>${can("quality.release") ? `<button class="btn ok sm" data-release="${hold.id}">إفراج</button>` : ""}</td>
            </tr>`).join("")}</tbody></table></div>` : empty("لا حجوزات نشطة.")}
        </div>
        <div class="card"><div class="card-title"><h2>آخر الفحوص</h2></div>
          ${quality.checks.length ? `<div class="table-wrap"><table><thead><tr><th>الوقت</th><th>الدفعة</th><th>الفحص</th><th>القيمة</th><th>النتيجة</th><th>الدليل</th></tr></thead>
            <tbody>${quality.checks.map(check => `<tr><td class="small">${at(check.checked_at)}</td>
              <td><a class="mono" href="#/batches/${check.batch_id}">${esc(check.batch_code)}</a></td>
              <td>${esc(check.parameter)}</td><td class="numeric">${decimal(check.value)} ${esc(check.unit)}</td>
              <td>${badge(check.result)}</td><td class="mono tiny">${esc(check.evidence_ref ?? "—")}</td></tr>`).join("")}</tbody></table></div>`
            : empty("لا فحوص مسجلة.")}
        </div>
        <div class="card"><div class="card-title"><h2>تمارين الاستدعاء</h2></div>
          ${recalls.length ? `<div class="table-wrap"><table><thead><tr><th>الرمز</th><th>العنوان</th><th>الحالة</th><th>الفتح</th><th></th></tr></thead>
            <tbody>${recalls.map(recall => `<tr><td class="mono">${esc(recall.code)}</td><td>${esc(recall.title)}</td>
              <td>${badge(recall.status === "closed" ? "closed" : "open")}</td><td class="small">${at(recall.opened_at)}</td>
              <td><button class="btn sm" data-recall="${recall.id}">فتح</button></td></tr>`).join("")}</tbody></table></div>`
            : empty("لا تمارين استدعاء بعد.", "التمرين يحسب المنتج والموجود والموزع والمسترجع والفروق.")}
        </div>
      </div>
      <div class="stack">
        <div class="card"><div class="card-title"><h2>مسببات الحساسية</h2></div>
          ${allergens.map(item => `<div class="split-list"><span>${esc(item.name)}</span><strong class="small">${esc(item.allergens)}</strong></div>`).join("") || empty("لا بيانات.")}
        </div>
        <div class="card"><div class="card-title"><h2>حدود المواصفات</h2></div>
          <div class="hintbox">الحجز والإفراج حالتان تتحكم بهما صلاحيات الجودة، ويُسجل الحساب والدليل في سجل التدقيق.</div>
          <table style="margin-top:8px"><thead><tr><th>الفحص</th><th>الحد</th></tr></thead>
            <tbody id="spec-rows"><tr><td colspan="2" class="muted small">اختر صنفًا من صفحة الدفعة لعرض حدوده.</td></tr></tbody></table>
        </div>
      </div>
    </div>`;

  document.querySelectorAll("[data-resolve-ccp]").forEach(button => button.addEventListener("click",() => {
    openModal({title:"معالجة انحراف CCP",submitLabel:"اعتماد المعالجة",
      body:field("مرجع دليل المعالجة","evidence",{required:true}),
      onSubmit:async values => {
        await api(`/api/quality/ccp/${button.dataset.resolveCcp}/resolve`,{method:"POST",body:{evidence:values.evidence}});
        closeModal();
        ctx.refresh();
      }});
  }));
  document.getElementById("lot-drill")?.addEventListener("click", () => {
    openModal({title:"تمرين استدعاء موقوت",submitLabel:"تتبّع",
      body:field("رمز تشغيلة المادة","lot",{required:true}),
      onSubmit:async values => {
        const report = await api("/api/recall-drills",{method:"POST",body:{lot:values.lot}});
        closeModal();
        openModal({title:"نتيجة التمرين",submitLabel:"إغلاق",wide:true,
          body:`<p>الزمن ${integer(report.elapsedMs)} مللي ثانية · الدفعات المرئية ${report.batches.length}</p>
            <p>ربط الشحنات غير المثبت ${report.missingShipmentLinks} · روابط دفعات غير متاحة ${report.missingBatchLinks}</p>
            <p>عملاء أوامر الإنتاج المحتملون · ${esc(report.candidateCustomers.join("، ") || "غير متاح")}</p>
            <p>تغطية روابط الشحن · ${report.coveragePercent === null ? "غير متاح" : esc(report.coveragePercent) + "%"}</p>
            <p>العملاء المثبتون بالسجلات · ${esc(report.confirmedCustomers.join("، ") || "غير متاح")}</p>
            <ul>${report.batches.map(batch => `<li>${esc(batch.code)}</li>`).join("")}</ul>
            <p>مرجع التمرين ${esc(report.id)}</p>`,onSubmit:async () => closeModal()});
      }});
  });
  document.getElementById("recall-new")?.addEventListener("click", () => recallModal(batches, ctx));
  document.querySelectorAll("[data-release]").forEach(button => button.addEventListener("click", () => releaseModal(button.dataset.release, ctx)));
  document.querySelectorAll("[data-recall]").forEach(button => button.addEventListener("click", () => openRecall(button.dataset.recall)));
}

function releaseModal(holdId, ctx) {
  openModal({title: "الإفراج عن حجز", submitLabel: "إفراج بدليل",
    body: `${field("سبب الإفراج (12 محرفًا على الأقل)", "note", {type: "textarea", required: true})}
      ${field("مرجع الدليل", "evidence", {required: true, placeholder: "QC-RECHECK-01"})}
      <div class="hintbox">يُحفظ أثر الإفراج مع الحساب المخول والدليل. لا يُفرج عن كمية دون فحص ناجح.</div>`,
    onSubmit: async values => {
      await api(`/api/holds/${holdId}/release`, {method: "POST", body: {note: values.note, evidence: values.evidence}});
      toast("أُفرج عن الحجز", "ok");
      ctx.refresh();
    }});
}

function recallModal(batches, ctx) {
  openModal({title: "تمرين استدعاء", submitLabel: "بدء التمرين", wide: true,
    hint: "اختر الدفعات المشتبه بها؛ يحسب النظام الكميات ويطلب الأدلة والموافقات.",
    body: `<div class="form-grid">${field("رمز التمرين", "code", {required: true, placeholder: "RC-2026-01"})}
      ${field("العنوان", "title", {required: true})}</div>
      <label class="field">الدفعات<input type="checkbox" style="display:none"></label>
      <div style="max-height:220px;overflow:auto;border:1px solid var(--line);border-radius:8px;padding:8px">
        ${batches.slice(0, 40).map(batch => `<label style="display:flex;gap:8px;align-items:center;padding:3px 0">
          <input type="checkbox" name="batch_${batch.id}" value="${batch.id}" style="width:auto" />
          <span class="mono small">${esc(batch.code)}</span><span class="small">${esc(batch.item_name)}</span></label>`).join("")}
      </div>`,
    onSubmit: async values => {
      const batchIds = Object.entries(values).filter(([key]) => key.startsWith("batch_")).map(([, value]) => value);
      if (!batchIds.length) throw new Error("اختر دفعة واحدة على الأقل.");
      const result = await api("/api/recalls", {method: "POST", body: {code: values.code, title: values.title, batchIds}});
      toast("بدأ تمرين الاستدعاء", "ok");
      showRecall(result);
      ctx.refresh();
    }});
}

async function openRecall(id) {
  const detail = await api(`/api/recalls/${id}`);
  showRecall(detail);
}

function showRecall(detail) {
  const lineRows = detail.lines.map(line => `<tr>
    <td class="mono">${esc(line.batch_code)}</td><td>${esc(line.item_name ?? "")}</td>
    <td class="numeric">${integer(line.produced_qty)}</td><td class="numeric">${integer(line.on_hand_qty)}</td>
    <td class="numeric">${integer(line.distributed_qty)}</td><td class="numeric">${integer(line.recovered_qty)}</td>
    <td><button class="btn sm" data-recover="${line.id}">تسجيل استرجاع</button></td></tr>`).join("");
  const root = document.getElementById("modal-root");
  openModal({title: `تمرين استدعاء ${detail.code}`, submitLabel: "إغلاق", foot: true, wide: true,
    body: `<div class="kpis">
      <div class="kpi brand"><div class="label">منتج</div><div class="value">${integer(detail.totals.produced)}</div></div>
      <div class="kpi"><div class="label">موجود</div><div class="value">${integer(detail.totals.onHand)}</div></div>
      <div class="kpi gold"><div class="label">موزع</div><div class="value">${integer(detail.totals.distributed)}</div></div>
      <div class="kpi ok"><div class="label">مسترجع</div><div class="value">${integer(detail.totals.recovered)}</div></div>
      <div class="kpi danger"><div class="label">فرق غير مفسر</div><div class="value">${integer(detail.totals.outstanding)}</div></div>
    </div>
    <div class="table-wrap" style="margin-top:10px"><table><thead><tr><th>الدفعة</th><th>الصنف</th><th>منتج</th><th>موجود</th><th>موزع</th><th>مسترجع</th><th></th></tr></thead>
      <tbody>${lineRows}</tbody></table></div>
    <div class="hintbox">الكميات تقديرية بحسب رصيد الصنف والفواتير المسجلة؛ تُراجع مع سجلات التوزيع قبل الاعتماد النهائي.</div>`,
    onSubmit: async () => { closeModal(); }});
  root.querySelectorAll("[data-recover]").forEach(button => button.addEventListener("click", () => {
    openModal({title: "تسجيل كمية مسترجعة", submitLabel: "تسجيل",
      body: `${field("الكمية", "recovered", {type: "number", required: true, min: 0})}${field("مرجع", "note", {required: false})}`,
      onSubmit: async values => {
        const updated = await api(`/api/recalls/${detail.id}/recover`, {method: "POST",
          body: {lineId: button.dataset.recover, recovered: Number(values.recovered), note: values.note || undefined}});
        toast("سُجل الاسترجاع", "ok");
        showRecall(updated);
      }});
  }));
}

/* =============================== inventory =============================== */
export async function renderInventory(target, ctx) {
  const [inventory, impact, suppliers] = await Promise.all([
    api("/api/inventory"), api("/api/inventory/impact?days=7"), api("/api/suppliers").catch(() => []),
  ]);
  const traceCode = store.traceCode ?? "";
  target.innerHTML = `
    ${pageHeader("المخازن والتتبع", "الاستلام والصرف والصلاحية والتغطية ومطابقة ERP، وتتبع في الاتجاهين",
      can("import.data") ? `<a class="btn primary" href="#/import">استيراد أرصدة</a>` : "")}
    <div class="grid side">
      <div class="stack">
        <div class="card"><div class="card-title"><h2>أرصدة المواد والتغليف</h2>
          <span class="tiny muted">التغطية = الرصيد ÷ متوسط الاستهلاك اليومي (٣٠ يومًا)</span></div>
          <div class="table-wrap"><table><thead><tr><th>المادة</th><th>الرصيد</th><th>ERP</th><th>الفرق</th><th>التغطية</th><th>ينتهي قريبًا</th><th>القيمة</th><th></th></tr></thead>
            <tbody>${inventory.map(item => `<tr>
              <td>${esc(item.name)}<div class="tiny muted mono">${esc(item.code)} · ${esc(uomLabel(item.uom))}</div></td>
              <td class="numeric">${decimal(item.onHand)}</td>
              <td class="numeric">${item.erpQty === null ? "—" : decimal(item.erpQty)}</td>
              <td class="numeric">${item.variance === null ? "—" : badge(Math.abs(item.variance) > 1 ? "danger" : "ok", signed(item.variance))}</td>
              <td class="numeric">${item.coverageDays === null ? "—" : `${decimal(item.coverageDays)} يوم`}</td>
              <td class="numeric">${item.expiringQty ? badge("warn", decimal(item.expiringQty)) : "—"}</td>
              <td class="numeric">${money(item.value)}</td>
              <td>${can("inventory.read") ? `<button class="btn sm" data-sub="${item.id}">بدائل</button>` : ""}</td>
            </tr>`).join("")}</tbody></table></div>
          <p class="tiny muted">فروق ERP تحتاج تفسيرًا: حركة غير مرحلة، استلام متأخر، أو تصحيح جرد. لا تُعدّل الأرصدة تلقائيًا.</p>
        </div>
        <div class="card"><div class="card-title"><h2>أثر النقص على الخطة</h2><span class="tiny muted">${impact.length} أمر معرض</span></div>
          ${impact.length ? `<div class="table-wrap"><table><thead><tr><th>الأمر</th><th>الموعد</th><th>المنتج</th><th>النقص</th></tr></thead>
            <tbody>${impact.map(row => `<tr><td class="mono">${esc(row.workOrder)}</td><td>${esc(row.dueDate)}</td>
              <td>${esc(row.item)}<div class="tiny muted">${esc(row.line)} · ${integer(row.qty)}</div></td>
              <td class="small">${row.shortages.map(short => `${esc(short.item)}: ${decimal(short.shortage)} ${esc(uomLabel(short.uom))}`).join("<br>")}</td></tr>`).join("")}</tbody></table></div>`
            : `<div class="okbox">لا نقص مؤثر في نافذة ٧ أيام.</div>`}
        </div>
        <div class="card"><div class="card-title"><h2>تقييم الموردين</h2><span class="tiny muted">الالتزام والكمية والرفض</span></div>
          <div class="table-wrap"><table><thead><tr><th>المورد</th><th>التسليمات</th><th>الالتزام</th><th>الإيفاء</th><th>القبول</th><th>الرفض</th><th>دفعات متأثرة</th></tr></thead>
            <tbody>${suppliers.map(supplier => `<tr><td>${esc(supplier.name)}<div class="tiny muted">مهلة ${supplier.leadDays} يوم</div></td>
              <td class="numeric">${supplier.deliveries}</td>
              <td class="numeric">${supplier.onTimePct === null || supplier.onTimePct === undefined ? "—" : `${supplier.onTimePct}%`}</td>
              <td class="numeric">${supplier.fillRatePct ?? "—"}</td><td class="numeric">${supplier.acceptancePct ?? "—"}</td>
              <td class="numeric">${supplier.rejectionPct ?? "—"}</td><td class="numeric">${supplier.affectedBatches ?? "—"}</td></tr>
              <tr><td colspan="7" class="tiny muted">${esc(supplier.note ?? "")}</td></tr>`).join("")}</tbody></table></div>
        </div>
      </div>
      <div class="stack">
        <div class="card"><div class="card-title"><h2>تتبع في الاتجاهين</h2></div>
          <div class="stack">
            <div>${field("من تشغيلة مادة إلى الدفعات والتسليمات", "lot", {required: false, value: traceCode.startsWith("LOT") ? traceCode : "",
              placeholder: "LOT-FL-2611"})}
              <button class="btn primary sm" id="trace-forward" ${can("trace.read") ? "" : "disabled"}>تتبع أمامي</button></div>
            <div>${field("من دفعة أو كرتونة إلى مصدر المادة", "code", {required: false, value: traceCode && !traceCode.startsWith("LOT") ? traceCode : "",
              placeholder: "B-BISC-20261208-002"})}
              <button class="btn sm" id="trace-back" ${can("trace.read") ? "" : "disabled"}>تتبع عكسي</button></div>
            ${can("trace.read") ? "" : `<p class="tiny muted">التتبع متاح لأدوار الجودة والإنتاج والمخزن والمالية والإدارة.</p>`}
          </div>
          <div id="trace-result" style="margin-top:10px"></div>
        </div>
        <div class="card"><div class="card-title"><h2>صلاحية وتغطية</h2></div>
          ${inventory.filter(item => item.expiringQty).length ? inventory.filter(item => item.expiringQty).map(item =>
            `<div class="split-list"><span>${esc(item.name)}</span><strong>${decimal(item.expiringQty)} تنتهي ≤ ٧ أيام</strong></div>`).join("")
            : `<div class="okbox">لا صلاحيات قريبة الانتهاء.</div>`}
        </div>
      </div>
    </div>`;

  document.getElementById("trace-forward")?.addEventListener("click", async () => {
    try {
      const lot = document.querySelector('input[name="lot"]').value.trim();
      const data = await api(`/api/trace/forward?lot=${encodeURIComponent(lot)}`);
      document.getElementById("trace-result").innerHTML = traceForwardHtml(data);
    } catch (error) { toast(error.message, "error"); }
  });
  document.getElementById("trace-back")?.addEventListener("click", async () => {
    try {
      const code = document.querySelector('input[name="code"]').value.trim();
      const data = await api(`/api/trace/backward?code=${encodeURIComponent(code)}`);
      document.getElementById("trace-result").innerHTML = traceBackwardHtml(data);
    } catch (error) { toast(error.message, "error"); }
  });
  document.querySelectorAll("[data-sub]").forEach(button => button.addEventListener("click", async () => {
    try {
      const rows = await api(`/api/inventory/substitutes?itemId=${button.dataset.sub}`);
      openModal({title: "بدائل ضمن المواصفة", submitLabel: "إغلاق", wide: true,
        body: rows.length ? `<div class="table-wrap"><table><thead><tr><th>البديل</th><th>متاح</th><th>أقرب صلاحية</th><th>فرق السعر</th></tr></thead>
          <tbody>${rows.map(row => `<tr><td>${esc(row.name)}</td><td class="numeric">${decimal(row.available)} ${esc(uomLabel(row.uom))}</td>
          <td>${esc(row.nearest_expiry ?? "—")}</td><td class="numeric">${row.costDeltaPct === null ? "—" : `${row.costDeltaPct}%`}</td></tr>`).join("")}</tbody></table></div>
          <div class="warnbox">${esc(rows[0].approval)}</div>` : empty("لا بدائل متاحة برصيد."),
        onSubmit: async () => { closeModal(); }});
    } catch (error) { toast(error.message, "error"); }
  }));
}

function traceForwardHtml(data) {
  return `<div class="hintbox"><strong>${esc(data.lot.lot_code)}</strong> · ${esc(data.lot.item_name)}
    ${data.lot.supplier_name ? ` · ${esc(data.lot.supplier_name)}` : ""} · صلاحية ${esc(data.lot.expiry ?? "—")}
    <div class="section-title">الدفعات المتأثرة</div>
    ${data.batches.map(batch => `<div class="split-list"><a class="mono" href="#/batches/${batch.batch_id}">${esc(batch.batch_code)}</a>
      <strong>${integer(batch.good_qty)} وحدة</strong></div>`).join("") || `<p class="small muted">لا دفعات.</p>`}
    <div class="section-title">التسليمات المرتبطة</div>
    ${data.deliveries.length ? data.deliveries.map(row => `<div class="split-list"><span>${esc(row.erp_doc_ref ?? row.id)}</span>
      <strong>${esc(row.customer_code ?? "")} · ${badge(row.status)}</strong></div>`).join("") : `<p class="small muted">لا تسليمات مسجلة لهذه التشغيلة بعد.</p>`}
    <div class="section-title">الفحوص</div>
    ${data.checks.length ? data.checks.map(row => `<div class="split-list"><span>${esc(row.batch_code)} · ${esc(row.parameter)}</span>
      <strong>${badge(row.result)}</strong></div>`).join("") : `<p class="small muted">لا فحوص مرتبطة.</p>`}
  </div>`;
}

function traceBackwardHtml(data) {
  return `<div class="hintbox"><strong>${esc(data.batch.code)}</strong> · ${esc(data.batch.item_name)}
    <div class="section-title">تشغيلات المواد والمصدر</div>
    ${data.materials.map(row => `<div class="split-list"><span>${esc(row.material)}</span>
      <strong class="mono">${esc(row.lot_code ?? "—")} ${row.supplier_name ? `· ${esc(row.supplier_name)}` : ""}</strong></div>`).join("")}
    <div class="section-title">الفحوص والحجوزات</div>
    ${data.checks.map(row => `<div class="split-list"><span>${esc(row.parameter)}</span><strong>${badge(row.result)}</strong></div>`).join("")}
    ${data.holds.map(row => `<div class="split-list"><span>حجز ${integer(row.qty)}</span><strong>${badge(row.status)}</strong></div>`).join("")}
    <div class="section-title">الفواتير/التسليمات</div>
    ${data.deliveries.length ? data.deliveries.map(row => `<div class="split-list"><span>${esc(row.erp_doc_ref ?? row.id)}</span><strong>${badge(row.status)}</strong></div>`).join("") : `<p class="small muted">لا تسليم.</p>`}
  </div>`;
}

/* =============================== maintenance =============================== */
export async function renderMaintenance(target, ctx) {
  const [data, energy] = await Promise.all([api("/api/maintenance"), api("/api/energy")]);
  target.innerHTML = `
    ${pageHeader("الصيانة والطاقة", "المعدات والصيانة الوقائية والأعطال والتوقفات واستهلاك الطاقة",
      can("maintenance.write") ? `<div class="actions"><button class="btn" id="energy">قراءة طاقة</button>
        <button class="btn primary" id="order">أمر صيانة</button></div>` : "")}
    <div class="grid side">
      <div class="stack">
        <div class="card"><div class="card-title"><h2>المعدات</h2><span class="tiny muted">${data.equipment.length} معدة</span></div>
          <div class="grid cols-2">${data.equipment.map(item => `<div class="kpi ${item.open_orders ? "danger" : "ok"}">
            <div class="label">${esc(item.line_name)}</div><div style="font-weight:700">${esc(item.name)}</div>
            <div class="hint">${esc(item.machine_code)} · ${badge(item.machine_kind)}</div>
            ${item.open_orders ? badge("danger", `${item.open_orders} أمر مفتوح`) : badge("ok", "سليم")}
            <div class="tiny muted">آخر إغلاق: ${item.last_closed ? at(item.last_closed) : "—"}</div></div>`).join("")}
          </div>
        </div>
        <div class="card"><div class="card-title"><h2>أوامر الصيانة</h2></div>
          <div class="table-wrap"><table><thead><tr><th>الأمر</th><th>المعدة</th><th>النوع</th><th>الحالة</th><th>السبب</th><th>الدفعة</th><th></th></tr></thead>
            <tbody>${data.orders.map(order => `<tr><td class="mono">${esc(order.code)}</td><td>${esc(order.machine_name)}</td>
              <td>${esc(STATUS_LABELS[order.kind] ?? order.kind)}</td><td>${badge(order.status)}</td>
              <td class="small">${esc(order.reason)}</td>
              <td>${order.batch_code ? `<a class="mono" href="#/batches/${order.batch_id}">${esc(order.batch_code)}</a>` : "—"}</td>
              <td>${order.status === "open" && can("maintenance.write") ? `<button class="btn ok sm" data-close="${order.id}">إغلاق</button>` : ""}</td></tr>`).join("")}</tbody></table></div>
        </div>
        <div class="card"><div class="card-title"><h2>أسباب التوقف</h2></div>
          <div class="table-wrap"><table><thead><tr><th>السبب</th><th>الخط</th><th>الأحداث</th><th>الدقائق</th></tr></thead>
            <tbody>${data.downtime.map(row => `<tr><td>${esc(row.reason_code)}</td><td>${esc(row.line_code)}</td>
              <td class="numeric">${row.events}</td><td class="numeric">${integer(row.minutes)}</td></tr>`).join("")}</tbody></table></div>
        </div>
      </div>
      <div class="stack">
        <div class="card"><div class="card-title"><h2>الطاقة</h2><span class="tiny muted">مباشر مقابل موزع</span></div>
          <div class="table-wrap"><table><thead><tr><th>الخط</th><th>مقيس</th><th>موزع</th><th>التعرفة</th><th>حصة مباشرة</th></tr></thead>
            <tbody>${energy.map(line => `<tr><td>${esc(line.lineName)}</td>
              <td class="numeric">${integer(line.meteredKwh)}</td><td class="numeric">${integer(line.allocatedKwh)}</td>
              <td class="numeric">${integer(line.tariff)}</td><td class="numeric">${line.measuredShare === null ? "—" : `${line.measuredShare}%`}</td></tr>`).join("")}</tbody></table></div>
          ${energy.filter(line => line.bases.length).map(line => `<p class="tiny muted">${esc(line.lineName)}: ${esc(line.bases.join("، "))}</p>`).join("")}
          <div class="hintbox">الطاقة الموزعة تُعلَّم كتقديرية في التكلفة، ولا تُخلط بالقياس المباشر.</div>
        </div>
      </div>
    </div>`;

  document.getElementById("order")?.addEventListener("click", () => openModal({title: "أمر صيانة جديد", submitLabel: "فتح الأمر",
    body: `<div class="form-grid">${field("المعدة", "equipmentId", {options: data.equipment.map(item => [item.id, `${item.name} · ${item.line_code}`]), required: true})}
      ${field("النوع", "kind", {options: [["corrective", "إصلاحية"], ["preventive", "وقائية"]]})}
      ${field("التكلفة التقديرية", "cost", {type: "number", min: 0})}</div>${field("السبب", "reason", {type: "textarea", required: true})}`,
    onSubmit: async values => {
      await api("/api/maintenance/orders", {method: "POST", body: {equipmentId: values.equipmentId, kind: values.kind,
        reason: values.reason, cost: values.cost ? Number(values.cost) : 0}});
      toast("فُتح أمر الصيانة", "ok"); ctx.refresh();
    }}));
  document.getElementById("energy")?.addEventListener("click", () => openModal({title: "قراءة طاقة", submitLabel: "تسجيل",
    body: `<div class="form-grid">${field("الخط", "lineId", {options: store.bootstrap.lines.map(line => [line.id, line.name]), required: true})}
      ${field("الكيلوواط ساعة", "kwh", {type: "number", required: true, min: 0})}
      ${field("المصدر", "source", {options: [["meter", "قياس مباشر"], ["allocated", "موزعة بقاعدة تحميل"]]})}</div>
      ${field("قاعدة التوزيع (للموزعة)", "allocationBasis", {required: false})}
      ${field("مرجع الدفعة", "batchId", {required: false, placeholder: "uuid الدفعة"})}`,
    onSubmit: async values => {
      await api("/api/energy", {method: "POST", body: {lineId: values.lineId, kwh: Number(values.kwh),
        source: values.source, allocationBasis: values.allocationBasis || undefined, batchId: values.batchId || undefined}});
      toast("سُجلت قراءة الطاقة", "ok"); ctx.refresh();
    }}));
  document.querySelectorAll("[data-close]").forEach(button => button.addEventListener("click", () => {
    openModal({title: "إغلاق أمر صيانة", submitLabel: "إغلاق",
      body: `${field("التكلفة الفعلية", "cost", {type: "number", min: 0})}${field("ملاحظة", "note", {type: "textarea", required: false})}`,
      onSubmit: async values => {
        await api(`/api/maintenance/orders/${button.dataset.close}/close`, {method: "POST",
          body: {cost: values.cost ? Number(values.cost) : undefined, note: values.note || undefined}});
        toast("أُغلق أمر الصيانة", "ok"); ctx.refresh();
      }});
  }));
}

/* =============================== costing =============================== */
export async function renderCosting(target, ctx) {
  const simulateERP = store.bootstrap.integration.erp.adapter === "mock";
  const [cost, profit, submissions, recon] = await Promise.all([
    api("/api/costing"), api("/api/costing/profitability"), api("/api/erp/submissions"), api("/api/erp/reconciliation"),
  ]);
  target.innerHTML = `
    ${pageHeader("التكلفة والمطابقة المالية", "تكلفة الدفعة والكرتونة وتفسير الفروق والربحية",
      simulateERP && can("erp.submit") ? `<button class="btn primary" id="send-erp">إرسال فعلي</button>` : "")}
    <div class="kpis" style="margin-bottom:14px">
      <div class="kpi brand"><div class="label">إجمالي التكلفة</div><div class="value">${money(cost.totals.total)}</div>
        <div class="hint">${integer(cost.totals.cartons)} كرتونة مطابقة</div></div>
      <div class="kpi gold"><div class="label">تكلفة الكرتونة</div><div class="value">${cost.totals.costPerCarton ? money(cost.totals.costPerCarton) : "—"}</div></div>
      <div class="kpi ${cost.totals.variance > 0 ? "danger" : "ok"}"><div class="label">فرق التكلفة</div>
        <div class="value">${signed(cost.totals.variance)}</div><div class="hint">عن المعيار ${money(cost.totals.standard)}</div></div>
      <div class="kpi warn"><div class="label">حالات التكلفة</div><div class="value">${Object.entries(cost.statusCounts).map(([key, n]) => `${n} ${STATUS_LABELS[key] ?? key}`).join(" · ") || "—"}</div></div>
    </div>
    <div class="grid side">
      <div class="stack">
        <div class="card"><div class="card-title"><h2>تكلفة الدفعات</h2><span class="tiny muted">آخر ١٠٠ دفعة</span></div>
          <div class="table-wrap"><table><thead><tr><th>الدفعة</th><th>الخط</th><th>الحالة</th><th>الكرتونات</th><th>التكلفة</th><th>المعيار</th><th>الفرق</th><th>تكلفة الكرتونة</th><th></th></tr></thead>
            <tbody>${cost.rows.map(row => `<tr>
              <td><a class="mono" href="#/batches/${row.id}">${esc(row.code)}</a><div class="tiny muted">${esc(row.item_name)}</div></td>
              <td>${esc(row.line_code)}</td><td>${badge(row.cost_status)}</td>
              <td class="numeric">${decimal(row.cartons)}</td><td class="numeric">${money(row.total_cost)}</td>
              <td class="numeric">${money(row.standard_total)}</td><td class="numeric">${signed(row.variance_total)}</td>
              <td class="numeric">${row.cost_per_carton ? money(row.cost_per_carton) : "—"}</td>
              <td>${row.cost_status !== "pending_approval" && simulateERP && can("erp.submit") ? `<button class="btn sm" data-send="${row.id}">ERP</button>` : ""}</td>
            </tr>`).join("")}</tbody></table></div>
        </div>
        <div class="card"><div class="card-title"><h2>تفسير الفروق</h2></div>
          <div class="bar-list">${cost.variances.map(row => {
            const max = Math.max(...cost.variances.map(item => Math.abs(item.amount)), 1);
            const label = {price: "سعر المادة", usage: "الاستهلاك/العائد", labor: "العمالة", energy: "الطاقة", overhead: "التحميل"}[row.kind] ?? row.kind;
            return `<div class="bar-row"><span>${esc(label)}</span><div class="bar">
              <span class="${row.amount >= 0 ? "pos" : "neg"}" style="width:${Math.abs(row.amount) / max * 100}%"></span></div>
              <strong class="numeric">${signed(row.amount)}</strong></div>`;
          }).join("") || `<p class="muted small">لا فروق محسوبة.</p>`}</div>
          <p class="tiny muted">الهدر الزائد يُفسر داخل فرق الاستهلاك ولا يُضاف بندًا مستقلًا.</p>
        </div>
        <div class="card"><div class="card-title"><h2>ربحية الأصناف</h2><span class="tiny muted">الإيراد من ERP بعد المرتجعات</span></div>
          <div class="table-wrap"><table><thead><tr><th>الصنف</th><th>الإيراد</th><th>الوحدات</th><th>تكلفة الوحدة</th><th>الهامش</th><th>الاكتمال</th></tr></thead>
            <tbody>${profit.map(row => `<tr><td>${esc(row.item)}</td><td class="numeric">${money(row.revenue)}</td>
              <td class="numeric">${integer(row.units)}</td><td class="numeric">${money(row.unitCost)}</td>
              <td class="numeric">${row.margin === null ? "—" : money(row.margin)}${row.marginPct === null ? "" : `<div class="tiny">${row.marginPct}%</div>`}</td>
              <td class="tiny">${esc(row.completeness)}</td></tr>`).join("")}</tbody></table></div>
        </div>
      </div>
      <div class="stack">
        <div class="card"><div class="card-title"><h2>إرسال الفعلي إلى ERP</h2>
          ${can("integration.manage") ? `<button class="btn sm" id="sync">مزامنة Super Brain</button>` : ""}</div>
          ${submissions.length ? `<div class="table-wrap"><table><thead><tr><th>الحركة</th><th>الحالة</th><th>المحاولات</th><th></th></tr></thead>
            <tbody>${submissions.slice(0, 12).map(row => `<tr><td class="mono small">${esc(row.batch_code ?? row.ref_key)}</td>
              <td>${badge(row.status)}${row.last_error ? `<div class="tiny muted">${esc(row.last_error)}</div>` : ""}</td>
              <td class="numeric">${row.attempts}</td>
              <td>${["rejected", "pending_send"].includes(row.status) && simulateERP && can("erp.retry") ? `<button class="btn sm" data-retry="${row.id}">إعادة</button>` : ""}</td></tr>`).join("")}</tbody></table></div>`
            : empty("لا إرسالات بعد.")}
          <div class="hintbox" style="margin-top:8px">الفعلي المعتمد فقط يُرسل. المفتاح الفريد يمنع إنشاء الحركة نفسها مرتين، والتصحيح بعد الإقفال يفتح تسوية مالية.</div>
        </div>
        <div class="card"><div class="card-title"><h2>مطابقة ERP</h2></div>
          ${detailRow("حركات مقبولة", integer(recon.accepted.length))}
          ${detailRow("بحاجة تسوية/رفض", integer(recon.open.length))}
          ${recon.accepted.filter(row => Math.abs(row.difference) > 0.001).map(row => `<div class="warnbox" style="margin-top:8px">
            ${esc(row.batch_code)}: فرق ${decimal(row.difference)} بين الفعلي الداخلي وERP</div>`).join("") || `<div class="okbox" style="margin-top:8px">لا فروق مطابقة.</div>`}
        </div>
      </div>
    </div>`;

  document.querySelectorAll("[data-send]").forEach(button => button.addEventListener("click", () => sendErpModal(button.dataset.send, ctx)));
  document.getElementById("send-erp")?.addEventListener("click", () => sendErpModal(null, ctx));
  document.querySelectorAll("[data-retry]").forEach(button => button.addEventListener("click", async () => {
    try {
      const result = await api(`/api/erp/submissions/${button.dataset.retry}/retry`, {method: "POST", body: {}});
      toast(`نتيجة ERP: ${STATUS_LABELS[result.status] ?? result.status}`, result.status === "accepted" ? "ok" : "warn");
      ctx.refresh();
    } catch (error) { toast(error.message, "error"); }
  }));
  document.getElementById("sync")?.addEventListener("click", async () => {
    const result = await api("/api/integration/brain/sync", {method: "POST"});
    toast(`أُرسل ${result.sent ?? 0} · بانتظار ${result.pending ?? 0}`, "ok");
    ctx.refresh();
  });
}

async function sendErpModal(batchId, ctx) {
  let batches = await api("/api/batches");
  batches = batches.filter(batch => batch.status === "closed");
  openModal({title: "إرسال الفعلي المعتمد إلى ERP", submitLabel: "إرسال", wide: true,
    hint: "يشترط إقفال الدفعة واعتماد التكلفة من المالية وفحص جودة ناجح.",
    body: `<div class="form-grid">
      ${field("الدفعة", "batchId", {options: batches.map(batch => [batch.id, `${batch.code} · ${batch.item_name}`]), value: batchId ?? batches[0]?.id, required: true})}
      ${field("أساس الإرسال", "note", {required: true, help: "8 محارف على الأقل."})}</div>`,
    onSubmit: async values => {
      const result = await api("/api/erp/submissions", {method: "POST", body: {batchId: values.batchId, note: values.note}});
      toast(result.duplicate ? "الحركة نفسها مرسلة مسبقًا، لم تُنشأ حركة جديدة." :
        `حالة الإرسال: ${STATUS_LABELS[result.submission.status] ?? result.submission.status}`,
        result.submission.status === "accepted" ? "ok" : "warn");
      ctx.refresh();
    }});
}

/* =============================== cases =============================== */
export async function renderCases(target, ctx) {
  const cases = await api("/api/cases");
  const strategy = await api("/api/strategy").catch(() => null);
  target.innerHTML = `
    ${pageHeader("قضايا القرار", "من انحراف الدفعة إلى قضية Super Brain، القرار، والأثر المقاس",
      strategy ? `<a class="btn" href="#/strategy">الاستراتيجية</a>` : "")}
    <div class="card">
      ${cases.length ? `<div class="table-wrap"><table><thead><tr><th>القضية</th><th>الدفعة</th><th>المرحلة</th><th>الانحراف</th><th>المستهدف</th><th>الميزانية</th><th>المبادرة</th><th></th></tr></thead>
        <tbody>${cases.map(item => `<tr>
          <td><a href="#/cases/${esc(item.id)}">${esc(item.title)}</a>
            <div class="tiny muted mono">${esc(item.subjectId ?? "")}</div></td>
          <td>${item.batch ? `<a class="mono" href="#/batches/${item.batch.id}">${esc(item.batch.code)}</a>` : "—"}</td>
          <td>${badge(item.stage, item.stageLabel)}</td>
          <td class="numeric">${item.deviation ? `${decimal(item.deviation.actual)} / ${decimal(item.deviation.baseline)}` : "—"}
            <div class="tiny">${item.deviation ? money(item.deviation.impactAmount) : ""}</div></td>
          <td class="numeric">${money(item.expected)}</td><td class="numeric">${money(item.budget)}</td>
          <td>${item.link?.initiative ? esc(item.link.initiative.title) : `<span class="tiny muted">غير مرتبطة</span>`}</td>
          <td><a class="btn sm primary" href="#/cases/${esc(item.id)}">فتح</a></td></tr>`).join("")}</tbody></table></div>`
        : empty("لا قضايا بعد.", "افتح الدفعة واختر «كشف الانحراف وفتح القضية».")}
    </div>
    <div class="hintbox" style="margin-top:12px">القضية والأدلة والاعتماد تُدار في Super Brain. يحتفظ BakeryPulse بلقطة محلية للتتبع والربط بالدفعة والمبادرة ودليل القياس.</div>`;
}

export async function renderCase(target, id, ctx) {
  const item = await api(`/api/cases/${id}`);
  let preview = null;
  try { preview = await api(`/api/cases/${id}/impact-preview`); } catch { /* permission or missing */ }
  const strategy = await api("/api/strategy").catch(() => null);
  const stageIndex = ["proposed", "approved", "assigned", "impact", "closed"].indexOf(item.stage);
  const tasks = item.tasks ?? [];
  target.innerHTML = `
    ${pageHeader(item.title, `${item.product} · ${item.zone} · فُتحت ${shortDay(item.opened)}`,
      `<button class="btn" id="refresh">تحديث من Super Brain</button>`)}
    <div class="row" style="margin-bottom:14px">${badge(item.stage, item.stageLabel)}
      ${item.severity === "red" ? badge("danger", "خطورة عالية") : badge("warn", "خطورة متوسطة")}
      ${item.batch ? `<a class="pill mono" href="#/batches/${item.batch.id}">${esc(item.batch.code)}</a>` : ""}
      <span class="pill">قضية ${esc(item.id.slice(0, 8))}</span></div>
    <div class="chain" style="margin-bottom:16px">
      ${[["الانحراف", item.deviation?.code], ["القضية", item.stageLabel], ["الدفعة", item.batch?.code],
        ["المبادرة", item.link?.initiative?.title ?? "غير مرتبطة"], ["القياس", item.link?.measurement?.source ?? "لم يُقس بعد"]]
        .map(([label, value]) => `<div class="step"><strong>${esc(label)}</strong>${esc(value ?? "—")}</div>`).join('<span class="arrow">←</span>')}
    </div>
    <div class="grid side">
      <div class="stack">
        <div class="card"><div class="card-title"><h2>مسار القرار</h2><span class="tiny muted">Super Brain</span></div>
          <div class="timeline">${["proposed", "approved", "assigned", "impact", "closed"].map((stage, index) => `
            <div class="item ${index <= stageIndex ? "done" : ""}"><span class="marker"></span>
              <div><h4>${esc(STATUS_LABELS[stage] ?? stage)}</h4>
              <p>${index < stageIndex ? "اكتملت" : index === stageIndex ? "المرحلة الحالية" : "لم تبدأ"}</p></div></div>`).join("")}
          </div>
          <div class="actions" style="margin-top:8px">
            ${item.stage === "proposed" && can("decision.approve") ? `<button class="btn primary" id="approve">اعتماد القرار</button>
              <button class="btn" id="change">تعديل الخطة</button>` : ""}
            ${item.stage === "approved" && can("decision.approve") ? `<button class="btn primary" id="assign">تكليف التنفيذ</button>` : ""}
            ${item.stage === "assigned" && can("decision.execute") ? `<button class="btn primary" id="proof">إثبات التنفيذ</button>` : ""}
            ${item.stage === "impact" && can("decision.measure") ? `<button class="btn primary" id="measure">قياس الأثر</button>
              <button class="btn" id="retry">فتح دورة تصحيح</button>` : ""}
            <button class="btn" id="scenario">مقارنة البدائل</button>
          </div>
        </div>
        <div class="card"><div class="card-title"><h2>الأدلة والتفسيرات</h2></div>
          <div class="table-wrap"><table><thead><tr><th>الدليل</th><th>المقياس</th><th>الأثر</th><th>المصدر</th><th>الأساس</th></tr></thead>
            <tbody>${(item.proofs ?? []).map(proof => `<tr><td>${esc(proof.label)}</td><td>${esc(proof.metric)}</td>
              <td class="numeric">${money(proof.effect)}</td><td class="mono tiny">${esc(proof.source)}</td>
              <td>${badge(proof.basis === "documented" ? "ok" : "warn", proof.basis === "documented" ? "موثق" : "مؤشر")}</td></tr>`).join("")}</tbody></table></div>
          <div class="hintbox" style="margin-top:8px">يفصل Super Brain الارتباط عن السبب المؤكد، وتظهر البيانات الناقصة كقيد لا كاستنتاج.</div>
        </div>
        <div class="card"><div class="card-title"><h2>سجل القرار</h2></div>
          <div class="timeline">${(item.log ?? []).slice().reverse().map(entry => `<div class="item done"><span class="marker"></span>
            <div><h4>${esc(entry.action)}</h4><p>${esc(entry.note ?? "")} · ${esc(entry.actor)} · ${at(entry.at)}</p></div></div>`).join("")
            || `<p class="muted small">لا سجل بعد.</p>`}</div>
        </div>
      </div>
      <div class="stack">
        <div class="card"><div class="card-title"><h2>التكليفات</h2></div>
          ${tasks.length ? tasks.map(task => `<div class="stat-line"><span>${esc(task.role)} · ${esc(task.owner || "غير مكلف")}</span>
            <strong>${task.proof ? badge("ok", "أُثبت") : esc(task.due ?? "")}</strong></div>
            <p class="tiny muted">${esc(task.action)}</p>`).join("") : `<p class="muted small">لا تكليفات.</p>`}
        </div>
        <div class="card"><div class="card-title"><h2>القياسات</h2></div>
          ${(item.measures ?? []).map(measure => `<div class="split-list"><span>يوم ${measure.offset}</span>
            <strong>${money(measure.actual)} <span class="tiny muted mono">${esc(measure.source)}</span></strong></div>`).join("")
            || `<p class="muted small">لم يُسجل قياس بعد.</p>`}
          ${preview ? `<div class="hintbox" style="margin-top:8px"><strong>قياس مستقل</strong><br>
            ${preview.ready ? `${money(preview.value)} من ${decimal(preview.cartons)} كرتونة ·
              ${money(preview.baselineCostPerCarton)} ← ${money(preview.currentCostPerCarton)}` : esc(preview.reason ?? "غير جاهز")}
          </div>` : ""}
        </div>
        <div class="card"><div class="card-title"><h2>الربط الاستراتيجي</h2>
          ${can("decision.approve") ? `<button class="btn sm" id="link">ربط بمبادرة ونتيجة</button>` : ""}</div>
          ${detailRow("النتيجة", esc(item.link?.keyResult?.name ?? "—"))}
          ${detailRow("المبادرة", esc(item.link?.initiative?.title ?? "—"))}
          ${detailRow("ميزانية المبادرة", money(item.link?.initiative?.budget))}
          ${detailRow("الأثر المسجل", item.link?.impactValue ? money(item.link.impactValue) : "—")}
          <a class="btn sm" href="#/strategy" style="margin-top:8px">لوحة الاستراتيجية</a>
        </div>
        <div class="card"><div class="card-title"><h2>ملخص الانحراف</h2></div>
          ${item.deviation ? `<dl class="kv"><dt>المقياس</dt><dd>${esc(item.deviation.metric)}</dd>
            <dt>الأساس</dt><dd>${decimal(item.deviation.baseline)} ${esc(item.deviation.unit)}</dd>
            <dt>الفعلي</dt><dd>${decimal(item.deviation.actual)} ${esc(item.deviation.unit)}</dd>
            <dt>الأثر</dt><dd>${money(item.deviation.impactAmount)}</dd>
            <dt>المصدر</dt><dd class="mono tiny">${esc(item.deviation.source)}</dd></dl>` : `<p class="muted small">—</p>`}
        </div>
      </div>
    </div>`;

  document.getElementById("refresh")?.addEventListener("click", async () => {
    try { await api(`/api/cases/${id}/refresh`, {method: "POST"}); toast("حُدّثت القضية", "ok"); ctx.refresh(); }
    catch (error) { toast(error.message, "error"); }
  });
  document.getElementById("scenario")?.addEventListener("click", async () => {
    try {
      const scenario = await api(`/api/cases/${id}/scenario`, {method: "POST", body: {}});
      showScenario(scenario, item, ctx);
    } catch (error) { toast(error.message, "error"); }
  });
  document.getElementById("approve")?.addEventListener("click", () => approveModal(item, id, ctx));
  document.getElementById("change")?.addEventListener("click", () => openModal({title: "تعديل خطة القضية", submitLabel: "حفظ التعديل",
    body: field("الخطة المعدلة", "note", {type: "textarea", required: true}),
    onSubmit: async values => { await api(`/api/cases/${id}/command`, {method: "POST", body: {action: "change", note: values.note, version: item.version}}); toast("عُدّلت الخطة", "ok"); ctx.refresh(); }}));
  document.getElementById("assign")?.addEventListener("click", () => assignModal(item, id, ctx));
  document.getElementById("proof")?.addEventListener("click", () => openModal({title: "إثبات التنفيذ", submitLabel: "تسجيل الإثبات",
    hint: "يُسجل مرجع مستقل للتنفيذ في Super Brain ثم يُثبت على المهمة.",
    body: field("مرجع التنفيذ", "source", {required: true, placeholder: "OVEN-CAL-2026-12"}),
    onSubmit: async values => {
      await api(`/api/cases/${id}/command`, {method: "POST", body: {action: "proof", source: values.source, version: item.version}});
      toast("سُجل إثبات التنفيذ", "ok"); ctx.refresh();
    }}));
  document.getElementById("measure")?.addEventListener("click", () => measureModal(item, id, preview, ctx));
  document.getElementById("retry")?.addEventListener("click", () => openModal({title: "فتح دورة تصحيح", submitLabel: "فتح الدورة",
    hint: "يحفظ سجل المحاولة السابقة ويفتح دورة جديدة بالخطة المعدلة.",
    body: field("خطة التصحيح", "note", {type: "textarea", required: true}),
    onSubmit: async values => {
      await api(`/api/cases/${id}/command`, {method: "POST", body: {action: "retry", note: values.note, version: item.version}});
      toast("فُتحت دورة تصحيح", "warn"); ctx.refresh();
    }}));
  document.getElementById("link")?.addEventListener("click", () => linkModal(item, id, strategy, ctx));
}

function showScenario(scenario, item, ctx) {
  openModal({title: "مقارنة البدائل", submitLabel: "حفظ اللقطة", wide: true,
    hint: "الاعتماد يبقى مرتبطًا بلقطة السيناريو هذه.",
    body: `<div class="hintbox">المحرك: ${esc(scenario.engine)} · الأساس: ${esc(scenario.basis.source)}<br>
      الأثر ${money(scenario.variance)} · الكرتونات ${decimal(scenario.batch.cartons)}</div>
      <div class="table-wrap"><table><thead><tr><th>البديل</th><th>التكلفة</th><th>الأثر المتوقع</th><th>الصافي</th><th>تكلفة الكرتونة</th><th>القيود</th></tr></thead>
        <tbody>${scenario.alternatives.map(row => `<tr>
          <td>${esc(row.name)}${row.id === scenario.selected?.id ? badge("brand", "المرشح") : ""}</td>
          <td class="numeric">${money(row.cost)}</td><td class="numeric">${money(row.expectedImpact)}</td>
          <td class="numeric">${money(row.net)}</td><td class="numeric">${money(row.projectedCostPerCarton)}</td>
          <td class="small">${row.blockers.length ? row.blockers.map(esc).join("<br>") : row.constraints.map(esc).join("<br>")}</td></tr>`).join("")}</tbody></table></div>
      <div class="warnbox">محرك Super Brain: ${scenario.superBrainEngine?.available ? "متاح — نتيجة موثقة" : esc(scenario.superBrainEngine?.error ?? "غير متاح")}</div>
      <div class="hintbox">${esc(scenario.note)}</div>
      ${field("البديل المطلوب للاعتماد","selectedIndex",{
        value:scenario.alternatives.findIndex(row=>row.id===scenario.selected?.id),
        options:scenario.alternatives.flatMap((row,index)=>row.blockers.length?[]:[[index,row.name]]),
      })}`,
    onSubmit: async values => {
      const selectedIndex=Number(values.selectedIndex);
      if(scenario.alternatives[selectedIndex]?.id!==scenario.selected?.id){
        await api(`/api/cases/${item.id}/scenario`,{method:"POST",body:{selectedIndex}});
      }
      toast("حُفظت لقطة البديل في Super Brain", "ok");
      ctx.refresh();
    }});
}

function approveModal(item, id, ctx) {
  openModal({title: "اعتماد القرار", submitLabel: "اعتماد وتكليف لاحق", wide: true,
    hint: "يعتمد Super Brain لقطة المقارنة المحفوظة لهذه النسخة من القضية.",
    body: `<div class="form-grid">
      ${field("الميزانية المعتمدة", "approvedBudget", {type: "number", value: item.budget, min: 0, required: true})}
      ${field("المستهدف (صافي الأثر)", "approvedTarget", {type: "number", value: item.expected, min: 0, required: true})}</div>
      ${field("ملاحظة الاعتماد", "note", {type: "textarea", required: false})}
      <div class="hintbox">القضية v${item.version} · المرحلة ${esc(item.stageLabel)} · سياستها: اعتماد من الإدارة فقط.</div>`,
    onSubmit: async values => {
      await api(`/api/cases/${id}/command`, {method: "POST", body: {action: "approve", version: item.version,
        runId: item.link?.scenario?.runId, approvedBudget: Number(values.approvedBudget), approvedTarget: Number(values.approvedTarget),
        note: values.note || undefined}});
      toast("اعتُمد القرار في Super Brain", "ok");
      ctx.refresh();
    }});
}

function assignModal(item, id, ctx) {
  const tasks = item.tasks ?? [];
  openModal({title: "تكليف التنفيذ", submitLabel: "تكليف", wide: true,
    hint: "اكتب اسم دخول حساب Super Brain للمكلف؛ الموعد خلال ٩٠ يومًا.",
    body: tasks.map((task, index) => `<div class="card tight">
      <strong>${esc(task.role)}</strong><p class="tiny muted">${esc(task.action)}</p>
      <div class="form-grid">${field("المكلف", `owner_${index}`, {required: true, value: task.owner})}
        ${field("الموعد", `due_${index}`, {type: "date", required: true, value: task.due ?? addDays(todayIso(), 1)})}</div>
    </div>`).join(""),
    onSubmit: async values => {
      const payload = tasks.map((task, index) => ({role: task.role, owner: values[`owner_${index}`], due: values[`due_${index}`]}));
      await api(`/api/cases/${id}/command`, {method: "POST", body: {action: "assign", version: item.version, tasks: payload}});
      toast("كُلّف التنفيذ", "ok"); ctx.refresh();
    }});
}

function measureModal(item, id, preview, ctx) {
  const windows = item.nextWindows?.length ? item.nextWindows : (item.windows ?? [1, 3, 7]);
  openModal({title: "قياس الأثر", submitLabel: "تسجيل القياس", wide: true,
    hint: "يَستخدم Super Brain قيمة الأثر الصافي ويقارنها بالمستهدف في نافذة القياس.",
    body: `${preview?.ready ? `<div class="okbox">قياس مستقل: ${money(preview.value)} من ${decimal(preview.cartons)} كرتونة
        (${money(preview.baselineCostPerCarton)} ← ${money(preview.currentCostPerCarton)})</div>`
      : `<div class="warnbox">${esc(preview?.reason ?? "لا يوجد قياس مستقل جاهز.")}</div>`}
      <div class="form-grid">
        ${field("نافذة القياس (يوم)", "offset", {options: windows.map(offset => [offset, `يوم ${offset}`]), required: true})}
        ${field("الأثر الصافي", "actual", {type: "number", required: true, value: preview?.ready ? preview.value : 0})}
      </div>
      ${field("مرجع قياس مستقل", "source", {required: true, placeholder: "COST-LINE-CRO-0712"})}
      <div class="hintbox">المستهدف ${money(item.expected)} + الميزانية ${money(item.budget)} = حد الإغلاق ${money((item.expected ?? 0) + (item.budget ?? 0))}.</div>`,
    onSubmit: async values => {
      await api(`/api/cases/${id}/command`, {method: "POST", body: {action: "measure", version: item.version,
        offset: Number(values.offset), actual: Number(values.actual), source: values.source}});
      toast("سُجل القياس وأُرسل إلى Super Brain", "ok"); ctx.refresh();
    }});
}

async function linkModal(item, id, strategy, ctx) {
  const krs = strategy?.objectives?.flatMap(objective => objective.keyResults.map(kr => ({...kr, objective: objective.title}))) ?? [];
  const initiatives = strategy?.objectives?.flatMap(objective => objective.keyResults.flatMap(kr =>
    kr.initiatives.map(initiative => ({...initiative, kr: kr.name})))) ?? [];
  openModal({title: "ربط القضية بالاستراتيجية", submitLabel: "ربط", wide: true,
    body: `<div class="form-grid">
      ${field("النتيجة الرئيسية", "keyResultId", {options: krs.map(kr => [kr.id, `${kr.code} · ${kr.name}`]), required: true,
        value: item.link?.keyResult?.id})}
      ${field("المبادرة", "initiativeId", {options: initiatives.map(initiative => [initiative.id, `${initiative.code} · ${initiative.title}`]),
        required: true, value: item.link?.initiative?.id})}</div>
      <div class="hintbox">يُحفظ إسناد واحد لكل قضية. مجموع حصص المبادرات لكل نتيجة لا يتجاوز 100%.</div>`,
    onSubmit: async values => {
      await api(`/api/cases/${id}/link`, {method: "POST", body: {initiativeId: values.initiativeId, keyResultId: values.keyResultId}});
      toast("رُبطت القضية بالنتيجة والمبادرة", "ok"); ctx.refresh();
    }});
}

/* =============================== strategy =============================== */
export async function renderStrategy(target, ctx) {
  const strategy = await api("/api/strategy");
  const metrics = strategy.metrics;
  target.innerHTML = `
    ${pageHeader("الاستراتيجية ومتابعة الأداء", "رؤية وأهداف ونتائج قابلة للقياس، مبادرات وميزانيات، وإسناد أثر لا يتجاوز ١٠٠٪",
      can("strategy.write") ? `<div class="actions"><button class="btn" id="new-objective">هدف</button>
        <button class="btn" id="new-kr">نتيجة</button><button class="btn primary" id="new-initiative">مبادرة</button></div>` : "")}
    <div class="stack">
      ${strategy.objectives.map(objective => `<div class="card">
        <div class="card-title"><div><h2>${esc(objective.title)}</h2>
          <p class="tiny muted">${esc(objective.period_start)} → ${esc(objective.period_end)} · المالك ${esc(objective.owner ?? "—")}</p></div>
          ${badge("brand", objective.status)}</div>
        <div class="grid cols-2">
          ${objective.keyResults.map(kr => `<div class="card tight" style="background:var(--surface-2)">
            <div class="spread"><strong>${esc(kr.code)} · ${esc(kr.name)}</strong>${badge(kr.progress >= 1 ? "ok" : "warn",
              kr.progress === null ? "لا قراءة" : `${Math.round(kr.progress * 100)}%`)}</div>
            ${progress(kr.progress ?? 0)}
            <div class="row small muted" style="margin-top:6px">
              <span>الأساس ${kr.unit === "ratio" ? pct(kr.baseline) : integer(kr.baseline)}</span>
              <span>المستهدف ${kr.unit === "ratio" ? pct(kr.target) : integer(kr.target)}</span>
              <span>القراءة ${kr.value === null ? "—" : kr.unit === "ratio" ? pct(kr.value) : integer(kr.value)}</span>
              <span>${esc(kr.source)}</span></div>
            ${kr.initiatives.length ? `<div class="section-title">المبادرات (${kr.attributionTotal}% إسناد)</div>
              ${kr.initiatives.map(initiative => `<div class="split-list"><span>${esc(initiative.title)}</span>
                <strong>${money(initiative.budget)} · ${initiative.cases.length} قضية</strong></div>
                ${initiative.cases.filter(item => item.caseId).map(item => `<div class="tiny muted">↳ <a href="#/cases/${esc(item.caseId)}">${esc(String(item.caseId).slice(0, 8))}</a>
                  ${item.impactValue ? `· أثر ${money(item.impactValue)}` : ""} · ${badge(item.stage)}</div>`).join("")}`).join("")}`
              : `<p class="tiny muted">لا مبادرات مرتبطة.</p>`}
            ${can("strategy.write") ? `<button class="btn sm" data-attribute="${kr.id}">ضبط حصص الإسناد</button>` : ""}
          </div>`).join("")}
        </div>
      </div>`).join("") || empty("لا أهداف بعد.")}
      <div class="card"><div class="card-title"><h2>قضايا غير مرتبطة بمبادرة</h2></div>
        ${strategy.unlinkedCases.length ? strategy.unlinkedCases.map(item => `<div class="split-list">
          <a href="#/cases/${esc(item.caseId)}">${esc(item.title)}</a>${badge(item.stage)}</div>`).join("")
          : `<div class="okbox">كل القضايا مرتبطة بنتائج ومبادرات.</div>`}
      </div>
      <div class="hintbox">المؤشرات تُحسب من البسط والمقام الأصليين، والقراءة الحالية من الدفعات والفواتير لا من إدخال يدوي.
        عند مشاركة عدة مبادرات في الأثر تُحفظ حصص الإسناد ويمنع تجاوز مجموعها ١٠٠٪.</div>
    </div>`;

  document.getElementById("new-objective")?.addEventListener("click", () => openModal({title: "هدف جديد", submitLabel: "حفظ",
    body: `<div class="form-grid">${field("الرمز", "code", {required: true})}${field("العنوان", "title", {required: true})}
      ${field("من", "periodStart", {type: "date", required: true, value: `${todayIso().slice(0, 4)}-01-01`})}
      ${field("إلى", "periodEnd", {type: "date", required: true, value: `${todayIso().slice(0, 4)}-12-31`})}</div>
      ${field("الوصف", "description", {type: "textarea", required: false})}`,
    onSubmit: async values => { await api("/api/strategy/objectives", {method: "POST", body: values}); toast("حُفظ الهدف", "ok"); ctx.refresh(); }}));
  document.getElementById("new-kr")?.addEventListener("click", () => {
    const objective = strategy.objectives[0];
    if (!objective) return toast("أنشئ هدفًا أولًا.", "warn");
    openModal({title: "نتيجة رئيسية", submitLabel: "حفظ", wide: true,
      body: `<div class="form-grid">${field("الهدف", "objectiveId", {options: strategy.objectives.map(item => [item.id, item.title]), required: true})}
        ${field("الرمز", "code", {required: true})}${field("الاسم", "name", {required: true})}
        ${field("مصدر القراءة", "sourceMetric", {options: Object.entries(metrics).map(([key, value]) => [key, value.label])})}
        ${field("خط الأساس", "baseline", {type: "number", required: true})}${field("المستهدف", "target", {type: "number", required: true})}</div>`,
      onSubmit: async values => { await api("/api/strategy/krs", {method: "POST", body: values}); toast("حُفظت النتيجة", "ok"); ctx.refresh(); }});
  });
  document.getElementById("new-initiative")?.addEventListener("click", () => {
    const krs = strategy.objectives.flatMap(objective => objective.keyResults);
    if (!krs.length) return toast("أنشئ نتيجة أولًا.", "warn");
    openModal({title: "مبادرة تحسين", submitLabel: "حفظ",
      body: `<div class="form-grid">${field("النتيجة", "keyResultId", {options: krs.map(kr => [kr.id, `${kr.code} · ${kr.name}`]), required: true})}
        ${field("الرمز", "code", {required: true})}${field("العنوان", "title", {required: true})}
        ${field("الميزانية", "budget", {type: "number", min: 0, required: true})}</div>`,
      onSubmit: async values => { await api("/api/strategy/initiatives", {method: "POST", body: values}); toast("حُفظت المبادرة", "ok"); ctx.refresh(); }});
  });
  document.querySelectorAll("[data-attribute]").forEach(button => button.addEventListener("click", () => {
    const kr = strategy.objectives.flatMap(objective => objective.keyResults).find(item => item.id === button.dataset.attribute);
    const initiatives = kr.initiatives;
    openModal({title: `حصص الإسناد — ${kr.name}`, submitLabel: "حفظ الحصص", wide: true,
      hint: "المجموع لا يتجاوز 100%.",
      body: initiatives.map((initiative, index) => `${field(initiative.title, `share_${index}`, {type: "number", min: 0, max: 100, required: true,
        value: initiative.currentShare ?? 0})}`).join(""),
      onSubmit: async values => {
        const shares = initiatives.map((initiative, index) => ({initiativeId: initiative.id, sharePct: Number(values[`share_${index}`])}));
        await api("/api/strategy/attribution", {method: "POST", body: {keyResultId: kr.id, shares}});
        toast("حُفظت الحصص", "ok"); ctx.refresh();
      }});
  }));
}

/* =============================== access =============================== */
export async function renderAccess(target, ctx) {
  const [data, audit, integration, sync] = await Promise.all([
    can("users.manage")
      ? api("/api/users")
      : Promise.resolve({users: [], roles: store.bootstrap.roles, permissions: store.bootstrap.permissions}),
    can("audit.read") ? api("/api/audit").catch(() => []) : Promise.resolve([]),
    api("/api/integration/status"),
    api("/api/sync/status"),
  ]);
  target.innerHTML = `
    ${pageHeader("الصلاحيات والتكامل", "أدوار ونطاقات معمل وخط، سجل تدقيق، حالة ERP وSuper Brain والمزامنة",
      can("users.manage") ? `<button class="btn primary" id="new-user">حساب جديد</button>` : "")}
    <div class="grid side">
      <div class="stack">
        <div class="card"><div class="card-title"><h2>الحسابات</h2><span class="tiny muted">الصلاحيات تُطبق على الخادم لكل فعل</span></div>
          <div class="table-wrap"><table><thead><tr><th>المستخدم</th><th>الدور</th><th>المعمل</th><th>الخطوط</th><th>الحالة</th></tr></thead>
            <tbody>${data.users.map(user => `<tr><td>${esc(user.name)}<div class="tiny muted mono">${esc(user.username)}</div></td>
              <td>${esc(user.roleLabel)}</td><td>${user.site_id ? "نطاق معمل" : "كل المعامل"}</td>
              <td class="small">${user.lineIds.length ? user.lineIds.length + " خط" : "كل الخطوط"}</td>
              <td>${badge(user.active ? "ok" : "neutral", user.active ? "نشط" : "معطل")}</td></tr>`).join("")}</tbody></table></div>
        </div>
        <div class="card"><div class="card-title"><h2>مصفوفة الصلاحيات</h2></div>
          <div class="table-wrap"><table><thead><tr><th>الصلاحية</th>${Object.keys(data.roles).map(role => `<th>${esc(data.roles[role])}</th>`).join("")}</tr></thead>
            <tbody>${Object.entries(data.permissions).map(([key, label]) => `<tr><td class="small">${esc(label)}</td>
              ${Object.keys(data.roles).map(role => `<td style="text-align:center">${roleAllows(role, key) ? "✓" : "—"}</td>`).join("")}</tr>`).join("")}</tbody></table></div>
        </div>
        <div class="card"><div class="card-title"><h2>سجل التدقيق</h2><span class="tiny muted">آخر ٢٠٠ حركة</span></div>
          <div class="table-wrap"><table><thead><tr><th>الوقت</th><th>المستخدم</th><th>الفعل</th><th>السجل</th><th>التفاصيل</th></tr></thead>
            <tbody>${audit.map(row => `<tr><td class="small">${at(row.at)}</td><td class="small">${esc(row.username)}</td>
              <td class="mono tiny">${esc(row.action)}</td><td class="tiny">${esc(row.entity)}</td>
              <td class="tiny muted" style="max-width:320px">${esc(row.detail ? JSON.stringify(row.detail).slice(0, 160) : "—")}</td></tr>`).join("")}</tbody></table></div>
        </div>
      </div>
      <div class="stack">
        <div class="card"><div class="card-title"><h2>حالة التكامل</h2><button class="btn sm" id="sync">مزامنة الآن</button></div>
          ${detailRow("ERP", `${esc(integration.erp.adapter)}${integration.erp.baseUrlConfigured ? " · مربوط" : " · اختباري"}`)}
          ${detailRow("Super Brain", integration.superBrain.health.ok ? badge("ok", "متصل") : badge("danger", "غير متاح"))}
          ${detailRow("قاعدة القرار", `<span class="mono tiny">${esc(integration.superBrain.url)}</span>`)}
          ${detailRow("صندوق الصادر", `<strong>${integer(integration.outbox.pending)}</strong> بانتظار · ${integer(integration.outbox.failed)} فشل · ${integer(integration.outbox.sent)} أُرسل`)}
          ${detailRow("حسابات الخدمة", esc(Object.keys(integration.superBrain.accounts).join(", ") || "غير مضبوطة"))}
          <div class="hintbox" style="margin-top:8px">هوية التطبيق في الرأس X-Super-Brain-Client/Key، واعتماد القرار بجلسة الشخص المخول.</div>
        </div>
        <div class="card"><div class="card-title"><h2>المزامنة وأحداث الأجهزة</h2></div>
          ${Object.entries(sync.counts).map(([status, n]) => detailRow(STATUS_LABELS[status] ?? status, integer(n))).join("") || `<p class="muted small">لا أحداث بعد.</p>`}
          ${detailRow("خارج الشبكة (Super Brain)", integer(integration.outbox.pending))}
        </div>
        <div class="card"><div class="card-title"><h2>آخر أحداث الأجهزة</h2></div>
          ${sync.recent.length ? sync.recent.slice(0, 8).map(row => `<div class="split-list"><span class="mono tiny">${esc(row.kind)}</span>
            <strong>${badge(row.status, row.status === "accepted" ? "مقبول" : row.status === "duplicate" ? "مكرر" : "مرفوض")}</strong></div>`).join("")
            : `<p class="muted small">لا أحداث.</p>`}
          <p class="tiny muted">يعمل التسجيل عند انقطاع الشبكة ويُرسل لاحقًا بمعرّف عميل فريد يمنع التكرار؛ يُحفظ وقت الحدث ووقت الوصول.</p>
        </div>
      </div>
    </div>`;

  document.getElementById("sync")?.addEventListener("click", async () => {
    await api("/api/integration/brain/sync", {method: "POST"});
    toast("تمت محاولة المزامنة", "ok"); ctx.refresh();
  });
  document.getElementById("new-user")?.addEventListener("click", () => {
    openModal({title: "حساب جديد", submitLabel: "إنشاء", wide: true,
      body: `<div class="form-grid">${field("اسم الدخول", "username", {required: true})}
        ${field("الاسم", "name", {required: true})}${field("كلمة المرور", "password", {type: "password", required: true})}
        ${field("الدور", "role", {options: Object.entries(data.roles)})}</div>
        <label class="field">تقييد بالخطوط (اختياري)
          <select name="lineIds" multiple size="4">${store.bootstrap.lines.map(line => `<option value="${line.id}">${esc(line.name)}</option>`).join("")}</select></label>`,
      onSubmit: async values => {
        const lineIds = Array.from(document.querySelectorAll('select[name="lineIds"] option:checked')).map(option => option.value);
        await api("/api/users", {method: "POST", body: {...values, lineIds}});
        toast("أُنشئ الحساب", "ok"); ctx.refresh();
      }});
  });
}

function roleAllows(role, permission) {
  // Mirrors server-side defaults for display only; enforcement is always server-side.
  const map = {
    executive: "ALL",
    planning: ["batch.read", "plan.read", "decision.read", "sync.read", "plan.write", "import.data", "batch.create", "batch.finish", "cost.read", "strategy.read", "inventory.read", "commercial.write"],
    production: ["batch.read", "plan.read", "decision.read", "sync.read", "batch.create", "batch.execute", "batch.finish", "batch.close", "output.record", "material.consume", "downtime.record", "cost.read", "decision.execute", "quality.check", "trace.read", "inventory.read", "maintenance.read"],
    operator: ["batch.read", "plan.read", "batch.execute", "output.record", "material.issue", "material.consume", "downtime.record", "quality.check", "sync.read"],
    quality: ["batch.read", "plan.read", "decision.read", "sync.read", "quality.check", "quality.hold", "quality.release", "trace.read", "recall.manage", "inventory.read", "batch.finish", "output.record"],
    warehouse: ["batch.read", "plan.read", "decision.read", "sync.read", "inventory.read", "inventory.write", "material.issue", "material.return", "trace.read", "supplier.read"],
    maintenance: ["batch.read", "plan.read", "decision.read", "sync.read", "maintenance.read", "maintenance.write", "downtime.record"],
    finance: ["batch.read", "plan.read", "decision.read", "sync.read", "cost.read", "cost.verify", "erp.submit", "erp.retry", "decision.measure", "strategy.read", "inventory.read", "trace.read", "commercial.write"],
    admin: ["batch.read", "plan.read", "decision.read", "sync.read", "cost.read", "import.data", "integration.manage", "users.manage", "audit.read", "strategy.read", "inventory.read"],
  };
  if (map[role] === "ALL") return true;
  return (map[role] ?? []).includes(permission);
}

/* =============================== import =============================== */
export async function renderImport(target, ctx) {
  const [history] = await Promise.all([api("/api/imports")]);
  const kinds = store.bootstrap.importKinds;
  const state = store.importState ?? {kind: "plan", csvText: "", preview: null, fileName: ""};
  store.importState = state;
  target.innerHTML = `
    ${pageHeader("استيراد بيانات ERP", "CSV أو Excel مُصدَّر: معاينة، ربط أعمدة، أخطاء لكل صف، ومجاميع مطابقة",
      `<button class="btn" id="download-samples">ملفات العينة</button>`)}
    <section class="card" id="factory-data"></section>
    <div class="grid side">
      <div class="stack">
        <div class="card">
          <div class="card-title"><h2>ملف جديد</h2><span class="tiny muted">حد 2MB و5000 صف</span></div>
          <div class="form-grid">
            <label class="field">نوع الملف
              <select id="kind">${Object.entries(kinds).map(([key, value]) => `<option value="${key}" ${state.kind === key ? "selected" : ""}>${esc(value.label)}</option>`).join("")}</select>
            </label>
            <label class="field">ملف CSV<input type="file" id="file" accept=".csv,.txt,.tsv"></label>
          </div>
          <p class="tiny muted" id="kind-hint">${esc(kinds[state.kind].hint)}</p>
          <label class="field">أو الصق محتوى CSV<textarea id="csv" style="min-height:130px" class="mono">${esc(state.csvText)}</textarea></label>
          <div class="actions"><button class="btn primary" id="preview">معاينة وتحقق</button>
            ${state.preview?.ready ? `<button class="btn gold" id="commit">تأكيد الاستيراد</button>` : ""}</div>
        </div>
        <div id="preview-panel"></div>
      </div>
      <div class="stack">
        <div class="card"><div class="card-title"><h2>آخر عمليات الاستيراد</h2></div>
          ${history.length ? history.map(row => `<div class="split-list"><span>${esc(row.kind)}<div class="tiny muted">${esc(row.file_name ?? "لصق مباشر")} · ${at(row.created_at)}</div></span>
            <strong>${row.summary.inserted ?? 0} إدخال · ${row.summary.errors?.length ?? 0} خطأ</strong></div>`).join("")
            : `<p class="muted small">لا عمليات بعد.</p>`}
        </div>
        <div class="card"><div class="card-title"><h2>مسار الملفات</h2></div>
          <div class="hintbox">الاستيراد يتحقق من الأصناف والخطوط والوصفات المعتمدة والوحدات والتواريخ، ويرفض الصفوف المكررة.
            إعادة الاستيراد لا تضاعف الأرصدة أو الحركات.</div>
        </div>
      </div>
    </div>`;
  drawPreview(kinds[state.kind], state, ctx);
  void renderFactorySources(document.getElementById("factory-data"));

  document.getElementById("kind")?.addEventListener("change", event => {
    state.kind = event.target.value; state.preview = null; state.csvText = ""; ctx.refresh();
  });
  document.getElementById("file")?.addEventListener("change", async event => {
    const file = event.target.files?.[0];
    if (!file) return;
    state.csvText = await file.text();
    state.fileName = file.name;
    document.getElementById("csv").value = state.csvText;
    document.getElementById("kind-hint").textContent = kinds[state.kind].hint;
  });
  document.getElementById("preview")?.addEventListener("click", async () => {
    const csvText = document.getElementById("csv").value;
    try {
      state.preview = await api("/api/imports/preview", {method: "POST", body: {kind: state.kind, csvText, fileName: state.fileName || "paste.csv"}});
      state.csvText = csvText;
      toast(state.preview.ready ? "الملف جاهز للاستيراد" : "توجد أخطاء تمنع الاستيراد", state.preview.ready ? "ok" : "warn");
      ctx.refresh();
    } catch (error) { toast(error.message, "error"); }
  });
  document.getElementById("download-samples")?.addEventListener("click", () => {
    openModal({title: "ملفات العينة", submitLabel: "إغلاق", wide: true,
      body: `<p class="small">توجد ملفات عينة في المستودع تحت <code>data/samples/</code>.</p>
        <ul class="small">${Object.keys(kinds).map(kind => `<li><code>${kind}.csv</code> — ${esc(kinds[kind].label)}</li>`).join("")}</ul>
        <div class="hintbox">افتح الملف من مجلد المشروع ثم ارفعه هنا. الترميز UTF-8 والفاصل يكتشف تلقائيًا.</div>`,
      onSubmit: async () => { closeModal(); }});
  });
  document.getElementById("commit")?.addEventListener("click", async () => {
    try {
      const result = await api("/api/imports/commit", {method: "POST", body: {kind: state.kind, csvText: state.csvText,
        fileName: state.fileName || "paste.csv", mapping: state.preview.mapping, token: state.preview.token}});
      toast(`أُدخل ${result.outcomes.filter(row => row.action === "inserted").length} سجل`, "ok");
      state.preview = null; ctx.refresh();
    } catch (error) { toast(error.message, "error"); }
  });
}

async function renderFactorySources(panel) {
  const labels = {missing:"ملف متأخر", incomplete:"بيانات ناقصة", complete:"مكتمل", awaiting:"بانتظار الموعد"};
  const reconciliationLabels = {matched:"مطابق", mismatch:"توجد فروق",
    reference_unavailable:"المرجع غير متاح أو غير مكتمل",input_incomplete:"بانتظار اكتمال الملف"};
  const reasons = {invalid_value:"نوع قيمة غير صالح",value_mismatch:"قيمة مختلفة",
    missing_reference_key:"مفتاح غير موجود في المرجع",missing_input_key:"مفتاح غير موجود في الملف"};
  try {
    const {expectations} = await api("/api/factory-data");
    panel.innerHTML = `<h2>اكتمال مصادر ERP</h2>${expectations.length ? expectations.map((entry,index) =>
      `<div class="split-list"><div><strong>${esc(entry.source)} · ${esc(entry.period)}</strong>
        <div>المسؤول ${esc(entry.owner)} · الاستحقاق ${esc(at(entry.dueAt))}</div>
        <div>${labels[entry.state]} · مفاتيح مفقودة ${entry.missingKeys.length} · صفوف غير صالحة ${entry.invalidRows.length}</div>
        ${entry.missingKeys.length ? `<details><summary>المفاتيح المفقودة</summary>${esc(entry.missingKeys.join("، "))}</details>` : ""}
        ${entry.invalidRows.length ? `<div>أرقام الصفوف ${esc(entry.invalidRows.join("، "))}</div>` : ""}
        ${entry.reconciliation ? `<div>المطابقة · ${esc(reconciliationLabels[entry.reconciliation.state])}
          · المرجع ${esc(entry.reconciliation.referenceSource)}${entry.reconciliation.referenceRevision
            ? ` · الإصدار ${entry.reconciliation.referenceRevision}` : ""}</div>
          ${entry.reconciliation.differenceCount ? `<details><summary>${entry.reconciliation.differenceCount} فرق</summary>
            <ul>${entry.reconciliation.differences.map(row =>
              `<li>${esc(row.key)} · ${esc(row.field)} · ${esc(reasons[row.reason])}
                · الملف ${esc(row.actual ?? "—")} · المرجع ${esc(row.expected ?? "—")}</li>`).join("")}</ul>
            ${entry.reconciliation.differenceCount > entry.reconciliation.differences.length ? "<p>تظهر أول 100 نتيجة.</p>" : ""}
          </details>` : ""}` : ""}</div>
        ${entry.folderOnly ? "<span>مرجع من مجلد ERP</span>" :
          `<label class="field">رفع ملف JSON<input type="file" accept=".json" data-factory-source="${index}"></label>`}</div>`).join("")
      : '<p>لم تُجدول مصادر بعد.</p>'}`;
    panel.querySelectorAll("[data-factory-source]").forEach(input => input.addEventListener("change", async () => {
      const file = input.files[0];
      if (!file) return;
      const {source,period} = expectations[Number(input.dataset.factorySource)];
      input.disabled = true;
      try {
        if (file.size > 256 * 1024) throw new Error("حجم الملف يتجاوز 256 كيلوبايت.");
        await api("/api/factory-data",{method:"POST",body:{source,period,content:await file.text()}});
        await renderFactorySources(panel);
      } catch (error) {
        toast(error.message,"error");
        input.value = "";
        input.disabled = false;
      }
    }));
  } catch (error) {
    panel.textContent = error.message;
  }
}

function drawPreview(template, state, ctx) {
  const panel = document.getElementById("preview-panel");
  const preview = state.preview;
  if (!panel) return;
  if (!preview) {
    panel.innerHTML = `<div class="card"><div class="card-title"><h2>الأعمدة المطلوبة</h2></div>
      <div class="table-wrap"><table><thead><tr><th>الحقل</th><th>إلزامي</th><th>النوع</th></tr></thead>
        <tbody>${template.fields.map(row => `<tr><td>${esc(row.label)}<div class="tiny muted mono">${esc(row.key)}</div></td>
          <td>${row.required ? badge("danger", "مطلوب") : badge("neutral", "اختياري")}</td><td>${esc(row.type)}</td></tr>`).join("")}</tbody></table></div></div>`;
    return;
  }
  panel.innerHTML = `<div class="card">
    <div class="card-title"><h2>المعاينة والمطابقة</h2>${preview.ready ? badge("ok", "جاهز") : badge("danger", "أخطاء")}</div>
    <div class="grid cols-2">
      ${detailRow("صفوف", integer(preview.totalRows))}${detailRow("صحيحة", integer(preview.validRows))}
      ${detailRow("مرفوضة", integer(preview.errors.length))}
      ${Object.entries(preview.totals).map(([key, value]) => detailRow(`مجموع ${key}`, decimal(value))).join("")}
    </div>
    ${preview.missing.length ? `<div class="errorbox">أعمدة إلزامية غير مربوطة: ${preview.missing.map(item => esc(item.label)).join("، ")}</div>` : ""}
    <div class="section-title">ربط الأعمدة</div>
    <div class="form-grid" id="mapping">
      ${template.fields.map(fieldRow => `<label class="field">${esc(fieldRow.label)}
        <select data-map="${esc(fieldRow.key)}"><option value="">—</option>
          ${preview.headers.map(header => `<option value="${esc(header)}" ${preview.mapping[fieldRow.key] === header ? "selected" : ""}>${esc(header)}</option>`).join("")}
        </select></label>`).join("")}
    </div>
    ${preview.errors.length ? `<div class="errorbox"><strong>أخطاء الصفوف:</strong>
      <ul>${preview.errors.slice(0, 30).map(error => `<li>سطر ${error.line}: ${esc(error.message)}</li>`).join("")}</ul></div>` : ""}
    ${preview.rows.length ? `<div class="table-wrap"><table><thead><tr><th>سطر</th><th>النتيجة</th></tr></thead>
      <tbody>${preview.rows.slice(0, 12).map(row => `<tr><td>${row.line}</td><td class="small">${esc(row.outcome.action)} ${esc(row.outcome.code ?? "")}</td></tr>`).join("")}</tbody></table></div>` : ""}
    <div class="hintbox">المجاميع أعلاه للمطابقة مع مستند المصدر. الاستيراد الفعلي يحدث فقط بعد «تأكيد الاستيراد».</div>
  </div>`;
  document.getElementById("mapping")?.addEventListener("change", async () => {
    const mapping = Object.fromEntries([...document.querySelectorAll("[data-map]")].map(select => [select.dataset.map, select.value]));
    try {
      state.preview = await api("/api/imports/preview", {method: "POST", body: {kind: state.kind, csvText: state.csvText,
        fileName: state.fileName || "paste.csv", mapping}});
      drawPreview(template, state, ctx);
    } catch (error) { toast(error.message, "error"); }
  });
}
