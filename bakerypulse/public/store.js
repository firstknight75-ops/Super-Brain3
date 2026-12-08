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

export function offlineCount() {
  return queuedEvents().length;
}

/** Record a floor event through the idempotent device-events endpoint. */
const unavailable = error => error.code === "NETWORK" || [502, 503, 504].includes(error.status);

export async function submitEvent(kind, payload, occurredAt = new Date().toISOString()) {
  const event = {clientEventId: crypto.randomUUID(), kind, payload, occurredAt};
  try {
    return await api("/api/sync/events", {method: "POST", body: {deviceId: deviceId(), events: [event]}, timeoutMs: 6000});
  } catch (error) {
    if (!unavailable(error)) throw error;
    const events = queuedEvents();
    events.push(event);
    saveQueue(events);
    return {queued: true, accepted: 0, duplicates: 0, rejected: 0, errors: []};
  }
}

/** Send local events after reconnection; the server dedupes by clientEventId. */
export async function flushOfflineQueue() {
  const events = queuedEvents();
  if (!events.length) return {accepted: 0, duplicates: 0, rejected: 0, errors: []};
  let result;
  try {
    result = await api("/api/sync/events", {method: "POST", body: {deviceId: deviceId(), events}});
  } catch (error) {
    if (unavailable(error)) return {accepted: 0, duplicates: 0, rejected: 0, errors: [], pending: events.length};
    throw error;
  }
  saveQueue([]);
  return result;
}

export const go = route => {
  const target = route.startsWith("#/") ? route : `#/${route}`;
  if (location.hash === target) window.dispatchEvent(new HashChangeEvent("hashchange"));
  else location.hash = target;
};

export function can(permission) {
  return Boolean(store.user?.permissions?.includes(permission));
}
