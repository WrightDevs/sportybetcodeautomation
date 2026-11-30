# Prompt for the dashboard agent: move payments from QuestPay to RESIV

Copy everything inside the block below into the dashboard agent. The dashboard is a separate project (Next.js) that talks to the bot backend in this repo over HTTP and shares its database.

````text
You are working on the Next.js dashboard. Its backend (a separate Node service, base URL in API_BASE, e.g. https://sportybetcodeautomation.onrender.com) has replaced the payment provider QuestPay with RESIV (bank transfer). The backend does all RESIV work. Your job is to fix the dashboard's payment UI and flow so it matches. Read the dashboard code first and follow its existing structure and style.

## Backend contract (unchanged paths, changed behaviour)

1. POST {API_BASE}/api/payment/initialize
   Body: { userId (Mongo _id), email, telegramId? }
   Response: { success, reference, checkoutUrl, amount, virtualAccount: null, expiresAt }
   - amount is in NAIRA (e.g. 1000 = ₦1,000). Display only; never send amounts from the browser.
   - checkoutUrl is a hosted RESIV page (pay.resiv.cc) that shows the bank account to transfer to.
   - virtualAccount is ALWAYS null now. Remove any UI that rendered bank name / account number / account name from it.
2. GET {API_BASE}/api/payment/verify/:reference
   - Paid: { success: true, status: "paid", reference, amount, alreadyCredited }
   - Not paid: { success: false, status, message, held? } where status is one of:
     "pending", "expired", "cancelled", "failed", "amount_mismatch", "unknown",
     or underpaid/overpaid/late/needs_review with held: true.
   - Safe to call repeatedly: the backend credits each reference once.
3. GET {API_BASE}/api/subscription/:userId -> { subscription: { active, daysLeft, expDate, ... } }. Source of truth for "is the user VIP".

## Required changes

1. Upgrade button: call initialize, keep `reference` (save it in sessionStorage/localStorage keyed by user so the return page can recover it), then `window.location.assign(checkoutUrl)`. Do NOT embed or reproduce bank details; the hosted page shows them. Show loading and error states (`success:false` -> show `error`).
2. Return page: create a page at the path configured as RESIV_RETURN_URL on the backend (agree the exact URL with me; suggest /payment/return). RESIV redirects there with `?reference=...&status=success|expired|cancelled|failed|review&sig=...`.
   - The redirect is NOT proof of payment. Never show "paid" from the query string. Always call GET /api/payment/verify/:reference (use `reference` from the query, falling back to the saved one) and decide from its response.
   - Render by response: status "paid" -> success, refetch subscription, link to dashboard. "pending" -> "Waiting for your transfer to be confirmed", poll verify every 3-5 s for up to ~10 minutes, then stop with a "still not confirmed, check back later" message (also keep polling /api/subscription since the webhook may credit first). "expired" / "cancelled" / "failed" -> explain and offer "Try again" (calls initialize again for a NEW reference). held (underpaid, overpaid, late, needs_review) -> "We received your payment but need to review it. Please do not pay again. Contact support with reference <ref>." and never offer a retry button. "amount_mismatch" -> same as held.
   - Optional: if you want to show the redirect `sig` as an extra signal, do it on the server only with RESIV_RETURN_SECRET (HMAC-SHA256 of "<reference>.<status>"); it must never gate fulfilment. Simplest is to ignore `sig`.
3. "I have paid" button (if present): keep it, but it should call verify and follow the same state handling as the return page. Do not tight-loop.
4. Remove everything QuestPay-specific: copy, logos, text such as "QuestPay", "virtual account", "dedicated transfer account", any `virtualAccount` types/props/components, any QUESTPAY_* env vars, and any hard-coded ₦10 prices. Update the TypeScript `CheckoutResponse` type: `virtualAccount?: null; expiresAt?: string`, and `verifyPayment` return type to include `held?: boolean`.
5. Never put RESIV keys in the dashboard or the browser. The dashboard needs NO RESIV env vars. The only new config is the return page route, which must match the backend's RESIV_RETURN_URL (https, and its origin must be on the RESIV "Return URLs" list).
6. Do not call RESIV (https://api.resiv.cc/api/v1) from the dashboard at all. Only talk to the backend.
7. Amounts are naira in this API. Format with toLocaleString('en-NG'). Never use floats for money logic.

## Acceptance checklist
- Upgrade click redirects to a pay.resiv.cc URL; no bank details are rendered by the dashboard.
- After "Simulate payment" on a RESIV test checkout, the user lands on the return page, which shows success only after verify returns status "paid", and the VIP badge updates.
- Opening the return page with a forged `?status=success` and an unpaid reference shows the pending state, never success.
- Expired/cancelled/failed show a retry that creates a new reference. Held states never show a retry.
- Reloading the return page after success is harmless (alreadyCredited true, still shows success).
- grep -ri "questpay\|virtualAccount\|virtual account" finds nothing in the dashboard source.
- Type-check and lint pass.
````

## Notes for whoever hands this over

- Backend env must have `RESIV_RETURN_URL` set to the exact return page URL and that origin added under RESIV **Developers → Return URLs**.
- Test with a `resiv_sk_test_` key first; the RESIV checkout shows a **Simulate payment** button.
