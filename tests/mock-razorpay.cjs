/*
 * Test-only Razorpay stand-in. Replaces global fetch for api.razorpay.com so
 * api/verify-payment.js can be exercised without real keys or network.
 * Never deployed (tests/ is in .vercelignore).
 */
"use strict";

const TEST_ENV = {
  RAZORPAY_KEY_ID: "rzp_test_mockkey000001",
  RAZORPAY_KEY_SECRET: "mock_secret_not_real",
  LICENSE_SIGNING_SECRET: "test-signing-secret-0123456789abcdef0123456789abcdef"
};

function djb2Hex(str, len) {
  let h = 5381;
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) & 0xffffffff;
  return Math.abs(h).toString(16).toUpperCase().padStart(len, "0").slice(0, len);
}
const founderKey = (a, b) => `TSPRO-${a}-${b}-` + djb2Hex(`${a}-${b}-TABLESNAP_INDIA_2026`, 4);
const FOUNDER_OK = founderKey("TEST", "0001"); // listed in FOUNDER_KEYS
const FOUNDER_REVOKED = founderKey("OLDK", "9999"); // checksum-valid but NOT listed (like the leaked keys)

const base = { entity: "payment", amount_refunded: 0, refund_status: null, notes: {} };
const PAYMENTS = {
  pay_Ab3dE5gH7jK9mN: { ...base, status: "captured", amount: 29900, currency: "INR", email: "buyer@example.com" }, // v1.3.0 customer
  pay_Gz7Lq2Wn5Xc8Rt: { ...base, status: "captured", amount: 1900, currency: "USD", email: "usa@example.com" },
  pay_Nt3Sf5Hm7Kp9Qw: { ...base, status: "captured", amount: 29900, currency: "INR", email: "void@razorpay.com", notes: { email: "Notes@Example.com" } },
  pay_Au7Th8Or9Iz0Ed: { ...base, status: "authorized", amount: 29900, currency: "INR", email: "auth@example.com" },
  pay_Rf4Tg6Yh8Uj2Ik: { ...base, status: "refunded", amount: 29900, currency: "INR", email: "refund@example.com", amount_refunded: 29900, refund_status: "full" },
  pay_Pr5Ty7Ui9Op1As: { ...base, status: "captured", amount: 29900, currency: "INR", email: "part@example.com", amount_refunded: 10000, refund_status: "partial" },
  pay_Lo9Pm3Nb5Vc7Xz: { ...base, status: "captured", amount: 100, currency: "INR", email: "cheap@example.com" },
  pay_Eu1Rx2Ct3Vb4Nm: { ...base, status: "captured", amount: 1900, currency: "EUR", email: "eur@example.com" },
  pay_Qa1Ws2Ed3Rf4Tg: { ...base, status: "failed", amount: 29900, currency: "INR", email: "failed@example.com" }
};

const ORDERS = {};
const mock = { down: false, calls: 0, lastAuth: "", lastOrderBody: null };
const crypto = require("crypto");
const rid = (n) => {
  const abc = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let out = "";
  for (let i = 0; i < n; i++) out += abc[crypto.randomInt(abc.length)];
  return out;
};

/** Pretend the buyer paid an order in Razorpay Checkout. Returns the handler response Razorpay would give the page. */
function payOrder(orderId, email, overrides = {}) {
  const o = ORDERS[orderId];
  if (!o) throw new Error("unknown order " + orderId);
  const pid = "pay_" + rid(14);
  PAYMENTS[pid] = { ...base, status: "captured", amount: o.amount, currency: o.currency, email, order_id: orderId, ...overrides };
  const sig = crypto.createHmac("sha256", TEST_ENV.RAZORPAY_KEY_SECRET).update(orderId + "|" + pid).digest("hex");
  return { razorpay_order_id: orderId, razorpay_payment_id: pid, razorpay_signature: sig };
}

function install(env = TEST_ENV) {
  Object.assign(process.env, env, { FOUNDER_KEYS: FOUNDER_OK + ", not-a-key" });
  const realFetch = global.fetch;
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (!u.startsWith("https://api.razorpay.com/")) return realFetch(url, opts);
    mock.calls++;
    const auth = (opts.headers && opts.headers.Authorization) || "";
    mock.lastAuth = auth;
    const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    if (mock.down) return json(503, { error: { code: "SERVER_ERROR" } });
    const expected = "Basic " + Buffer.from(env.RAZORPAY_KEY_ID + ":" + env.RAZORPAY_KEY_SECRET).toString("base64");
    if (auth !== expected) return json(401, { error: { code: "BAD_REQUEST_ERROR", description: "The api key provided is invalid" } });
    if (u === "https://api.razorpay.com/v1/orders" && opts.method === "POST") {
      const b = JSON.parse(opts.body);
      mock.lastOrderBody = b;
      const id = "order_" + rid(14);
      ORDERS[id] = { id, entity: "order", amount: b.amount, currency: b.currency, receipt: b.receipt, notes: b.notes, status: "created" };
      return json(200, ORDERS[id]);
    }
    const id = decodeURIComponent(u.split("/v1/payments/")[1] || "");
    const p = PAYMENTS[id];
    if (!p) return json(400, { error: { code: "BAD_REQUEST_ERROR", description: "The id provided does not exist" } });
    return json(200, { id, ...p });
  };
}

module.exports = { install, mock, payOrder, ORDERS, PAYMENTS, TEST_ENV, FOUNDER_OK, FOUNDER_REVOKED, djb2Hex, founderKey };
