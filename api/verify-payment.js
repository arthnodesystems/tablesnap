/*
 * TableSnap Pro — Vercel serverless licence verification (Phase 3)
 *
 * POST /api/verify-payment  { email, paymentId, deviceId }
 *   paymentId is either a Razorpay payment ID (pay_…) or a founder key (TSPRO-…).
 *   200 { ok:true, token, plan, captured }   licence confirmed, token is HMAC-signed
 *   4xx { ok:false, code, error }            payment rejected (clients clear the licence)
 *   5xx { ok:false, code, error }            server not ready / Razorpay down (clients keep a 72h grace)
 * GET  /api/verify-payment  -> { ok:true, configured } health check, never reveals secrets
 *
 * Environment variables (Vercel → Project → Settings → Environment Variables):
 *   RAZORPAY_KEY_ID          live key id   (rzp_live_…)
 *   RAZORPAY_KEY_SECRET      live key secret
 *   LICENSE_SIGNING_SECRET   long random string used to HMAC-sign licence tokens
 *   FOUNDER_KEYS             optional, comma separated TSPRO-XXXX-XXXX-XXXX keys that stay valid
 *
 * Secrets are read only here, on the server. Nothing in this file ships to a browser.
 */
"use strict";

const crypto = require("crypto");

const MIN_AMOUNT = { INR: 29900, USD: 1900 }; // ₹299.00 / $19.00 in the smallest unit
const PAYMENT_ID_RE = /^pay_[A-Za-z0-9]{14}$/;
const FOUNDER_RE = /^TSPRO-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const RAZORPAY_TIMEOUT_MS = 7000;

function setCors(res) {
  // The extension (chrome-extension://…) and the website both call this endpoint.
  // No cookies or credentials are used, so a wildcard origin is safe here.
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Max-Age", "86400");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
}

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(body));
}

const fail = (res, status, code, error) => send(res, status, { ok: false, code, error });

const b64url = (buf) => Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

function signToken(payload, secret) {
  const p = b64url(JSON.stringify(payload));
  const s = b64url(crypto.createHmac("sha256", secret).update(p).digest());
  return p + "." + s;
}

/** Exported for tests and for any future server-side check of a client token. */
function verifyToken(token, secret) {
  if (typeof token !== "string" || token.split(".").length !== 2) return null;
  const [p, s] = token.split(".");
  const expected = b64url(crypto.createHmac("sha256", secret).update(p).digest());
  const a = Buffer.from(s);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    return JSON.parse(Buffer.from(p.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
  } catch (e) {
    return null;
  }
}

function founderKeys() {
  return new Set(
    String(process.env.FOUNDER_KEYS || "")
      .split(/[\s,]+/)
      .map((k) => k.trim().toUpperCase())
      .filter((k) => FOUNDER_RE.test(k))
  );
}

async function readBody(req) {
  if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) return req.body;
  let raw = typeof req.body === "string" ? req.body : Buffer.isBuffer(req.body) ? req.body.toString("utf8") : null;
  if (raw === null) {
    raw = await new Promise((resolve, reject) => {
      let data = "";
      req.on("data", (c) => {
        data += c;
        if (data.length > 16384) reject(new Error("too_large"));
      });
      req.on("end", () => resolve(data));
      req.on("error", reject);
    });
  }
  return raw ? JSON.parse(raw) : {};
}

async function fetchPayment(paymentId, keyId, keySecret) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), RAZORPAY_TIMEOUT_MS);
  try {
    const r = await fetch("https://api.razorpay.com/v1/payments/" + encodeURIComponent(paymentId), {
      headers: { Authorization: "Basic " + Buffer.from(keyId + ":" + keySecret).toString("base64") },
      signal: ctrl.signal
    });
    let data = null;
    try {
      data = await r.json();
    } catch (e) {
      data = null;
    }
    return { status: r.status, data };
  } finally {
    clearTimeout(timer);
  }
}

/** Emails a buyer may have given at checkout: the payment email plus any email in the notes (Payment Page fields). */
function paymentEmails(p) {
  const out = new Set();
  if (p && typeof p.email === "string") out.add(p.email.trim().toLowerCase());
  if (p && p.notes && typeof p.notes === "object") {
    Object.values(p.notes).forEach((v) => {
      if (typeof v === "string" && EMAIL_RE.test(v.trim())) out.add(v.trim().toLowerCase());
    });
  }
  return out;
}

