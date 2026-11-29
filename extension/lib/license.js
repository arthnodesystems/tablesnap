/*
 * TableSnap Pro — licence layer (v2.0.0)
 *
 * Layer 1: client-side checks, backward compatible with v1.3.0 storage
 *          - founder keys TSPRO-XXXX-XXXX-CCCC (shape + DJB2 checksum)
 *          - Razorpay payment ID shape + entropy validation
 *          - device-bound storage signature (tamper => wiped)
 * Layer 2: verifyLicenseWithServer() calls /api/verify-payment, which looks
 *          the payment up in Razorpay (or checks the FOUNDER_KEYS allow-list)
 *          and returns an HMAC-SHA256 signed token. The secret stays on the
 *          server, so the extension stores the token and re-confirms it on a
 *          schedule; refunds and revoked founder keys drop out at the recheck.
 *          A founder key that only passes the checksum no longer unlocks Pro.
 *
 * Honest limit: anything enforced only on the client can be bypassed by a
 * determined user who edits the extension's code. Layer 2 closes the
 * "type any pay_ ID" hole; nothing client-side closes the "patch the JS" one.
 */
import { KEYS, LICENSE_SERVER, VERSION } from "./config.js";
import { djb2Hex, randomHex } from "./hash.js";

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
  // Deliberately identical to v1.3.0: stricter rules would wipe some genuine
  // customers' stored licences and add no real security (a faker just types
  // another random-looking string). Only Phase 3 server checks stop fakes.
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
  const devId = lic.deviceId || "DEV";
  if (!(verifyRazorpayPaymentId(pid) || verifyFounderLicenseKey(pid))) return false;
  return lic.signature === computeDeviceSignature(email, pid, devId);
}

/* ---------------- device identity ---------------- */

export async function getDeviceId() {
  const s = await chrome.storage.local.get(KEYS.deviceId);
  if (s[KEYS.deviceId]) return s[KEYS.deviceId];
  const id = "DEV-CHR-" + randomHex(3);
  await chrome.storage.local.set({ [KEYS.deviceId]: id });
  return id;
}

/* ---------------- Phase 3: licence server ---------------- */

const b64urlToText = (s) => {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  return new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
};

export function serverReady() {
  return !!(LICENSE_SERVER.enabled && LICENSE_SERVER.endpoint);
}

/**
 * Read a server token "<b64url(payload)>.<b64url(HMAC)>" and check it belongs to
 * this licence. Only the server can check the HMAC (the secret never ships),
 * which is why tokens are re-confirmed on a schedule.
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
  const win = payload && payload.cap === false ? LICENSE_SERVER.recheckHoursAuthorized * 36e5 : LICENSE_SERVER.recheckDays * 864e5;
  return now - at < win;
}

/**
 * Ask /api/verify-payment to confirm a Razorpay payment or founder key.
 * @returns {Promise<{status:"verified"|"rejected"|"unavailable"|"disabled", token?:string, code?:string, reason?:string}>}
 */
export async function verifyLicenseWithServer({ email, paymentId, deviceId }) {
  if (!serverReady()) return { status: "disabled" };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), LICENSE_SERVER.timeoutMs);
  try {
    const res = await fetch(LICENSE_SERVER.endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, paymentId, deviceId, product: "tablesnap-pro", client: "extension", version: VERSION }),
      signal: ctrl.signal,
      credentials: "omit",
      cache: "no-store"
    });
    let data = {};
    try {
      data = await res.json();
    } catch (e) {
      data = {};
    }
    if (res.ok && data.ok && data.token) {
      if (readServerToken(data.token, { email, paymentId })) return { status: "verified", token: data.token };
      return { status: "unavailable", reason: "Unexpected server response" };
    }
    // 5xx / 429 / a non-JSON error page (e.g. not deployed yet) => keep the grace period
    if (res.status >= 500 || res.status === 429 || (!res.ok && !data.code)) return { status: "unavailable", reason: "Server busy (" + res.status + ")" };
    return { status: "rejected", code: data.code, reason: data.error || "Payment could not be verified." };
  } catch (e) {
    return { status: "unavailable", reason: e && e.name === "AbortError" ? "Timed out" : "Offline" };
  } finally {
    clearTimeout(timer);
  }
}

