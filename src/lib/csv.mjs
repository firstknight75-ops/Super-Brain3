const ARABIC_DIGITS = /[\u0660-\u0669\u06F0-\u06F9]/g;

export function normalizeDigits(value) {
  return String(value).replace(ARABIC_DIGITS, digit => {
    const code = digit.charCodeAt(0);
    return String(code >= 0x06f0 ? code - 0x06f0 : code - 0x0660);
  });
}

export function parseNumber(value) {
  if (value === null || value === undefined) return NaN;
  if (typeof value === "number") return value;
  let raw = normalizeDigits(value).trim();
  if (!raw) return NaN;
  raw = raw.replace(/[٬,\s]/g, "").replace(/٫/g, ".").replace(/[^\d.+-]/g, "");
  if (!/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(raw)) return NaN;
  return Number(raw);
}

function detectDelimiter(line) {
  const candidates = [",", ";", "\t"];
  let best = ",";
  let bestCount = -1;
  for (const delimiter of candidates) {
    let count = 0;
    let quoted = false;
    for (let index = 0; index < line.length; index++) {
      const char = line[index];
      if (char === '"') quoted = !quoted;
      else if (char === delimiter && !quoted) count++;
    }
    if (count > bestCount) { best = delimiter; bestCount = count; }
  }
  return best;
}

/** Parse CSV/TSV text into headers and positional records. Never throws on ragged rows. */
export function parseCsv(input) {
  const text = String(input ?? "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const firstLine = text.split("\n", 1)[0] ?? "";
  const delimiter = detectDelimiter(firstLine);
  const rows = [];
  let field = "";
  let row = [];
  let quoted = false;
  let line = 1;
  let rowLine = 1;

  const pushField = () => { row.push(field); field = ""; };
  const pushRow = () => {
    pushField();
    if (row.some(cell => cell.trim() !== "")) rows.push({line: rowLine, cells: row});
    row = [];
  };

  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quoted) {
      if (char === '"') {
        if (text[index + 1] === '"') { field += '"'; index++; }
        else quoted = false;
      } else {
        if (char === "\n") line++;
        field += char;
      }
    } else if (char === '"' && field === "") {
      quoted = true;
    } else if (char === delimiter) {
      pushField();
    } else if (char === "\n") {
      pushRow();
      line++;
      rowLine = line;
    } else {
      field += char;
    }
  }
  if (field !== "" || row.length) pushRow();

  if (!rows.length) return {delimiter, headers: [], records: [], totalLines: 0};
  const headerRow = rows.shift();
  const headers = headerRow.cells.map((header, index) => {
    const clean = normalizeDigits(header).trim().replace(/\s+/g, " ");
    return clean || `عمود ${index + 1}`;
  });
  const records = rows.map(entry => {
    const values = entry.cells;
    const byHeader = {};
    headers.forEach((header, index) => { byHeader[header] = values[index] ?? ""; });
    return {line: entry.line, cells: values, byHeader};
  });
  return {delimiter, headers, records, headerLine: headerRow.line, totalLines: rows.length};
}

const ALIASES = {
  planCode: ["plan code", "plan", "رمز الخطة", "كود الخطة", "plan_code"],
  planDate: ["plan date", "date", "تاريخ الخطة", "التاريخ", "plan_date"],
  itemCode: ["item code", "item", "sku", "رمز الصنف", "كود الصنف", "item_code"],
  lineCode: ["line code", "line", "رمز الخط", "الخط", "line_code"],
  qty: ["qty", "quantity", "units", "الكمية", "العدد", "units_planned"],
  dueDate: ["due date", "due", "delivery date", "تاريخ التسليم", "الاستحقاق", "due_date"],
  workOrder: ["work order", "wo", "order", "أمر التصنيع", "رقم الأمر", "work_order"],
  recipeCode: ["recipe", "recipe code", "الوصفة", "رمز الوصفة", "recipe_code"],
  recipeVersion: ["version", "recipe version", "إصدار الوصفة", "الإصدار", "version_no"],
  componentCode: ["component", "material", "component code", "المادة", "رمز المادة", "component_code"],
  componentQty: ["component qty", "material qty", "qty per 1000", "كمية المادة", "الكمية لكل 1000"],
  uom: ["uom", "unit", "الوحدة", "وحد القياس"],
  wastePct: ["waste %", "waste", "الهدر %", "نسبة الهدر"],
  standardCost: ["standard cost", "cost", "التكلفة المعيارية", "الكلفة", "unit_cost"],
  itemName: ["item name", "name", "اسم الصنف", "الاسم", "description"],
  category: ["category", "الفئة", "النوع"],
  supplierCode: ["supplier", "supplier code", "المورد", "رمز المورد"],
  lotCode: ["lot", "lot code", "batch", "التشغيلة", "رقم التشغيلة"],
  receivedAt: ["received", "received date", "تاريخ الاستلام"],
  expiry: ["expiry", "expiry date", "انتهاء الصلاحية", "الصلاحية"],
  ordered: ["ordered", "ordered qty", "المطلوب"],
  delivered: ["delivered", "delivered qty", "المستلم"],
  accepted: ["accepted", "المقبول"],
  rejected: ["rejected", "المرفوض"],
  document: ["document", "invoice", "doc", "المستند", "رقم الفاتورة"],
  customerCode: ["customer", "customer code", "العميل", "رمز العميل"],
  revenue: ["revenue", "amount", "sales", "الإيراد", "المبلغ"],
  channel: ["channel", "القناة"],
  returnQty: ["return", "return qty", "مرتجع", "المرتجع"],
  unitsPerCarton: ["units per carton", "carton", "وحدات الكرتونة", "عدد الكرتونة"],
  yieldQty: ["yield", "yield qty", "العائد", "الكمية الناتجة"],
};

export function autoMap(headers, fields) {
  const mapping = {};
  const normalized = headers.map(header => normalizeDigits(header).toLowerCase().trim());
  for (const field of fields) {
    const aliases = [field, ...(ALIASES[field] ?? [])].map(alias => alias.toLowerCase());
    let index = normalized.findIndex(header => aliases.includes(header));
    if (index < 0) index = normalized.findIndex(header => aliases.some(alias => header === alias));
    if (index < 0) index = normalized.findIndex(header => aliases.some(alias => header.includes(alias)));
    if (index >= 0) mapping[field] = headers[index];
  }
  return mapping;
}

export function applyMapping(records, mapping) {
  return records.map(record => {
    const row = {};
    for (const [field, column] of Object.entries(mapping)) {
      if (column !== undefined && column !== null && column !== "") row[field] = record.byHeader[column] ?? "";
    }
    return {line: record.line, row};
  });
}

export function toCsv(headers, rows) {
  const escape = value => {
    const text = String(value ?? "");
    return /[",\n;]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  return [headers.map(escape).join(","), ...rows.map(row => headers.map(header => escape(row[header])).join(","))].join("\n");
}
