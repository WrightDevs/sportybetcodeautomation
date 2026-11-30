'use strict';
const crypto = require('crypto');
const { CFG } = require('./config');
const { registerCheckout, getCheckout } = require('./db');

// RESIV statuses where money arrived but not as expected. Never fulfil these; staff review them.
const HELD_STATUSES = new Set(['underpaid', 'overpaid', 'late', 'needs_review']);

function baseUrl() {
  return String(CFG.RESIV_API_URL || 'https://api.resiv.cc/api/v1').replace(/\/+$/, '');
}

/** Naira (may be fractional config input) -> integer kobo. The only place naira becomes kobo. */
function nairaToKobo(naira) {
  return Math.round(Number(naira) * 100);
}

function koboToNaira(kobo) {
  return Number(kobo) / 100;
}

function errMessage(j, fallback) {
  const e = j && j.error;
  if (e && e.message) return e.requestId ? `${e.message} (${e.code || 'error'}, ${e.requestId})` : e.message;
  return fallback;
}

/**
 * Create a RESIV payment. Endpoint: POST /payments
 * Returns { ok, reference, checkout_url, amountKobo, amount (naira), expiresAt, data }.
 */
async function createResivPayment(chatId, email = null) {
  if (!CFG.RESIV_SECRET_KEY) {
    return { ok: false, err: 'RESIV secret key (RESIV_SECRET_KEY) is not set in the environment' };
  }
  const userEmail = email || `user_${chatId}@gmail.com`;
  // Allowed reference chars: letters, numbers, . _ : - (max 100)
  const safeId = String(chatId).replace(/[^A-Za-z0-9._:-]/g, '');
  const reference = `VIP-${safeId}-${Date.now()}`.slice(0, 100);
  const amountKobo = nairaToKobo(CFG.SUB_PRICE);
  if (!Number.isInteger(amountKobo) || amountKobo <= 0) {
    return { ok: false, err: 'SUB_PRICE is invalid' };
  }

  const body = {
    amount: amountKobo,
    reference,
    customer: { name: userEmail.split('@')[0] || 'VIP Customer', email: userEmail },
    description: `SportyBet Codes VIP (${CFG.SUB_DAYS} Days)`,
    metadata: { chatId: String(chatId), days: Number(CFG.SUB_DAYS) }
  };
  if (CFG.RESIV_RETURN_URL) body.return_url = CFG.RESIV_RETURN_URL;

  try {
    const r = await fetch(`${baseUrl()}/payments`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${CFG.RESIV_SECRET_KEY}`,
        'content-type': 'application/json',
        'idempotency-key': reference
      },
      body: JSON.stringify(body)
    });
    const j = await r.json().catch(() => ({}));
    if (j.success && j.data && j.data.checkout_url) {
      // Remember who this checkout was issued to and exactly what it should cost.
      try { await registerCheckout(reference, chatId, { expectedKobo: amountKobo, days: Number(CFG.SUB_DAYS) }); } catch (_) {}
      return {
        ok: true,
        reference,
        checkout_url: j.data.checkout_url,
        amountKobo,
        amount: koboToNaira(amountKobo),
        expiresAt: j.data.expires_at || null,
        data: j.data
      };
    }
    // Log where we called (never the key) so a wrong RESIV_API_URL is easy to spot in server logs.
    console.error(`resiv: POST ${baseUrl()}/payments failed with HTTP ${r.status}`);
    return { ok: false, err: errMessage(j, 'Failed to create RESIV payment'), raw: j };
  } catch (e) {
    return { ok: false, err: e.message };
  }
}

/** Fetch a payment. Endpoint: GET /payments/{reference} */
async function getResivPayment(reference) {
  if (!reference) return { ok: false, err: 'Reference is required' };
  if (!CFG.RESIV_SECRET_KEY) return { ok: false, err: 'RESIV_SECRET_KEY is not configured' };
  try {
    const r = await fetch(`${baseUrl()}/payments/${encodeURIComponent(String(reference).trim())}`, {
      headers: { authorization: `Bearer ${CFG.RESIV_SECRET_KEY}` }
    });
    const j = await r.json().catch(() => ({}));
    if (j.success && j.data) return { ok: true, data: j.data };
    return { ok: false, err: errMessage(j, `RESIV returned HTTP ${r.status}`), httpStatus: r.status };
  } catch (e) {
    return { ok: false, err: e.message };
  }
}

/**
 * Server-side check before fulfilling. paid === true only when status is "succeeded" AND
 * amount_paid equals the amount we issued the checkout for.
 */
async function verifyResivPayment(reference, expectedKobo) {
  const ref = String(reference || '').trim();
  const got = await getResivPayment(ref);
  if (!got.ok) return { ok: false, status: 'unknown', err: got.err };
  const d = got.data;
  const status = String(d.status || '').toLowerCase();

  if (HELD_STATUSES.has(status)) {
    return { ok: false, status, held: true, err: 'Payment received but is held for review. Do not pay again.', data: d };
  }
  if (status !== 'succeeded') {
    return { ok: false, status: status || 'pending', err: `Payment status is '${status || 'pending'}'`, data: d };
  }

  const issued = await getCheckout(ref);
  let expected = Number.isInteger(expectedKobo) ? expectedKobo : (issued && issued.expectedKobo);
  if (!Number.isInteger(expected)) expected = nairaToKobo(CFG.SUB_PRICE);
  if (d.amount_paid !== expected) {
    return { ok: false, status: 'amount_mismatch', err: `Amount paid (${d.amount_paid}) does not match expected (${expected})`, data: d };
  }

  const chatId = (issued && issued.chatId) || (d.metadata && d.metadata.chatId) || null;
  const days = Number((issued && issued.days) || (d.metadata && d.metadata.days)) || CFG.SUB_DAYS;
  return {
    ok: true,
    status: 'paid',
    reference: ref,
    chatId,
    days,
    amount: koboToNaira(d.amount_paid),
    amountKobo: d.amount_paid,
    paidAt: d.paid_at ? Date.parse(d.paid_at) || Date.now() : Date.now(),
    data: d
  };
}

/**
 * Verify X-Resiv-Signature ("t=<unix>,v1=<hex>") over the RAW body.
 * HMAC-SHA256 of "<t>.<raw body>", constant-time compare, 5 minute tolerance.
 */
function verifyResivWebhook(rawBody, header, secret, toleranceSeconds = 300, nowMs = Date.now()) {
  if (!secret || !header) return false;
  try {
    const parts = {};
    for (const p of String(header).split(',')) {
      const i = p.indexOf('=');
      if (i > 0) parts[p.slice(0, i).trim()] = p.slice(i + 1).trim();
    }
    const t = Number(parts.t);
    if (!Number.isInteger(t) || Math.abs(nowMs / 1000 - t) > toleranceSeconds) return false;
    const raw = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody), 'utf8');
    const expected = crypto.createHmac('sha256', secret).update(Buffer.concat([Buffer.from(t + '.'), raw])).digest('hex');
    const given = String(parts.v1 || '');
    if (expected.length !== given.length) return false;
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(given));
  } catch (_) {
    return false;
  }
}

/** Checks the ?sig on the return redirect. Informational only: it is NOT proof of payment. */
function verifyResivReturnSig(reference, status, sig, secret) {
  if (!secret || !sig) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${reference}.${status}`).digest('hex');
  const given = String(sig);
  return expected.length === given.length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(given));
}

module.exports = {
  HELD_STATUSES,
  nairaToKobo,
  koboToNaira,
  createResivPayment,
  getResivPayment,
  verifyResivPayment,
  verifyResivWebhook,
  verifyResivReturnSig
};
