/*
 * Local dev/test server: serves the static site and runs api/*.js like Vercel.
 *   node tests/server.cjs [port]          real Razorpay (needs env vars)
 *   MOCK_RAZORPAY=1 node tests/server.cjs  mocked Razorpay + test secrets
 * POST /__mock {"down":true} toggles a simulated Razorpay outage (mock mode only).
 * POST /__mock/pay {"order_id","email"} simulates a completed Checkout and returns Razorpay's signed response.
 */
"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const PORT = Number(process.argv[2] || process.env.PORT || 4173);
const MOCK = process.env.MOCK_RAZORPAY === "1";
let mock = null;
if (MOCK) {
  const m = require("./mock-razorpay.cjs");
  m.install();
  mock = m.mock;
}
const verify = require("../api/verify-payment.js");
const createOrder = require("../api/create-order.js");
const API = { "/api/verify-payment": verify, "/api/create-order": createOrder };

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".png": "image/png", ".svg": "image/svg+xml", ".json": "application/json", ".txt": "text/plain", ".xml": "application/xml" };

http
  .createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    if (API[url.pathname]) {
      let raw = "";
      for await (const c of req) raw += c;
      try {
        req.body = raw && /json/.test(req.headers["content-type"] || "") ? JSON.parse(raw) : raw;
      } catch (e) {
        req.body = raw;
      }
      return API[url.pathname](req, res);
    }
    if (MOCK && url.pathname === "/__mock/pay" && req.method === "POST") {
      // test-only: simulate the buyer completing Razorpay Checkout for an order
      let raw = "";
      for await (const c of req) raw += c;
      const b = JSON.parse(raw || "{}");
      res.setHeader("Content-Type", "application/json");
      return res.end(JSON.stringify(require("./mock-razorpay.cjs").payOrder(b.order_id, b.email, b.overrides || {})));
    }
    if (MOCK && url.pathname === "/__mock" && req.method === "POST") {
      let raw = "";
      for await (const c of req) raw += c;
      Object.assign(mock, JSON.parse(raw || "{}"));
      res.setHeader("Content-Type", "application/json");
      return res.end(JSON.stringify(mock));
    }
    if (url.pathname === "/_vercel/insights/script.js") {
      // Vercel injects this on deploy; serve a no-op locally
      res.setHeader("Content-Type", "text/javascript; charset=utf-8");
      return res.end("/* vercel analytics stub */");
    }
    let file = path.normalize(path.join(ROOT, decodeURIComponent(url.pathname)));
    if (!file.startsWith(ROOT) || /[\\/](extension|tests|api|\.git)([\\/]|$)/.test(file.slice(ROOT.length))) {
      res.statusCode = 404;
      return res.end("not found");
    }
    if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, "index.html");
    if (!fs.existsSync(file) && fs.existsSync(file + ".html")) file += ".html";
    if (!fs.existsSync(file)) {
      res.statusCode = 404;
      return res.end("not found");
    }
    res.setHeader("Content-Type", TYPES[path.extname(file)] || "application/octet-stream");
    fs.createReadStream(file).pipe(res);
  })
  .listen(PORT, () => console.log(`TableSnap dev server on http://localhost:${PORT}${MOCK ? " (mock Razorpay)" : ""}`));
