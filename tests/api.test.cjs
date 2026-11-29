/*
 * Unit tests for api/verify-payment.js with a mocked Razorpay.
 *   node tests/api.test.cjs
 */
"use strict";
const m = require("./mock-razorpay.cjs");
m.install();
const handler = require("../api/verify-payment.js");
const createOrder = require("../api/create-order.js");

let pass = 0;
let fail = 0;
function check(name, ok, extra) {
  ok ? pass++ : fail++;
  console.log((ok ? "  ✓ " : "  ✗ ") + name + (ok || extra === undefined ? "" : "  → " + JSON.stringify(extra)));
}

async function call(method, body, envPatch, fn = handler, origin) {
  const saved = {};
  if (envPatch) for (const k of Object.keys(envPatch)) (saved[k] = process.env[k]), envPatch[k] === undefined ? delete process.env[k] : (process.env[k] = envPatch[k]);
  const headers = {};
  let status = 200;
  let out = "";
  const res = {
    setHeader: (k, v) => (headers[k.toLowerCase()] = v),
    set statusCode(v) {
      status = v;
    },
    get statusCode() {
      return status;
    },
    end: (s) => (out = s || "")
  };
  await fn({ method, body, headers: origin ? { "content-type": "application/json", origin } : { "content-type": "application/json" } }, res);
  for (const k of Object.keys(saved)) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]);
  let json = null;
  try {
    json = out ? JSON.parse(out) : null;
  } catch (e) {}
  return { status, headers, json };
}
const post = (paymentId, email, deviceId = "DEV-WEB-ABC123", env) => call("POST", { paymentId, email, deviceId }, env);

