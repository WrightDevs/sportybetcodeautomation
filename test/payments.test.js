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
const WH_SECRET = 'xixapay_secret_unit';
process.env.XIXAPAY_SECRET_KEY = WH_SECRET;

const db = require('../src/db');
const saved = []; // [{ id, expiresAt }]
db.saveSubscriber = (id, expiresAt, meta) => { saved.push({ id: String(id), expiresAt, meta }); db.subCache.set(String(id), { chatId: String(id), expiresAt }); };
const subs = require('../src/subs');
const { startWebhookServer } = require('../src/webhook');

const realFetch = global.fetch;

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

const post = (p, raw, headers = {}) => realFetch(`http://localhost:${PORT}${p}`, {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: raw
}).then(async r => ({ status: r.status, json: await r.json() }));

// Xixapay notification (amounts in naira). Matched to a checkout by receiver.account_number.
const note = (tx, acct, amount = 1000, extra = {}) => JSON.stringify({
  notification_status: 'payment_successful', transaction_id: tx, amount_paid: amount,
  settlement_amount: amount - 0.5, settlement_fee: 0.5, transaction_status: 'success',
  sender: { name: 'Ada Obi', account_number: '******1234', bank: 'GTBank' },
  receiver: { name: 'Subwallet Telecom Limited', account_number: acct, bank: 'OPAY' },
  customer: { name: 'x', email: 'x@example.com', phone: '08137411338', customer_id: 'c1' },
  description: 'transfer', timestamp: new Date().toISOString(), ...extra
});
const sign = (raw, secret = WH_SECRET) => crypto.createHmac('sha256', secret).update(raw).digest('hex');
const until = async (fn, ms = 3000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await new Promise(r => setTimeout(r, 25)); } return fn(); };
const reg = (ref, chat, acct, extra = {}) => db.registerCheckout(ref, chat, { expectedAmount: 1000, days: 7, accountNumber: acct, expiresAt: Date.now() + 3600000, ...extra });
const get = (p) => realFetch(`http://localhost:${PORT}${p}`).then(r => r.json());

