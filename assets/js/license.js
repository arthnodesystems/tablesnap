/*
 * TableSnap Pro website — licence layer (v2.0.0)
 *
 * Mirrors extension/lib/license.js so the website and extension accept exactly
 * the same licences, and the extension's sync.js can copy the website licence
 * (localStorage "tablesnap_pro_license") into chrome.storage.
 *
 * Layer 1: founder-key shape, Razorpay payment-ID shape checks and a
 *          device-bound DJB2 signature (tampered => wiped).
 * Layer 2: every licence (Razorpay payments AND founder keys) is confirmed by
 *          /api/verify-payment, which looks the payment up in Razorpay and
 *          returns an HMAC-SHA256 signed token. The signing secret lives only in
 *          Vercel env vars, so the browser stores the token and the server
 *          re-confirms it every few days (refunds / revoked keys drop out).
 *
 * Removed in v2.0.0: the old "?razorpay_payment_id=pay_... in the URL unlocks
 * Pro" path. A redirect from Razorpay now only PRE-FILLS the activation form.
 */
import { djb2Hex, randomHex } from "./lib/hash.js";

export const VERSION = "2.0.0";
export const KEYS = {
  license: "tablesnap_pro_license", // read by extension sync.js — do not rename
  deviceId: "tablesnap_device_id",
  quota: "tablesnap_web_daily_quota"
};

/* ---------- Phase 3: server-side Razorpay verification ----------
 * Same settings as extension/lib/config.js. No secret or key lives here.   */
export const LICENSE_SERVER = {
  enabled: true,
  endpoint: "/api/verify-payment",
  orderEndpoint: "/api/create-order",
  timeoutMs: 8000,
  pendingGraceHours: 72, // provisional unlock while the server is unreachable
  recheckDays: 7, // re-confirm a captured payment / founder key this often
  recheckHoursAuthorized: 24 // authorized-but-not-captured payments are re-checked daily
};

/* ---------------- storage helpers (private mode safe) ---------------- */
const ls = {
  get(k) {
    try {
      return window.localStorage.getItem(k);
    } catch (e) {
      return null;
    }
  },
  set(k, v) {
    try {
      window.localStorage.setItem(k, v);
    } catch (e) {}
  },
  del(k) {
    try {
      window.localStorage.removeItem(k);
    } catch (e) {}
  }
};

/* ---------------- v1.3.0-compatible validators ---------------- */
export function verifyFounderLicenseKey(key) {
  if (!key || typeof key !== "string") return false;
  const m = key.trim().toUpperCase().match(/^TSPRO-([A-Z0-9]{4})-([A-Z0-9]{4})-([A-Z0-9]{4})$/);
  if (!m) return false;
  return m[3] === djb2Hex(m[1] + "-" + m[2] + "-TABLESNAP_INDIA_2026", 4);
}

export function verifyRazorpayPaymentId(payId) {
  if (typeof payId !== "string" || !/^pay_[A-Za-z0-9]{14}$/.test(payId)) return false;
  const rand = payId.slice(4);
  if (!(/[A-Z]/.test(rand) && /[a-z]/.test(rand) && /[0-9]/.test(rand))) return false;
  if (new Set(rand).size < 7) return false;
  if (/^(1234|abcd|0000|9999|test|fake|demo|pass|free|hack)/i.test(rand)) return false;
  return true;
}

export function computeDeviceSignature(email, paymentId, devId) {
  const cleanEmail = (email || "customer@tablesnap.pro").trim().toLowerCase();
  const cleanPay = (paymentId || "").trim();
  return "TSPRO-" + djb2Hex(`${cleanEmail}|${cleanPay}|${devId || "DEV"}|TABLESNAP_2026`, 6);
}

export function isStoredLicenseValid(lic) {
  if (!lic || typeof lic !== "object" || lic.unlocked !== true) return false;
  const pid = String(lic.paymentId || "").trim();
  const email = String(lic.email || "").trim().toLowerCase();
  if (!(verifyRazorpayPaymentId(pid) || verifyFounderLicenseKey(pid))) return false;
  return lic.signature === computeDeviceSignature(email, pid, lic.deviceId || "DEV");
}

/* ---------------- device identity ---------------- */
export function getDeviceId() {
  let id = ls.get(KEYS.deviceId);
  // keep v1.x ids (DEV-XXXX-XXXX) so existing signatures stay valid
  if (id && /^DEV-[A-Z0-9-]{3,32}$/i.test(id)) return id;
  id = "DEV-WEB-" + randomHex(3);
  ls.set(KEYS.deviceId, id);
  return id;
}

/* ---------------- Phase 3: licence server ---------------- */
const b64urlToText = (s) => {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  return new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
};

