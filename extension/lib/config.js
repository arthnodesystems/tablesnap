/*
 * TableSnap Pro — central configuration (v2.0.0)
 * Business rules from tablesnap_pro_claude_handoff.md live here so they are
 * changed in exactly one place.
 */

export const VERSION = "2.0.0";

/* ---------- Free tier (3-layer funnel) ---------- */
export const FREE_ROW_LIMIT = 10; // data rows per export (header row is extra)
export const DAILY_FREE_EXPORTS = 3; // CSV/TSV exports per calendar day (YYYY-MM-DD)

/* ---------- Website & checkout ---------- */
export const WEBSITE_URL = "https://tablesnap-lyart.vercel.app";

/* Upgrade opens the website, which runs the in-page Razorpay Checkout and then
 * unlocks this extension automatically through sync.js. paymentPageUrl is the
 * hosted Razorpay Payment Page the website falls back to. */
export const CHECKOUT_URL = WEBSITE_URL + "/?checkout=1";
export const PRICING = {
  IN: { region: "IN", price: "₹299", checkoutUrl: CHECKOUT_URL, paymentPageUrl: "https://rzp.io/rzp/tablesnap-pro" },
  GLOBAL: { region: "GLOBAL", price: "$19", checkoutUrl: CHECKOUT_URL, paymentPageUrl: "https://rzp.io/rzp/tablesnap-pro-usd" }
};

/** Silent auto-regional pricing: one price only, never side by side. */
export function detectPricing() {
  let tz = "";
  try {
    tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
  } catch (e) {
    tz = "";
  }
  if (/Calcutta|Kolkata|Asia\/Colombo/i.test(tz)) return PRICING.IN;
  return PRICING.GLOBAL;
}

/* ---------- Phase 3: server-side Razorpay verification ----------
 * /api/verify-payment on the website checks every licence with Razorpay (or
 * the FOUNDER_KEYS allow-list) and returns an HMAC-SHA256 signed token. The
 * Razorpay keys and the signing secret live only in Vercel env vars; nothing
 * secret ships in the extension. Contract: api/verify-payment.js in the repo.
 */
export const LICENSE_SERVER = {
  enabled: true,
  endpoint: WEBSITE_URL + "/api/verify-payment",
  timeoutMs: 8000,
  pendingGraceHours: 72, // provisional unlock while the server is unreachable
  recheckDays: 7, // re-confirm a captured payment / founder key this often
  recheckHoursAuthorized: 24 // authorized-but-not-captured payments are re-checked daily
};

/* ---------- Storage keys (v1.3.0-compatible names kept) ---------- */
export const KEYS = {
  license: "tablesnap_license_data", // same object shape as the website's tablesnap_pro_license
  legacyKey: "tablesnap_license", // v1.x founder key / signature mirror
  deviceId: "tablesnap_ext_device_id",
  quota: "tablesnap_daily_quota", // { date, used, h }
  quotaHighWater: "tablesnap_qhw",
  installSalt: "tablesnap_install_salt",
  prefs: "tablesnap_prefs",
  append: "tablesnap_append_buffer"
};
