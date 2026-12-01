'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

process.env.MONGODB_URI = 'mongodb://127.0.0.1:1/test';
process.env.PAID_REFS_FILE = path.join(os.tmpdir(), `paid_refs_xp_${process.pid}.json`);
process.env.CHECKOUTS_FILE = path.join(os.tmpdir(), `checkouts_xp_${process.pid}.json`);
process.env.XIXAPAY_API_KEY = 'api_key_unit';
process.env.XIXAPAY_SECRET_KEY = 'secret_unit';
process.env.XIXAPAY_BUSINESS_ID = 'biz_unit';

const { verifyXixapayWebhook, parseXixapayNotification, createXixapayAccount, getXixapayConfig, resetXixapayConfigCache, webhookSecret } = require('../src/xixapay');
const db = require('../src/db');

const SECRET = 'whsec_test';
const RAW = '{"notification_status":"payment_successful","transaction_id":"T1","amount_paid":1000}';
const hmac = (raw, secret = SECRET) => crypto.createHmac('sha256', secret).update(raw).digest('hex');

test('webhook signature: valid (string and Buffer body)', () => {
  assert.equal(verifyXixapayWebhook(RAW, hmac(RAW), SECRET), true);
  assert.equal(verifyXixapayWebhook(Buffer.from(RAW), hmac(RAW), SECRET), true);
  assert.equal(verifyXixapayWebhook(RAW, hmac(RAW).toUpperCase(), SECRET), true); // hex case does not matter
});

test('webhook signature: wrong secret, tampered body, missing header or secret', () => {
  assert.equal(verifyXixapayWebhook(RAW, hmac(RAW, 'other'), SECRET), false);
  assert.equal(verifyXixapayWebhook(RAW.replace('1000', '9999'), hmac(RAW), SECRET), false);
  assert.equal(verifyXixapayWebhook(RAW + ' ', hmac(RAW), SECRET), false);
  assert.equal(verifyXixapayWebhook(RAW, undefined, SECRET), false);
  assert.equal(verifyXixapayWebhook(RAW, 'abc', SECRET), false);
  assert.equal(verifyXixapayWebhook(RAW, hmac(RAW), ''), false);
});

test('notification parsing: only a successful payment is ok', () => {
  const good = parseXixapayNotification({
    notification_status: 'payment_successful', transaction_status: 'success', transaction_id: 'T9',
    amount_paid: 1000, receiver: { account_number: '123' }, sender: { name: 'Ada' }
  });
  assert.equal(good.ok, true);
  assert.equal(good.transactionId, 'T9'); assert.equal(good.amount, 1000); assert.equal(good.accountNumber, '123');
  assert.equal(parseXixapayNotification({ notification_status: 'payment_failed', transaction_status: 'failed' }).ok, false);
  assert.equal(parseXixapayNotification({ notification_status: 'payment_successful', transaction_status: 'pending' }).ok, false);
  assert.equal(parseXixapayNotification(null).ok, false);
});

test('config falls back to env when the database has no settings document', async () => {
  resetXixapayConfigCache();
  const c = await getXixapayConfig();
  assert.equal(c.apiKey, 'api_key_unit');
  assert.equal(c.secretKey, 'secret_unit');
  assert.equal(c.businessId, 'biz_unit');
  assert.equal(c.bankCode, '100004');
  assert.equal(c.phone, '08137411338');
  assert.equal(c.source, 'env');
  assert.equal(await webhookSecret(), 'secret_unit');
});

test('create account: sends the fixed phone, OPay code, dynamic type and naira amount; stores the checkout', async () => {
  const realFetch = global.fetch;
  let seen = null;
  global.fetch = async (url, opts) => {
    seen = { url: String(url), opts, body: JSON.parse(opts.body) };
    return { ok: true, status: 200, json: async () => ({ status: 'success', bankAccounts: [{ accountNumber: '8012345678', accountName: 'Subwallet Telecom Limited', bankName: 'OPAY', bankCode: '100004' }] }) };
  };
  try {
    const r = await createXixapayAccount('555', 'ada@example.com');
    assert.equal(r.ok, true);
    assert.equal(seen.url, 'https://api.xixapay.com/api/v1/createVirtualAccount');
    assert.equal(seen.opts.method, 'POST');
    assert.equal(seen.opts.headers.authorization, 'Bearer secret_unit');
    assert.equal(seen.opts.headers['api-key'], 'api_key_unit');
    assert.equal(seen.body.phoneNumber, '08137411338');
    assert.deepEqual(seen.body.bankCode, ['100004']);
    assert.equal(seen.body.accountType, 'dynamic');
    assert.equal(seen.body.businessId, 'biz_unit');
    assert.equal(seen.body.amount, 1000);
    assert.equal(seen.body.externalReference, r.reference);
    assert.equal(r.virtualAccount.accountNumber, '8012345678');
    assert.equal(r.virtualAccount.accountName, 'Subwallet Telecom Limited');
    const stored = await db.getCheckoutByAccount('8012345678');
    assert.equal(stored.ref, r.reference);
    assert.equal(stored.chatId, '555');
    assert.equal(stored.expectedAmount, 1000);
  } finally { global.fetch = realFetch; }
});

test('create account: provider error or missing account is a clean failure', async () => {
  const realFetch = global.fetch;
  global.fetch = async () => ({ ok: false, status: 400, json: async () => ({ status: 'error', message: 'bad business id' }) });
  try {
    const r = await createXixapayAccount('556', 'b@example.com');
    assert.equal(r.ok, false);
    assert.match(r.err, /bad business id/);
  } finally { global.fetch = realFetch; }
});
