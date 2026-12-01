'use strict';
// Admin "bonus VIP days". Extends the real subscription (same keys/aliases the subscription API and the bot use).
// It never creates a payment, a paid-ref or a checkout, so it can never count as revenue.
const { getSubscription } = require('./subs');
const { findUser, getSubscriber, saveSubscriber, subCache, claimGrant, completeGrant, releaseGrant } = require('./db');

const DAY = 24 * 3600 * 1000;

/** Same shape/resolution as GET /api/subscription/:userId (cache first, then the deep alias lookup). */
async function subscriptionView(userId) {
  let sub = getSubscription(userId);
  if (!sub || !sub.active) {
    const deep = await getSubscriber(userId);
    if (deep && Number(deep.expiresAt) > Date.now()) sub = getSubscription(userId);
  }
  return {
    active: !!sub.active,
    isAdmin: !!sub.isAdmin,
    daysLeft: sub.daysLeft || 0,
    expiresAt: sub.expiresAt || null,
    expDate: sub.expDate || null
  };
}

const locks = new Map(); // per-user in-process mutex so two grants never read the same expiry
function withLock(key, fn) {
  const prev = locks.get(key) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  locks.set(key, tail);
  tail.then(() => { if (locks.get(key) === tail) locks.delete(key); });
  return run;
}

const uniq = (arr) => [...new Set(arr.filter(Boolean).map((x) => String(x).trim()).filter(Boolean))];
const userAliases = (u) => (u ? [u.telegramId, u._id && String(u._id), u.email && String(u.email).toLowerCase(), u.username && String(u.username).toLowerCase()] : []);

function fmtDate(ms) {
  return new Date(ms).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Lagos' });
}

/**
 * payload: { userId, telegramId?, days, reason?, grantedBy, idempotencyKey } (already validated).
 * Returns { status, body }.
 */
async function grantDays(payload, { notify } = {}) {
  const userId = String(payload.userId).trim();
  const telegramId = payload.telegramId != null && payload.telegramId !== '' ? String(payload.telegramId).trim() : '';
  const days = payload.days;
  const key = payload.idempotencyKey;

  try {
    const userA = await findUser(userId);
    const userB = telegramId ? await findUser(telegramId) : null;
    if (userA && userB && String(userA._id) !== String(userB._id)) {
      return { status: 400, body: { success: false, error: 'telegramId belongs to a different user' } };
    }
    const user = userA || userB;
    const aliases = uniq([userId, telegramId, ...userAliases(user)]);
    const chatId = (user && user.telegramId ? String(user.telegramId) : '') || telegramId || '';

    return await withLock(userId, async () => {
      let currentExpiry = 0;
      for (const a of aliases) {
        const c = subCache.get(a);
        if (c && Number(c.expiresAt) > currentExpiry) currentExpiry = Number(c.expiresAt);
        const d = await getSubscriber(a);
        if (d && Number(d.expiresAt) > currentExpiry) currentExpiry = Number(d.expiresAt);
      }
      const newExpiresAt = Math.max(Date.now(), currentExpiry) + days * DAY;

      const claim = await claimGrant({
        idempotencyKey: key, source: 'admin_grant', userId, telegramId: telegramId || null,
        days, reason: payload.reason || null, grantedBy: payload.grantedBy, newExpiresAt, at: Date.now()
      });

      const apply = async (expiresAt) => {
        const meta = { source: 'admin_grant', grantedBy: payload.grantedBy, grantKey: key };
        for (const a of aliases) await saveSubscriber(a, expiresAt, meta);
      };

      if (!claim.claimed) {
        // Same key seen before: never add days again. A crashed/in-flight claim is finished with its stored absolute expiry.
        const ex = claim.existing || {};
        if (ex.status !== 'applied' && Number(ex.newExpiresAt) > 0) {
          await apply(Number(ex.newExpiresAt));
          await completeGrant(key);
        }
        return { status: 200, body: { success: true, alreadyApplied: true, daysAdded: ex.days || days, subscription: await subscriptionView(userId) } };
      }

      try {
        await apply(newExpiresAt);
        await completeGrant(key);
      } catch (e) {
        await releaseGrant(key);
        throw e;
      }

      if (chatId && typeof notify === 'function') {
        Promise.resolve()
          .then(() => notify({ chatId, days, expiresAt: newExpiresAt, expDate: fmtDate(newExpiresAt) }))
          .catch(() => console.warn('admin grant: telegram notification failed'));
      }
      return { status: 200, body: { success: true, alreadyApplied: false, daysAdded: days, subscription: await subscriptionView(userId) } };
    });
  } catch (_) {
    console.error('admin grant failed');
    return { status: 500, body: { success: false, error: 'Could not apply the grant' } };
  }
}

module.exports = { grantDays, subscriptionView };
