'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

process.env.MONGODB_URI = 'mongodb://127.0.0.1:1/test';
process.env.PAID_REFS_FILE = path.join(os.tmpdir(), `paid_refs_dc_${process.pid}.json`);
process.env.CHECKOUTS_FILE = path.join(os.tmpdir(), `checkouts_dc_${process.pid}.json`);
const PORT = 3800 + Math.floor(Math.random() * 90);
process.env.WEBHOOK_PORT = String(PORT);
process.env.XIXAPAY_API_KEY = 'env_api';
process.env.XIXAPAY_SECRET_KEY = 'env_secret';
process.env.XIXAPAY_BUSINESS_ID = 'env_biz';

const { CFG } = require('../src/config');
const dc = require('../src/dashboard-client');
const xp = require('../src/xixapay');

const SHARED = 'shared_secret_for_tests_0123456789abcdef';
const realFetch = global.fetch;
let calls = [];
let dashboard = null; // function (url, opts) => response-like, or null to simulate "unreachable"
let clock = 1700000000000;

function setup({ enabled = true } = {}) {
  CFG.DASHBOARD_API_URL = enabled ? 'https://dash.example.com' : '';
  CFG.SERVICE_SHARED_SECRET = enabled ? SHARED : '';
  CFG.XIXAPAY_API_KEY = 'env_api'; CFG.XIXAPAY_SECRET_KEY = 'env_secret'; CFG.XIXAPAY_BUSINESS_ID = 'env_biz';
  calls = []; clock = 1700000000000;
  xp._setClock(() => clock);
  xp.resetXixapayConfigCache();
  global.fetch = async (url, opts) => {
    if (String(url).startsWith('https://dash.example.com')) {
      calls.push({ url: String(url), opts });
      if (!dashboard) throw new TypeError('fetch failed');
      return dashboard(url, opts);
    }
    return realFetch(url, opts);
  };
}
const teardown = () => { global.fetch = realFetch; xp._setClock(null); xp.resetXixapayConfigCache(); CFG.DASHBOARD_API_URL = ''; CFG.SERVICE_SHARED_SECRET = ''; dashboard = null; };
const ok = (xixapay) => async () => ({ ok: true, status: 200, json: async () => ({ success: true, xixapay }) });
const DASH = { configured: true, apiKey: 'dash_api', secretKey: 'dash_secret', webhookSecret: 'dash_hook', businessId: 'dash_biz', bankCode: '100004', phone: '08137411338', accountName: 'Subwallet Telecom Limited', ttlMin: 45 };

test('signed request: header format and HMAC over "<t>.GET.<path>"', () => {
  const h = dc.signServiceRequest(SHARED, 'get', '/api/internal/payment-config', 1700000123);
  assert.equal(h, 't=1700000123,v1=' + crypto.createHmac('sha256', SHARED).update('1700000123.GET./api/internal/payment-config').digest('hex'));
});

test('dashboard url must be https (http only for localhost)', () => {
  const keep = CFG.DASHBOARD_API_URL;
  try {
    CFG.DASHBOARD_API_URL = 'http://dash.example.com'; assert.equal(dc.dashboardBase(), '');
    CFG.DASHBOARD_API_URL = 'ftp://x'; assert.equal(dc.dashboardBase(), '');
    CFG.DASHBOARD_API_URL = 'http://localhost:3001/'; assert.equal(dc.dashboardBase(), 'http://localhost:3001');
    CFG.DASHBOARD_API_URL = 'https://dash.example.com/'; assert.equal(dc.dashboardBase(), 'https://dash.example.com');
  } finally { CFG.DASHBOARD_API_URL = keep; }
});