export function serverReady() {
  return !!(LICENSE_SERVER.enabled && LICENSE_SERVER.endpoint && typeof fetch === "function");
}

/**
 * Read a server token "<b64url(payload)>.<b64url(HMAC)>" and check it belongs to
 * this licence. The HMAC itself can only be checked by the server (the secret is
 * never shipped), which is why tokens are re-confirmed on a schedule.
 */
export function readServerToken(token, lic) {
  if (typeof token !== "string" || token.length > 4096 || token.split(".").length !== 2) return null;
  try {
    const payload = JSON.parse(b64urlToText(token.split(".")[0]));
    if (!payload || payload.v !== 1 || payload.product !== "tablesnap-pro") return null;
    if (lic && String(payload.pid).toUpperCase() !== String(lic.paymentId || "").trim().toUpperCase()) return null;
    if (lic && String(payload.email || "").toLowerCase() !== String(lic.email || "").trim().toLowerCase()) return null;
    return payload;
  } catch (e) {
    return null;
  }
}

/** true when the stored token was confirmed recently enough to skip a server check. */
export function tokenIsFresh(lic, payload) {
  const at = Number(lic.verifiedAt) || 0;
  const now = Date.now();
  if (at > now + 36e5) return false; // clock games
  const window = payload && payload.cap === false ? LICENSE_SERVER.recheckHoursAuthorized * 36e5 : LICENSE_SERVER.recheckDays * 864e5;
  return now - at < window;
}

/** @returns {Promise<{status:"verified"|"rejected"|"unavailable"|"disabled", token?:string, reason?:string}>} */
export async function verifyLicenseWithServer({ email, paymentId, deviceId }) {
  if (!serverReady()) return { status: "disabled" };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), LICENSE_SERVER.timeoutMs);
  try {
    const res = await fetch(LICENSE_SERVER.endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, paymentId, deviceId, product: "tablesnap-pro", client: "website", version: VERSION }),
      signal: ctrl.signal,
      credentials: "omit",
      cache: "no-store"
    });
    let data = {};
    try {
      data = await res.json();
    } catch (e) {}
    if (res.ok && data.ok && data.token) {
      if (readServerToken(data.token, { email, paymentId })) return { status: "verified", token: data.token };
      return { status: "unavailable", reason: "Unexpected server response" };
    }
    if (res.status >= 500 || res.status === 429 || (!res.ok && !data.code)) return { status: "unavailable", reason: "Server busy (" + res.status + ")" };
    return { status: "rejected", code: data.code, reason: data.error || "Payment could not be verified." };
  } catch (e) {
    return { status: "unavailable", reason: e && e.name === "AbortError" ? "Timed out" : "Offline" };
  } finally {
    clearTimeout(timer);
  }
}

/* ---------------- storage ---------------- */
function readLicense() {
  const raw = ls.get(KEYS.license);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (e) {
    return { broken: true };
  }
}

function saveLicense(lic) {
  const clean = { ...lic };
  Object.keys(clean).forEach((k) => clean[k] === undefined && delete clean[k]);
  ls.set(KEYS.license, JSON.stringify(clean));
  // extension sync.js listens for this and mirrors the licence into chrome.storage
  try {
    window.dispatchEvent(new CustomEvent("TABLESNAP_PRO_SYNC"));
  } catch (e) {}
}

export function clearLicense() {
  ls.del(KEYS.license);
}

/**
 * Resolve the current plan from storage (never from a cached flag).
 * @returns {Promise<{pro:boolean, email?:string, source?:string, pending?:boolean, message?:string}>}
 */
export async function getLicenseState() {
  const lic = readLicense();
  if (!lic) return { pro: false };
  if (!isStoredLicenseValid(lic)) {
    clearLicense(); // tampered / forged / from an old URL-unlock bug
    return { pro: false };
  }
  try {
    window.dispatchEvent(new CustomEvent("TABLESNAP_PRO_SYNC"));
  } catch (e) {}

  const isFounder = verifyFounderLicenseKey(lic.paymentId);
  if (!serverReady()) return { pro: true, email: lic.email, source: isFounder ? "founder" : "local" };

  // ---- Phase 3 mode: every licence needs a server-confirmed token ----
  const payload = lic.serverToken ? readServerToken(lic.serverToken, lic) : null;
  if (payload) {
    if (!tokenIsFresh(lic, payload)) backgroundRecheck(lic); // best-effort refresh, keeps Pro meanwhile
    return { pro: true, email: lic.email, source: "server" };
  }
  // No token yet (v1.3.0 customer, old founder key, or pending activation): ask the server now.
  const res = await verifyLicenseWithServer(lic);
  if (res.status === "verified") {
    saveLicense({ ...lic, serverToken: res.token, verifiedAt: Date.now(), pendingSince: undefined });
    return { pro: true, email: lic.email, source: "server" };
  }
  if (res.status === "rejected") {
    clearLicense();
    return { pro: false, message: rejectMessage(res, isFounder) };
  }
  const since = Number(lic.pendingSince) || Date.now();
  if (!lic.pendingSince) saveLicense({ ...lic, pendingSince: since });
  if (Date.now() - since < LICENSE_SERVER.pendingGraceHours * 36e5 && since <= Date.now() + 36e5) return { pro: true, email: lic.email, source: "pending", pending: true };
  return { pro: false, message: "Pro is waiting for online verification. Reconnect and reload this page." };
}