(async () => {
  console.log("\nCORS + health");
  let r = await call("OPTIONS");
  check("OPTIONS preflight → 204 with CORS", r.status === 204 && r.headers["access-control-allow-origin"] === "*" && /POST/.test(r.headers["access-control-allow-methods"]) && /Content-Type/.test(r.headers["access-control-allow-headers"]));
  r = await call("GET");
  check("GET health → configured, no secrets", r.status === 200 && r.json.configured === true && !JSON.stringify(r.json).includes(process.env.RAZORPAY_KEY_SECRET), r.json);
  check("responses are no-store", r.headers["cache-control"] === "no-store");
  r = await call("PUT", {});
  check("PUT → 405", r.status === 405);

  console.log("\nValid payments");
  r = await post("pay_Ab3dE5gH7jK9mN", "Buyer@Example.com ");
  check("captured ₹299 → ok + token", r.status === 200 && r.json.ok && typeof r.json.token === "string" && r.json.captured === true, r.json);
  const payload = handler.verifyToken(r.json.token, process.env.LICENSE_SIGNING_SECRET);
  check("token HMAC verifies with the signing secret", !!payload && payload.pid === "pay_Ab3dE5gH7jK9mN" && payload.email === "buyer@example.com" && payload.v === 1 && payload.product === "tablesnap-pro" && payload.plan === "lifetime", payload);
  check("token fails with a different secret", handler.verifyToken(r.json.token, "x".repeat(40)) === null);
  const [p0, s0] = r.json.token.split(".");
  const forged = Buffer.from(JSON.stringify({ ...payload, pid: "pay_Zz9Yy8Xx7Ww6Vv" })).toString("base64url") + "." + s0;
  check("edited token payload fails HMAC", handler.verifyToken(forged, process.env.LICENSE_SIGNING_SECRET) === null && p0.length > 0);
  check("Razorpay called with Basic auth from env", m.mock.lastAuth === "Basic " + Buffer.from(m.TEST_ENV.RAZORPAY_KEY_ID + ":" + m.TEST_ENV.RAZORPAY_KEY_SECRET).toString("base64"));
  r = await post("pay_Gz7Lq2Wn5Xc8Rt", "usa@example.com");
  check("captured $19 → ok", r.status === 200 && r.json.ok);
  r = await post("pay_Nt3Sf5Hm7Kp9Qw", "notes@example.com");
  check("email given in Payment Page notes field → ok", r.status === 200 && r.json.ok, r.json);
  r = await post("pay_Au7Th8Or9Iz0Ed", "auth@example.com");
  check("authorized (not yet captured) → ok, captured:false", r.status === 200 && r.json.ok && r.json.captured === false && handler.verifyToken(r.json.token, process.env.LICENSE_SIGNING_SECRET).cap === false);

  console.log("\nRejected payments");
  r = await post("pay_Ab3dE5gH7jK9mN", "someone-else@example.com");
  check("wrong email → 403 email_mismatch", r.status === 403 && r.json.code === "email_mismatch");
  r = await post("pay_P9xK2m8L9q1W2z", "a@b.co");
  check("unknown payment → 404", r.status === 404 && r.json.code === "payment_not_found");
  r = await post("pay_Rf4Tg6Yh8Uj2Ik", "refund@example.com");
  check("refunded → 403", r.status === 403 && r.json.code === "payment_refunded");
  r = await post("pay_Pr5Ty7Ui9Op1As", "part@example.com");
  check("partly refunded below price → 403", r.status === 403 && r.json.code === "payment_refunded");
  r = await post("pay_Lo9Pm3Nb5Vc7Xz", "cheap@example.com");
  check("₹1 payment → 402 amount_mismatch", r.status === 402 && r.json.code === "amount_mismatch");
  r = await post("pay_Eu1Rx2Ct3Vb4Nm", "eur@example.com");
  check("other currency → 402", r.status === 402 && r.json.code === "amount_mismatch");
  r = await post("pay_Qa1Ws2Ed3Rf4Tg", "failed@example.com");
  check("failed payment → 402 not completed", r.status === 402 && r.json.code === "payment_not_completed");
  const before = m.mock.calls;
  r = await post("pay_short", "a@b.co");
  check("malformed ID → 400 without calling Razorpay", r.status === 400 && m.mock.calls === before);
  r = await post("pay_Ab3dE5gH7jK9mN", "not-an-email");
  check("bad email → 400", r.status === 400 && r.json.code === "invalid_email");
  r = await call("POST", "{not json");
  check("bad JSON → 400", r.status === 400);

  console.log("\nFounder keys");
  r = await post(m.FOUNDER_OK.toLowerCase(), "");
  check("key listed in FOUNDER_KEYS → ok (case-insensitive)", r.status === 200 && r.json.plan === "founder");
  r = await post(m.FOUNDER_REVOKED, "x@y.co");
  check("checksum-valid key NOT in FOUNDER_KEYS → 403 (revoked)", r.status === 403 && r.json.code === "founder_key_revoked");
  r = await post(m.FOUNDER_OK, "", "DEV", { FOUNDER_KEYS: undefined });
  check("no FOUNDER_KEYS set → every founder key rejected", r.status === 403);

  console.log("\nServer problems keep clients in grace (5xx)");
  r = await post("pay_Ab3dE5gH7jK9mN", "buyer@example.com", "DEV", { LICENSE_SIGNING_SECRET: undefined });
  check("missing signing secret → 503", r.status === 503 && r.json.code === "not_configured");
  r = await post("pay_Ab3dE5gH7jK9mN", "buyer@example.com", "DEV", { LICENSE_SIGNING_SECRET: "short" });
  check("weak signing secret (<32 chars) → 503", r.status === 503);
  r = await post("pay_Ab3dE5gH7jK9mN", "buyer@example.com", "DEV", { RAZORPAY_KEY_SECRET: undefined });
  check("missing Razorpay secret → 503", r.status === 503);
  r = await post("pay_Ab3dE5gH7jK9mN", "buyer@example.com", "DEV", { RAZORPAY_KEY_SECRET: "wrong" });
  check("wrong Razorpay keys → 503 razorpay_auth", r.status === 503 && r.json.code === "razorpay_auth");
  m.mock.down = true;
  r = await post("pay_Ab3dE5gH7jK9mN", "buyer@example.com");
  check("Razorpay outage → 503", r.status === 503);
  m.mock.down = false;


  console.log("\nCreate order (/api/create-order)");
  const order = (body, env) => call("POST", body, env, createOrder);
  r = await call("OPTIONS", null, null, createOrder);
  check("OPTIONS preflight → 204 with CORS", r.status === 204 && r.headers["access-control-allow-origin"] === "*");
  r = await order({ currency: "INR" });
  check("INR → order for 29900 paise + public key id", r.status === 200 && /^order_/.test(r.json.orderId) && r.json.amount === 29900 && r.json.currency === "INR" && r.json.keyId === m.TEST_ENV.RAZORPAY_KEY_ID, r.json);
  check("secret never returned", !JSON.stringify(r.json).includes(m.TEST_ENV.RAZORPAY_KEY_SECRET));
  const inrOrder = r.json.orderId;
  r = await order({ currency: "usd", amount: 1 });
  check("USD → 1900 cents; client amount ignored", r.status === 200 && r.json.amount === 1900 && m.mock.lastOrderBody.amount === 1900 && m.mock.lastOrderBody.currency === "USD");
  const usdOrder = r.json.orderId;
  r = await order({ currency: "EUR" });
  check("other currency → 400", r.status === 400 && r.json.code === "invalid_currency");
  r = await order({});
  check("missing currency → 400", r.status === 400);
  r = await order({ currency: "INR" }, { RAZORPAY_KEY_SECRET: undefined });
  check("missing keys → 503 (site falls back to Payment Page)", r.status === 503 && r.json.code === "not_configured");
  r = await order({ currency: "INR" }, { RAZORPAY_KEY_SECRET: "wrong" });
  check("wrong keys → 503 razorpay_auth", r.status === 503 && r.json.code === "razorpay_auth");
  r = await call("GET", null, null, createOrder);
  check("GET → 405", r.status === 405);

  console.log("\nCheckout verification (signed by Razorpay)");
  const ck = (b, env) => call("POST", { ...b, deviceId: "DEV-WEB-CK1" }, env);
  let resp = m.payOrder(inrOrder, "Paid@Example.com");
  r = await ck(resp);
  check("valid signature → token, email taken from the payment", r.status === 200 && r.json.ok && r.json.email === "paid@example.com" && r.json.paymentId === resp.razorpay_payment_id, r.json);
  const ckPayload = handler.verifyToken(r.json.token, process.env.LICENSE_SIGNING_SECRET);
  check("token is for that payment + email", ckPayload && ckPayload.pid === resp.razorpay_payment_id && ckPayload.email === "paid@example.com");
  r = await post(resp.razorpay_payment_id, "paid@example.com");
  check("same purchase restores later with email + payment ID", r.status === 200 && r.json.ok);
  r = await ck({ ...resp, razorpay_signature: "0".repeat(64) });
  check("bad signature → 403 invalid_signature", r.status === 403 && r.json.code === "invalid_signature");
  r = await ck({ ...resp, razorpay_signature: "nothex" });
  check("malformed signature → 403", r.status === 403);
  const other = m.payOrder(usdOrder, "x@example.com");
  r = await ck({ razorpay_order_id: inrOrder, razorpay_payment_id: other.razorpay_payment_id, razorpay_signature: other.razorpay_signature });
  check("signature from another order → 403", r.status === 403);
  r = await ck({ razorpay_order_id: inrOrder, razorpay_payment_id: other.razorpay_payment_id, razorpay_signature: require("crypto").createHmac("sha256", m.TEST_ENV.RAZORPAY_KEY_SECRET).update(inrOrder + "|" + other.razorpay_payment_id).digest("hex") });
  check("payment that belongs to a different order → 403 order_mismatch", r.status === 403 && r.json.code === "order_mismatch");
  r = await ck({ razorpay_order_id: inrOrder, razorpay_payment_id: "pay_short", razorpay_signature: "a".repeat(64) });
  check("incomplete checkout response → 400", r.status === 400 && r.json.code === "invalid_checkout");
  resp = m.payOrder(usdOrder, "refunded@example.com", { status: "refunded", refund_status: "full", amount_refunded: 1900 });
  r = await ck(resp);
  check("refunded checkout payment → 403", r.status === 403 && r.json.code === "payment_refunded");
  resp = m.payOrder(usdOrder, "auth2@example.com", { status: "authorized" });
  r = await ck(resp);
  check("authorized checkout payment → ok, captured:false", r.status === 200 && r.json.captured === false);
  resp = m.payOrder(usdOrder, "", { email: undefined });
  r = await ck(resp);
  check("no email on payment → default licence email", r.status === 200 && r.json.email === "customer@tablesnap.pro");
  r = await post(resp.razorpay_payment_id, "customer@tablesnap.pro");
  check("…and it can be restored by payment ID", r.status === 200);
  resp = m.payOrder(inrOrder, "z@example.com");
  r = await ck(resp, { RAZORPAY_KEY_SECRET: undefined });
  check("checkout with keys missing → 503", r.status === 503);
  m.mock.down = true;
  r = await ck(resp);
  check("checkout while Razorpay is down → 503", r.status === 503);
  m.mock.down = false;


  console.log("\nAllowed extension IDs");
  const OURS = "chrome-extension://icfjekpkhopfmnbimpikffdminkmfehp";
  const OTHER = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
  r = await call("POST", { paymentId: "pay_Ab3dE5gH7jK9mN", email: "buyer@example.com" }, null, handler, OURS);
  check("published extension id → allowed", r.status === 200 && r.json.ok);
  r = await call("POST", { paymentId: "pay_Ab3dE5gH7jK9mN", email: "buyer@example.com" }, null, handler, OTHER);
  check("any other extension → 403 origin_not_allowed", r.status === 403 && r.json.code === "origin_not_allowed");
  r = await call("POST", { currency: "INR" }, null, createOrder, OTHER);
  check("create-order also refuses other extensions", r.status === 403);
  r = await call("OPTIONS", null, null, handler, OTHER);
  check("preflight from other extension refused", r.status === 403);
  r = await call("POST", { paymentId: "pay_Ab3dE5gH7jK9mN", email: "buyer@example.com" }, null, handler, "https://tablesnap-lyart.vercel.app");
  check("website origin → allowed", r.status === 200);
  r = await call("POST", { paymentId: "pay_Ab3dE5gH7jK9mN", email: "buyer@example.com" }, { ALLOWED_EXTENSION_IDS: "abcdefghijklmnopabcdefghijklmnop, icfjekpkhopfmnbimpikffdminkmfehp" }, handler, OTHER);
  check("ALLOWED_EXTENSION_IDS env adds ids", r.status === 200);
  r = await call("POST", { paymentId: "pay_Ab3dE5gH7jK9mN", email: "buyer@example.com" }, { ALLOWED_EXTENSION_IDS: "abcdefghijklmnopabcdefghijklmnop" }, handler, OURS);
  check("env list replaces the default", r.status === 403);

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