test('loads credentials from the dashboard with a valid signature, and uses them', async () => {
  setup();
  try {
    dashboard = ok(DASH);
    const c = await xp.getXixapayConfig();
    assert.equal(c.source, 'dashboard');
    assert.equal(c.apiKey, 'dash_api'); assert.equal(c.secretKey, 'dash_secret');
    assert.equal(c.ttlMin, 45);
    assert.equal(await xp.webhookSecret(), 'dash_hook');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://dash.example.com/api/internal/payment-config');
    const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(calls[0].opts.headers['x-service-signature']);
    assert.ok(m, 'signature header format');
    assert.equal(m[2], crypto.createHmac('sha256', SHARED).update(m[1] + '.GET./api/internal/payment-config').digest('hex'));
    assert.equal(calls[0].opts.redirect, 'error');
  } finally { teardown(); }
});

test('the Xixapay call is made with the dashboard-provided credentials', async () => {
  setup();
  let seen = null;
  const inner = global.fetch;
  try {
    dashboard = ok(DASH);
    global.fetch = async (url, opts) => {
      if (String(url).startsWith('https://api.xixapay.com')) {
        seen = { opts, body: JSON.parse(opts.body) };
        return { ok: true, status: 200, json: async () => ({ bankAccounts: [{ accountNumber: '8077777777', accountName: 'Subwallet Telecom Limited', bankName: 'OPAY' }] }) };
      }
      return inner(url, opts);
    };
    const r = await xp.createXixapayAccount('900', 'a@example.com');
    assert.equal(r.ok, true);
    assert.equal(seen.opts.headers.authorization, 'Bearer dash_secret');
    assert.equal(seen.opts.headers['api-key'], 'dash_api');
    assert.equal(seen.body.businessId, 'dash_biz');
    const mins = (Date.parse(r.virtualAccount.expiresAt) - clock) / 60000; // clock is frozen in the test
    assert.ok(Number.isFinite(mins));
  } finally { teardown(); }
});

test('cache: fresh within 60 s, refreshed after, concurrent callers share one request', async () => {
  setup();
  try {
    dashboard = ok(DASH);
    await Promise.all([xp.getXixapayConfig(), xp.getXixapayConfig(), xp.getXixapayConfig()]);
    assert.equal(calls.length, 1, 'single in-flight request');
    clock += 30000; await xp.getXixapayConfig();
    assert.equal(calls.length, 1, 'still fresh at 30 s');
    clock += 31000; await xp.getXixapayConfig();
    assert.equal(calls.length, 2, 'refreshed after 60 s');
  } finally { teardown(); }
});

test('a change saved on the dashboard is picked up after the cache expires', async () => {
  setup();
  try {
    dashboard = ok(DASH);
    assert.equal((await xp.getXixapayConfig()).secretKey, 'dash_secret');
    dashboard = ok({ ...DASH, secretKey: 'rotated_secret' });
    clock += 61000;
    assert.equal((await xp.getXixapayConfig()).secretKey, 'rotated_secret');
  } finally { teardown(); }
});

test('stale-if-error: dashboard goes down, last good config is used for up to 1 hour', async () => {
  setup();
  try {
    dashboard = ok(DASH);
    await xp.getXixapayConfig();
    dashboard = null; // now unreachable
    clock += 120000;
    const c = await xp.getXixapayConfig();
    assert.equal(c.source, 'cache-stale'); assert.equal(c.secretKey, 'dash_secret');
    const before = calls.length;
    clock += 1000; await xp.getXixapayConfig(); // inside the backoff window: no new request
    assert.equal(calls.length, before);
    clock += 60 * 60 * 1000; // beyond the stale window: falls back to env
    const c2 = await xp.getXixapayConfig();
    assert.equal(c2.secretKey, 'env_secret'); assert.equal(c2.source, 'env');
  } finally { teardown(); }
});

test('dashboard says "not configured" (configured:false or 404): environment values are used', async () => {
  setup();
  try {
    dashboard = ok({ configured: false });
    let c = await xp.getXixapayConfig();
    assert.equal(c.source, 'env'); assert.equal(c.apiKey, 'env_api');
    xp.resetXixapayConfigCache();
    dashboard = async () => ({ ok: false, status: 404, json: async () => ({}) });
    c = await xp.getXixapayConfig();
    assert.equal(c.source, 'env'); assert.equal(c.secretKey, 'env_secret');
  } finally { teardown(); }
});

