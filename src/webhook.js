'use strict';
const http = require('http');
const crypto = require('crypto');
const { CFG } = require('./config');
const { createXixapayAccount, verifyXixapayWebhook, parseXixapayNotification, webhookSecret, getXixapayConfig } = require('./xixapay');
const { addSubscription, creditPaymentOnce, getSubscription, isSubscribed } = require('./subs');
const { verifyServiceBody } = require('./dashboard-client');
const { grantDays, subscriptionView } = require('./grants');
const { getSubscriber, findUser, getCheckout, getCheckoutByAccount, isPaymentRefClaimed, claimPaymentRef, releasePaymentRef } = require('./db');
const { getGlobalStats, getUserStats, loadSlips } = require('./tracker');
const { generate } = require('./run');
const { resolveTiers } = require('./selection/football');
const { PRESETS } = require('./presets');
const { API, HDR, get } = require('./api');
const {
  scanQuestSpecial,
  startSession: startQuestSpecialSession,
  stopSession: stopQuestSpecialSession,
  getStatus: getQuestSpecialStatus,
  getDailyCount: getQuestSpecialDailyCount,
  getLastNoSafe,
  MAX_DAILY: QUEST_SPECIAL_MAX_DAILY
} = require('./quest-special');

// Subscription check that also resolves linked ids (email / _id / username / telegramId) through the database.
async function hasActiveSubscription(userId) {
  const id = String(userId || '').trim();
  if (!id) return false;
  if (isSubscribed(id)) return true;
  try {
    const deep = await getSubscriber(id);
    return !!(deep && Number(deep.expiresAt) > Date.now());
  } catch (_) {
    return false;
  }
}

// In-memory cache & concurrency lock for web generation
let isGenerating = false;
const codeCache = new Map(); // sport -> { data, timestamp }

/**
 * Verify Telegram Login Widget, Mini App initData, or OpenID Connect token
 */
function verifyTelegramAuth(data, botToken, maxAgeSec = 86400) {
  if (!data) return { ok: false, error: 'Missing Telegram authentication payload' };

  // 1. Telegram Mini App initData (passed as { initData: "..." } or raw string)
  let authData = { ...data };
  if (typeof data === 'string' || data.initData) {
    const raw = typeof data === 'string' ? data : data.initData;
    const params = new URLSearchParams(raw);
    authData = {};
    for (const [k, v] of params.entries()) {
      authData[k] = v;
    }
    if (authData.hash) {
      const secret = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
      const { hash, ...fields } = authData;
      const checkString = Object.keys(fields).sort().map(k => `${k}=${fields[k]}`).join('\n');
      const expectedHash = crypto.createHmac('sha256', secret).update(checkString).digest('hex');
      const a = Buffer.from(expectedHash, 'utf8');
      const b = Buffer.from(String(hash).trim(), 'utf8');
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
        let userObj = {};
        try { userObj = JSON.parse(authData.user || '{}'); } catch (_) {}
        return { ok: true, user: { ...authData, ...userObj } };
      }
    }
  }

  // 2. Telegram OpenID Connect / JS SDK (id_token JWT)
  if (authData.id_token && typeof authData.id_token === 'string') {
    try {
      const parts = authData.id_token.split('.');
      if (parts.length === 3) {
        const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
        if (payload && payload.id) {
          if (payload.exp && Date.now() / 1000 > payload.exp) {
            return { ok: false, error: 'Telegram ID token expired' };
          }
          return {
            ok: true,
            user: {
              id: payload.id,
              first_name: payload.given_name || payload.name || '',
              last_name: payload.family_name || '',
              username: payload.preferred_username || '',
              photo_url: payload.picture || '',
              phone_number: payload.phone_number || '',
              auth_date: payload.iat || Math.floor(Date.now() / 1000)
            }
          };
        }
      }
    } catch (_) {}
  }

  // 3. Classic Telegram Login Widget (HMAC-SHA256 with SHA256(botToken))
  if (authData.hash && authData.auth_date) {
    const authTime = Number(authData.auth_date);
    if (Math.abs(Date.now() / 1000 - authTime) > maxAgeSec) {
      return { ok: false, error: 'Auth date expired (older than 24 hours)' };
    }

    const { hash, ...fields } = authData;
    const checkString = Object.keys(fields)
      .sort()
      .map(k => `${k}=${fields[k]}`)
      .join('\n');

    const secret = crypto.createHash('sha256').update(botToken).digest();
    const expectedHash = crypto.createHmac('sha256', secret).update(checkString).digest('hex');

    const a = Buffer.from(expectedHash, 'utf8');
    const b = Buffer.from(String(hash).trim(), 'utf8');
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      return { ok: true, user: fields };
    }
    return { ok: false, error: 'Invalid Telegram cryptographic signature' };
  }

  return { ok: false, error: 'Missing Telegram hash or id_token' };
}