async function handler(req, res) {
  setCors(res);
  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    return res.end();
  }

  const signingSecret = process.env.LICENSE_SIGNING_SECRET || "";
  const keyId = process.env.RAZORPAY_KEY_ID || "";
  const keySecret = process.env.RAZORPAY_KEY_SECRET || "";
  const configured = signingSecret.length >= 32 && !!keyId && !!keySecret;

  if (req.method === "GET") return send(res, 200, { ok: true, service: "tablesnap-verify-payment", configured, mode: keyId.startsWith("rzp_live_") ? "live" : keyId ? "test" : "none" });
  if (req.method !== "POST") return fail(res, 405, "method_not_allowed", "Use POST.");

  let body;
  try {
    body = await readBody(req);
  } catch (e) {
    return fail(res, 400, "bad_request", "Send a JSON body with email and paymentId.");
  }
  const email = String((body && body.email) || "").trim().toLowerCase();
  const rawId = String((body && body.paymentId) || "").trim();
  const deviceId = String((body && body.deviceId) || "").slice(0, 64);

  if (signingSecret.length < 32) return fail(res, 503, "not_configured", "Licence server is not configured yet. Pro stays unlocked provisionally; try again later.");

  const now = Math.floor(Date.now() / 1000);

  /* ---------- founder keys: only keys listed in FOUNDER_KEYS are valid ---------- */
  if (/^TSPRO-/i.test(rawId)) {
    const key = rawId.toUpperCase();
    if (!FOUNDER_RE.test(key) || !founderKeys().has(key)) return fail(res, 403, "founder_key_revoked", "That founder key is not valid. Email arthnodesystems@gmail.com if you think this is a mistake.");
    const token = signToken({ v: 1, product: "tablesnap-pro", pid: key, email, dev: deviceId, plan: "founder", cap: true, iat: now }, signingSecret);
    return send(res, 200, { ok: true, token, plan: "founder", captured: true });
  }

  /* ---------- Razorpay payments ---------- */
  if (!PAYMENT_ID_RE.test(rawId)) return fail(res, 400, "invalid_payment_id", "That payment ID doesn't look right. Copy it exactly from your Razorpay receipt (it starts with pay_).");
  if (!EMAIL_RE.test(email)) return fail(res, 400, "invalid_email", "Enter the email you used at checkout.");
  if (!keyId || !keySecret) return fail(res, 503, "not_configured", "Licence server is not configured yet. Pro stays unlocked provisionally; try again later.");

  let rp;
  try {
    rp = await fetchPayment(rawId, keyId, keySecret);
  } catch (e) {
    return fail(res, 503, "razorpay_unreachable", "Couldn't reach Razorpay. Please try again in a minute.");
  }
  if (rp.status === 401 || rp.status === 403) {
    console.error("verify-payment: Razorpay rejected the API keys (status " + rp.status + ")");
    return fail(res, 503, "razorpay_auth", "Licence server is misconfigured. Please try again later.");
  }
  if (rp.status === 400 || rp.status === 404) return fail(res, 404, "payment_not_found", "We couldn't find that payment. Check the payment ID on your Razorpay receipt.");
  if (rp.status === 429 || rp.status >= 500 || !rp.data) return fail(res, 503, "razorpay_unavailable", "Razorpay is busy. Please try again in a minute.");
  if (rp.status !== 200) return fail(res, 502, "razorpay_error", "Unexpected response from Razorpay. Please try again later.");

  const p = rp.data;
  if (p.id !== rawId) return fail(res, 404, "payment_not_found", "We couldn't find that payment. Check the payment ID on your Razorpay receipt.");
  if (p.status === "refunded" || p.refund_status === "full") return fail(res, 403, "payment_refunded", "This payment was refunded, so Pro is no longer active for it.");
  if (p.status !== "captured" && p.status !== "authorized") return fail(res, 402, "payment_not_completed", "This payment hasn't completed yet (status: " + String(p.status || "unknown") + "). If you were charged, wait a few minutes and try again.");

  const currency = String(p.currency || "").toUpperCase();
  const min = MIN_AMOUNT[currency];
  const amount = Number(p.amount) || 0;
  if (!min || amount < min) return fail(res, 402, "amount_mismatch", "This payment isn't for TableSnap Pro (₹299 or $19). Email arthnodesystems@gmail.com with your receipt.");
  if (amount - (Number(p.amount_refunded) || 0) < min) return fail(res, 403, "payment_refunded", "This payment was refunded, so Pro is no longer active for it.");

  if (!paymentEmails(p).has(email)) return fail(res, 403, "email_mismatch", "That email doesn't match this payment. Use the email you entered at Razorpay checkout.");

  const captured = p.status === "captured";
  const token = signToken({ v: 1, product: "tablesnap-pro", pid: rawId, email, dev: deviceId, plan: "lifetime", cap: captured, iat: now }, signingSecret);
  return send(res, 200, { ok: true, token, plan: "lifetime", captured });
}

module.exports = handler;
module.exports.signToken = signToken;
module.exports.verifyToken = verifyToken;
module.exports.MIN_AMOUNT = MIN_AMOUNT;
