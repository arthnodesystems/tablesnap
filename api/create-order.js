/*
 * TableSnap Pro — create a Razorpay order for the in-page Standard Checkout.
 *
 * POST /api/create-order  { currency: "INR" | "USD" }
 *   200 { ok:true, orderId, amount, currency, keyId }
 *   400 { ok:false, code:"invalid_currency" }
 *   503 { ok:false, code:"not_configured" | "razorpay_*" }  -> the site falls back to the Payment Page link
 *
 * The amount is fixed here on the server (₹299.00 = 29900 paise, $19.00 = 1900 cents).
 * Anything the browser sends besides the currency is ignored.
 * Env: RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET. The key id is public by design
 * (Razorpay Checkout needs it in the browser); the secret never leaves the server.
 */
"use strict";

const crypto = require("crypto");
const { originAllowed } = require("./_lib/origin.js");

const PRICES = { INR: 29900, USD: 1900 };
const RAZORPAY_TIMEOUT_MS = 7000;

function setCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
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

async function readBody(req) {
  if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) return req.body;
  let raw = typeof req.body === "string" ? req.body : Buffer.isBuffer(req.body) ? req.body.toString("utf8") : null;
  if (raw === null) {
    raw = await new Promise((resolve, reject) => {
      let data = "";
      req.on("data", (c) => {
        data += c;
        if (data.length > 4096) reject(new Error("too_large"));
      });
      req.on("end", () => resolve(data));
      req.on("error", reject);
    });
  }
  return raw ? JSON.parse(raw) : {};
}

async function handler(req, res) {
  setCors(res);
  if (!originAllowed(req)) return fail(res, 403, "origin_not_allowed", "This extension isn't allowed to use the TableSnap Pro licence server.");
  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    return res.end();
  }
  if (req.method !== "POST") return fail(res, 405, "method_not_allowed", "Use POST.");

  let body;
  try {
    body = await readBody(req);
  } catch (e) {
    return fail(res, 400, "bad_request", "Send a JSON body with currency.");
  }
  const currency = String((body && body.currency) || "").trim().toUpperCase();
  if (!Object.prototype.hasOwnProperty.call(PRICES, currency)) return fail(res, 400, "invalid_currency", "Currency must be INR or USD.");
  const amount = PRICES[currency];

  const keyId = process.env.RAZORPAY_KEY_ID || "";
  const keySecret = process.env.RAZORPAY_KEY_SECRET || "";
  if (!keyId || !keySecret) return fail(res, 503, "not_configured", "Checkout is not configured yet.");

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), RAZORPAY_TIMEOUT_MS);
  let r;
  let data = null;
  try {
    r = await fetch("https://api.razorpay.com/v1/orders", {
      method: "POST",
      headers: { Authorization: "Basic " + Buffer.from(keyId + ":" + keySecret).toString("base64"), "Content-Type": "application/json" },
      body: JSON.stringify({
        amount,
        currency,
        receipt: "tsp_" + Date.now().toString(36) + "_" + crypto.randomBytes(4).toString("hex"),
        notes: { product: "tablesnap-pro", plan: "lifetime" }
      }),
      signal: ctrl.signal
    });
    try {
      data = await r.json();
    } catch (e) {
      data = null;
    }
  } catch (e) {
    return fail(res, 503, "razorpay_unreachable", "Couldn't reach Razorpay. Please try again in a minute.");
  } finally {
    clearTimeout(timer);
  }

  if (r.status === 401 || r.status === 403) {
    console.error("create-order: Razorpay rejected the API keys (status " + r.status + ")");
    return fail(res, 503, "razorpay_auth", "Checkout is misconfigured. Please try again later.");
  }
  if (r.status !== 200 || !data || typeof data.id !== "string" || !/^order_[A-Za-z0-9]+$/.test(data.id)) {
    console.error("create-order: unexpected Razorpay response (status " + r.status + ")");
    return fail(res, 503, "razorpay_unavailable", "Razorpay is busy. Please try again in a minute.");
  }
  if (data.amount !== amount || String(data.currency).toUpperCase() !== currency) return fail(res, 502, "razorpay_error", "Unexpected order from Razorpay.");

  return send(res, 200, { ok: true, orderId: data.id, amount, currency, keyId });
}

module.exports = handler;
module.exports.PRICES = PRICES;
