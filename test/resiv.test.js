'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

process.env.MONGODB_URI = 'mongodb://127.0.0.1:1/test';
process.env.PAID_REFS_FILE = path.join(os.tmpdir(), `paid_refs_resiv_${process.pid}.json`);
process.env.CHECKOUTS_FILE = path.join(os.tmpdir(), `checkouts_resiv_${process.pid}.json`);

const { verifyResivWebhook, verifyResivReturnSig, nairaToKobo } = require('../src/resiv');

const SECRET = 'whsec_test';
const now = () => Math.floor(Date.now() / 1000);
const header = (raw, t = now(), secret = SECRET) =>
  `t=${t},v1=${crypto.createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex')}`;
const RAW = '{"id":"evt_1","type":"payment.success","data":{"object":{"reference":"order-1"}}}';

test('webhook signature: valid (string and Buffer body)', () => {
  assert.equal(verifyResivWebhook(RAW, header(RAW), SECRET), true);
  assert.equal(verifyResivWebhook(Buffer.from(RAW), header(RAW), SECRET), true);
});

test('webhook signature: wrong secret', () => {
  assert.equal(verifyResivWebhook(RAW, header(RAW, now(), 'other'), SECRET), false);
});

test('webhook signature: old (and far-future) timestamp is rejected, 4 min is accepted', () => {
  assert.equal(verifyResivWebhook(RAW, header(RAW, now() - 301), SECRET), false);
  assert.equal(verifyResivWebhook(RAW, header(RAW, now() + 301), SECRET), false);
  assert.equal(verifyResivWebhook(RAW, header(RAW, now() - 240), SECRET), true);
});

test('webhook signature: tampered body', () => {
  const h = header(RAW);
  assert.equal(verifyResivWebhook(RAW.replace('order-1', 'order-2'), h, SECRET), false);
  assert.equal(verifyResivWebhook(RAW + ' ', h, SECRET), false);
});

test('webhook signature: missing/malformed header or secret', () => {
  assert.equal(verifyResivWebhook(RAW, undefined, SECRET), false);
  assert.equal(verifyResivWebhook(RAW, '', SECRET), false);
  assert.equal(verifyResivWebhook(RAW, 'garbage', SECRET), false);
  assert.equal(verifyResivWebhook(RAW, `t=${now()},v1=abc`, SECRET), false);
  assert.equal(verifyResivWebhook(RAW, header(RAW), ''), false);
});

test('return signature check', () => {
  const sig = crypto.createHmac('sha256', 'rs').update('order-1.success').digest('hex');
  assert.equal(verifyResivReturnSig('order-1', 'success', sig, 'rs'), true);
  assert.equal(verifyResivReturnSig('order-1', 'failed', sig, 'rs'), false);
  assert.equal(verifyResivReturnSig('order-1', 'success', 'bad', 'rs'), false);
});

test('naira converts to integer kobo', () => {
  assert.equal(nairaToKobo(15000), 1500000);
  assert.equal(nairaToKobo(1000), 100000);
  assert.ok(Number.isInteger(nairaToKobo(10.1)));
});
