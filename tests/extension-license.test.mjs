/*
 * Unit tests for extension/lib/license.js in server mode, with a fake
 * chrome.storage and fetch routed into api/verify-payment.js (mock Razorpay).
 *   node tests/extension-license.test.mjs
 */
import { createRequire } from "module";
const require = createRequire(import.meta.url);
const m = require("./mock-razorpay.cjs");
m.install();
const handler = require("../api/verify-payment.js");

const store = { local: {}, sync: {} };
const area = (name) => ({
  async get(keys) {
    const ks = Array.isArray(keys) ? keys : [keys];
    const out = {};
    ks.forEach((k) => k in store[name] && (out[k] = structuredClone(store[name][k])));
    return out;
  },
  async set(obj) {
    Object.assign(store[name], structuredClone(obj));
  },
  async remove(keys) {
    (Array.isArray(keys) ? keys : [keys]).forEach((k) => delete store[name][k]);
  }
});
globalThis.chrome = { storage: { local: area("local"), sync: area("sync") } };

let serverDown = false;
let apiCalls = 0;
const mockedFetch = global.fetch;
global.fetch = async (url, opts = {}) => {
  if (!String(url).endsWith("/api/verify-payment")) return mockedFetch(url, opts);
  apiCalls++;
  if (serverDown) throw new TypeError("Failed to fetch");
  let status = 200;
  let body = "";
  const headers = {};
  await handler({ method: opts.method, body: JSON.parse(opts.body) }, { setHeader: (k, v) => (headers[k] = v), set statusCode(v) { status = v; }, get statusCode() { return status; }, end: (s) => (body = s || "") });
  return new Response(body || null, { status, headers });
};

const L = await import("../extension/lib/license.js");
const { KEYS, LICENSE_SERVER } = await import("../extension/lib/config.js");

let pass = 0;
let fail = 0;
const check = (name, ok, extra) => {
  ok ? pass++ : fail++;
  console.log((ok ? "  ✓ " : "  ✗ ") + name + (ok || extra === undefined ? "" : "  → " + JSON.stringify(extra)));
};
const reset = () => {
  store.local = {};
  store.sync = {};
  serverDown = false;
};
const tick = () => new Promise((r) => setTimeout(r, 30));

console.log("\nConfig");
check("server mode on, no key material in config", LICENSE_SERVER.enabled === true && !("publicKeyJwk" in LICENSE_SERVER) && LICENSE_SERVER.endpoint === "https://tablesnap-lyart.vercel.app/api/verify-payment");

console.log("\nActivation");
reset();
let r = await L.activateLicense("buyer@example.com", "pay_Ab3dE5gH7jK9mN");
let lic = store.local[KEYS.license];
check("real payment activates via server", r.ok && /verified/i.test(r.message) && typeof lic.serverToken === "string" && lic.verifiedAt > 0, r);
check("licence mirrored to chrome.storage.sync", store.sync[KEYS.license] && store.sync[KEYS.license].serverToken === lic.serverToken);
let s = await L.getLicenseState();
check("state = Pro from server token, no extra call needed", s.pro && s.source === "server");
reset();
r = await L.activateLicense("wrong@example.com", "pay_Ab3dE5gH7jK9mN");
check("wrong email refused with server message", !r.ok && /email/i.test(r.message) && !store.local[KEYS.license], r);
r = await L.activateLicense("refund@example.com", "pay_Rf4Tg6Yh8Uj2Ik");
check("refunded payment refused", !r.ok && /refunded/i.test(r.message));
r = await L.activateLicense("a@b.co", "pay_P9xK2m8L9q1W2z");
check("made-up pay_ ID refused (the v1.3 hole)", !r.ok && !store.local[KEYS.license]);
r = await L.activateLicense("", m.FOUNDER_REVOKED);
check("checksum-valid but revoked founder key refused", !r.ok && !store.local[KEYS.license], r);
r = await L.activateLicense("", m.FOUNDER_OK);
check("allow-listed founder key accepted", r.ok && store.local[KEYS.license].serverToken);
reset();
serverDown = true;
r = await L.activateLicense("buyer@example.com", "pay_Ab3dE5gH7jK9mN");
check("server unreachable → provisional unlock", r.ok && /provisional/i.test(r.message) && store.local[KEYS.license].pendingSince > 0);
s = await L.getLicenseState();
check("pending state shows Pro (confirming)", s.pro && s.pending === true);
serverDown = false;
s = await L.getLicenseState();
check("next open confirms with server and stores token", s.pro && s.source === "server" && store.local[KEYS.license].serverToken && !store.local[KEYS.license].pendingSince);
reset();
serverDown = true;
await L.activateLicense("buyer@example.com", "pay_Ab3dE5gH7jK9mN");
store.local[KEYS.license].pendingSince = Date.now() - 73 * 36e5;
store.sync = {};
s = await L.getLicenseState();
check("grace ends after 72h offline", !s.pro && /online/i.test(s.message || ""), s);

