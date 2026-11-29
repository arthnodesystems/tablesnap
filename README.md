# TableSnap Pro — website

Static site for <https://tablesnap-lyart.vercel.app>, deployed by Vercel on every push to `main`. No build step and no framework.

```
index.html                landing page + live web converter
assets/css/site.css       Obsidian Slate + Electric Teal design tokens (same as the extension)
assets/js/app.js          playground, pricing, modals
assets/js/license.js      licence layer (same rules as extension/lib/license.js) + Phase 3 hook
assets/js/parse.js        paste parser (colspan/rowspan, Smart Lists, CSV/TSV) + samples
assets/js/lib/*.js        byte-identical copies of the extension's clean.js, exporters.js, hash.js
assets/img/               icons + og.png (1200×630 social card)
robots.txt, sitemap.xml   SEO
vercel.json               clean URLs + security/caching headers
tests/site.test.cjs       Playwright end-to-end checks (not deployed)
```

## Vercel settings

Framework preset **Other**, Root Directory **empty (repo root)**, no build or install command. `.vercelignore` keeps `extension/`, `tests/` and docs out of the deployment.

Phase 3 adds `api/verify-payment.js` at the repo root; Vercel picks up `/api` functions automatically with these same settings.

## Shared rules (keep in sync with the extension)

- Free: 10 rows per export, 3 CSV/TSV exports per day. Smart Lists, .xlsx, JSON, multi-page append, dedupe and number cleaning are Pro.
- Silent regional pricing: `Asia/Kolkata`, `Asia/Calcutta`, `Asia/Colombo` → ₹299 + `rzp.io/rzp/tablesnap-pro`; everyone else → $19 + `rzp.io/rzp/tablesnap-pro-usd`. Only one price is ever shown.
- Licence object in `localStorage["tablesnap_pro_license"]`: `{ unlocked, email, paymentId, deviceId, signature, activatedAt, serverToken?, verifiedAt? }`. The extension's `sync.js` copies it into `chrome.storage` on this domain only.
- A Razorpay redirect (`?razorpay_payment_id=…`) never unlocks Pro. It only pre-fills the activation form.

## Phase 3 switch

In `assets/js/license.js` set `LICENSE_SERVER.enabled = true` and paste the server's **public** ECDSA P-256 JWK into `publicKeyJwk` (same key as `extension/lib/config.js`). Contract: `PHASE3_CONTRACT.md` in the extension package.

## Test locally

```bash
python3 -m http.server 4173            # from the repo root
node tests/site.test.cjs http://localhost:4173
```
