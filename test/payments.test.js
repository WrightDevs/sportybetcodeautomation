'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

// Isolate every side effect: temp reference file, no real MongoDB, a random port, no writes to subscribers.json
process.env.MONGODB_URI = 'mongodb://127.0.0.1:1/test';
process.env.PAID_REFS_FILE = path.join(os.tmpdir(), `paid_refs_${process.pid}.json`);
const PORT = 3900 + Math.floor(Math.random() * 90);
process.env.WEBHOOK_PORT = String(PORT);
process.env.RESIV_SECRET_KEY = 'resiv_sk_test_unit';
process.env.RESIV_WEBHOOK_SECRET = 'whsec_unit';

const db = require('../src/db');
const saved = []; // [{ id, expiresAt }]
db.saveSubscriber = (id, expiresAt, meta) => { saved.push({ id: String(id), expiresAt, meta }); db.subCache.set(String(id), { chatId: String(id), expiresAt }); };
const subs = require('../src/subs');
const { startWebhookServer } = require('../src/webhook');

const realFetch = global.fetch;
let paymentAnswer = { success: false, error: { code: 'not_found', message: 'No such payment' } };
global.fetch = async (url, opts) => {
  if (String(url).startsWith('https://api.resiv.cc/api/v1/payments/')) {
    return { ok: true, status: 200, json: async () => paymentAnswer };
  }
  return realFetch(url, opts);
};

// amounts are KOBO: SUB_PRICE (naira, default 1000) * 100
const paidAnswer = (ref, chatId, paid = 100000) => ({ success: true, data: { status: 'succeeded', reference: ref, amount: 100000, amount_paid: paid,
  paid_at: new Date().toISOString(), metadata: { chatId: String(chatId), days: 7 } } });
const body = (ref) => JSON.stringify({ id: 'evt_' + ref, type: 'payment.success', created: Math.floor(Date.now() / 1000), livemode: false, data: { object: { reference: ref, status: 'succeeded' } } });
const sign = (raw, t = Math.floor(Date.now() / 1000), secret = 'whsec_unit') =>
  `t=${t},v1=${crypto.createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex')}`;
const until = async (fn, ms = 3000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await new Promise(r => setTimeout(r, 25)); } return fn(); };

test('creditPaymentOnce: the same reference credits only once', async () => {
  saved.length = 0;
  const a = await subs.creditPaymentOnce('u_once', 'REF-ONCE-1', 7, { method: 't' });
  const b = await subs.creditPaymentOnce('u_once', 'REF-ONCE-1', 7, { method: 't' });
  const c = await subs.creditPaymentOnce('u_once', 'REF-ONCE-2', 7, { method: 't' });
  assert.equal(a.credited, true);
  assert.equal(b.credited, false);
  assert.equal(b.duplicate, true);
  assert.equal(c.credited, true); // a different payment still credits
  assert.equal(saved.filter(s => s.id === 'u_once').length, 2);
});

test('creditPaymentOnce: concurrent calls with one reference credit exactly once', async () => {
  saved.length = 0;
  const rs = await Promise.all([1, 2, 3, 4, 5].map(() => subs.creditPaymentOnce('u_race', 'REF-RACE', 7)));
  assert.equal(rs.filter(r => r.credited).length, 1);
  assert.equal(saved.filter(s => s.id === 'u_race').length, 1);
});

test('two open checkouts for one user: one payment credits only once (haley scenario)', async () => {
  saved.length = 0;
  await db.registerCheckout('VIP-777-A', '777');   // started in Telegram, abandoned
  await db.registerCheckout('VIP-777-B', '777');   // started on the dashboard, paid
  const b = await subs.creditPaymentOnce('777', 'VIP-777-B', 7, { method: 't' });
  const a = await subs.creditPaymentOnce('777', 'VIP-777-A', 7, { method: 't' }); // provider also reports A as paid
  const a2 = await subs.creditPaymentOnce('777', 'VIP-777-A', 7, { method: 't' });
  assert.equal(b.credited, true);
  assert.equal(a.credited, false); assert.equal(a.duplicate, true); assert.equal(a.superseded, true);
  assert.equal(a2.credited, false);
  assert.equal(saved.filter(s => s.id === '777').length, 1);
});

test('a checkout created AFTER a credit still credits (genuine second payment works)', async () => {
  saved.length = 0;
  await db.registerCheckout('VIP-888-A', '888');
  assert.equal((await subs.creditPaymentOnce('888', 'VIP-888-A', 7)).credited, true);
  await db.registerCheckout('VIP-888-B', '888');
  assert.equal((await subs.creditPaymentOnce('888', 'VIP-888-B', 7)).credited, true);
  assert.equal(saved.filter(s => s.id === '888').length, 2);
});

test('checkouts of different users do not void each other; unregistered refs behave as before', async () => {
  saved.length = 0;
  await db.registerCheckout('VIP-901-A', '901');
  await db.registerCheckout('VIP-902-A', '902');
  assert.equal((await subs.creditPaymentOnce('901', 'VIP-901-A', 7)).credited, true);
  assert.equal((await subs.creditPaymentOnce('902', 'VIP-902-A', 7)).credited, true);
  assert.equal((await subs.creditPaymentOnce('903', 'LEGACY-REF', 7)).credited, true);
});

const post = (p, obj, headers = {}) => realFetch(`http://localhost:${PORT}${p}`, {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers },
  body: typeof obj === 'string' ? obj : JSON.stringify(obj)
}).then(async r => ({ status: r.status, json: await r.json() }));

