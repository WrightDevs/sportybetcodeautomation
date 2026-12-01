# Prompt for the dashboard agent: move payments to Xixapay (dedicated OPay account)

Copy everything inside the block below into the dashboard agent. The dashboard is a separate project (Next.js) that talks to the bot backend in this repo over HTTP and shares its database.

````text
You are working on the Next.js dashboard. Its backend (a separate Node service, base URL in API_BASE, e.g. https://sportybetcodeautomation.onrender.com) now takes payments through Xixapay instead of RESIV: each payment gets a one-time dedicated OPay bank account that the dashboard must SHOW to the user. There is no hosted checkout page and no redirect any more. Read the dashboard code first and follow its existing structure and style.

## Backend contract

1. POST {API_BASE}/api/payment/initialize
   Body: { userId (Mongo _id), email, telegramId? }   (never ask the user for a phone number; the backend uses a fixed one)
   Response: {
     success, reference, amount, checkoutUrl: null,
     virtualAccount: { bankName, accountNumber, accountName, expiresAt },
     expiresAt
   }
   - amount is in NAIRA (1000 = ₦1,000).
   - accountName is "Subwallet Telecom Limited". Show it exactly as returned so users recognise it in their bank app.
   - checkoutUrl is ALWAYS null. Do not redirect anywhere.
2. GET {API_BASE}/api/payment/verify/:reference  (read-only, safe to poll every 3-5 s; it never credits anything)
   - Paid: { success: true, status: "paid", reference, amount, alreadyCredited: true }
   - Not paid: { success: false, status: "pending" | "expired" | "unknown", message, expiresAt? }
3. GET {API_BASE}/api/subscription/:userId -> { subscription: { active, daysLeft, expDate, ... } }. Source of truth for "is the user VIP".

The server activates VIP only when Xixapay's signed webhook arrives for the EXACT amount. The dashboard cannot credit anything.

## Required changes

1. Upgrade button: call initialize, keep `reference` (save in sessionStorage keyed by user so a page reload can resume), and render a payment panel (modal or page) with:
   - Bank: virtualAccount.bankName, Account number: virtualAccount.accountNumber with a one-tap Copy button, Account name: virtualAccount.accountName.
   - The exact amount to send, formatted with toLocaleString('en-NG'), with a clear note: "Transfer exactly ₦X. A different amount is held for manual review and will not activate automatically."
   - A countdown to expiresAt, and the note "This account is only for this payment. Do not reuse it."
   - A "I have paid" button (calls verify once and shows the result) plus automatic polling of verify and /api/subscription every 3-5 s until paid or expired.
2. States: "pending" -> "Waiting for your transfer…" (keep polling). "paid" (or subscription.active true) -> success screen, refetch subscription, update the VIP badge, stop polling. "expired" -> "This account has expired. Do not transfer to it." and a button that starts a NEW payment (calls initialize again for a new reference/account). "unknown" -> error with retry. Stop polling at expiresAt (plus a short grace of ~2 minutes for bank delays), then show a message that if they already paid they should contact support with the reference.
3. Delete the RESIV flow completely: the return page route (e.g. /payment/return), any code that reads ?reference/&status/&sig, redirects to checkoutUrl, copy about "secure checkout page", RESIV/QuestPay names, logos and env vars. The dashboard needs NO payment provider env vars and must never call Xixapay or RESIV directly: only the backend.
4. Types: CheckoutResponse = { success: boolean; reference?: string; amount?: number; checkoutUrl?: null; virtualAccount?: { bankName: string; accountNumber: string; accountName: string; expiresAt: string }; expiresAt?: string; error?: string }. verifyPayment returns { success: boolean; status?: 'paid' | 'pending' | 'expired' | 'unknown'; alreadyCredited?: boolean; expiresAt?: string; message?: string }.
5. Do not show the Telegram bot's old "Verify QuestPay reference" wording. If the dashboard shows a manual reference box, it should only call verify with the reference.
6. Amounts are naira; never do money math with floats in the UI beyond formatting.

## Admin configuration page and credentials endpoint (new)

The dashboard OWNS the Xixapay credentials: it encrypts them when an admin saves them, decrypts them on demand, and hands them to the backend through one internal endpoint. The backend holds no decryption key. Build:

1. An admin-only config page (server action) that saves the settings.
2. Encryption helpers (AES-256-GCM).
3. A machine-only route `GET /api/internal/payment-config` that returns the decrypted settings to the backend.

### Storage (shared MongoDB, the dashboard is the only reader/writer)
Collection `settings`, document `{ _id: "xixapay" }` (upsert with `$set`):
- Encrypted fields (string `enc:v1:...`): `apiKey`, `secretKey`, `webhookSecret` (optional; leave unset to reuse `secretKey`).
- Plain fields: `businessId`, `bankCode` (default "100004" = OPay dynamic), `phone` (default "08137411338"), `accountName` (default "Subwallet Telecom Limited"), `ttlMin` (number, default 60), `apiUrl` (default "https://api.xixapay.com").
- Plain display hints, last 4 chars only: `apiKeyHint`, `secretKeyHint`, `webhookSecretHint`.
- `updatedAt` (Date), `updatedBy` (admin id/email).
- Do not write empty strings for fields the admin left blank; `$unset` them.

### Environment (dashboard server only; never NEXT_PUBLIC_, never sent to the browser)
- `CONFIG_ENCRYPTION_KEY`: 32 random bytes, base64 (`node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`). Back it up: if lost, credentials must be re-entered.
- `SERVICE_SHARED_SECRET`: at least 32 random bytes (hex is fine). The backend owner sets the SAME value on the backend. Never put it in a query string or the client bundle.

### Encryption helpers (`lib/config-crypto.ts`)
```ts
import crypto from 'node:crypto';

const PREFIX = 'enc:v1:';

function key(): Buffer {
  const k = Buffer.from(process.env.CONFIG_ENCRYPTION_KEY ?? '', 'base64');
  if (k.length !== 32) throw new Error('CONFIG_ENCRYPTION_KEY must be 32 bytes (base64)');
  return k;
}

// AES-256-GCM, random 12-byte IV per value. Format: enc:v1:<iv>.<tag>.<ciphertext> (each base64)
export function encryptSecret(plain: string): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return PREFIX + [iv, c.getAuthTag(), ct].map((b) => b.toString('base64')).join('.');
}

export function decryptSecret(value: string): string {
  if (!value.startsWith(PREFIX)) throw new Error('value is not encrypted');
  const [iv, tag, ct] = value.slice(PREFIX.length).split('.').map((p) => Buffer.from(p, 'base64'));
  const d = crypto.createDecipheriv('aes-256-gcm', key(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]).toString('utf8');
}
```

### Admin page behaviour
- Admin-only (use the existing admin guard), server action to save, password-type inputs, no client-side crypto.
- Secrets are write-only in the UI: show only the stored `...Hint` (for example "••••a1b2") or "not set". A secret field left empty keeps the stored value (leave it out of the `$set`). On save: `$set` the field to `encryptSecret(value.trim())` and the hint to `value.trim().slice(-4)`. Reject values over 250 characters. Never log plaintext or ciphertext.
- If `CONFIG_ENCRYPTION_KEY` is missing or invalid, disable Save with a clear error (never fall back to plain text).
- Status line: "Configured" when `apiKey`, `secretKey` and `businessId` are all set, else "Not configured".
- Help text: "Changes reach the payment backend within about 1 minute. If you change the webhook secret, update the payment forwarder as well."

### Credentials route for the backend (`app/api/internal/payment-config/route.ts`)
```ts
import crypto from 'node:crypto';
import { decryptSecret } from '@/lib/config-crypto';
// import your mongo helper as `getDb` (same database the app already uses)

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const PATH = '/api/internal/payment-config';
const NO_STORE = { 'Cache-Control': 'no-store, max-age=0', Pragma: 'no-cache' };

// header: "t=<unix>,v1=<hex>", v1 = HMAC-SHA256(SERVICE_SHARED_SECRET, "<t>.GET.<path>")
function signatureValid(header: string | null): boolean {
  const secret = process.env.SERVICE_SHARED_SECRET ?? '';
  if (secret.length < 32 || !header) return false;
  const parts: Record<string, string> = {};
  for (const p of header.split(',')) {
    const i = p.indexOf('=');
    if (i > 0) parts[p.slice(0, i).trim()] = p.slice(i + 1).trim();
  }
  const t = Number(parts.t);
  if (!Number.isInteger(t) || Math.abs(Date.now() / 1000 - t) > 300) return false; // 5-minute window
  const expected = crypto.createHmac('sha256', secret).update(`${t}.GET.${PATH}`).digest('hex');
  const given = parts.v1 ?? '';
  return expected.length === given.length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(given));
}

// tiny per-IP limiter (use your existing one if the app has it): max 30 requests / minute
const hits = new Map<string, number[]>();
function limited(ip: string): boolean {
  const now = Date.now();
  const arr = (hits.get(ip) ?? []).filter((x) => now - x < 60_000);
  arr.push(now);
  hits.set(ip, arr);
  return arr.length > 30;
}

export async function GET(req: Request) {
  if (!process.env.CONFIG_ENCRYPTION_KEY || !process.env.SERVICE_SHARED_SECRET) {
    return Response.json({ success: false }, { status: 503, headers: NO_STORE });
  }
  const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? 'unknown';
  if (limited(ip)) return Response.json({ success: false }, { status: 429, headers: NO_STORE });
  if (!signatureValid(req.headers.get('x-service-signature'))) {
    return Response.json({ success: false }, { status: 401, headers: NO_STORE });
  }

  const doc: any = await (await getDb()).collection('settings').findOne({ _id: 'xixapay' } as any);
  if (!doc) return Response.json({ success: true, xixapay: { configured: false } }, { headers: NO_STORE });

  let apiKey = '', secretKey = '', webhookSecret = '';
  try {
    apiKey = doc.apiKey ? decryptSecret(doc.apiKey) : '';
    secretKey = doc.secretKey ? decryptSecret(doc.secretKey) : '';
    webhookSecret = doc.webhookSecret ? decryptSecret(doc.webhookSecret) : '';
  } catch {
    // wrong key / tampered value: report "not configured", never the error details
    return Response.json({ success: true, xixapay: { configured: false } }, { headers: NO_STORE });
  }

  return Response.json(
    {
      success: true,
      xixapay: {
        configured: !!(apiKey && secretKey && doc.businessId),
        apiUrl: doc.apiUrl, apiKey, secretKey, webhookSecret,
        businessId: doc.businessId, bankCode: doc.bankCode, phone: doc.phone,
        accountName: doc.accountName, ttlMin: doc.ttlMin,
      },
    },
    { headers: NO_STORE },
  );
}
```
Rules for this route:
- Exempt it from the dashboard's user-auth middleware and from CORS (no `Access-Control-Allow-*` headers): it uses machine authentication only. Browsers must never be able to call it.
- Never log the request headers, the decrypted values or the response body. Return exactly these fields and nothing else.
- Serve over https only in production. Keep the 5-minute signature window and the 401 for any failure (do not reveal why).

## Acceptance checklist
- In the database the three secret fields always start with "enc:v1:" and never contain the typed value; `CONFIG_ENCRYPTION_KEY` and `SERVICE_SHARED_SECRET` exist only in the dashboard server environment.
- `GET /api/internal/payment-config`: no signature, a wrong signature or a timestamp older than 5 minutes returns 401; a valid signed request returns the decrypted settings with `Cache-Control: no-store`; it is unreachable from the browser (no CORS) and exempt from user-auth middleware.
- Admin page saves/loads the `settings` document `_id: "xixapay"` with the fields above; non-admins cannot reach it; secrets are never shown in full after saving.
- After saving valid credentials, starting a payment returns an OPay account within about a minute with no redeploy. With the dashboard stopped, the backend keeps working from its cache for up to an hour.
- Clicking Upgrade shows the OPay account number, the name "Subwallet Telecom Limited", the exact amount and a countdown, with working Copy buttons. No redirect happens.
- The user is never asked for a phone number.
- After a real exact transfer, within seconds the panel flips to success and the VIP badge appears (driven by verify or /api/subscription, never by anything in the browser URL).
- A wrong-amount transfer does not activate VIP (the UI stays pending, then expires; the copy tells users to contact support).
- Expired panel never shows the old account as payable and offers "Start a new payment".
- Reloading mid-payment resumes the same panel from sessionStorage while it is unexpired.
- grep -ri "resiv\|questpay\|checkoutUrl\|payment/return" finds nothing live in the dashboard source (checkoutUrl only as the null-typed field).
- Type-check and lint pass.
````

## Notes for whoever hands this over

- The backend must have the `XIXAPAY_*` env vars set and the forwarder pointing at `https://<backend-host>/webhook/xixapay` (see `docs/XIXAPAY_INTEGRATION.md`).
- Because Xixapay has no query API, "paid" appears only after the webhook arrives; if it never appears, check the backend logs for `xixapay webhook:` lines and the admin's Telegram "Payment held for review" messages.