test('401 from the dashboard is not retried and falls back; cold start with no env is flagged unavailable', async () => {
  setup();
  try {
    dashboard = async () => ({ ok: false, status: 401, json: async () => ({}) });
    let c = await xp.getXixapayConfig();
    assert.equal(calls.length, 1, 'no retry on 401');
    assert.equal(c.source, 'env');
    xp.resetXixapayConfigCache();
    CFG.XIXAPAY_API_KEY = ''; CFG.XIXAPAY_SECRET_KEY = '';
    dashboard = null;
    c = await xp.getXixapayConfig();
    assert.equal(c.unavailable, true);
    assert.equal(await xp.webhookSecret(), '');
    const r = await xp.createXixapayAccount('901', 'b@example.com');
    assert.equal(r.ok, false); assert.match(r.err, /temporarily unavailable/i);
  } finally { teardown(); }
});

test('network errors and 5xx are retried once', async () => {
  setup();
  try {
    let n = 0;
    dashboard = async () => { n++; if (n === 1) return { ok: false, status: 502, json: async () => ({}) }; return { ok: true, status: 200, json: async () => ({ success: true, xixapay: DASH }) }; };
    const c = await xp.getXixapayConfig();
    assert.equal(n, 2); assert.equal(c.source, 'dashboard');
  } finally { teardown(); }
});

test('with no dashboard configured the environment is used and no request is made', async () => {
  setup({ enabled: false });
  try {
    const c = await xp.getXixapayConfig();
    assert.equal(c.source, 'env'); assert.equal(calls.length, 0);
  } finally { teardown(); }
});

test('credentials never leak into logs or error messages', async () => {
  setup();
  const logs = [];
  const w = console.warn, e = console.error, l = console.log;
  console.warn = console.error = console.log = (...a) => logs.push(a.join(' '));
  try {
    dashboard = async () => ({ ok: false, status: 500, json: async () => ({ xixapay: DASH }) });
    CFG.XIXAPAY_API_KEY = ''; CFG.XIXAPAY_SECRET_KEY = '';
    await xp.getXixapayConfig();
    dashboard = ok(DASH); xp.resetXixapayConfigCache(); await xp.getXixapayConfig();
    const text = logs.join('\n');
    for (const secret of ['dash_api', 'dash_secret', 'dash_hook', SHARED]) assert.ok(!text.includes(secret), 'leaked ' + secret);
  } finally { console.warn = w; console.error = e; console.log = l; teardown(); }
});

test('webhook: 503 (retry later) when settings are unavailable, 400 for a bad signature once they load', async () => {
  const { startWebhookServer } = require('../src/webhook');
  setup();
  const server = startWebhookServer(async () => {}, async () => {});
  await new Promise(r => setTimeout(r, 400));
  const post = (raw, headers = {}) => realFetch('http://localhost:' + PORT + '/webhook/xixapay', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: raw }).then(r => r.status);
  try {
    CFG.XIXAPAY_API_KEY = ''; CFG.XIXAPAY_SECRET_KEY = '';
    dashboard = null; // dashboard down, nothing cached, no env credentials
    const raw = '{"notification_status":"payment_successful"}';
    assert.equal(await post(raw, { xixapay: 'abc' }), 503);
    xp.resetXixapayConfigCache(); clock += 20000;
    dashboard = ok(DASH); // dashboard is back
    assert.equal(await post(raw, { xixapay: 'abc' }), 400, 'wrong signature is a 400, not a 503');
    const good = crypto.createHmac('sha256', 'dash_hook').update(raw).digest('hex');
    assert.equal(await post(raw, { xixapay: good }), 200, 'signature made with the dashboard webhook secret verifies');
  } finally { server.close(); teardown(); }
});
