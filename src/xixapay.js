'use strict';
const crypto = require('crypto');
const { CFG } = require('./config');
const db = require('./db');
const { fetchDashboardXixapayConfig, isEnabled: dashboardEnabled } = require('./dashboard-client');

// Credentials are owned by the dashboard (it encrypts/decrypts them). This backend pulls them over a signed
// request when it needs them and keeps them in memory only. Resolution per field: dashboard -> XIXAPAY_* env.
const FRESH_MS = 60 * 1000;          // reuse a successful load for 1 minute
const STALE_MS = 60 * 60 * 1000;     // if the dashboard is down, keep using the last good load for up to 1 hour
const RETRY_BACKOFF_MS = 10 * 1000;  // do not hammer a dashboard that is down

let now = () => Date.now();
let cache = { at: 0, value: null, nextTry: 0 };
let inflight = null;

const str = (v) => (v == null ? '' : String(v).trim());
const pick = (primary, fallback) => str(primary) || str(fallback);

function build(x, source) {
  const d = x || {};
  return {
    apiUrl: (pick(d.apiUrl, CFG.XIXAPAY_API_URL) || 'https://api.xixapay.com').replace(/\/+$/, ''),
    apiKey: pick(d.apiKey, CFG.XIXAPAY_API_KEY),
    secretKey: pick(d.secretKey, CFG.XIXAPAY_SECRET_KEY),
    webhookSecret: pick(d.webhookSecret, CFG.XIXAPAY_WEBHOOK_SECRET),
    businessId: pick(d.businessId, CFG.XIXAPAY_BUSINESS_ID),
    bankCode: pick(d.bankCode, CFG.XIXAPAY_BANK_CODE) || '100004',
    phone: pick(d.phone, CFG.XIXAPAY_PHONE) || '08137411338',
    accountName: pick(d.accountName, CFG.XIXAPAY_ACCOUNT_NAME) || 'Subwallet Telecom Limited',
    ttlMin: Number(d.ttlMin) > 0 ? Number(d.ttlMin) : (Number(CFG.XIXAPAY_ACCOUNT_TTL_MIN) || 60),
    source,
    unavailable: false
  };
}

async function load() {
  if (!dashboardEnabled()) {
    // No dashboard configured: environment only.
    cache = { at: now(), value: build(null, 'env'), nextTry: 0 };
    return cache.value;
  }
  const res = await fetchDashboardXixapayConfig();
  if (res.ok) {
    const cfg = res.configured ? build(res.xixapay, 'dashboard') : build(null, 'env');
    cache = { at: now(), value: cfg, nextTry: 0 };
    return cfg;
  }
  console.warn('xixapay config: ' + res.err);
  const age = cache.value ? now() - cache.at : Infinity;
  cache.nextTry = now() + RETRY_BACKOFF_MS;
  if (cache.value && age < STALE_MS) {
    return { ...cache.value, source: 'cache-stale' };
  }
  // Dashboard unavailable and nothing cached: use the environment if it holds credentials, else flag unavailable.
  const envCfg = build(null, 'env');
  if (envCfg.apiKey && envCfg.secretKey) return envCfg;
  return { ...envCfg, unavailable: true };
}

/**
 * Resolved Xixapay settings: { apiUrl, apiKey, secretKey, webhookSecret, businessId, bankCode, phone, accountName,
 * ttlMin, source: 'dashboard'|'env'|'cache-stale', unavailable }. Concurrent callers share one dashboard request.
 */
async function getXixapayConfig() {
  const t = now();
  if (cache.value && t - cache.at < FRESH_MS) return cache.value;
  if (cache.value && t < cache.nextTry && t - cache.at < STALE_MS) return { ...cache.value, source: 'cache-stale' };
  if (!inflight) inflight = load().finally(() => { inflight = null; });
  return inflight;
}

/** Drop the cached settings (tests / after a known change). */
function resetXixapayConfigCache() { cache = { at: 0, value: null, nextTry: 0 }; inflight = null; }
/** Test hook: replace the clock. */
function _setClock(fn) { now = fn || (() => Date.now()); }

