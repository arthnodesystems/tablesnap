/*
 * TableSnap Pro website — licence layer (v2.0.0)
 *
 * Mirrors extension/lib/license.js so the website and extension accept exactly
 * the same licences, and the extension's sync.js can copy the website licence
 * (localStorage "tablesnap_pro_license") into chrome.storage.
 *
 * Layer 1 (now):    founder keys TSPRO-XXXX-XXXX-CCCC, Razorpay payment-ID shape
 *                   checks, device-bound DJB2 signature (tampered => wiped).
 * Layer 2 (Phase 3): flip LICENSE_SERVER.enabled + paste the PUBLIC key. Every
 *                   Razorpay activation is then confirmed by /api/verify-payment,
 *                   which returns an ECDSA P-256 token (PHASE3_CONTRACT.md).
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
 * Leave enabled:false until /api/verify-payment is deployed. Then paste the
 * same PUBLIC JWK as extension/lib/config.js. The private key lives only in
 * Vercel env vars.                                                         */
export const LICENSE_SERVER = {
  enabled: false,
  endpoint: "/api/verify-payment",
  publicKeyJwk: null, // { kty: "EC", crv: "P-256", x: "...", y: "..." }
  timeoutMs: 8000,
  pendingGraceHours: 72,
  recheckDays: 14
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

/* ---------------- Phase 3 hook ---------------- */
const b64urlToBytes = (s) => {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
};

export function serverReady() {
  return !!(LICENSE_SERVER.enabled && LICENSE_SERVER.endpoint && LICENSE_SERVER.publicKeyJwk && window.crypto && crypto.subtle);
}

/** Verify "<b64url(payload)>.<b64url(ECDSA P-256 raw r||s)>" against the public key. */
export async function verifyServerToken(token, paymentId) {
  if (!serverReady() || typeof token !== "string" || token.split(".").length !== 2) return null;
  try {
    const [p, s] = token.split(".");
    const key = await crypto.subtle.importKey("jwk", LICENSE_SERVER.publicKeyJwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, b64urlToBytes(s), new TextEncoder().encode(p));
    if (!ok) return null;
    const payload = JSON.parse(new TextDecoder().decode(b64urlToBytes(p)));
    if (payload.v !== 1 || payload.product !== "tablesnap-pro") return null;
    if (paymentId && payload.pid !== paymentId) return null;
    return payload;
  } catch (e) {
    return null;
  }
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
      if (await verifyServerToken(data.token, paymentId)) return { status: "verified", token: data.token };
      return { status: "rejected", reason: "Server token failed signature check." };
    }
    if (res.status >= 500 || res.status === 429) return { status: "unavailable", reason: "Server busy (" + res.status + ")" };
    return { status: "rejected", reason: data.error || "Payment could not be verified." };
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
  if (!serverReady() || isFounder) return { pro: true, email: lic.email, source: isFounder ? "founder" : "local" };

  // ---- Phase 3 mode ----
  if (lic.serverToken && (await verifyServerToken(lic.serverToken, lic.paymentId))) {
    if (Date.now() - (lic.verifiedAt || 0) > LICENSE_SERVER.recheckDays * 864e5) backgroundRecheck(lic);
    return { pro: true, email: lic.email, source: "server" };
  }
  const res = await verifyLicenseWithServer(lic);
  if (res.status === "verified") {
    saveLicense({ ...lic, serverToken: res.token, verifiedAt: Date.now(), pendingSince: undefined });
    return { pro: true, email: lic.email, source: "server" };
  }
  if (res.status === "rejected") {
    clearLicense();
    return { pro: false, message: "We couldn't confirm that payment. Activate again with your checkout email and Razorpay payment ID." };
  }
  const since = lic.pendingSince || Date.now();
  if (!lic.pendingSince) saveLicense({ ...lic, pendingSince: since });
  if (Date.now() - since < LICENSE_SERVER.pendingGraceHours * 36e5) return { pro: true, email: lic.email, source: "pending", pending: true };
  return { pro: false, message: "Pro is waiting for online verification. Reconnect and reload this page." };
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
    saveLicense({ unlocked: true, email: e, paymentId: key, deviceId, signature: computeDeviceSignature(e, key, deviceId), activatedAt: new Date().toISOString() });
    return { ok: true, message: "Founder key accepted. Lifetime Pro is active." };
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

/**
 * Razorpay redirect handling. Payment Pages can send buyers back with
 * ?razorpay_payment_id=pay_… — we NEVER unlock from that. We only read it to
 * pre-fill the activation form, then strip it from the address bar.
 */
export function readRedirectPaymentId() {
  let pid = "";
  try {
    const url = new URL(window.location.href);
    pid = (url.searchParams.get("razorpay_payment_id") || url.searchParams.get("payment_id") || "").trim();
    if (pid || url.searchParams.has("razorpay_payment_link_status") || url.searchParams.has("pro_activated")) {
      ["razorpay_payment_id", "payment_id", "razorpay_payment_link_id", "razorpay_payment_link_reference_id", "razorpay_payment_link_status", "razorpay_signature", "pro_activated"].forEach((k) =>
        url.searchParams.delete(k)
      );
      window.history.replaceState({}, document.title, url.pathname + (url.search || "") + url.hash);
    }
  } catch (e) {}
  return /^pay_[A-Za-z0-9]{6,30}$/.test(pid) ? pid : "";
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
