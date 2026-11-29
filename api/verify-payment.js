/*
 * TableSnap Pro — Vercel serverless licence verification (Phase 3)
 *
 * POST /api/verify-payment, two modes:
 *   (a) in-page checkout  { razorpay_order_id, razorpay_payment_id, razorpay_signature, deviceId }
 *       Checks Razorpay's checkout signature HMAC_SHA256(order_id + "|" + payment_id, KEY_SECRET),
 *       then fetches the payment for the buyer's email, status, amount and refunds.
 *   (b) restore purchase  { email, paymentId, deviceId }
 *       paymentId is either a Razorpay payment ID (pay_…) or a founder key (TSPRO-…).
 *   200 { ok:true, token, plan, captured, email, paymentId }   licence confirmed, token is HMAC-signed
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
const { originAllowed } = require("./_lib/origin.js");

const MIN_AMOUNT = { INR: 29900, USD: 1900 }; // ₹299.00 / $19.00 in the smallest unit
const PAYMENT_ID_RE = /^pay_[A-Za-z0-9]{14}$/;
const ORDER_ID_RE = /^order_[A-Za-z0-9]{14}$/;
const DEFAULT_EMAIL = "customer@tablesnap.pro"; // same default the licence signature uses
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

/** Razorpay Standard Checkout signature: HMAC_SHA256(order_id + "|" + payment_id, key_secret), hex. */
function checkoutSignatureValid(orderId, paymentId, signature, keySecret) {
  if (typeof signature !== "string" || !/^[a-f0-9]{64}$/i.test(signature)) return false;
  const expected = crypto.createHmac("sha256", keySecret).update(orderId + "|" + paymentId).digest("hex");
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature.toLowerCase()));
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
  if (!originAllowed(req)) return fail(res, 403, "origin_not_allowed", "This extension isn't allowed to use the TableSnap Pro licence server.");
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
    return send(res, 200, { ok: true, token, plan: "founder", captured: true, email, paymentId: key });
  }

  /* ---------- (a) in-page checkout: signed by Razorpay, email comes from the payment ---------- */
  const orderId = String((body && body.razorpay_order_id) || "").trim();
  if (orderId || (body && body.razorpay_signature)) {
    const payId = String((body && body.razorpay_payment_id) || "").trim();
    if (!ORDER_ID_RE.test(orderId) || !PAYMENT_ID_RE.test(payId)) return fail(res, 400, "invalid_checkout", "Checkout response was incomplete. If you were charged, use Restore purchase with your payment ID.");
    if (!keyId || !keySecret) return fail(res, 503, "not_configured", "Licence server is not configured yet. Please try again later.");
    if (!checkoutSignatureValid(orderId, payId, body.razorpay_signature, keySecret)) return fail(res, 403, "invalid_signature", "We couldn't confirm this checkout. If you were charged, use Restore purchase with your payment ID.");
    const p = await loadPayment(res, payId, keyId, keySecret);
    if (!p) return;
    if (p.order_id !== orderId) return fail(res, 403, "order_mismatch", "This payment doesn't belong to that order.");
    if (!paymentAcceptable(res, p)) return;
    const emails = paymentEmails(p);
    const buyerEmail = (typeof p.email === "string" && EMAIL_RE.test(p.email.trim()) ? p.email.trim().toLowerCase() : [...emails][0]) || DEFAULT_EMAIL;
    return issue(res, payId, buyerEmail, deviceId, p.status === "captured", signingSecret, now);
  }

  /* ---------- (b) restore purchase: email + payment ID typed by the buyer ---------- */
  if (!PAYMENT_ID_RE.test(rawId)) return fail(res, 400, "invalid_payment_id", "That payment ID doesn't look right. Copy it exactly from your Razorpay receipt (it starts with pay_).");
  if (!EMAIL_RE.test(email)) return fail(res, 400, "invalid_email", "Enter the email you used at checkout.");
  if (!keyId || !keySecret) return fail(res, 503, "not_configured", "Licence server is not configured yet. Pro stays unlocked provisionally; try again later.");

  const p = await loadPayment(res, rawId, keyId, keySecret);
  if (!p) return;
  if (!paymentAcceptable(res, p)) return;
  const emails = paymentEmails(p);
  // A payment with no email on record (checkout email made optional) can only be restored by its payment ID.
  if (emails.size && !emails.has(email)) return fail(res, 403, "email_mismatch", "That email doesn't match this payment. Use the email you entered at Razorpay checkout.");
  return issue(res, rawId, email, deviceId, p.status === "captured", signingSecret, now);
}

/** Fetch a payment; on any problem the error response is sent and null returned. */
async function loadPayment(res, paymentId, keyId, keySecret) {
  let rp;
  try {
    rp = await fetchPayment(paymentId, keyId, keySecret);
  } catch (e) {
    fail(res, 503, "razorpay_unreachable", "Couldn't reach Razorpay. Please try again in a minute.");
    return null;
  }
  if (rp.status === 401 || rp.status === 403) {
    console.error("verify-payment: Razorpay rejected the API keys (status " + rp.status + ")");
    fail(res, 503, "razorpay_auth", "Licence server is misconfigured. Please try again later.");
    return null;
  }
  if (rp.status === 400 || rp.status === 404) {
    fail(res, 404, "payment_not_found", "We couldn't find that payment. Check the payment ID on your Razorpay receipt.");
    return null;
  }
  if (rp.status === 429 || rp.status >= 500 || !rp.data) {
    fail(res, 503, "razorpay_unavailable", "Razorpay is busy. Please try again in a minute.");
    return null;
  }
  if (rp.status !== 200) {
    fail(res, 502, "razorpay_error", "Unexpected response from Razorpay. Please try again later.");
    return null;
  }
  if (rp.data.id !== paymentId) {
    fail(res, 404, "payment_not_found", "We couldn't find that payment. Check the payment ID on your Razorpay receipt.");
    return null;
  }
  return rp.data;
}

/** Status, amount and refund rules shared by both modes. Sends the error and returns false when not acceptable. */
function paymentAcceptable(res, p) {
  if (p.status === "refunded" || p.refund_status === "full") return fail(res, 403, "payment_refunded", "This payment was refunded, so Pro is no longer active for it."), false;
  if (p.status !== "captured" && p.status !== "authorized") return fail(res, 402, "payment_not_completed", "This payment hasn't completed yet (status: " + String(p.status || "unknown") + "). If you were charged, wait a few minutes and try again."), false;
  const min = MIN_AMOUNT[String(p.currency || "").toUpperCase()];
  const amount = Number(p.amount) || 0;
  if (!min || amount < min) return fail(res, 402, "amount_mismatch", "This payment isn't for TableSnap Pro (₹299 or $19). Email arthnodesystems@gmail.com with your receipt."), false;
  if (amount - (Number(p.amount_refunded) || 0) < min) return fail(res, 403, "payment_refunded", "This payment was refunded, so Pro is no longer active for it."), false;
  return true;
}

function issue(res, paymentId, email, deviceId, captured, signingSecret, now) {
  const token = signToken({ v: 1, product: "tablesnap-pro", pid: paymentId, email, dev: deviceId, plan: "lifetime", cap: captured, iat: now }, signingSecret);
  return send(res, 200, { ok: true, token, plan: "lifetime", captured, email, paymentId });
}

module.exports = handler;
module.exports.signToken = signToken;
module.exports.verifyToken = verifyToken;
module.exports.MIN_AMOUNT = MIN_AMOUNT;
module.exports.checkoutSignatureValid = checkoutSignatureValid;