function rejectMessage(res, isFounder) {
  if (isFounder) return "That founder key is no longer valid. Activate with your checkout email and Razorpay payment ID.";
  if (res.code === "email_mismatch") return "Please activate again with the email you used at Razorpay checkout.";
  if (res.code === "payment_refunded") return "This payment was refunded, so Pro has been turned off.";
  return "We couldn't confirm that payment. Activate again with your checkout email and Razorpay payment ID.";
}

async function backgroundRecheck(lic) {
  const res = await verifyLicenseWithServer(lic);
  if (res.status === "verified") saveLicense({ ...lic, serverToken: res.token, verifiedAt: Date.now() });
  if (res.status === "rejected") clearLicense();
}

/** Activate from the website form. @returns {Promise<{ok:boolean, message:string}>} */
export async function activateLicense(rawEmail, rawId) {
  const email = String(rawEmail || "").trim().toLowerCase();
  const input = String(rawId || "").trim();
  const deviceId = getDeviceId();
  const validEmail = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);

  if (verifyFounderLicenseKey(input)) {
    const key = input.toUpperCase();
    const e = validEmail ? email : "founder@tablesnap.pro";
    const lic = { unlocked: true, email: e, paymentId: key, deviceId, signature: computeDeviceSignature(e, key, deviceId), activatedAt: new Date().toISOString() };
    if (!serverReady()) {
      saveLicense(lic);
      return { ok: true, message: "Founder key accepted. Lifetime Pro is active." };
    }
    const res = await verifyLicenseWithServer(lic);
    if (res.status === "verified") {
      saveLicense({ ...lic, serverToken: res.token, verifiedAt: Date.now() });
      return { ok: true, message: "Founder key accepted. Lifetime Pro is active." };
    }
    if (res.status === "rejected") return { ok: false, message: res.reason || "That founder key is not valid." };
    return { ok: false, message: "We couldn't reach the licence server to check that key. Please try again in a minute." };
  }
  if (!validEmail) return { ok: false, message: "Enter the email you used at checkout." };
  if (!/^pay_/i.test(input)) return { ok: false, message: "Enter the Razorpay payment ID from your receipt. It starts with pay_." };
  if (!verifyRazorpayPaymentId(input)) return { ok: false, message: "That payment ID doesn't look valid. Copy it exactly from your Razorpay receipt email." };

  const base = { unlocked: true, email, paymentId: input, deviceId, signature: computeDeviceSignature(email, input, deviceId), activatedAt: new Date().toISOString() };

  if (!serverReady()) {
    saveLicense(base);
    return { ok: true, message: "Lifetime Pro is active on this browser." };
  }
  const res = await verifyLicenseWithServer({ email, paymentId: input, deviceId });
  if (res.status === "verified") {
    saveLicense({ ...base, serverToken: res.token, verifiedAt: Date.now() });
    return { ok: true, message: "Payment verified. Lifetime Pro is active." };
  }
  if (res.status === "rejected") return { ok: false, message: res.reason || "We couldn't verify that payment." };
  saveLicense({ ...base, pendingSince: Date.now() });
  return { ok: true, message: "Pro unlocked provisionally. We'll confirm the payment next time you're online." };
}

/* ---------------- in-page Razorpay Checkout ---------------- */

