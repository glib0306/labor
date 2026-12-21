/**
 * API client. The access token lives in memory only; the refresh token is an
 * httpOnly cookie the browser sends to /api/v1/auth. A 401 triggers one refresh.
 */
export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: any) {
    super(message);
  }
}

let accessToken: string | null = null;
let orgId: number | null = null;
let refreshing: Promise<boolean> | null = null;
let onSessionLost: (() => void) | null = null;

export const session = {
  setToken(t: string | null) { accessToken = t; hint(!!t); },
  getToken() { return accessToken; },
  setOrg(id: number | null) {
    orgId = id;
    if (typeof window !== 'undefined') {
      if (id) window.localStorage.setItem('ilwms.org', String(id)); else window.localStorage.removeItem('ilwms.org');
    }
  },
  getOrg() { return orgId; },
  savedOrg(): number | null {
    if (typeof window === 'undefined') return null;
    const v = Number(window.localStorage.getItem('ilwms.org'));
    return v > 0 ? v : null;
  },
  onLost(fn: () => void) { onSessionLost = fn; },
};

/** Remembers that this browser holds a session cookie, so a signed-out visit skips a refresh call that can only fail. */
function hint(on: boolean) {
  if (typeof window === 'undefined') return;
  if (on) window.localStorage.setItem('ilwms.session', '1'); else window.localStorage.removeItem('ilwms.session');
}

export async function refresh(): Promise<any | null> {
  if (typeof window !== 'undefined' && !window.localStorage.getItem('ilwms.session')) return null;
  const res = await fetch('/api/v1/auth/refresh', { method: 'POST', credentials: 'same-origin' });
  if (!res.ok) { hint(false); return null; }
  const body = await res.json();
  accessToken = body.accessToken;
  return body;
}

async function raw(method: string, path: string, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
  if (orgId) headers['X-Org-Id'] = String(orgId);
  return fetch(`/api/v1${path}`, { method, headers, credentials: 'same-origin', body: body === undefined ? undefined : JSON.stringify(body) });
}

export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  let res = await raw(method, path, body);
  if (res.status === 401 && !path.startsWith('/auth/')) {
    if (!refreshing) refreshing = refresh().then((b) => !!b).finally(() => { refreshing = null; });
    if (await refreshing) res = await raw(method, path, body);
    else if (onSessionLost) onSessionLost();
  }
  const text = await res.text();
  const json = text ? JSON.parse(text) : null;
  if (!res.ok) {
    const e = (json && json.error) || {};
    throw new ApiError(res.status, e.code || 'ERROR', e.message || `Request failed (${res.status})`, e.details);
  }
  return json as T;
}

/** Downloads a file from the API (with the bearer token) and saves it under its own name. */
export async function download(path: string, fallbackName = 'download') {
  let res = await raw('GET', path);
  if (res.status === 401 && (await refresh())) res = await raw('GET', path);
  if (!res.ok) {
    const json = await res.json().catch(() => null);
    const e = (json && json.error) || {};
    throw new ApiError(res.status, e.code || 'ERROR', e.message || `Download failed (${res.status})`);
  }
  const cd = res.headers.get('Content-Disposition') || '';
  const m = /filename\*=UTF-8''([^;]+)/.exec(cd);
  const name = m ? decodeURIComponent(m[1]) : fallbackName;
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Reads a chosen file as base64 for an upload. */
export function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ''));
    r.onerror = () => reject(new Error('Could not read the file'));
    r.readAsDataURL(file);
  });
}

/** Finds an employee by number within the caller's scope. */
export async function findEmployee(employeeNo: string): Promise<any> {
  const no = String(employeeNo).trim().toUpperCase();
  const found = await api('GET', `/employees${qs({ q: no, pageSize: 10 })}`);
  const m = found.data.find((x: any) => String(x.employeeNo).toUpperCase() === no);
  if (!m) throw new Error(`No employee ${no} in your scope`);
  return m;
}

export const get = <T = any>(path: string) => api<T>('GET', path);
export const post = <T = any>(path: string, body: unknown = {}) => api<T>('POST', path, body);
export const put = <T = any>(path: string, body: unknown) => api<T>('PUT', path, body);

export function qs(params: Record<string, unknown>): string {
  const parts = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  return parts.length ? `?${parts.join('&')}` : '';
}

export const today = () => new Date().toISOString().slice(0, 10);
export function addDays(d: string, n: number) {
  const x = new Date(`${d}T00:00:00Z`);
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
}
export const fmtMoney = (v: string | number | null | undefined, currency = '') =>
  v === null || v === undefined ? '' : `${currency ? `${currency} ` : ''}${Number(v).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const fmtDateTime = (v: string | null | undefined) => (v ? `${v.replace('T', ' ').slice(0, 16)} UTC` : '');
export const fmtHours = (minutes: number) => `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