console.log("\nExisting customers (v1.3.0 storage)");
reset();
const dev = "DEV-MTAW-1A2B";
store.local[KEYS.license] = { unlocked: true, email: "buyer@example.com", paymentId: "pay_Ab3dE5gH7jK9mN", deviceId: dev, signature: L.computeDeviceSignature("buyer@example.com", "pay_Ab3dE5gH7jK9mN", dev), activatedAt: "2026-05-01T10:00:00.000Z" };
s = await L.getLicenseState();
check("genuine v1.3.0 licence upgrades silently to a server token", s.pro && s.source === "server" && store.local[KEYS.license].serverToken);
reset();
store.local[KEYS.license] = { unlocked: true, email: "a@b.co", paymentId: "pay_P9xK2m8L9q1W2z", deviceId: dev, signature: L.computeDeviceSignature("a@b.co", "pay_P9xK2m8L9q1W2z", dev) };
s = await L.getLicenseState();
check("v1.3.0 licence with a made-up pay_ ID is turned off", !s.pro && !store.local[KEYS.license] && s.message);
reset();
store.local[KEYS.legacyKey] = m.FOUNDER_REVOKED;
s = await L.getLicenseState();
check("bare v1.x founder key not on the allow-list → Free, key removed", !s.pro && !store.local[KEYS.legacyKey] && !store.local[KEYS.license], s);
reset();
store.local[KEYS.legacyKey] = m.FOUNDER_OK;
s = await L.getLicenseState();
check("bare v1.x founder key on the allow-list → Pro via server", s.pro && s.source === "server" && store.local[KEYS.license].serverToken);
reset();
store.local[KEYS.license] = { unlocked: true, email: "x@y.co", paymentId: m.FOUNDER_REVOKED, deviceId: dev, signature: L.computeDeviceSignature("x@y.co", m.FOUNDER_REVOKED, dev) };
s = await L.getLicenseState();
check("stored founder licence for a revoked key → Free", !s.pro && /founder key/i.test(s.message || ""));

console.log("\nTokens + rechecks");
reset();
await L.activateLicense("buyer@example.com", "pay_Ab3dE5gH7jK9mN");
const good = store.local[KEYS.license];
store.local[KEYS.license] = { ...good, paymentId: "pay_Gz7Lq2Wn5Xc8Rt", signature: L.computeDeviceSignature(good.email, "pay_Gz7Lq2Wn5Xc8Rt", good.deviceId) };
store.sync = {};
let calls = apiCalls;
s = await L.getLicenseState();
check("token copied onto a different payment ID is ignored and re-checked", !s.pro && apiCalls > calls);
reset();
await L.activateLicense("buyer@example.com", "pay_Ab3dE5gH7jK9mN");
calls = apiCalls;
await L.getLicenseState();
check("fresh token → no server call", apiCalls === calls);
store.local[KEYS.license].verifiedAt = Date.now() - 8 * 864e5;
store.sync = {};
s = await L.getLicenseState();
await tick();
check("stale token → Pro now + background re-check refreshes it", s.pro && apiCalls === calls + 1 && Date.now() - store.local[KEYS.license].verifiedAt < 6e4);
// payment gets refunded later
m.PAYMENTS.pay_Ab3dE5gH7jK9mN.status = "refunded";
store.local[KEYS.license].verifiedAt = Date.now() - 8 * 864e5;
store.sync = {};
await L.getLicenseState();
await tick();
s = await L.getLicenseState();
check("refund after purchase → licence cleared at next re-check", !s.pro && !store.local[KEYS.license]);
m.PAYMENTS.pay_Ab3dE5gH7jK9mN.status = "captured";
reset();
await L.activateLicense("auth@example.com", "pay_Au7Th8Or9Iz0Ed");
store.local[KEYS.license].verifiedAt = Date.now() - 25 * 36e5;
store.sync = {};
calls = apiCalls;
await L.getLicenseState();
await tick();
check("authorized-only payment re-checked after 24h", apiCalls === calls + 1);
reset();
await L.activateLicense("buyer@example.com", "pay_Ab3dE5gH7jK9mN");
store.local[KEYS.license].verifiedAt = Date.now() + 30 * 864e5;
store.sync = {};
calls = apiCalls;
await L.getLicenseState();
await tick();
check("future verifiedAt (clock tampering) forces a re-check", apiCalls === calls + 1);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