/** Secret used to verify webhooks (falls back to the API secret key). Empty string when unknown. */
async function webhookSecret() {
  const c = await getXixapayConfig();
  return c.webhookSecret || c.secretKey || '';
}

/**
 * Create a dynamic virtual account for one payment.
 * Endpoint: POST /api/v1/createVirtualAccount  (amount is in naira, per Xixapay's examples)
 * Returns { ok, reference, amount, virtualAccount: { bankName, accountNumber, accountName, expiresAt } }.
 */
async function createXixapayAccount(chatId, email = null) {
  const X = await getXixapayConfig();
  if (!X.apiKey || !X.secretKey || !X.businessId) {
    return { ok: false, err: X.unavailable ? 'Payment settings are temporarily unavailable. Please try again shortly or use bank transfer.' : 'Xixapay is not configured yet. An admin must add the API key, secret key and business id in the dashboard settings.' };
  }
  const amount = Number(CFG.SUB_PRICE);
  if (!Number.isFinite(amount) || amount <= 0) return { ok: false, err: 'SUB_PRICE is invalid' };

  const userEmail = email || `user_${chatId}@gmail.com`;
  const safeId = String(chatId).replace(/[^A-Za-z0-9._:-]/g, '');
  const reference = `VIP-${safeId}-${Date.now()}`.slice(0, 100);

  const body = {
    email: userEmail,
    name: (userEmail.split('@')[0] || 'VIP Customer').slice(0, 60),
    phoneNumber: X.phone,
    bankCode: [String(X.bankCode)],
    businessId: X.businessId,
    accountType: 'dynamic',
    amount,
    externalReference: reference
  };

  try {
    const r = await fetch(`${X.apiUrl}/api/v1/createVirtualAccount`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${X.secretKey}`,
        'api-key': X.apiKey,
        'content-type': 'application/json'
      },
      body: JSON.stringify(body)
    });
    const j = await r.json().catch(() => ({}));
    const acct = Array.isArray(j.bankAccounts) ? j.bankAccounts[0] : null;
    if (r.ok && acct && acct.accountNumber) {
      const expiresAt = Date.now() + Math.max(1, X.ttlMin) * 60000;
      const virtualAccount = {
        bankName: acct.bankName || 'OPay',
        accountNumber: String(acct.accountNumber),
        accountName: acct.accountName || X.accountName,
        expiresAt: new Date(expiresAt).toISOString()
      };
      await db.registerCheckout(reference, chatId, {
        expectedAmount: amount,
        days: Number(CFG.SUB_DAYS),
        accountNumber: virtualAccount.accountNumber,
        expiresAt
      });
      return { ok: true, reference, amount, virtualAccount };
    }
    console.error(`xixapay: POST ${X.apiUrl}/api/v1/createVirtualAccount failed with HTTP ${r.status}`);
    return { ok: false, err: j.message || j.error || `Xixapay returned HTTP ${r.status}`, raw: j };
  } catch (e) {
    return { ok: false, err: e.message };
  }
}

/** HMAC-SHA256 (hex) of the RAW webhook body vs the `xixapay` header, constant-time. */
function verifyXixapayWebhook(rawBody, header, secret) {
  if (!secret || !header) return false;
  try {
    const raw = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody), 'utf8');
    const expected = crypto.createHmac('sha256', secret).update(raw).digest('hex');
    const given = String(header).trim().toLowerCase();
    if (expected.length !== given.length) return false;
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(given));
  } catch (_) {
    return false;
  }
}

/** Reads a (verified) notification. ok only for a successful payment. */
function parseXixapayNotification(obj) {
  const n = obj || {};
  const ok = n.notification_status === 'payment_successful' && n.transaction_status === 'success';
  return {
    ok,
    status: n.notification_status || n.transaction_status || 'unknown',
    transactionId: n.transaction_id ? String(n.transaction_id) : null,
    amount: Number(n.amount_paid),
    accountNumber: n.receiver && n.receiver.account_number ? String(n.receiver.account_number) : null,
    senderName: (n.sender && n.sender.name) || null
  };
}

module.exports = { getXixapayConfig, resetXixapayConfigCache, _setClock, webhookSecret, createXixapayAccount, verifyXixapayWebhook, parseXixapayNotification };