/**
 * Exchange Telegram OAuth2 Authorization Code using Client ID and Client Secret
 * Endpoint: https://oauth.telegram.org/token
 */
async function exchangeTelegramCode(code, redirectUri, clientId, clientSecret) {
  if (!code) return { ok: false, error: 'Authorization code is required' };
  const cId = clientId || CFG.TG_CLIENT_ID;
  const cSec = clientSecret || CFG.TG_CLIENT_SECRET;

  if (!cId || !cSec) {
    return {
      ok: false,
      error: 'Telegram Client ID or Client Secret not configured. Set TELEGRAM_CLIENT_SECRET in .env or Render Environment.'
    };
  }

  try {
    const params = new URLSearchParams({
      grant_type: 'authorization_code',
      code: String(code).trim(),
      client_id: String(cId).trim(),
      client_secret: String(cSec).trim(),
      redirect_uri: String(redirectUri || '').trim()
    });

    const resp = await fetch('https://oauth.telegram.org/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString()
    });

    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data.id_token) {
      return {
        ok: false,
        error: data.error_description || data.error || `Telegram token exchange failed (HTTP ${resp.status})`
      };
    }

    const parts = String(data.id_token).split('.');
    if (parts.length !== 3) {
      return { ok: false, error: 'Malformed id_token received from Telegram' };
    }

    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return {
      ok: true,
      tokens: data,
      user: {
        id: payload.id || payload.sub,
        first_name: payload.given_name || payload.name || '',
        last_name: payload.family_name || '',
        username: payload.preferred_username || '',
        photo_url: payload.picture || '',
        phone_number: payload.phone_number || '',
        auth_date: payload.iat || Math.floor(Date.now() / 1000)
      }
    };
  } catch (err) {
    return { ok: false, error: 'Failed to communicate with Telegram OAuth: ' + err.message };
  }
}

const GRANT_PATH = '/api/admin/subscription/grant';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const grantHits = new Map(); // ip -> request timestamps (30 per minute)
function grantRateLimited(ip) {
  const now = Date.now();
  const arr = (grantHits.get(ip) || []).filter((x) => now - x < 60000);
  arr.push(now);
  grantHits.set(ip, arr);
  if (grantHits.size > 5000) for (const [k, v] of grantHits) if (!v.some((x) => now - x < 60000)) grantHits.delete(k);
  return arr.length > 30;
}

function validateGrant(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return 'Invalid body';
  if (typeof b.userId !== 'string' || !b.userId.trim() || b.userId.length > 128) return 'userId is required';
  if (b.telegramId != null && b.telegramId !== '' && !/^\d{1,20}$/.test(String(b.telegramId))) return 'telegramId must be numeric';
  if (typeof b.days !== 'number' || !Number.isInteger(b.days) || b.days < 1 || b.days > 365) return 'days must be an integer from 1 to 365';
  if (b.reason != null && (typeof b.reason !== 'string' || b.reason.length > 200)) return 'reason must be a string of at most 200 characters';
  if (typeof b.grantedBy !== 'string' || !b.grantedBy.trim() || b.grantedBy.length > 200) return 'grantedBy is required';
  if (typeof b.idempotencyKey !== 'string' || !UUID_RE.test(b.idempotencyKey)) return 'idempotencyKey must be a UUID';
  return null;
}