test('webhook, generate gate and verify route', { timeout: 60000 }, async (t) => {
  let notified = 0;
  const server = startWebhookServer(async () => { notified++; });
  await new Promise(r => setTimeout(r, 400));
  t.after(() => server.close());

  await t.test('unsigned, wrongly signed and stale webhooks are rejected with 400 and never credit', async () => {
    saved.length = 0; paymentAnswer = paidAnswer('REF-FORGED', 'victim_1');
    const raw = body('REF-FORGED');
    assert.equal((await post('/webhook/resiv', raw)).status, 400);
    assert.equal((await post('/webhook/resiv', raw, { 'x-resiv-signature': sign(raw, undefined, 'wrong') })).status, 400);
    assert.equal((await post('/webhook/resiv', raw, { 'x-resiv-signature': sign(raw, Math.floor(Date.now() / 1000) - 3600) })).status, 400);
    await new Promise(r => setTimeout(r, 200));
    assert.equal(saved.filter(s => s.id === 'victim_1').length, 0);
    assert.equal(notified, 0);
  });

  await t.test('signed payment.success credits once after confirming with RESIV; a retry does not credit again', async () => {
    saved.length = 0; paymentAnswer = paidAnswer('REF-SIGNED', 'payer_1');
    const raw = body('REF-SIGNED');
    const first = await post('/webhook/resiv', raw, { 'x-resiv-signature': sign(raw) });
    assert.equal(first.status, 200);
    assert.ok(await until(() => saved.filter(s => s.id === 'payer_1').length === 1));
    await post('/webhook/resiv', raw, { 'x-resiv-signature': sign(raw) });
    await new Promise(r => setTimeout(r, 300));
    assert.equal(saved.filter(s => s.id === 'payer_1').length, 1);
    assert.equal(notified, 1);
  });

  await t.test('signed webhook is NOT credited when RESIV says pending, underpaid, or amount_paid differs', async () => {
    saved.length = 0;
    for (const [ref, ans] of [
      ['REF-PEND', { success: true, data: { status: 'pending', amount_paid: null, metadata: { chatId: 'np_1' } } }],
      ['REF-UNDER', { success: true, data: { status: 'underpaid', amount_paid: 50000, metadata: { chatId: 'np_1' } } }],
      ['REF-WRONGAMT', paidAnswer('REF-WRONGAMT', 'np_1', 90000)]
    ]) {
      paymentAnswer = ans;
      const raw = body(ref);
      assert.equal((await post('/webhook/resiv', raw, { 'x-resiv-signature': sign(raw) })).status, 200);
    }
    await new Promise(r => setTimeout(r, 400));
    assert.equal(saved.filter(s => s.id === 'np_1').length, 0);
  });

  await t.test('registered checkout: chat id and expected kobo come from our record, not the payload', async () => {
    saved.length = 0;
    await db.registerCheckout('REF-REG', 'owner_1', { expectedKobo: 100000, days: 7 });
    paymentAnswer = paidAnswer('REF-REG', 'attacker_chat');
    const raw = body('REF-REG');
    await post('/webhook/resiv', raw, { 'x-resiv-signature': sign(raw) });
    assert.ok(await until(() => saved.filter(s => s.id === 'owner_1').length === 1));
    assert.equal(saved.filter(s => s.id === 'attacker_chat').length, 0);
  });

  await t.test('repeated /api/payment/verify calls credit once and flag alreadyCredited', async () => {
    saved.length = 0; paymentAnswer = paidAnswer('REF-VERIFY', 'web_payer');
    const get = () => realFetch(`http://localhost:${PORT}/api/payment/verify/REF-VERIFY`).then(r => r.json());
    const a = await get(); const b = await get(); const c = await get();
    assert.equal(a.success, true); assert.equal(a.alreadyCredited, false);
    assert.equal(b.alreadyCredited, true); assert.equal(c.alreadyCredited, true);
    assert.equal(saved.filter(s => s.id === 'web_payer').length, 1);
  });

  await t.test('held statuses are reported as held and never credit via verify', async () => {
    saved.length = 0; paymentAnswer = { success: true, data: { status: 'needs_review', amount_paid: 100000, metadata: { chatId: 'held_1' } } };
    const r = await realFetch(`http://localhost:${PORT}/api/payment/verify/REF-HELD`).then(x => x.json());
    assert.equal(r.success, false); assert.equal(r.held, true);
    assert.equal(saved.filter(s => s.id === 'held_1').length, 0);
  });

  await t.test('one payment reported by webhook + verify + retries grants exactly 7 days in total', async () => {
    saved.length = 0; db.subCache.delete('haley_like');
    paymentAnswer = paidAnswer('REF-ONE-WEEK', 'haley_like');
    const raw = body('REF-ONE-WEEK');
    const t0 = Date.now();
    await post('/webhook/resiv', raw, { 'x-resiv-signature': sign(raw) });
    await realFetch(`http://localhost:${PORT}/api/payment/verify/REF-ONE-WEEK`).then(r => r.json());
    await post('/webhook/resiv', raw, { 'x-resiv-signature': sign(raw) });
    await realFetch(`http://localhost:${PORT}/api/payment/verify/REF-ONE-WEEK`).then(r => r.json());
    await new Promise(r => setTimeout(r, 400));
    const mine = saved.filter(s => s.id === 'haley_like');
    assert.equal(mine.length, 1);
    const days = (mine[0].expiresAt - t0) / 86400000;
    assert.ok(days > 6.99 && days < 7.01, `expected 7 days, got ${days}`);
  });

  await t.test('/api/generate requires a subscription and does not run the generator', async () => {
    const r = await post('/api/generate', { sport: 'football', userId: 'not_subscribed_user' });
    assert.equal(r.status, 403);
    assert.equal(r.json.code, 'subscription_required');
  });
});
