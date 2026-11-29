# TableSnap Pro

Website + licence API for <https://tablesnap-lyart.vercel.app> (deployed by Vercel on every push to `main`, no build step) and the Chrome extension source in `extension/`.

```
index.html                landing page + live web converter
assets/css/site.css       Obsidian Slate + Electric Teal design tokens (same as the extension)
assets/js/app.js          playground, pricing, modals
assets/js/license.js      licence layer (same rules as extension/lib/license.js), live server check
assets/js/parse.js        paste parser (colspan/rowspan, Smart Lists, CSV/TSV) + samples
assets/js/lib/*.js        byte-identical copies of the extension's clean.js, exporters.js, hash.js
assets/img/               icons + og.png (1200×630 social card)
robots.txt, sitemap.xml   SEO
vercel.json               clean URLs + security/caching headers
api/verify-payment.js     Vercel function: checks a payment with Razorpay, returns a signed licence token
extension/                Chrome extension v2.0.0 source (not deployed; zip this folder for the Web Store)
tests/                    API, extension and Playwright end-to-end tests + local dev server (not deployed)
```

## Vercel settings

Framework preset **Other**, Root Directory **empty (repo root)**, no build or install command. `.vercelignore` keeps `extension/`, `tests/` and docs out of the deployment.

Vercel picks up `api/verify-payment.js` automatically with these settings. It needs these Environment Variables (Production): `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `LICENSE_SIGNING_SECRET` (at least 32 random characters) and optionally `FOUNDER_KEYS` (comma separated). Secrets never go in the repo or in client code.

## Shared rules (keep in sync with the extension)

- Free: 10 rows per export, 3 CSV/TSV exports per day. Smart Lists, .xlsx, JSON, multi-page append, dedupe and number cleaning are Pro.
- Silent regional pricing: `Asia/Kolkata`, `Asia/Calcutta`, `Asia/Colombo` → ₹299 + `rzp.io/rzp/tablesnap-pro`; everyone else → $19 + `rzp.io/rzp/tablesnap-pro-usd`. Only one price is ever shown.
- Licence object in `localStorage["tablesnap_pro_license"]`: `{ unlocked, email, paymentId, deviceId, signature, activatedAt, serverToken?, verifiedAt? }`. The extension's `sync.js` copies it into `chrome.storage` on this domain only.
- A Razorpay redirect (`/?payment=success`, optionally with `razorpay_payment_id=…`) never unlocks Pro. It only opens and pre-fills the activation form.

## Licence verification

`POST /api/verify-payment` with `{ email, paymentId, deviceId }` (paymentId is `pay_…` or a founder key).

- Looks the payment up with `GET https://api.razorpay.com/v1/payments/{id}` using the env keys.
- Accepts `captured` or `authorized`, `INR >= 29900` or `USD >= 1900`, not refunded, and the email must match the payment (or an email field on the Payment Page).
- Founder keys are valid only if listed in `FOUNDER_KEYS`. Passing the old client checksum is no longer enough.
- `200 { ok, token, plan, captured }`: token is `b64url(payload).b64url(HMAC-SHA256)` signed with `LICENSE_SIGNING_SECRET`.
- `4xx { ok:false, code, error }`: clients clear the licence. `5xx`: clients keep a 72 hour provisional unlock.
- `GET` returns `{ ok, configured, mode }` as a health check. CORS allows any origin (no cookies are used).

Clients (website and extension) store the token, use it without a network call, and re-confirm it every 7 days (daily for payments that are only `authorized`), so refunds and removed founder keys switch off at the next check. Licences saved by v1.3.0 have no token yet and are confirmed on first open.

## Test locally

```bash
node tests/api.test.cjs                   # API unit tests (mocked Razorpay)
node tests/extension-license.test.mjs     # extension licence logic (mocked chrome.storage)
MOCK_RAZORPAY=1 node tests/server.cjs 4173 &   # static site + /api with mocked Razorpay
node tests/site.test.cjs http://localhost:4173
node tests/extension.e2e.cjs http://localhost:4173   # loads extension/ in Chromium
```

## Build the Chrome Web Store zip

```bash
cd extension && zip -r -X ../tablesnap_pro_v2.0.0.zip . -x '.*' && cd ..
```