function rejectMessage(res, isFounder) {
  if (isFounder) return "That founder key is no longer valid. Activate with your checkout email and Razorpay payment ID.";
  if (res.code === "email_mismatch") return "Please activate again with the email you used at Razorpay checkout.";
  if (res.code === "payment_refunded") return "This payment was refunded, so Pro has been turned off.";
  return "We couldn't confirm that payment. Activate again with your checkout email and Razorpay payment ID.";
}

/* ---------------- storage ---------------- */

async function readStored() {
  const [loc, syn] = await Promise.all([
    chrome.storage.local.get([KEYS.license, KEYS.legacyKey]),
    chrome.storage.sync.get([KEYS.license]).catch(() => ({}))
  ]);
  return { loc, syn };
}

async function saveLicense(lic) {
  await chrome.storage.local.set({ [KEYS.license]: lic });
  try {
    await chrome.storage.sync.set({ [KEYS.license]: lic });
  } catch (e) {}
}

export async function clearLicense() {
  await chrome.storage.local.remove([KEYS.license, KEYS.legacyKey]);
  try {
    await chrome.storage.sync.remove([KEYS.license]);
  } catch (e) {}
}

/**
 * Resolve the current plan. Always reads storage fresh (never trusts a cached
 * in-memory flag) and wipes tampered objects from BOTH storage areas.
 * @returns {Promise<{pro:boolean, email?:string, source?:string, pending?:boolean, message?:string}>}
 */
export async function getLicenseState() {
  const { loc, syn } = await readStored();
  const candidates = [loc[KEYS.license], syn[KEYS.license]].filter(Boolean);
  // prefer a copy that already carries a server token (e.g. synced from the website)
  let valid = candidates.filter(isStoredLicenseValid).sort((a, b) => (Number(b.verifiedAt) || 0) - (Number(a.verifiedAt) || 0))[0];

  if (!valid && candidates.length) await clearLicense(); // tampered / forged

  if (!valid) {
    // v1.x: bare founder key stored on its own
    const legacy = loc[KEYS.legacyKey];
    if (!legacy || !verifyFounderLicenseKey(legacy)) return { pro: false };
    if (!serverReady()) return { pro: true, email: "Founder key", source: "founder" };
    // Phase 3: a checksum-valid key is not enough any more. Convert it to a
    // normal licence object and let the server confirm it below.
    const key = String(legacy).trim().toUpperCase();
    const deviceId = await getDeviceId();
    const e = "founder@tablesnap.pro";
    valid = { unlocked: true, email: e, paymentId: key, deviceId, signature: computeDeviceSignature(e, key, deviceId), activatedAt: new Date().toISOString() };
    await saveLicense(valid);
  }

  // keep both areas in step (sync copy restores Pro after a reinstall)
  if (!loc[KEYS.license] || !syn[KEYS.license] || loc[KEYS.license].verifiedAt !== valid.verifiedAt) await saveLicense(valid);

  const isFounder = verifyFounderLicenseKey(valid.paymentId);
  if (!serverReady()) {
    return { pro: true, email: valid.email, source: isFounder ? "founder" : "local" };
  }

  // ---- Phase 3 mode: every licence needs a server-confirmed token ----
  const payload = valid.serverToken ? readServerToken(valid.serverToken, valid) : null;
  if (payload) {
    if (!tokenIsFresh(valid, payload)) backgroundRecheck(valid); // best-effort refresh, keeps Pro meanwhile
    return { pro: true, email: valid.email, source: "server" };
  }
  // No token yet (v1.3.0 customer, old founder key, or pending activation): ask the server now.
  const res = await verifyLicenseWithServer({ email: valid.email, paymentId: valid.paymentId, deviceId: valid.deviceId });
  if (res.status === "verified") {
    const { pendingSince, ...rest } = valid;
    await saveLicense({ ...rest, serverToken: res.token, verifiedAt: Date.now() });
    return { pro: true, email: valid.email, source: "server" };
  }
  if (res.status === "rejected") {
    await clearLicense();
    return { pro: false, message: rejectMessage(res, isFounder) };
  }
  // unavailable: provisional unlock within the grace window
  const since = Number(valid.pendingSince) || Date.now();
  if (!valid.pendingSince) await saveLicense({ ...valid, pendingSince: since });
  if (Date.now() - since < LICENSE_SERVER.pendingGraceHours * 36e5 && since <= Date.now() + 36e5) {
    return { pro: true, email: valid.email, source: "pending", pending: true };
  }
  return { pro: false, message: "Pro is waiting for online verification. Connect to the internet and reopen TableSnap." };
}

