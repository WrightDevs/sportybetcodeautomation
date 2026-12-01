# Xixapay integration (dynamic OPay virtual account)

Xixapay replaces RESIV. Every checkout gets its own one-time **OPay** account (bank code `100004`, shown to payers as **Subwallet Telecom Limited**). The user transfers the exact price, Xixapay sends a webhook, and the backend activates VIP. Xixapay docs: https://documentation.xixapay.com

## How it works

1. `POST /api/payment/initialize` (dashboard) or the Telegram "Instant Transfer" button calls `POST https://api.xixapay.com/api/v1/createVirtualAccount` with `accountType: "dynamic"`, `bankCode: ["100004"]`, the price in naira, `externalReference` = our reference, and the **fixed phone `08137411338`** (`XIXAPAY_PHONE`). Users never enter a phone number.
2. The response's `bankAccounts[0]` gives the account number/name/bank. We store it against the checkout (owner, expected amount, days, expiry) and show it to the user.
3. The user transfers exactly the price. Xixapay posts a notification to `https://payments-resiv.questlabs.cc/webhook/xixapay` (the existing external service), which **forwards the original body and the original `xixapay` header unchanged** to `https://<backend-host>/webhook/xixapay`.
4. The backend verifies the signature on the raw body, answers `200 {"status":"success"}`, then matches `receiver.account_number` to the checkout, requires `amount_paid` to equal the price, and credits once (`creditPaymentOnce`). The user gets a Telegram message (if linked).

Xixapay has **no payment query API**, so the webhook is the only proof of payment. `GET /api/payment/verify/:reference` therefore only reports what the webhook recorded (`pending` / `paid` / `expired` / `unknown`).

## Where the credentials live: the dashboard owns them

The Xixapay credentials are owned, encrypted and decrypted by the **dashboard** (Next.js). This backend has the payment logic and holds **no** decryption key: whenever it needs credentials it asks the dashboard, which decrypts them and returns them over HTTPS. Each side serves the other: the backend provides payments, the dashboard provides keys.

```
Admin page (dashboard) --encrypt AES-256-GCM--> MongoDB settings/xixapay  (ciphertext only)
Backend needs to pay / verify a webhook
   --> GET {DASHBOARD_API_URL}/api/internal/payment-config   (signed request)
   <-- decrypted settings over HTTPS (kept in backend memory only, never logged, never stored)
```

- **Request signing:** header `x-service-signature: t=<unix>,v1=<hex>`, where `v1` = HMAC-SHA256 of `"<t>.GET./api/internal/payment-config"` with `SERVICE_SHARED_SECRET` (the same value on both servers). The dashboard rejects anything older than 5 minutes or with a wrong signature (401). The backend never follows redirects on this call.
- **Response:** `{ "success": true, "xixapay": { "configured": true, "apiUrl", "apiKey", "secretKey", "webhookSecret", "businessId", "bankCode", "phone", "accountName", "ttlMin" } }`. `configured:false` (or a 404) means the admin has not saved anything yet.
- **Caching:** a successful load is reused for 60 seconds, so changes saved on the dashboard reach the backend within about a minute without a redeploy. Concurrent requests share one dashboard call.
- **If the dashboard is down:** the last good settings keep working for up to 1 hour (logged as `cache-stale`). After that, or on a cold start, the backend falls back to the `XIXAPAY_*` environment variables if they are set. If there is nothing at all, "Instant Transfer" says payment settings are temporarily unavailable (the bot offers bank transfer) and the webhook answers **503** so the sender retries later, instead of 400.
- **Per field:** a value the dashboard sends wins; an empty field falls back to the matching `XIXAPAY_*` variable.
- **Also used for:** the dashboard signs `POST /api/admin/subscription/grant` (bonus VIP days) with the same `SERVICE_SHARED_SECRET`; see `API_DOCUMENTATION.md`.
- **Safety:** credentials are never written to logs or error messages (covered by a test). The bad-signature case stays a 400.
- **Backend environment:** `DASHBOARD_API_URL` (https; http only for localhost) and `SERVICE_SHARED_SECRET`. Generate the secret with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` and set the same value on the dashboard. Leave `DASHBOARD_API_URL` empty to run purely from `.env`.
- **Dashboard environment (server only):** `CONFIG_ENCRYPTION_KEY` (32 random bytes, base64) and `SERVICE_SHARED_SECRET`. **Back up `CONFIG_ENCRYPTION_KEY`**: if it is lost the saved credentials cannot be recovered and must be re-entered.
- **Security note:** the dashboard's `/api/internal/payment-config` returns plaintext secrets, so it is the most sensitive endpoint in the system. It must be machine-authenticated only (no browser access, no CORS), rate-limited, and served over https. If someone gets both the database and the dashboard's environment, they can decrypt the credentials.
- **Rotation:** change `SERVICE_SHARED_SECRET` on both hosts (until both restart the backend serves its cached settings). To rotate `CONFIG_ENCRYPTION_KEY`, change it on the dashboard and re-save the credentials from the admin page. If you change the webhook secret, also update the forwarder so the `xixapay` header still matches.
- The old backend-side decryption (`CONFIG_PRIVATE_KEY`, RSA public/private key pair) no longer exists.

## Environment variables

Backend (this repo). The `XIXAPAY_*` values are only a fallback when the dashboard is not configured or unreachable.

| Variable | Purpose |
| --- | --- |
| `DASHBOARD_API_URL` | Base URL of the dashboard that provides the credentials |
| `SERVICE_SHARED_SECRET` | Signs the request to the dashboard; same value on the dashboard |
| `XIXAPAY_API_KEY` | Sent as the `api-key` header |
| `XIXAPAY_SECRET_KEY` | Sent as `Authorization: Bearer ...`; also the webhook signing secret unless `XIXAPAY_WEBHOOK_SECRET` is set |
| `XIXAPAY_WEBHOOK_SECRET` | Optional separate webhook secret |
| `XIXAPAY_BUSINESS_ID` | Your Xixapay business id (required by createVirtualAccount) |
| `XIXAPAY_BANK_CODE` | `100004` = OPay (dynamic account) |
| `XIXAPAY_PHONE` | `08137411338`, sent for every customer |
| `XIXAPAY_ACCOUNT_NAME` | Shown if Xixapay's response has no account name (`Subwallet Telecom Limited`) |
| `XIXAPAY_ACCOUNT_TTL_MIN` | Minutes we tell users the account stays valid (default 60) |
| `XIXAPAY_API_URL` | Defaults to `https://api.xixapay.com` |
| `SUB_PRICE` / `SUB_DAYS` | Price in naira and days per payment |

