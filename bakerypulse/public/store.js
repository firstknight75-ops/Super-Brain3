export const store = {
  user: null,
  bootstrap: null,
  route: "pulse",
};

export class ApiError extends Error {
  constructor(message, {code, details, status} = {}) {
    super(message);
    this.code = code;
    this.details = details;
    this.status = status;
  }
}

export async function api(path, {method = "GET", body, timeoutMs = 12_000} = {}) {
  let response;
  try {
    response = await fetch(path, {
      method,
      credentials: "same-origin",
      headers: {
        ...(body ? {"content-type": "application/json"} : {}),
        ...(method !== "GET" ? {"x-bp-request": "1"} : {}),
      },
      ...(body ? {body: JSON.stringify(body)} : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new ApiError("تعذّر الوصول إلى الخادم. تحقق من الاتصال بالشبكة المحلية.", {code: "NETWORK"});
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 401 && !path.endsWith("/auth/login")) {
      window.dispatchEvent(new CustomEvent("bp:unauthorized"));
    }
    throw new ApiError(data.error ?? `فشل الطلب (${response.status}).`, {
      code: data.code, details: data.details, status: response.status,
    });
  }
  return data;
}

const QUEUE_KEY = "bp.offline.events";
const DEVICE_KEY = "bp.device.id";

function deviceId() {
  let id = localStorage.getItem(DEVICE_KEY);
  if (!id) {
    id = `tablet-${crypto.randomUUID()}`;
    localStorage.setItem(DEVICE_KEY, id);
  }
  return id;
}

function queuedEvents() {
  try { return JSON.parse(localStorage.getItem(QUEUE_KEY) ?? "[]"); }
  catch { return []; }
}

function saveQueue(events) {
  localStorage.setItem(QUEUE_KEY, JSON.stringify(events));
  window.dispatchEvent(new CustomEvent("bp:queue-changed", {detail: {count: events.length}}));
}

export function offlineEvents() {
  return store.user ? queuedEvents().filter(event => event.actor === store.user.id) : [];
}

export function offlineCount() {
  return offlineEvents().length;
}

/** Record a floor event through the idempotent device-events endpoint. */
const unavailable = error => error.code === "NETWORK" || [502, 503, 504].includes(error.status);

export async function submitEvent(kind, payload, occurredAt = new Date().toISOString()) {
  const actor = store.user?.id;
  if (!actor) throw new ApiError("سجّل الدخول قبل حفظ الحدث.");
  const event = {clientEventId: crypto.randomUUID(), actor, kind, payload, occurredAt};
  saveQueue([...queuedEvents(),event]);
  const result = await flushOfflineQueue();
  const rejected = result.errors?.filter(error => error.clientEventId === event.clientEventId) ?? [];
  if (rejected.length) return {...result,rejected:rejected.length,errors:rejected};
  return queuedEvents().some(item => item.clientEventId === event.clientEventId)
    ? {queued:true,accepted:0,duplicates:0,rejected:0,errors:[]}
    : result;
}

let activeFlush;
export async function flushOfflineQueue() {
  while (activeFlush) await activeFlush;
  const actor = store.user?.id;
  if (!actor) return {accepted:0,duplicates:0,rejected:0,errors:[]};
  activeFlush = flushFor(actor);
  try { return await activeFlush; }
  finally { activeFlush = undefined; }
}

async function flushFor(actor) {
  const total = {accepted:0,duplicates:0,rejected:0,errors:[]};
  while (store.user?.id === actor) {
    const events = queuedEvents().filter(event => event.actor === actor && !event.rejection).slice(0,100);
    if (!events.length) break;
    let result;
    try {
      result = await api("/api/sync/events",{method:"POST",body:{deviceId:deviceId(),events},timeoutMs:6000});
    } catch (error) {
      if (unavailable(error) || error.status === 401) break;
      throw error;
    }
    if (result.accepted + result.duplicates + result.rejected !== events.length) break;
    const sent = new Set(events.map(event => event.clientEventId));
    const rejected = new Map(result.errors.map(error => [error.clientEventId,error.message]));
    saveQueue(queuedEvents().flatMap(event =>
      !sent.has(event.clientEventId) ? [event] : rejected.has(event.clientEventId)
        ? [{...event,rejection:rejected.get(event.clientEventId)}] : []));
    for (const key of ["accepted","duplicates","rejected"]) total[key] += result[key];
    total.errors.push(...result.errors);
  }
  return {...total,pending:offlineCount()};
}

export const go = route => {
  const target = route.startsWith("#/") ? route : `#/${route}`;
  if (location.hash === target) window.dispatchEvent(new HashChangeEvent("hashchange"));
  else location.hash = target;
};

export function can(permission) {
  return Boolean(store.user?.permissions?.includes(permission));
}