async function backgroundRecheck(lic) {
  const res = await verifyLicenseWithServer({ email: lic.email, paymentId: lic.paymentId, deviceId: lic.deviceId });
  if (res.status === "verified") await saveLicense({ ...lic, serverToken: res.token, verifiedAt: Date.now() });
  if (res.status === "rejected") await clearLicense(); // refunded / charged back
}

/**
 * Activate from the popup form.
 * @returns {Promise<{ok:boolean, message:string}>}
 */
export async function activateLicense(rawEmail, rawId) {
  const email = String(rawEmail || "").trim().toLowerCase();
  const input = String(rawId || "").trim();
  const deviceId = await getDeviceId();
  const validEmail = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);

  if (verifyFounderLicenseKey(input)) {
    const key = input.toUpperCase();
    const e = validEmail ? email : "founder@tablesnap.pro";
    const lic = { unlocked: true, email: e, paymentId: key, deviceId, signature: computeDeviceSignature(e, key, deviceId), activatedAt: new Date().toISOString() };
    if (!serverReady()) {
      await saveLicense(lic);
      await chrome.storage.local.set({ [KEYS.legacyKey]: key });
      return { ok: true, message: "Founder key accepted. Lifetime Pro is active." };
    }
    const res = await verifyLicenseWithServer(lic);
    if (res.status === "verified") {
      await saveLicense({ ...lic, serverToken: res.token, verifiedAt: Date.now() });
      return { ok: true, message: "Founder key accepted. Lifetime Pro is active." };
    }
    if (res.status === "rejected") return { ok: false, message: res.reason || "That founder key is not valid." };
    return { ok: false, message: "We couldn't reach the licence server to check that key. Please try again in a minute." };
  }

  if (!validEmail) return { ok: false, message: "Enter the email you used at checkout." };
  if (!/^pay_/i.test(input)) return { ok: false, message: "Enter the Razorpay payment ID from your receipt. It starts with pay_." };
  if (!verifyRazorpayPaymentId(input)) return { ok: false, message: "That payment ID doesn't look valid. Copy it exactly from your Razorpay receipt email." };

  const base = {
    unlocked: true,
    email,
    paymentId: input,
    deviceId,
    signature: computeDeviceSignature(email, input, deviceId),
    activatedAt: new Date().toISOString()
  };

  if (!serverReady()) {
    await saveLicense(base);
    return { ok: true, message: "Lifetime Pro is active on this browser." };
  }

  const res = await verifyLicenseWithServer({ email, paymentId: input, deviceId });
  if (res.status === "verified") {
    await saveLicense({ ...base, serverToken: res.token, verifiedAt: Date.now() });
    return { ok: true, message: "Payment verified. Lifetime Pro is active." };
  }
  if (res.status === "rejected") return { ok: false, message: res.reason || "We couldn't verify that payment." };
  await saveLicense({ ...base, pendingSince: Date.now() });
  return { ok: true, message: "Pro unlocked provisionally. We'll confirm the payment next time you're online." };
}