async function postJson(url, body) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), LICENSE_SERVER.timeoutMs);
  try {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: ctrl.signal, credentials: "omit", cache: "no-store" });
    let data = {};
    try {
      data = await res.json();
    } catch (e) {}
    return { status: res.status, data };
  } catch (e) {
    return { status: 0, data: {} };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Ask the server for a Razorpay order. Only the currency is sent: the amount is
 * fixed on the server. @returns {Promise<{ok:true, orderId, amount, currency, keyId}|{ok:false}>}
 */
export async function createOrder(currency) {
  const { status, data } = await postJson(LICENSE_SERVER.orderEndpoint, { currency });
  if (status === 200 && data.ok && /^order_/.test(data.orderId || "") && data.keyId) return data;
  return { ok: false, status, error: data.error };
}

/**
 * Finish an in-page checkout: send Razorpay's signed response to the server,
 * which checks the signature and the payment, then store the licence.
 * @returns {Promise<{ok:boolean, message:string, paymentId?:string}>}
 */
export async function activateFromCheckout(response) {
  const deviceId = getDeviceId();
  const body = {
    razorpay_order_id: response && response.razorpay_order_id,
    razorpay_payment_id: response && response.razorpay_payment_id,
    razorpay_signature: response && response.razorpay_signature,
    deviceId,
    product: "tablesnap-pro",
    client: "website",
    version: VERSION
  };
  const { status, data } = await postJson(LICENSE_SERVER.endpoint, body);
  const pid = String(body.razorpay_payment_id || "");
  if (status === 200 && data.ok && data.token && data.paymentId === pid) {
    const email = String(data.email || "").trim().toLowerCase();
    const lic = { unlocked: true, email, paymentId: pid, deviceId, signature: computeDeviceSignature(email, pid, deviceId), activatedAt: new Date().toISOString() };
    if (!readServerToken(data.token, lic)) return { ok: false, paymentId: pid, message: "Payment received, but we couldn't finish activation. Use Restore purchase with your checkout email." };
    saveLicense({ ...lic, serverToken: data.token, verifiedAt: Date.now() }); // also fires TABLESNAP_PRO_SYNC for the extension
    return { ok: true, paymentId: pid, message: "Payment confirmed. Lifetime Pro is active." };
  }
  return { ok: false, paymentId: pid, message: (data && data.error) || "Payment received, but we couldn't confirm it yet. Use Restore purchase with your checkout email." };
}

/**
 * Razorpay redirect handling. The Payment Page sends buyers back to
 * /?payment=success (Razorpay may append razorpay_payment_id=pay_…). We NEVER
 * unlock from the URL: it only opens the activation form, pre-filled, and the
 * payment is then confirmed by /api/verify-payment. Params are stripped from
 * the address bar so they don't linger in history or get shared.
 * ?checkout=1 (the extension's Upgrade button) asks the page to open checkout.
 * @returns {{returned:boolean, wantsCheckout:boolean, pid:string}}
 */
export function readCheckoutReturn() {
  let pid = "";
  let returned = false;
  let wantsCheckout = false;
  try {
    const url = new URL(window.location.href);
    const q = url.searchParams;
    pid = (q.get("razorpay_payment_id") || q.get("payment_id") || "").trim();
    returned = !!pid || q.get("payment") === "success" || q.has("razorpay_payment_link_status") || q.has("pro_activated");
    wantsCheckout = q.get("checkout") === "1";
    if (returned || wantsCheckout || q.has("payment") || q.has("checkout")) {
      ["razorpay_payment_id", "payment_id", "payment", "checkout", "razorpay_payment_link_id", "razorpay_payment_link_reference_id", "razorpay_payment_link_status", "razorpay_payment_page_id", "razorpay_signature", "pro_activated"].forEach((k) => q.delete(k));
      window.history.replaceState({}, document.title, url.pathname + (url.search || "") + url.hash);
    }
  } catch (e) {}
  return { returned, wantsCheckout, pid: /^pay_[A-Za-z0-9]{6,30}$/.test(pid) ? pid : "" };
}

/** v2.0.0 name kept for callers that only need the pre-fill ID. */
export function readRedirectPaymentId() {
  return readCheckoutReturn().pid;
}

/* ---------------- daily free-export quota ----------------
 * { date, used, h } where h ties the count to this device. Editing the number
 * in DevTools breaks h and the day counts as used up. (Deleting the key still
 * resets it: nothing purely client-side can stop that; the 10-row cap and the
 * Pro-only formats remain.)                                                  */
function today() {
  const d = new Date();
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
}
const quotaHash = (date, used) => djb2Hex(`${date}|${used}|${getDeviceId()}|TS_Q`, 6);

export function getExportsUsed(limit) {
  const raw = ls.get(KEYS.quota);
  if (!raw) return 0;
  try {
    const q = JSON.parse(raw);
    if (!q || q.date !== today()) return 0;
    const used = Math.max(0, parseInt(q.used, 10) || 0);
    if (q.h === undefined && used <= limit) return used; // v1.3.0 shape
    return q.h === quotaHash(q.date, used) ? used : limit;
  } catch (e) {
    return limit;
  }
}

export function consumeExport(limit) {
  const next = Math.min(limit, getExportsUsed(limit) + 1);
  const d = today();
  ls.set(KEYS.quota, JSON.stringify({ date: d, used: next, h: quotaHash(d, next) }));
  return next;
}
