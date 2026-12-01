'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

process.env.MONGODB_URI = 'mongodb://127.0.0.1:1/test';
process.env.PAID_REFS_FILE = path.join(os.tmpdir(), `paid_refs_ag_${process.pid}.json`);
process.env.CHECKOUTS_FILE = path.join(os.tmpdir(), `checkouts_ag_${process.pid}.json`);
const PORT = 3900 + Math.floor(Math.random() * 90);
process.env.WEBHOOK_PORT = String(PORT);

const { CFG } = require('../src/config');
const { signServiceBody } = require('../src/dashboard-client');
const db = require('../src/db');
const { startWebhookServer } = require('../src/webhook');

const SECRET = 'grant_secret_for_tests_0123456789abcdef0123';
const PATHNAME = '/api/admin/subscription/grant';
const DAY = 24 * 3600 * 1000;
CFG.SERVICE_SHARED_SECRET = SECRET;

const notified = [];
let notifyFails = false;
let server;
test.before(async () => {
  server = startWebhookServer(async () => {}, async () => {}, async (g) => {
    notified.push(g);
    if (notifyFails) throw new Error('telegram down');
  });
  await new Promise((r) => setTimeout(r, 300));
});
test.after(() => server && server.close());

const uuid = () => crypto.randomUUID();
let ipN = 0;
async function post(body, { sig, raw, ip } = {}) {
  const text = raw != null ? raw : JSON.stringify(body);
  const headers = { 'content-type': 'application/json', 'x-forwarded-for': ip || `10.0.0.${++ipN % 250}` };
  const s = sig === undefined ? signServiceBody(SECRET, 'POST', PATHNAME, text) : sig;
  if (s) headers['x-service-signature'] = s;
  const r = await fetch(`http://localhost:${PORT}${PATHNAME}`, { method: 'POST', headers, body: text });
  let j = null; try { j = await r.json(); } catch (_) {}
  return { status: r.status, body: j, headers: r.headers };
}
const view = async (id) => (await (await fetch(`http://localhost:${PORT}/api/subscription/${id}`)).json()).subscription;
const mk = (o = {}) => ({ userId: 'web_' + crypto.randomBytes(4).toString('hex'), days: 7, grantedBy: 'admin@example.com', idempotencyKey: uuid(), ...o });

test('auth: unsigned, wrong signature, tampered body and stale timestamp get a bare 401', async () => {
  const b = mk();
  assert.equal((await post(b, { sig: '' })).status, 401);
  assert.equal((await post(b, { sig: 't=1,v1=abc' })).status, 401);
  const good = signServiceBody(SECRET, 'POST', PATHNAME, JSON.stringify(b));
  assert.equal((await post({ ...b, days: 365 }, { sig: good })).status, 401, 'body changed after signing');
  const old = Math.floor(Date.now() / 1000) - 400;
  assert.equal((await post(b, { sig: signServiceBody(SECRET, 'POST', PATHNAME, JSON.stringify(b), old) })).status, 401);
  const r = await post(b, { sig: 't=1,v1=abc' });
  assert.deepEqual(r.body, { success: false });
  assert.equal((await view(b.userId)).active, false, 'nothing granted');
});

test('503 when the shared secret is missing or too short; no CORS headers on the route', async () => {
  const keep = CFG.SERVICE_SHARED_SECRET;
  CFG.SERVICE_SHARED_SECRET = 'short';
  assert.equal((await post(mk())).status, 503);
  CFG.SERVICE_SHARED_SECRET = keep;
  const r = await post(mk());
  assert.equal(r.status, 200);
  for (const [k] of r.headers) assert.ok(!k.toLowerCase().startsWith('access-control-'), 'unexpected header ' + k);
  const opt = await fetch(`http://localhost:${PORT}${PATHNAME}`, { method: 'OPTIONS' });
  assert.equal(opt.status, 404);
  assert.equal(opt.headers.get('access-control-allow-origin'), null);
});

test('validation: 400 for bad fields', async () => {
  const bads = [
    { days: 0 }, { days: 366 }, { days: 1.5 }, { days: '7' }, { userId: '' }, { userId: 5 },
    { telegramId: 'abc' }, { reason: 'x'.repeat(201) }, { grantedBy: '' }, { idempotencyKey: 'nope' }, { idempotencyKey: undefined }
  ];
  for (const bad of bads) {
    const r = await post({ ...mk(), ...bad });
    assert.equal(r.status, 400, JSON.stringify(bad));
    assert.equal(r.body.success, false);
  }
  assert.equal((await post(null, { raw: 'not json' })).status, 400);
});