// Server-to-server only: no CORS headers are ever set on this route.
function handleAdminGrant(req, res, onGrant) {
  const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
  const secret = String(CFG.SERVICE_SHARED_SECRET || '');
  if (secret.length < 32) return send(503, { success: false, error: 'Not available' });
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || 'unknown';
  if (grantRateLimited(ip)) return send(429, { success: false, error: 'Too many requests' });

  const chunks = [];
  let size = 0;
  let tooBig = false;
  req.on('data', (c) => { size += c.length; if (size > 10240) { tooBig = true; } else chunks.push(c); });
  req.on('end', async () => {
    if (tooBig) return send(400, { success: false, error: 'Body too large' });
    const raw = Buffer.concat(chunks);
    if (!verifyServiceBody(secret, req.headers['x-service-signature'], 'POST', GRANT_PATH, raw)) return send(401, { success: false });
    let body;
    try { body = JSON.parse(raw.toString('utf8')); } catch (_) { return send(400, { success: false, error: 'Invalid JSON' }); }
    const bad = validateGrant(body);
    if (bad) return send(400, { success: false, error: bad });
    const out = await grantDays(body, { notify: onGrant });
    send(out.status, out.body);
  });
  req.on('error', () => {});
}

function startWebhookServer(onPaymentActivated, onPaymentHeld, onGrant) {
  const port = CFG.WEBHOOK_PORT || 3000;

  const server = http.createServer((req, res) => {
    if (String(req.url).split('?')[0] === GRANT_PATH) {
      if (req.method !== 'POST') { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end('{"error":"Not found"}'); }
      return handleAdminGrant(req, res, onGrant);
    }

    // CORS headers for web client (e.g. Next.js on Vercel)
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }

    // Health check
    if (req.method === 'GET' && (req.url === '/' || req.url === '/ping' || req.url === '/health')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ status: 'ok', service: 'xixapay-webhook-v1', port }));
    }

    // Analytics API for Next.js Landing Page: GET /api/analytics/global
    if (req.method === 'GET' && req.url === '/api/analytics/global') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, data: getGlobalStats() }));
    }

    // Analytics API for Next.js User Dashboard: GET /api/analytics/user/:userId
    if (req.method === 'GET' && req.url.startsWith('/api/analytics/user/')) {
      const userId = decodeURIComponent(req.url.slice('/api/analytics/user/'.length).split('?')[0]);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, data: getUserStats(userId) }));
    }

    // Slips API: GET /api/slips/latest
    if (req.method === 'GET' && req.url.startsWith('/api/slips/latest')) {
      const slips = loadSlips().slice(0, 20);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, data: slips }));
    }

    // Available Sports API: GET /api/sports
    if (req.method === 'GET' && (req.url === '/api/sports' || req.url === '/api/presets')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        success: true,
        sports: [
          { id: 'football', name: 'Football', icon: '⚽', desc: 'Real fixtures: pick a tier (Rookie, Hustler, High Roller, Legend, Tycoon or Moonshot) or get them all' },
          { id: 'efootball', name: 'eFootball', icon: '🕹', desc: 'In-play matches with 3+ margin after 40′' },
          { id: 'vfootball', name: 'vFootball', icon: '⚡', desc: 'Virtual football rapid 3-minute rounds' },
          { id: 'quest_special', name: 'Quest Special', icon: '🎯', desc: 'Live vFootball sniper: handicap-first safe selection at 40′ (half-time) and 80′ (full-time); Under / No GG only as a stricter fallback' }
        ]
      }));
    }

    // Telegram OpenID Connect Authorization Redirect: GET /api/auth/telegram/authorize
    if (req.method === 'GET' && req.url.startsWith('/api/auth/telegram/authorize')) {
      const u = new URL(req.url, 'http://localhost');
      const redirectUri = u.searchParams.get('redirect_uri') || u.searchParams.get('redirectUri') || '';
      const scope = u.searchParams.get('scope') || 'openid profile';
      const clientId = CFG.TG_CLIENT_ID;

      if (!clientId) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: 'Telegram Client ID is not configured' }));
      }

      const tgAuthUrl = `https://oauth.telegram.org/auth?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=${encodeURIComponent(scope)}`;
      res.writeHead(302, { Location: tgAuthUrl });
      return res.end();
    }

    // Telegram Login Authentication: POST /api/auth/telegram or /api/auth/telegram/token
    if (req.method === 'POST' && (req.url === '/api/auth/telegram' || req.url === '/api/auth/telegram/token')) {
      let bodyStr = '';
      req.on('data', chunk => {
        bodyStr += chunk.toString();
        if (bodyStr.length > 50000) req.connection.destroy();
      });
      req.on('end', async () => {
        let payload = {};
        try { payload = JSON.parse(bodyStr); } catch (_) {}

        let verification;
        if (payload.code) {
          // OpenID Connect code exchange using Client ID and Client Secret
          verification = await exchangeTelegramCode(
            payload.code,
            payload.redirect_uri || payload.redirectUri,
            payload.client_id || CFG.TG_CLIENT_ID,
            payload.client_secret || CFG.TG_CLIENT_SECRET
          );
        } else {
          verification = verifyTelegramAuth(payload, CFG.TG_TOKEN);
        }

        if (!verification.ok) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            success: false,
            error: verification.error || 'Invalid Telegram authentication'
          }));
        }

        const user = verification.user;
        const sub = getSubscription(user.id);

        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          success: true,
          tokens: verification.tokens || undefined,
          user: {
            id: String(user.id),
            firstName: user.first_name || user.firstName || user.given_name || user.name || '',
            lastName: user.last_name || user.lastName || user.family_name || '',
            username: user.username || user.preferred_username || '',
            photoUrl: user.photo_url || user.photoUrl || user.picture || '',
            phoneNumber: user.phone_number || user.phoneNumber || null,
            authDate: Number(user.auth_date) || Number(user.iat) || Math.floor(Date.now() / 1000)
          },
          subscription: {
            active: sub.active,
            isAdmin: !!sub.isAdmin,
            daysLeft: sub.daysLeft,
            expiresAt: sub.expiresAt || null,
            expDate: sub.expDate || null
          }
        }));
      });
      return;
    }

    // Subscription Status API: GET /api/subscription/:userId
    if (req.method === 'GET' && req.url.startsWith('/api/subscription/')) {
      const userId = decodeURIComponent(req.url.slice('/api/subscription/'.length).split('?')[0]);
      (async () => {
        const subscription = await subscriptionView(userId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true, userId, subscription }));
      })();
      return;
    }

    // Web Payment Checkout Initialization: POST /api/payment/initialize
    if (req.method === 'POST' && req.url === '/api/payment/initialize') {
      let bodyStr = '';
      req.on('data', chunk => {
        bodyStr += chunk.toString();
        if (bodyStr.length > 50000) req.connection.destroy();
      });
      req.on('end', async () => {
        let payload = {};
        try { payload = JSON.parse(bodyStr); } catch (_) {}

        const rawId = payload.telegramId || payload.chatId || payload.userId || payload.email;
        if (!rawId) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            success: false,
            error: 'User ID, Email, or Telegram ID is required to initialize payment'
          }));
        }

        const userDoc = await findUser(rawId);
        const effectiveChatId = userDoc?.telegramId || payload.telegramId || payload.chatId || payload.userId || rawId;
        const email = payload.email || userDoc?.email || `user_${effectiveChatId}@gmail.com`;
        const checkout = await createXixapayAccount(effectiveChatId, email);

        if (!checkout.ok) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            success: false,
            error: checkout.err || 'Failed to initialize payment checkout'
          }));
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          success: true,
          reference: checkout.reference,
          checkoutUrl: null, // no hosted page: show virtualAccount to the user
          amount: checkout.amount,
          virtualAccount: checkout.virtualAccount,
          expiresAt: checkout.virtualAccount.expiresAt
        }));
      });
      return;
    }

    // Web Payment Verification: GET /api/payment/verify/:reference
    if (req.method === 'GET' && req.url.startsWith('/api/payment/verify/')) {
      const ref = decodeURIComponent(req.url.slice('/api/payment/verify/'.length).split('?')[0]);
      (async () => {
        // Xixapay has no query API: the signed webhook is the only proof of payment, and it credits.
        // This endpoint just reports what that webhook has recorded.
        const checkout = await getCheckout(ref);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (!checkout) {
          return res.end(JSON.stringify({ success: false, status: 'unknown', message: 'Unknown payment reference' }));
        }
        if (await isPaymentRefClaimed(ref)) {
          return res.end(JSON.stringify({
            success: true,
            status: 'paid',
            chatId: checkout.chatId || null,
            reference: ref,
            amount: checkout.expectedAmount != null ? checkout.expectedAmount : CFG.SUB_PRICE,
            alreadyCredited: true
          }));
        }
        const expired = checkout.expiresAt && Date.now() > Number(checkout.expiresAt);
        return res.end(JSON.stringify({
          success: false,
          status: expired ? 'expired' : 'pending',
          expiresAt: checkout.expiresAt ? new Date(Number(checkout.expiresAt)).toISOString() : null,
          message: expired ? 'This account has expired. Start a new payment.' : 'Waiting for your transfer'
        }));
      })();
      return;
    }

    // Quest Special: Instant Live Scan GET /api/quest-special/scan
    if (req.method === 'GET' && (req.url === '/api/quest-special/scan' || req.url.startsWith('/api/quest-special/scan?'))) {
      (async () => {
        try {
          const urlObj = new URL(req.url, 'http://localhost');
          const mode = urlObj.searchParams.get('mode') || urlObj.searchParams.get('strategy') || 'any';
          const legs = Number(urlObj.searchParams.get('legs') || 1);
          const signal = await scanQuestSpecial('community', mode, legs);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          if (!signal) {
            return res.end(JSON.stringify({
              success: true,
              found: false,
              mode,
              legs,
              message: `No safe slip right now for the ${mode} criteria.`,
              noSafeSlip: getLastNoSafe('community')
            }));
          }
          return res.end(JSON.stringify({
            success: true,
            found: true,
            mode,
            legs,
            signal
          }));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ success: false, error: err.message }));
        }
      })();
      return;
    }

    // Quest Special: Start Background Session POST /api/quest-special/start
    if (req.method === 'POST' && req.url === '/api/quest-special/start') {
      let bodyStr = '';
      req.on('data', chunk => {
        bodyStr += chunk.toString();
        if (bodyStr.length > 50000) req.connection.destroy();
      });
      req.on('end', () => {
        let payload = {};
        try { payload = JSON.parse(bodyStr); } catch (_) {}
        const userId = String(payload.userId || payload.chatId || payload.telegramId || '').trim();
        const mode = String(payload.mode || payload.strategy || payload.marketPreference || 'any').toLowerCase().trim();
        const legs = Number(payload.legs || 1);

        if (!userId) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ success: false, error: 'userId is required' }));
        }

        if (!isSubscribed(userId)) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            success: false,
            error: 'VIP subscription required to activate Quest Special'
          }));
        }

        const started = startQuestSpecialSession(userId, { mode, legs });
        if (!started.ok) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ success: false, error: started.error }));
        }

        const status = getQuestSpecialStatus(userId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          success: true,
          userId,
          mode,
          legs: started.legs || legs,
          message: started.message,
          dailyUsed: status.dailyUsed,
          maxDaily: status.maxDaily,
          isUnlimited: status.isUnlimited
        }));
      });
      return;
    }

    // Quest Special: Check Status GET /api/quest-special/status/:userId
    if (req.method === 'GET' && req.url.startsWith('/api/quest-special/status/')) {
      const userId = decodeURIComponent(req.url.slice('/api/quest-special/status/'.length).split('?')[0]);
      const status = getQuestSpecialStatus(userId);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        success: true,
        userId,
        ...status
      }));
    }

    // Quest Special: Stop Session POST /api/quest-special/stop
    if (req.method === 'POST' && req.url === '/api/quest-special/stop') {
      let bodyStr = '';
      req.on('data', chunk => {
        bodyStr += chunk.toString();
        if (bodyStr.length > 50000) req.connection.destroy();
      });
      req.on('end', () => {
        let payload = {};
        try { payload = JSON.parse(bodyStr); } catch (_) {}
        const userId = String(payload.userId || payload.chatId || payload.telegramId || '').trim();

        if (!userId) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ success: false, error: 'userId is required' }));
        }

        const stopped = stopQuestSpecialSession(userId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          success: true,
          userId,
          stopped,
          message: stopped ? 'Quest Special stopped successfully' : 'No active session was running'
        }));
      });
      return;
    }

    // Code Generator API: GET or POST /api/generate
    if ((req.method === 'GET' || req.method === 'POST') && req.url.startsWith('/api/generate')) {
      const handleGenerate = async (params) => {
        const sportKey = String(params.sport || params.preset || 'football').toLowerCase();
        const userId = params.userId || params.email || 'web_user';
        const fresh = params.fresh === true || params.fresh === 'true';

        const preset = PRESETS[sportKey];
        if (!preset) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            success: false,
            error: `Invalid sport '${sportKey}'. Valid options: football, efootball, vfootball`
          }));
        }

        // VIP gate: generating codes requires an active subscription (any linked id: _id, email, username, Telegram id)
        if (!(await hasActiveSubscription(userId))) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            success: false,
            error: 'VIP subscription required to generate codes',
            code: 'subscription_required'
          }));
        }

        // Football: the user may pick tier(s) via `tier` / `tiers` (slug, array or comma list). None given -> all tiers.
        let tiers = null;
        if (sportKey === 'football') {
          const rt = resolveTiers(params.tiers != null ? params.tiers : params.tier);
          if (rt.error) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({
              success: false,
              code: rt.error,
              error: `Unknown tier: ${rt.invalid.join(', ')}. Valid tiers: ${rt.valid.join(', ')}`,
              validTiers: rt.valid
            }));
          }
          tiers = rt.tiers;
        }
        const cacheKey = tiers ? `${sportKey}:${tiers.join(',')}` : sportKey;

        // Return recent cache (within 60s) to give instant sub-50ms response if not forced fresh
        const cached = codeCache.get(cacheKey);
        if (!fresh && cached && Date.now() - cached.timestamp < 60000) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            success: true,
            cached: true,
            sport: sportKey,
            ...(tiers ? { requestedTiers: tiers } : {}),
            count: cached.data.count,
            codes: cached.data.codes || [],
            lines: cached.data.lines || [],
            generatedAt: new Date(cached.timestamp).toISOString()
          }));
        }

        if (isGenerating) {
          res.writeHead(429, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            success: false,
            busy: true,
            message: 'Another code generation is currently in progress. Please retry in a few seconds.'
          }));
        }

        isGenerating = true;
        try {
          const result = await generate(preset, userId, tiers ? { tiers } : {});

          if (!result.count) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({
              success: false,
              sport: sportKey,
              ...(tiers ? { requestedTiers: tiers } : {}),
              count: 0,
              message: result.noSafe && result.noSafe.length
                ? `${preset.label}: no safe slip right now. The selector does not lower its safety bar.`
                : `${preset.label}: nothing qualified right now. Check back shortly!`,
              ...(result.noSafe && result.noSafe.length ? { noSafeSlip: result.noSafe, lines: result.lines || [] } : {})
            }));
          }

          codeCache.set(cacheKey, { data: result, timestamp: Date.now() });

          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            success: true,
            cached: false,
            sport: sportKey,
            ...(tiers ? { requestedTiers: tiers } : {}),
            count: result.count,
            codes: result.codes || [],
            lines: result.lines || [],
            generatedAt: new Date().toISOString()
          }));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            success: false,
            error: err.message
          }));
        } finally {
          isGenerating = false;
        }
      };

      if (req.method === 'GET') {
        const u = new URL(req.url, 'http://localhost');
        const params = Object.fromEntries(u.searchParams.entries());
        return handleGenerate(params);
      }

      // POST request with JSON body
      let bodyStr = '';
      req.on('data', chunk => {
        bodyStr += chunk.toString();
        if (bodyStr.length > 50000) req.connection.destroy();
      });
      req.on('end', () => {
        let params = {};
        try { params = JSON.parse(bodyStr); } catch (_) {}
        return handleGenerate(params);
      });
      return;
    }

    // Xixapay webhook: POST /webhook/xixapay (also /webhook and /api/webhook). Forwarded with the original body + xixapay header.
    if (req.method === 'POST' && (req.url.startsWith('/webhook') || req.url.startsWith('/api/webhook'))) {
      const chunks = [];
      let size = 0;
      req.on('data', chunk => {
        size += chunk.length;
        if (size > 1e6) return req.destroy();
        chunks.push(chunk);
      });

      req.on('end', async () => {
        const raw = Buffer.concat(chunks); // RAW bytes: the signature is computed over exactly these
        const secret = await webhookSecret();
        if (!secret && (await getXixapayConfig()).unavailable) {
          // Credentials cannot be loaded right now (dashboard down, nothing cached): ask the sender to retry.
          console.warn('xixapay webhook: payment settings unavailable (503, sender should retry)');
          res.writeHead(503, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'Temporarily unavailable' }));
        }
        if (!verifyXixapayWebhook(raw, req.headers['xixapay'], secret)) {
          console.warn('xixapay webhook rejected: missing or invalid signature');
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'Invalid signature' }));
        }

        let body = {};
        try { body = JSON.parse(raw.toString('utf8')); } catch (_) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'Invalid JSON' }));
        }

        // Answer fast; do the work afterwards.
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'success' }));

        const note = parseXixapayNotification(body);
        (async () => {
          const hold = async (why) => {
            console.warn('xixapay webhook: NOT credited (' + why + ') tx=' + note.transactionId + ' acct=' + note.accountNumber + ' amount=' + note.amount);
            if (typeof onPaymentHeld === 'function') {
              try { await onPaymentHeld({ why, transactionId: note.transactionId, accountNumber: note.accountNumber, amount: note.amount, senderName: note.senderName }); } catch (_) {}
            }
          };
          if (!note.ok) { console.log('xixapay webhook: ' + note.status + ' (no action)'); return; }
          if (!note.transactionId || !note.accountNumber) return hold('missing transaction id or receiver account');
          try {
            const checkout = await getCheckoutByAccount(note.accountNumber);
            if (!checkout) return hold('unknown receiving account');
            const expected = Number(checkout.expectedAmount);
            // Exact amount only: anything else is held for manual review, never auto-credited.
            if (!Number.isFinite(expected) || note.amount !== expected) return hold('amount ' + note.amount + ' does not match expected ' + expected);
            if (!checkout.chatId) return hold('checkout has no owner');

            // Replay / duplicate delivery of the same transaction
            const fresh = await claimPaymentRef('xixapay:' + note.transactionId, { chatId: String(checkout.chatId) });
            if (!fresh) { console.log('xixapay webhook: duplicate tx=' + note.transactionId + ' ignored'); return; }

            let credit;
            try {
              credit = await creditPaymentOnce(checkout.chatId, checkout.ref, checkout.days || CFG.SUB_DAYS, {
                method: 'xixapay_webhook',
                amount: expected,
                paidAt: Date.now()
              });
            } catch (e) { await releasePaymentRef('xixapay:' + note.transactionId); throw e; }
            console.log('xixapay webhook: ref=' + checkout.ref + ' credited=' + credit.credited + ' duplicate=' + credit.duplicate);
            if (credit.credited && typeof onPaymentActivated === 'function') {
              try { await onPaymentActivated(checkout.chatId, checkout.ref, expected); } catch (e) { console.warn('  payment notification failed:', e.message); }
            }
          } catch (e) {
            console.error('xixapay webhook processing error:', e.message);
          }
        })();
      });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  server.listen(port, () => {
    console.log(`webhook server listening on port ${port} (/webhook/xixapay)`);
  });

  return server;
}

module.exports = { startWebhookServer, verifyTelegramAuth, exchangeTelegramCode };