Never commit real values and never expose them to a browser. The old `RESIV_*` and `QUESTPAY_*` variables are no longer read; delete them and revoke those keys.

## Requirements for the external forwarder

- Forward the **exact raw bytes** of Xixapay's JSON body (do not parse and re-serialise it) and the `xixapay` header, with `POST` and `Content-Type: application/json`.
- Target: `https://<backend-host>/webhook/xixapay`. Return the backend's response status to Xixapay (a 400 means the signature did not verify).
- If the forwarder cannot keep the bytes identical, signatures will fail with 400. In that case verify at the forwarder and agree a separate shared secret with this backend (not implemented).

## Behaviour and safeguards

- Exact amount only. A transfer of a different amount, to an unknown account, or with a non-success status is **not** credited; amount/account problems are logged and sent to `ADMIN_ID` on Telegram for manual review.
- Redeliveries are safe: each `transaction_id` and each checkout credits once. A second transfer to the same one-time account does not extend VIP.
- The owner of a payment comes from our checkout record, never from the webhook's `customer` fields.
- Expired accounts: the TTL is only a UX hint (Xixapay's response gives no expiry). A valid exact payment that arrives late is still credited.

## Testing

1. Save the Xixapay settings on the dashboard admin page (or fill the `XIXAPAY_*` fallback variables), wait up to a minute, and start a checkout from Telegram or `POST /api/payment/initialize`. Expect an OPay account named "Subwallet Telecom Limited".
2. Xixapay's docs describe no sandbox, so do one small real transfer of the exact price and check: the forwarded webhook returns 200, VIP activates once, a replay does nothing, `GET /api/payment/verify/<ref>` returns `paid`.
3. Forged request check: `curl -X POST https://<host>/webhook/xixapay -d '{}'` must return `400`.
4. Automated: `npm test`.

## Things to confirm with Xixapay (the docs are silent)

- Which secret signs the `xixapay` header (API secret vs a separate webhook secret) and exactly what is hashed (raw body assumed).
- Amount unit for `amount` and `amount_paid` (docs imply naira) and any minimum.
- Whether dynamic accounts expire and any retry policy for failed webhook deliveries.

## Go-live checklist

- Real keys and business id saved on the dashboard admin page (or set on the host).
- Forwarder verified to preserve the body and `xixapay` header.
- One real small payment end to end.
- Old RESIV/QuestPay keys revoked and removed from `.env` and the host; MongoDB URI moved out of source and rotated.
