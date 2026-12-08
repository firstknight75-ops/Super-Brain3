const arabicNumber = new Intl.NumberFormat("ar-IQ", {maximumFractionDigits: 0});
const arabicDecimal = new Intl.NumberFormat("ar-IQ", {maximumFractionDigits: 3});
const arabicTime = new Intl.DateTimeFormat("ar-IQ", {timeZone: "Asia/Baghdad", dateStyle: "medium", timeStyle: "short"});

export const esc = value => String(value ?? "").replace(/[&<>"']/g, char => (
  {"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[char]));

export const money = value => value === null || value === undefined || Number.isNaN(Number(value))
  ? "—" : `${arabicNumber.format(Math.round(Number(value)))} د.ع`;
export const integer = value => value === null || value === undefined ? "—" : arabicNumber.format(Math.round(Number(value)));
export const decimal = value => value === null || value === undefined ? "—" : arabicDecimal.format(Number(value));
export const pct = (value, digits = 1) => value === null || value === undefined || Number.isNaN(Number(value))
  ? "—" : `${(Number(value) * 100).toFixed(digits)}%`;
export const signed = value => {
  const n = Number(value ?? 0);
  return `${n > 0 ? "+" : ""}${arabicNumber.format(Math.round(n))}`;
};
export const at = iso => iso ? arabicTime.format(new Date(iso)) : "—";
export const shortDay = iso => iso ? String(iso).slice(0, 10) : "—";
export const minuteSpan = value => value === null || value === undefined ? "—" : `${integer(value)} د`;

// Units stay readable inside Arabic sentences instead of leaking ERP codes.
const UOM_LABELS = {piece: "وحدة", pcs: "وحدة", unit: "وحدة", g: "غ", kg: "كغ", mg: "ملغ",
  l: "ل", ml: "مل", carton: "كرتونة", pack: "عبوة", box: "علبة", bag: "كيس"};
export const uomLabel = value => {
  if (value === null || value === undefined || value === "") return "وحدة";
  return UOM_LABELS[String(value).toLowerCase()] ?? String(value);
};

export const STATUS_LABELS = {
  prepared: "تجهيز", running: "قيد التشغيل", paused: "متوقفة", finished: "منتهية", reviewed: "مراجعة", closed: "مقفلة", merged: "مدموجة",
  open: "مفتوح", held: "محجوزة", released: "مُفرج عنها", pass: "ناجح", fail: "فاشل",
  documented: "موثقة", estimated: "تقديرية", pending_approval: "بانتظار اعتماد", needs_reconciliation: "يحتاج تسوية",
  accepted: "مقبول", rejected: "مرفوض", pending_send: "بانتظار الإرسال", sent: "أُرسل",
  proposed: "بانتظار القرار", approved: "معتمد", assigned: "قيد التنفيذ", impact: "بانتظار القياس",
  preventive: "وقائية", corrective: "إصلاحية", meter: "قياس مباشر", allocated: "موزعة",
  high: "مرتفع", normal: "عادي", critical: "حرج", pending: "معلّق",
  "customs": "—",
};

export function badge(status, label) {
  const tone = ["ok", "pass", "accepted", "closed", "released", "documented"].includes(status) ? "ok"
    : ["warn", "estimated", "held", "assigned", "pending_send", "pending_approval"].includes(status) ? "warn"
    : ["danger", "fail", "rejected", "needs_reconciliation"].includes(status) ? "danger"
    : ["brand", "running", "approved", "impact", "sent"].includes(status) ? "brand" : "neutral";
  return `<span class="badge ${tone}">${esc(label ?? STATUS_LABELS[status] ?? status ?? "—")}</span>`;
}

export function toast(message, tone = "") {
  const root = document.getElementById("toast-root");
  const node = document.createElement("div");
  node.className = `toast ${tone}`;
  node.textContent = message;
  root.appendChild(node);
  setTimeout(() => node.remove(), 4200);
}

let modalOpen = false;

export function closeModal() {
  document.getElementById("modal-root").innerHTML = "";
  modalOpen = false;
}

export function isModalOpen() { return modalOpen; }

export function openModal({title, body, submitLabel = "حفظ", onSubmit, wide = false, danger = false, foot = true, hint = ""}) {
  const root = document.getElementById("modal-root");
  root.innerHTML = `
    <div class="modal-backdrop" data-close="1">
      <form class="modal ${wide ? "wide" : ""}" id="modal-form">
        <div class="modal-head">
          <div><h2>${esc(title)}</h2>${hint ? `<p class="muted small">${esc(hint)}</p>` : ""}</div>
          <button type="button" class="modal-close" data-close="1" aria-label="إغلاق">×</button>
        </div>
        <div class="modal-body">${body}</div>
        <div class="errorbox" id="modal-error" hidden></div>
        ${foot ? `<div class="modal-foot">
          <button type="button" class="btn" data-close="1">إلغاء</button>
          <button type="submit" class="btn ${danger ? "danger" : "primary"}">${esc(submitLabel)}</button>
        </div>` : ""}
      </form>
    </div>`;
  modalOpen = true;
  root.querySelector(".modal-backdrop").addEventListener("click", event => {
    if (event.target === event.currentTarget) closeModal();
  });
  root.querySelectorAll("button[data-close]").forEach(button =>
    button.addEventListener("click", event => { event.preventDefault(); closeModal(); }));
  const form = document.getElementById("modal-form");
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const button = form.querySelector("button[type=submit]");
    const errorBox = document.getElementById("modal-error");
    errorBox.hidden = true;
    const values = Object.fromEntries(new FormData(form).entries());
    if (button) { button.disabled = true; button.dataset.label = button.textContent; button.textContent = "جارٍ التنفيذ…"; }
    try {
      const result = await onSubmit(values, form);
      if (result !== false) { closeModal(); }
    } catch (error) {
      errorBox.hidden = false;
      errorBox.textContent = error.message ?? String(error);
    } finally {
      if (button) { button.disabled = false; button.textContent = button.dataset.label ?? submitLabel; }
    }
  });
  setTimeout(() => form.querySelector("input,select,textarea")?.focus(), 30);
  return form;
}

export function field(label, name, options = {}) {
  const {type = "text", value = "", required = false, min, max, step, placeholder = "", options: choices, help = ""} = options;
  if (choices) {
    return `<label class="field">${esc(label)}
      <select name="${name}" ${required ? "required" : ""}>
        ${choices.map(choice => {
          const val = Array.isArray(choice) ? choice[0] : choice;
          const text = Array.isArray(choice) ? choice[1] : choice;
          return `<option value="${esc(val)}" ${String(val) === String(value) ? "selected" : ""}>${esc(text)}</option>`;
        }).join("")}
      </select>${help ? `<small>${esc(help)}</small>` : ""}
    </label>`;
  }
  if (type === "textarea") {
    return `<label class="field">${esc(label)}
      <textarea name="${name}" ${required ? "required" : ""} placeholder="${esc(placeholder)}">${esc(value)}</textarea>
      ${help ? `<small>${esc(help)}</small>` : ""}
    </label>`;
  }
  return `<label class="field">${esc(label)}
    <input name="${name}" type="${type}" value="${esc(value)}" ${required ? "required" : ""}
      ${min !== undefined ? `min="${min}"` : ""} ${max !== undefined ? `max="${max}"` : ""}
      ${step !== undefined || type === "number" ? `step="${step ?? "any"}"` : ""} placeholder="${esc(placeholder)}" />
    ${help ? `<small>${esc(help)}</small>` : ""}
  </label>`;
}

export function optionsFrom(rows, {value = "id", label = "name", prefix} = {}) {
  return rows.map(row => [row[value], `${prefix ? prefix + " · " : ""}${row[label] ?? row.code ?? row.id}`]);
}

export function empty(message, hint = "") {
  return `<div class="empty"><p>${esc(message)}</p>${hint ? `<p class="tiny">${esc(hint)}</p>` : ""}</div>`;
}

export function pageHeader(title, subtitle, actions = "") {
  return `<div class="spread" style="margin-bottom:16px">
    <div><h1>${esc(title)}</h1>${subtitle ? `<p class="muted small">${esc(subtitle)}</p>` : ""}</div>
    <div class="actions">${actions}</div>
  </div>`;
}

export function progress(value) {
  const clamped = Math.max(0, Math.min(1, Number(value ?? 0)));
  return `<div class="progress"><span style="width:${clamped * 100}%"></span></div>`;
}

export function detailRow(label, value) {
  return `<div class="stat-line"><span class="muted">${esc(label)}</span><strong>${value}</strong></div>`;
}