test('webhook, generate gate and verify route', { timeout: 60000 }, async (t) => {
  let notified = 0; const held = [];
  const server = startWebhookServer(async () => { notified++; }, async (h) => { held.push(h); });
  await new Promise(r => setTimeout(r, 400));
  t.after(() => server.close());

  await t.test('unsigned and wrongly signed webhooks are rejected with 400 and never credit', async () => {
    saved.length = 0;
    await reg('REF-FORGED', 'victim_1', '9000001');
    const raw = note('tx-forged', '9000001');
    assert.equal((await post('/webhook/xixapay', raw)).status, 400);
    assert.equal((await post('/webhook/xixapay', raw, { xixapay: sign(raw, 'wrong') })).status, 400);
    assert.equal((await post('/webhook/xixapay', raw, { xixapay: sign(raw + ' ') })).status, 400);
    await new Promise(r => setTimeout(r, 200));
    assert.equal(saved.filter(s => s.id === 'victim_1').length, 0);
    assert.equal(notified, 0);
  });

  await t.test('signed payment credits once; a redelivery and a second transaction do not credit again', async () => {
    saved.length = 0;
    await reg('REF-SIGNED', 'payer_1', '9000002');
    const raw = note('tx-1', '9000002');
    const first = await post('/webhook/xixapay', raw, { xixapay: sign(raw) });
    assert.equal(first.status, 200); assert.equal(first.json.status, 'success');
    assert.ok(await until(() => saved.filter(s => s.id === 'payer_1').length === 1));
    await post('/webhook/xixapay', raw, { xixapay: sign(raw) }); // redelivery of the same transaction
    const raw2 = note('tx-2', '9000002'); // a different transaction to the same one-time account
    await post('/webhook/xixapay', raw2, { xixapay: sign(raw2) });
    await new Promise(r => setTimeout(r, 400));
    assert.equal(saved.filter(s => s.id === 'payer_1').length, 1);
    assert.equal(notified, 1);
  });

  await t.test('wrong amount, unknown account and non-success notifications are NOT credited; wrong amount/unknown are held', async () => {
    saved.length = 0; held.length = 0;
    await reg('REF-AMT', 'np_1', '9000003');
    const under = note('tx-u', '9000003', 500);
    const over = note('tx-o', '9000003', 1500);
    const unknown = note('tx-x', '0000000');
    const pending = note('tx-p', '9000003', 1000, { notification_status: 'payment_pending', transaction_status: 'pending' });
    for (const raw of [under, over, unknown, pending]) {
      assert.equal((await post('/webhook/xixapay', raw, { xixapay: sign(raw) })).status, 200);
    }
    await new Promise(r => setTimeout(r, 500));
    assert.equal(saved.filter(s => s.id === 'np_1').length, 0);
    assert.equal(held.length, 3);
    assert.ok(held.some(h => /amount 500/.test(h.why)) && held.some(h => /unknown receiving account/.test(h.why)));
  });

  await t.test('the owner comes from our checkout record, never from the payload customer', async () => {
    saved.length = 0;
    await reg('REF-OWNER', 'owner_1', '9000004');
    const raw = note('tx-own', '9000004', 1000, { customer: { name: 'attacker', email: 'user_attacker_chat@gmail.com', phone: '1', customer_id: 'attacker_chat' } });
    await post('/webhook/xixapay', raw, { xixapay: sign(raw) });
    assert.ok(await until(() => saved.filter(s => s.id === 'owner_1').length === 1));
    assert.equal(saved.filter(s => s.id === 'attacker_chat').length, 0);
  });

  await t.test('/api/payment/verify reports unknown, pending, expired, then paid (and never credits itself)', async () => {
    saved.length = 0;
    assert.equal((await get('/api/payment/verify/NOPE')).status, 'unknown');
    await reg('REF-V', 'web_payer', '9000005');
    const p1 = await get('/api/payment/verify/REF-V');
    assert.equal(p1.success, false); assert.equal(p1.status, 'pending');
    assert.equal(saved.filter(s => s.id === 'web_payer').length, 0);
    await reg('REF-EXP', 'web_payer2', '9000006', { expiresAt: Date.now() - 1000 });
    assert.equal((await get('/api/payment/verify/REF-EXP')).status, 'expired');
    const raw = note('tx-v', '9000005');
    await post('/webhook/xixapay', raw, { xixapay: sign(raw) });
    assert.ok(await until(() => saved.filter(s => s.id === 'web_payer').length === 1));
    const paid = await get('/api/payment/verify/REF-V');
    assert.equal(paid.success, true); assert.equal(paid.status, 'paid'); assert.equal(paid.alreadyCredited, true);
    assert.equal(paid.amount, 1000);
    assert.equal(saved.filter(s => s.id === 'web_payer').length, 1);
  });

  await t.test('one payment reported by webhook + verify + retries grants exactly 7 days in total', async () => {
    saved.length = 0; db.subCache.delete('haley_like');
    await reg('REF-ONE-WEEK', 'haley_like', '9000007');
    const raw = note('tx-w', '9000007');
    const t0 = Date.now();
    await post('/webhook/xixapay', raw, { xixapay: sign(raw) });
    await get('/api/payment/verify/REF-ONE-WEEK');
    await post('/webhook/xixapay', raw, { xixapay: sign(raw) });
    await get('/api/payment/verify/REF-ONE-WEEK');
    await new Promise(r => setTimeout(r, 400));
    const mine = saved.filter(s => s.id === 'haley_like');
    assert.equal(mine.length, 1);
    const days = (mine[0].expiresAt - t0) / 86400000;
    assert.ok(days > 6.99 && days < 7.01, `expected 7 days, got ${days}`);
  });

  await t.test('/api/generate requires a subscription and does not run the generator', async () => {
    const r = await realFetch(`http://localhost:${PORT}/api/generate`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sport: 'football', userId: 'not_subscribed_user' })
    }).then(async x => ({ status: x.status, json: await x.json() }));
    assert.equal(r.status, 403);
    assert.equal(r.json.code, 'subscription_required');
  });
});
