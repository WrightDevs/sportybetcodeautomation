'use strict';
const crypto = require('crypto');
const { CFG } = require('./config');

// The dashboard owns the encrypted Xixapay credentials. When this backend needs them it asks the dashboard's
// internal endpoint, which decrypts and returns them over HTTPS. Requests are signed (HMAC + timestamp) with a
// secret shared only by the two servers.
const CONFIG_PATH = '/api/internal/payment-config';

/** Header value "t=<unix>,v1=<hex>" where v1 = HMAC-SHA256(secret, "<t>.<METHOD>.<path>"). */
function signServiceRequest(secret, method, pathname, t = Math.floor(Date.now() / 1000)) {
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.${String(method).toUpperCase()}.${pathname}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

/** Body-bound variant for POSTs: v1 = HMAC-SHA256(secret, "<t>.<METHOD>.<path>.<sha256hex(rawBody)>"). */
function signServiceBody(secret, method, pathname, rawBody, t = Math.floor(Date.now() / 1000)) {
  const h = crypto.createHash('sha256').update(rawBody || '').digest('hex');
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.${String(method).toUpperCase()}.${pathname}.${h}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

/** Verify a body-bound signature header (5-minute window, constant-time compare). Never throws. */
function verifyServiceBody(secret, header, method, pathname, rawBody, nowMs = Date.now()) {
  try {
    if (!secret || typeof header !== 'string') return false;
    const parts = {};
    for (const p of header.split(',')) {
      const i = p.indexOf('=');
      if (i > 0) parts[p.slice(0, i).trim()] = p.slice(i + 1).trim();
    }
    const t = Number(parts.t);
    if (!Number.isInteger(t) || Math.abs(nowMs / 1000 - t) > 300) return false;
    const expected = signServiceBody(secret, method, pathname, rawBody, t).split('v1=')[1];
    const given = parts.v1 || '';
    return expected.length === given.length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(given));
  } catch (_) { return false; }
}

/** The dashboard base URL must be https (http is allowed for localhost only). Returns '' when unusable. */
function dashboardBase() {
  const raw = String(CFG.DASHBOARD_API_URL || '').trim().replace(/\/+$/, '');
  if (!raw) return '';
  try {
    const u = new URL(raw);
    const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]';
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) return '';
    return raw;
  } catch (_) { return ''; }
}

const isEnabled = () => !!(dashboardBase() && CFG.SERVICE_SHARED_SECRET);

async function attempt(timeoutMs) {
  const base = dashboardBase();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(base + CONFIG_PATH, {
      method: 'GET',
      headers: { 'x-service-signature': signServiceRequest(CFG.SERVICE_SHARED_SECRET, 'GET', CONFIG_PATH), accept: 'application/json' },
      signal: ctl.signal,
      redirect: 'error' // never follow a redirect with credentials involved
    });
    if (r.status === 401 || r.status === 403) return { ok: false, retry: false, err: `dashboard rejected the request (HTTP ${r.status}); check SERVICE_SHARED_SECRET on both servers` };
    if (r.status === 404) return { ok: true, configured: false, xixapay: null };
    if (!r.ok) return { ok: false, retry: r.status >= 500, err: `dashboard returned HTTP ${r.status}` };
    const j = await r.json().catch(() => null);
    if (!j || j.success !== true) return { ok: false, retry: false, err: 'dashboard returned an unexpected response' };
    const x = j.xixapay && typeof j.xixapay === 'object' ? j.xixapay : null;
    return { ok: true, configured: !!(x && x.configured !== false), xixapay: x };
  } catch (e) {
    return { ok: false, retry: true, err: e && e.name === 'AbortError' ? 'dashboard request timed out' : 'dashboard is unreachable' };
  } finally { clearTimeout(timer); }
}

/** Fetch the decrypted Xixapay settings. One retry on network/5xx errors. Errors never include credentials. */
async function fetchDashboardXixapayConfig(timeoutMs = 5000) {
  if (!isEnabled()) return { ok: false, disabled: true, err: 'dashboard config source is not configured' };
  let res = await attempt(timeoutMs);
  if (!res.ok && res.retry) res = await attempt(timeoutMs);
  return res;
}

module.exports = { CONFIG_PATH, signServiceRequest, signServiceBody, verifyServiceBody, fetchDashboardXixapayConfig, isEnabled, dashboardBase };