test('grant to a web-only user creates the subscription; renewal extends from the old expiry', async () => {
  const b = mk();
  const t0 = Date.now();
  const r = await post(b);
  assert.equal(r.status, 200);
  assert.equal(r.body.alreadyApplied, false);
  assert.equal(r.body.daysAdded, 7);
  assert.equal(r.body.subscription.active, true);
  const exp1 = r.body.subscription.expiresAt;
  assert.ok(exp1 >= t0 + 7 * DAY && exp1 <= Date.now() + 7 * DAY);
  assert.equal((await view(b.userId)).expiresAt, exp1);

  const r2 = await post({ ...b, days: 3, idempotencyKey: uuid() });
  assert.equal(r2.body.subscription.expiresAt, exp1 + 3 * DAY, 'stacked on the unexpired subscription');
});

test('telegramId: same expiry under both ids, notification sent once, failure does not fail the grant', async () => {
  const tg = String(900000000 + Math.floor(Math.random() * 1e6));
  const b = mk({ telegramId: tg, reason: 'contest winner' });
  notified.length = 0;
  const r = await post(b);
  assert.equal(r.status, 200);
  await new Promise((x) => setTimeout(x, 50));
  assert.equal(notified.length, 1);
  assert.equal(notified[0].chatId, tg);
  assert.equal(notified[0].days, 7);
  assert.ok(!JSON.stringify(notified[0]).includes('contest'), 'reason not sent to the user');
  assert.equal((await view(tg)).expiresAt, r.body.subscription.expiresAt);
  assert.equal((await view(b.userId)).expiresAt, r.body.subscription.expiresAt);
  assert.equal(db.subCache.get(tg).source, 'admin_grant');

  notifyFails = true;
  const r2 = await post(mk({ telegramId: tg + '1' }));
  notifyFails = false;
  assert.equal(r2.status, 200);
});

test('idempotency: same key twice and concurrently adds days once', async () => {
  const b = mk();
  const r1 = await post(b);
  const r2 = await post(b);
  assert.equal(r1.body.alreadyApplied, false);
  assert.equal(r2.body.alreadyApplied, true);
  assert.equal(r2.body.subscription.expiresAt, r1.body.subscription.expiresAt);

  const c = mk();
  const all = await Promise.all(Array.from({ length: 10 }, () => post(c)));
  assert.equal(all.filter((x) => x.body.alreadyApplied === false).length, 1);
  const exp = (await view(c.userId)).expiresAt;
  assert.ok(exp <= Date.now() + 7 * DAY && exp > Date.now() + 6.9 * DAY, 'only 7 days added');
});

test('different keys at the same time on one user both count', async () => {
  const id = 'web_' + crypto.randomBytes(4).toString('hex');
  const t0 = Date.now();
  await Promise.all([post(mk({ userId: id, days: 2 })), post(mk({ userId: id, days: 3 }))]);
  const exp = (await view(id)).expiresAt;
  assert.ok(exp >= t0 + 5 * DAY && exp <= Date.now() + 5 * DAY);
});

test('admin ids stay admin and are never shortened', async () => {
  const adminId = CFG.ADMIN_IDS[0];
  const r = await post(mk({ userId: adminId }));
  assert.equal(r.status, 200);
  assert.equal(r.body.subscription.isAdmin, true);
  assert.equal(r.body.subscription.active, true);
});

test('no payment/revenue records, and no secrets in the logs', async () => {
  const logs = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  for (const k of Object.keys(orig)) console[k] = (...a) => logs.push(a.join(' '));
  const b = mk();
  const text = JSON.stringify(b);
  const sig = signServiceBody(SECRET, 'POST', PATHNAME, text);
  await post(b, { raw: text, sig });
  await post(b, { raw: text, sig: 't=1,v1=bad' });
  Object.assign(console, orig);
  const all = logs.join('\n');
  assert.ok(!all.includes(SECRET) && !all.includes(sig) && !all.includes(b.idempotencyKey) && !all.includes('admin@example.com'));
  assert.equal(await db.isPaymentRefClaimed(b.idempotencyKey), false);
  assert.equal(await db.getCheckout(b.idempotencyKey), null);
  assert.equal(db.subCache.get(b.userId).reference, undefined, 'no payment reference on the subscriber');
});

test('rate limit: the 31st request in a minute from one IP gets 429', async () => {
  const ip = '203.0.113.77';
  let last;
  for (let i = 0; i < 31; i++) last = await post(mk(), { ip });
  assert.equal(last.status, 429);
});
