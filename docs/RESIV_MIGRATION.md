# QuestPay → RESIV migration

RESIV (`https://api.resiv.cc/api/v1`) replaces QuestPay. Customers pay by bank transfer on a hosted checkout page; RESIV confirms it, sends a signed webhook, and pays the merchant out automatically.

## What changed in this backend

| Area | Before (QuestPay) | Now (RESIV) |
| --- | --- | --- |
| Client | `src/questpay.js` | `src/resiv.js` |
| Create payment | `POST /v1/checkout/initialize` | `POST /payments` with `Idempotency-Key` = reference |
| Verify | `GET /v1/checkout/verify/:ref` | `GET /payments/{reference}` (needs `status === "succeeded"` and `amount_paid` = amount issued) |
| Webhook | `/webhook/questpay`, `x-questpay-signature`, optional | `/webhook/resiv`, `X-Resiv-Signature: t=..,v1=..`, **mandatory** (400 otherwise) |
| Amounts | naira | config/API stay in naira; RESIV calls use integer **kobo** (`SUB_PRICE * 100`) |
| Virtual account | returned in `virtualAccount` | not provided by RESIV; always `null`. Bank details are on the hosted `checkoutUrl` page |

Dashboard-facing endpoints are unchanged: `POST /api/payment/initialize`, `GET /api/payment/verify/:reference`, `GET /api/subscription/:id`.

Security behaviour: the webhook body is never trusted. On `payment.success` the server answers `200`, then confirms with RESIV, checks `amount_paid` against the kobo amount stored when the checkout was created, and takes the chat id from its own checkout record. Crediting is idempotent per reference (`creditPaymentOnce`). `underpaid`, `overpaid`, `late` and `needs_review` are never fulfilled (reported as `held`). A user can only apply a reference issued to their own chat in the bot's manual verify flow.

## Environment variables

Set on the server only (see `.env.example`). Never commit real values and never expose them to a browser.

| Variable | Purpose |
| --- | --- |
| `RESIV_SECRET_KEY` | `resiv_sk_test_...` or `resiv_sk_live_...` |
| `RESIV_WEBHOOK_SECRET` | Signing secret of the webhook endpoint |
| `RESIV_RETURN_SECRET` | Return secret (only to check the redirect `sig`, informational) |
| `RESIV_RETURN_URL` | https page customers return to (the dashboard return page) |
| `RESIV_API_URL` | Defaults to `https://api.resiv.cc/api/v1` (no trailing slash). Every endpoint lives under this prefix |
| `SUB_PRICE` / `SUB_DAYS` | Price in naira and days per payment |

Removed: `QUESTPAY_API_KEY`, `QUESTPAY_API_URL`, `QUESTPAY_LINK`, `QUESTPAY_WEBHOOK_SECRET`, `STRICT_WEBHOOK`.

## Setup

1. RESIV dashboard → **Developers** → create a **test** secret key. Put it in `RESIV_SECRET_KEY`.
2. **Developers → Return URLs**: add the dashboard origin that hosts the return page, and copy the return secret into `RESIV_RETURN_SECRET`. Set `RESIV_RETURN_URL` to that page, e.g. `https://dashboard.example.com/payment/return`.
3. **Developers → Webhooks**: add `https://<backend-host>/webhook/resiv` (https only), copy the signing secret into `RESIV_WEBHOOK_SECRET`.
4. Restart the backend.

## Testing

1. Start a checkout (Telegram "Pay online" button, or `POST /api/payment/initialize`).
2. Open the returned `checkoutUrl`. With a test key the page shows a **Simulate payment** button; press it. No money moves.
3. Expect: webhook `payment.success` → subscription active → Telegram message. `GET /api/payment/verify/<reference>` returns `status: "paid"`; repeating it returns `alreadyCredited: true`.
4. Forged webhook check: `curl -X POST https://<host>/webhook/resiv -d '{}'` must return `400`.
5. Automated: `npm test` (signature valid / wrong secret / old timestamp / tampered body, amount checks, idempotency).

For local webhook testing, expose the port with a tunnel (https) and register that URL as the test webhook endpoint.

## Go-live checklist

- Business approved on RESIV and payout account approved.
- Live key in `RESIV_SECRET_KEY`; live return URL and webhook endpoint on https.
- A real small payment tested end to end (webhook credits once, replaying it does nothing).
- **Revoke the old QuestPay key** (it was hard-coded in earlier commits and is in git history).
- Move `MONGODB_URI` out of source (`src/config.js` and `src/db.js` still contain a default connection string with a password) and rotate that password.

## Rollback

Revert this change. Old Telegram buttons `pay_questpay_init` / `verify_questpay` still work with the new flow, so no chat-side cleanup is needed either way.
