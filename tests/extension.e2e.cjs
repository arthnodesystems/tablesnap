/*
 * Loads the unpacked extension in Chromium and activates Pro from the popup.
 * Calls to https://tablesnap-lyart.vercel.app/api/verify-payment are routed to
 * the local mock server (MOCK_RAZORPAY=1 node tests/server.cjs 4173).
 *   node tests/extension.e2e.cjs [mockBase]
 */
const { chromium } = require("playwright");
const path = require("path");
const os = require("os");
const fs = require("fs");

const MOCK = process.argv[2] || "http://localhost:4173";
const EXT = path.join(__dirname, "..", "extension");
let pass = 0;
let fail = 0;
const check = (n, ok, x) => (ok ? pass++ : fail++, console.log((ok ? "  ✓ " : "  ✗ ") + n + (ok || x === undefined ? "" : "  → " + JSON.stringify(x))));

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-ext-"));
  const c = await chromium.launchPersistentContext(dir, { channel: "chromium", headless: true, args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`] });
  let apiHits = 0;
  await c.route("https://tablesnap-lyart.vercel.app/api/verify-payment", async (route) => {
    apiHits++;
    const r = await fetch(MOCK + "/api/verify-payment", { method: route.request().method(), headers: { "Content-Type": "application/json" }, body: route.request().postData() || undefined });
    await route.fulfill({ status: r.status, headers: Object.fromEntries(r.headers), body: await r.text() });
  });
  // Unpacked extension id = first 32 hex chars of sha256(absolute path), mapped 0-f -> a-p.
  const extId = require("crypto").createHash("sha256").update(EXT).digest("hex").slice(0, 32).replace(/./g, (h) => String.fromCharCode(97 + parseInt(h, 16)));
  check("extension loaded", !!extId, extId);
  const p = await c.newPage();
  const errors = [];
  p.on("pageerror", (e) => errors.push(e.message));
  await p.goto(`chrome-extension://${extId}/popup.html`);
  await p.waitForTimeout(500);
  const manifest = await p.evaluate(() => chrome.runtime.getManifest());
  check("manifest v2.0.0 with only the expected permissions", manifest.version === "2.0.0" && JSON.stringify(manifest.permissions) === '["activeTab","scripting","storage"]' && JSON.stringify(manifest.host_permissions) === '["https://tablesnap-lyart.vercel.app/*"]', manifest);
  await p.click("#activateToggle");
  await p.fill("#emailInput", "a@b.co");
  await p.fill("#licenseInput", "pay_P9xK2m8L9q1W2z");
  await p.click("#activateBtn");
  await p.waitForFunction(() => document.querySelector("#activateMsg").textContent.length > 0);
  check("made-up pay_ ID refused by the live check", /couldn't find/.test(await p.textContent("#activateMsg")), await p.textContent("#activateMsg"));
  await p.fill("#emailInput", "buyer@example.com");
  await p.fill("#licenseInput", "pay_Ab3dE5gH7jK9mN");
  await p.click("#activateBtn");
  await p.waitForFunction(() => /verified/i.test(document.querySelector("#activateMsg").textContent));
  check("real payment activates Pro from the popup", await p.isVisible("#proText"), await p.textContent("#activateMsg"));
  const stored = await p.evaluate(() => chrome.storage.local.get("tablesnap_license_data"));
  check("token stored in chrome.storage", typeof stored.tablesnap_license_data.serverToken === "string");
  check("popup called the website API", apiHits >= 2, apiHits);
  check("no popup JS errors", errors.length === 0, errors);

  // Upgrade button → website in-page checkout → licence syncs into the extension
  check("Upgrade opens the website checkout (?checkout=1)", (await p.getAttribute("#buyBtn", "href")) === "https://tablesnap-lyart.vercel.app/?checkout=1", await p.getAttribute("#buyBtn", "href"));
  await p.evaluate(() => chrome.storage.local.clear().then(() => chrome.storage.sync.clear()));
  const STUB = fs.readFileSync(path.join(__dirname, "site.test.cjs"), "utf8").match(/const RZP_STUB = `([\s\S]*?)`;/)[1];
  await c.route("https://checkout.razorpay.com/**", (r) => r.fulfill({ contentType: "text/javascript", body: STUB }));
  await c.route(/^https:\/\/tablesnap-lyart\.vercel\.app\/(?!api\/verify-payment).*/, async (route) => {
    const u = new URL(route.request().url());
    const r = await fetch(MOCK + u.pathname + u.search, { method: route.request().method(), headers: { "Content-Type": "application/json" }, body: route.request().postData() || undefined });
    await route.fulfill({ status: r.status, headers: { "content-type": r.headers.get("content-type") || "text/plain" }, body: Buffer.from(await r.arrayBuffer()) });
  });
  const site = await c.newPage();
  await site.goto("https://tablesnap-lyart.vercel.app/?checkout=1", { waitUntil: "networkidle" });
  await site.waitForFunction(() => /Lifetime Pro/.test(document.querySelector("#planLabel").innerText), null, { timeout: 15000 });
  const t0 = Date.now();
  let synced = null;
  while (Date.now() - t0 < 3000) {
    synced = (await p.evaluate(() => chrome.storage.local.get("tablesnap_license_data"))).tablesnap_license_data;
    if (synced && synced.serverToken) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  check("website checkout unlocks the extension automatically (<1s)", !!(synced && synced.serverToken) && Date.now() - t0 < 1000, Date.now() - t0);
  await p.reload();
  await p.waitForTimeout(400);
  check("popup shows Lifetime Pro after website checkout", await p.isVisible("#proText"));
  await c.close();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
