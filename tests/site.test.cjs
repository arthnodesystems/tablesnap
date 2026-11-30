/*
 * End-to-end checks for the TableSnap Pro website + /api/verify-payment.
 *   MOCK_RAZORPAY=1 node tests/server.cjs 4173   (from the repo root)
 *   node tests/site.test.cjs [baseUrl] [outDir]
 * Needs Playwright with Chromium. Not deployed (see .vercelignore).
 */
const { chromium } = require("playwright");
const fs = require("fs");
const path = require("path");

const BASE = process.argv[2] || "http://localhost:4173";
const OUT = process.argv[3] || path.join(__dirname, "out");
fs.mkdirSync(OUT, { recursive: true });

let pass = 0;
let fail = 0;
function check(name, ok, extra) {
  if (ok) pass++;
  else fail++;
  console.log((ok ? "  ✓ " : "  ✗ ") + name + (ok || extra === undefined ? "" : "  → " + JSON.stringify(extra)));
}

function djb2Hex(str, len) {
  let h = 5381;
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) & 0xffffffff;
  return Math.abs(h).toString(16).toUpperCase().padStart(len, "0").slice(0, len);
}
const FOUNDER = "TSPRO-TEST-0001-" + djb2Hex("TEST-0001-TABLESNAP_INDIA_2026", 4);

const RZP_STUB = `
window.Razorpay = function (opts) { this.opts = opts; this.h = {}; window.__rzpOpts = opts; };
window.Razorpay.prototype.on = function (ev, fn) { this.h[ev] = fn; };
window.Razorpay.prototype.open = function () {
  window.__rzpOpened = (window.__rzpOpened || 0) + 1;
  if (window.__rzpAutoPay === false) return;
  var o = this.opts;
  fetch("/__mock/pay", { method: "POST", body: JSON.stringify({ order_id: o.order_id, email: window.__rzpEmail || "checkout@example.com" }) })
    .then(function (r) { return r.json(); }).then(function (resp) { o.handler(resp); });
};`;

async function ctx(browser, opts = {}) {
  const c = await browser.newContext({ acceptDownloads: true, timezoneId: "Asia/Kolkata", viewport: { width: 1360, height: 900 }, ...opts });
  await c.grantPermissions(["clipboard-read", "clipboard-write"], { origin: BASE });
  // Stand-in for Razorpay Checkout: "paying" asks the mock server for a signed checkout response.
  await c.route("https://checkout.razorpay.com/**", (r) => r.fulfill({ contentType: "text/javascript", body: RZP_STUB }));
  await c.route("https://rzp.io/**", (r) => r.fulfill({ contentType: "text/html", body: "<title>Razorpay Payment Page</title>payment page" }));
  return c;
}
async function open(c, url = "/") {
  const p = await c.newPage();
  const errors = [];
  p.on("pageerror", (e) => errors.push(e.message));
  p.on("console", (m) => m.type() === "error" && !/fonts\.(googleapis|gstatic)/.test(m.text()) && errors.push(m.text()));
  await p.goto(BASE + url, { waitUntil: "networkidle" });
  await p.waitForSelector("#grid tbody tr");
  p.errors = errors;
  return p;
}
const visible = (p, sel) => p.locator(sel).isVisible();
const text = (p, sel) => p.locator(sel).first().innerText();
async function closeModal(p) {
  await p.keyboard.press("Escape");
}
async function download(p, sel) {
  const [d] = await Promise.all([p.waitForEvent("download"), p.click(sel)]);
  const file = path.join(OUT, d.suggestedFilename());
  await d.saveAs(file);
  return file;
}

(async () => {
  const browser = await chromium.launch();

  console.log("\nSEO + metadata");
  {
    const c = await ctx(browser);
    const p = await open(c);
    const meta = await p.evaluate(() => {
      const m = (s) => (document.querySelector(s) || {}).content || "";
      const ld = Array.from(document.querySelectorAll('script[type="application/ld+json"]')).map((s) => JSON.parse(s.textContent));
      return {
        title: document.title,
        desc: m('meta[name="description"]'),
        canonical: (document.querySelector('link[rel="canonical"]') || {}).href,
        og: ["og:title", "og:description", "og:image", "og:url", "og:type"].map((k) => m(`meta[property="${k}"]`)),
        tw: ["twitter:card", "twitter:title", "twitter:description", "twitter:image"].map((k) => m(`meta[name="${k}"]`)),
        types: ld.flatMap((x) => (x["@graph"] || [x]).map((g) => g["@type"])),
        faqLd: ld.flatMap((x) => x["@graph"] || [x]).find((g) => g["@type"] === "FAQPage"),
        h1: document.querySelectorAll("h1").length,
        faqHtml: Array.from(document.querySelectorAll(".faq summary")).map((s) => s.textContent.trim())
      };
    });
    check("title 30–70 chars", meta.title.length >= 30 && meta.title.length <= 70, meta.title);
    check("meta description 120–170 chars", meta.desc.length >= 120 && meta.desc.length <= 170, meta.desc.length);
    check("canonical", meta.canonical === "https://tablesnap-lyart.vercel.app/");
    check("Open Graph tags", meta.og.every(Boolean), meta.og);
    check("Twitter card tags", meta.tw.every(Boolean) && meta.tw[0] === "summary_large_image", meta.tw);
    check("JSON-LD has SoftwareApplication, Organization, FAQPage", ["SoftwareApplication", "Organization", "FAQPage"].every((t) => meta.types.includes(t)), meta.types);
    check("every FAQ JSON-LD question is visible on the page", meta.faqLd.mainEntity.every((q) => meta.faqHtml.includes(q.name)), meta.faqLd.mainEntity.map((q) => q.name).filter((n) => !meta.faqHtml.includes(n)));
    check("exactly one h1", meta.h1 === 1);
    const og = await p.request.get(BASE + "/assets/img/og.png");
    check("og.png served", og.ok());
    for (const f of ["/robots.txt", "/sitemap.xml", "/google935df18a231bb958.html"]) check(f + " served", (await p.request.get(BASE + f)).ok());
    check("footer keeps 'Made with love ❤️ in India.'", (await text(p, "footer")).includes("Made with love ❤️ in India."));
    check("footer keeps 'Built by Arthnode Systems'", (await text(p, "footer")).includes("Built by Arthnode Systems"));
    check("no JS errors", p.errors.length === 0, p.errors);
    await p.screenshot({ path: path.join(OUT, "desktop-full.png"), fullPage: true });
    await c.close();
  }

  console.log("\nSilent regional pricing");
  for (const [tz, price, other, link] of [
    ["Asia/Kolkata", "₹299", "$19", "https://rzp.io/rzp/tablesnap-pro"],
    ["Asia/Calcutta", "₹299", "$19", "https://rzp.io/rzp/tablesnap-pro"],
    ["Asia/Colombo", "₹299", "$19", "https://rzp.io/rzp/tablesnap-pro"],
    ["America/New_York", "$19", "₹299", "https://rzp.io/rzp/tablesnap-pro-usd"],
    ["Europe/London", "$19", "₹299", "https://rzp.io/rzp/tablesnap-pro-usd"]
  ]) {
    const c = await ctx(browser, { timezoneId: tz });
    const p = await open(c);
    const body = await p.evaluate(() => document.body.innerText);
    const prices = await p.$$eval("[data-price]", (n) => [...new Set(n.map((x) => x.textContent))]);
    const links = await p.$$eval("a[data-buy]", (n) => [...new Set(n.map((x) => x.href))]);
    check(`${tz}: shows ${price} only`, prices.length === 1 && prices[0] === price && !body.includes(other), { prices, hasOther: body.includes(other) });
    check(`${tz}: buy buttons → ${link.split("/").pop()}`, links.length === 1 && links[0] === link, links);
    await c.close();
  }

  console.log("\nPlayground: free plan");
  {
    const c = await ctx(browser);
    const p = await open(c);
    check("GST sample loads 62 rows (empty row dropped)", (await text(p, "#dsMeta")).startsWith("62 rows × 7 cols"), await text(p, "#dsMeta"));
    check("rows after 10 are locked + divider", (await p.locator("#grid tr.locked").count()) === 52 && (await p.locator("#grid tr.lock-div").count()) === 1);
    check("quota shows 3 of 3", (await text(p, "#quotaText")).startsWith("3 of 3"));

    await p.fill("#filterBox", "karnataka settled");
    await p.waitForTimeout(250);
    const filtered = await p.locator("#grid tbody tr:not(.lock-div):not(.more)").count();
    check("search filter narrows rows + highlights", filtered > 0 && filtered < 62 && (await p.locator("#grid mark").count()) > 0, filtered);
    await p.fill("#filterBox", "");
    await p.waitForTimeout(250);

    await p.click('#colChips button:has-text("GSTIN")');
    check("column drop marks header excluded", (await p.locator("#grid thead th.excluded").innerText()) === "GSTIN");

    await p.check("#optDedupe", { force: true }).catch(() => {});
    check("Pro toggle (dedupe) opens upsell + stays off", (await visible(p, "#upsellModal")) && !(await p.isChecked("#optDedupe")));
    await closeModal(p);

    const csvFile = await download(p, '[data-export="csv"]');
    const csv = fs.readFileSync(csvFile, "utf8");
    const lines = csv.trim().split("\r\n");
    check("CSV has UTF-8 BOM", csv.charCodeAt(0) === 0xfeff);
    check("free CSV = header + 10 rows", lines.length === 11, lines.length);
    check("dropped column not in CSV", !lines[0].includes("GSTIN"), lines[0]);
    check("trim cleaned vendor names", !/,\s+[A-Z]/.test(lines[1]) && lines[1].includes("Kalyan Freight Co."), lines[1]);
    check("₹ preserved", csv.includes("₹"));
    check("quota → 2 of 3", (await text(p, "#quotaText")).startsWith("2 of 3"));

    await p.click('[data-export="tsv"]');
    await p.waitForTimeout(150);
    const clip = await p.evaluate(() => navigator.clipboard.readText());
    check("Copy for Sheets puts TSV with 11 lines on clipboard", clip.split("\n").length === 11 && clip.includes("\t"), clip.split("\n").length);
    await p.click('[data-export="csv"]');
    await p.waitForTimeout(300);
    check("quota → 0 of 3", (await text(p, "#quotaText")).startsWith("0 of 3"));
    await p.click('[data-export="csv"]');
    check("4th export blocked by daily-limit upsell", (await visible(p, "#upsellModal")) && (await text(p, "#upKicker")) === "DAILY LIMIT REACHED");
    await closeModal(p);

    await p.evaluate(() => {
      const q = JSON.parse(localStorage.getItem("tablesnap_web_daily_quota"));
      q.used = 0; // DevTools tamper without fixing the hash
      localStorage.setItem("tablesnap_web_daily_quota", JSON.stringify(q));
    });
    await p.reload({ waitUntil: "networkidle" });
    check("tampered quota counts as used up", (await text(p, "#quotaText")).startsWith("0 of 3"));

    await p.click('[data-export="xlsx"]');
    check("xlsx is Pro-locked", (await text(p, "#upKicker")) === "NATIVE EXCEL");
    await closeModal(p);
    await p.click('[data-export="json"]');
    check("JSON is Pro-locked", (await text(p, "#upKicker")) === "DEVELOPER EXPORT");
    await closeModal(p);

    await p.click('[data-sample="merged"]');
    const heads = await p.$$eval("#grid thead th", (n) => n.map((x) => x.textContent));
    check("merged sample: colspan headers flattened", heads.includes("Q1 2026 › Units") && heads.includes("Q2 2026 › Revenue"), heads);
    const col0 = await p.$$eval("#grid tbody tr td:nth-child(2)", (n) => n.map((x) => x.textContent));
    check("merged sample: rowspan filled down", JSON.stringify(col0) === JSON.stringify(["North", "North", "South", "South", "West", "East"]), col0);
    check("merged sample: meta notes merged cells", (await text(p, "#dsMeta")).includes("merged cells normalised"));

    await p.click('[data-sample="list"]');
    const lh = await p.$$eval("#grid thead th", (n) => n.map((x) => x.textContent).slice(1));
    check("Smart List → Title, Price, Rating, Link", JSON.stringify(lh) === JSON.stringify(["Title", "Price", "Rating", "Link"]), lh);
    check("Smart List shows 12 cards + Pro lock card", (await text(p, "#dsMeta")).startsWith("12 rows") && (await visible(p, "#listLock")));
    await p.click('[data-export="csv"]');
    check("Smart List export → upsell", (await text(p, "#upKicker")) === "SMART LIST SCRAPING");
    await closeModal(p);

    await p.click('[data-sample="pages"]');
    check("paginated sample shows append bar", await visible(p, "#appendBar"));
    await p.click("#appendBtn");
    check("append is Pro-locked", (await text(p, "#upKicker")) === "MULTI-PAGE APPEND");
    await closeModal(p);

    await p.fill("#pasteBox", "Name\tCity\tAmount\nAsha\tPune\t₹ 1,200\nRavi\tSurat\t₹ 900");
    await p.click("#parseBtn");
    check("pasted TSV parses", (await text(p, "#dsMeta")).startsWith("2 rows × 3 cols"));
    await p.fill("#pasteBox", 'id,note\n1,"hello, world"\n2,"say ""hi"""');
    await p.click("#parseBtn");
    const cells = await p.$$eval("#grid tbody td:nth-child(3)", (n) => n.map((x) => x.textContent));
    check("pasted CSV with quotes parses", cells[0] === "hello, world" && cells[1] === 'say "hi"', cells);
    await p.fill("#pasteBox", '<table><tr><th>A</th><th>B</th></tr><tr><td><img src=x onerror="window.__xss=1">x</td><td>y</td></tr></table>');
    await p.click("#parseBtn");
    await p.waitForTimeout(200);
    check("pasted HTML is inert (no XSS)", !(await p.evaluate(() => window.__xss)));
    check("no JS errors", p.errors.length === 0, p.errors);
    await c.close();
  }

  console.log("\nLoophole: Razorpay redirect no longer unlocks");
  {
    const c = await ctx(browser);
    const p = await open(c, "/?razorpay_payment_id=pay_P9xK2m8L9q1W2z&razorpay_payment_link_status=paid");
    await p.waitForTimeout(300);
    check("still Free plan", (await text(p, "#planLabel")).includes("Free plan"));
    check("no licence written", (await p.evaluate(() => localStorage.getItem("tablesnap_pro_license"))) === null);
    check("restore form opens, ID pre-filled", (await visible(p, "#activateModal")) && (await p.inputValue("#actId")) === "pay_P9xK2m8L9q1W2z");
    const storeLinks = await p.$$eval("a[data-store]", (n) => n.map((a) => a.href));
    check("Vercel Web Analytics snippet loaded before </body>", await p.evaluate(() => typeof window.va === "function" && !!document.querySelector('body > script[src="/_vercel/insights/script.js"][defer]')));
    check("every Add to Chrome button links to the exact listing", storeLinks.length >= 4 && storeLinks.every((h) => h === "https://chromewebstore.google.com/detail/icfjekpkhopfmnbimpikffdminkmfehp"), storeLinks);
    check("payment params stripped from URL", !p.url().includes("razorpay"), p.url());
    const p2 = await open(c, "/?pro_activated=1");
    check("?pro_activated=1 does nothing", (await text(p2, "#planLabel")).includes("Free plan"));
    const p3 = await open(c, "/?payment=success");
    await p3.waitForTimeout(300);
    check("?payment=success opens the thank-you activation form", (await visible(p3, "#activateModal")) && (await text(p3, "#actTitle")).includes("Thanks"));
    check("?payment=success stripped, still Free", !p3.url().includes("payment=") && (await text(p3, "#planLabel")).includes("Free plan"), p3.url());
    await c.close();
  }

  console.log("\nLive verification (/api/verify-payment, mocked Razorpay)");
  {
    const c = await ctx(browser);
    const p = await open(c, "/?payment=success&razorpay_payment_id=pay_Gz7Lq2Wn5Xc8Rt");
    await p.waitForTimeout(300);
    await p.fill("#actEmail", "someone@else.com");
    await p.click("#actSubmit");
    await p.waitForSelector("#actMsg:not(.hidden)");
    check("wrong checkout email refused by server", (await text(p, "#actMsg")).includes("doesn't match"), await text(p, "#actMsg"));
    await p.fill("#actEmail", "USA@example.com");
    await p.click("#actSubmit");
    await p.waitForTimeout(1200);
    check("real payment verified → Lifetime Pro", (await text(p, "#planLabel")).includes("Lifetime Pro"));
    const lic = await p.evaluate(() => JSON.parse(localStorage.getItem("tablesnap_pro_license")));
    check("licence stores server token + verifiedAt", typeof lic.serverToken === "string" && lic.serverToken.split(".").length === 2 && lic.verifiedAt > 0);
    await c.close();
    const c2 = await ctx(browser);
    const p2 = await open(c2);
    await p2.click("#stripActivate");
    await p2.fill("#actEmail", "a@b.co");
    await p2.fill("#actId", "pay_P9xK2m8L9q1W2z");
    await p2.click("#actSubmit");
    await p2.waitForSelector("#actMsg:not(.hidden)");
    check("made-up but valid-looking pay_ ID refused (v1.3 hole closed)", (await text(p2, "#actMsg")).includes("couldn't find") && (await p2.evaluate(() => localStorage.getItem("tablesnap_pro_license"))) === null, await text(p2, "#actMsg"));
    await p2.fill("#actEmail", "");
    await p2.fill("#actId", "TSPRO-OLDK-9999-" + djb2Hex("OLDK-9999-TABLESNAP_INDIA_2026", 4));
    await p2.click("#actSubmit");
    await p2.waitForTimeout(600);
    check("checksum-valid founder key not on allow-list refused", (await text(p2, "#actMsg")).includes("not valid") && (await text(p2, "#planLabel")).includes("Free plan"), await text(p2, "#actMsg"));
    // Razorpay outage → provisional unlock, then confirmed
    await p2.evaluate(() => fetch("/__mock", { method: "POST", body: JSON.stringify({ down: true }) }));
    await p2.fill("#actEmail", "buyer@example.com");
    await p2.fill("#actId", "pay_Ab3dE5gH7jK9mN");
    await p2.click("#actSubmit");
    await p2.waitForTimeout(1200);
    check("Razorpay down → provisional Pro (confirming)", (await text(p2, "#planLabel")).includes("confirming"), await text(p2, "#planLabel"));
    await p2.evaluate(() => fetch("/__mock", { method: "POST", body: JSON.stringify({ down: false }) }));
    await p2.reload({ waitUntil: "networkidle" });
    await p2.waitForTimeout(600);
    check("back online → confirmed Lifetime Pro", !(await text(p2, "#planLabel")).includes("confirming") && (await text(p2, "#planLabel")).includes("Lifetime Pro"));
    check("no JS errors", p2.errors.filter((e) => !/Failed to load resource: the server responded with a status of (403|404|503)/.test(e)).length === 0, p2.errors);
    await c2.close();
  }

  console.log("\nIn-page Razorpay Checkout (Orders API)");
  {
    const c = await ctx(browser);
    const p = await open(c);
    let syncs = 0;
    await p.exposeFunction("__ckSync", () => syncs++);
    await p.evaluate(() => window.addEventListener("TABLESNAP_PRO_SYNC", () => window.__ckSync()));
    const startUrl = p.url();
    await p.locator("#pricing a[data-buy]").first().click();
    await p.waitForFunction(() => /Lifetime Pro/.test(document.querySelector("#planLabel").innerText), null, { timeout: 15000 });
    const o = await p.evaluate(() => ({ ...window.__rzpOpts, handler: undefined }));
    check("Buy opens checkout on the page (no redirect)", p.url() === startUrl, p.url());
    check("checkout branded Arthnode Systems · TableSnap Pro Lifetime Pass", o.name === "Arthnode Systems" && o.description === "TableSnap Pro Lifetime Pass", o);
    check("popup theme + backdrop #090D16", o.theme && o.theme.color === "#090D16" && o.theme.backdrop_color === "#090D16", o.theme);
    check("Arthnode logo embedded as a PNG data URI", typeof o.image === "string" && o.image.startsWith("data:image/png;base64,iVBOR") && o.image.length > 9000);
    check("Razorpay frame forced to light color-scheme", await p.evaluate(() => { const d = document.createElement("div"); d.className = "razorpay-container"; document.body.append(d); const v = getComputedStyle(d).colorScheme; d.remove(); return v === "light"; }));
    check("India: order is ₹299 (29900 paise) from the server", o.currency === "INR" && o.amount === 29900 && /^order_/.test(o.order_id) && /^rzp_/.test(o.key), o);
    check("Pro unlocks automatically, no typing", (await text(p, "#planLabel")).includes("Lifetime Pro"));
    const lic = await p.evaluate(() => JSON.parse(localStorage.getItem("tablesnap_pro_license")));
    check("licence saved with buyer email from Razorpay + server token", lic.email === "checkout@example.com" && /^pay_/.test(lic.paymentId) && lic.serverToken && lic.verifiedAt > 0, lic);
    check("TABLESNAP_PRO_SYNC fired for the extension", syncs > 0);
    await p.reload({ waitUntil: "networkidle" });
    check("still Pro after reload (token valid)", (await text(p, "#planLabel")).includes("Lifetime Pro"));
    check("no JS errors", p.errors.length === 0, p.errors);
    await c.close();
  }
  {
    const c = await ctx(browser, { timezoneId: "America/New_York" });
    const p = await open(c);
    await p.locator("a[data-buy]").first().click();
    await p.waitForFunction(() => /Lifetime Pro/.test(document.querySelector("#planLabel").innerText), null, { timeout: 15000 });
    const o = await p.evaluate(() => ({ currency: window.__rzpOpts.currency, amount: window.__rzpOpts.amount }));
    check("outside India: order is $19 (1900 cents)", o.currency === "USD" && o.amount === 1900, o);
    await c.close();
  }
  {
    const c = await ctx(browser);
    await c.addInitScript(() => (window.__rzpAutoPay = false));
    const p = await open(c, "/?checkout=1");
    await p.waitForFunction(() => window.__rzpOpened === 1, null, { timeout: 15000 });
    check("?checkout=1 (extension Upgrade) opens checkout by itself", true);
    check("?checkout=1 stripped from the URL", !p.url().includes("checkout="), p.url());
    await c.close();
  }
  {
    const c = await ctx(browser);
    await c.route("**/api/verify-payment", (r) => r.fulfill({ status: 503, contentType: "application/json", body: '{"ok":false,"code":"razorpay_unavailable","error":"Razorpay is busy. Please try again in a minute."}' }));
    const p = await open(c);
    await p.locator("a[data-buy]").first().click();
    await p.waitForSelector("#activateModal:not(.hidden)", { timeout: 15000 });
    check("paid but server busy → Restore form opens with the payment ID", /^pay_/.test(await p.inputValue("#actId")) && (await text(p, "#actMsg")).includes("busy"), await text(p, "#actMsg"));
    await c.close();
  }
  {
    const c = await ctx(browser);
    await c.route("**/api/create-order", (r) => r.fulfill({ status: 503, contentType: "application/json", body: '{"ok":false,"code":"not_configured"}' }));
    const p = await open(c);
    await Promise.all([p.waitForURL(/rzp\.io\/rzp\/tablesnap-pro$/, { timeout: 8000 }), p.locator("a[data-buy]").first().click()]);
    check("checkout unavailable → falls back to the Razorpay Payment Page", p.url() === "https://rzp.io/rzp/tablesnap-pro", p.url());
    await c.close();
  }

  console.log("\nLicences");
  {
    const c = await ctx(browser);
    const p = await open(c);
    // forged licence
    await p.evaluate(() => localStorage.setItem("tablesnap_pro_license", JSON.stringify({ unlocked: true, email: "a@b.co", paymentId: "pay_P9xK2m8L9q1W2z", deviceId: "DEV-X", signature: "TSPRO-000000" })));
    await p.reload({ waitUntil: "networkidle" });
    check("forged licence wiped, stays Free", (await p.evaluate(() => localStorage.getItem("tablesnap_pro_license"))) === null && (await text(p, "#planLabel")).includes("Free plan"));

    // v1.3.0 customer licence (shape + signature written by the old site)
    await p.evaluate(() => {
      const dj = (s, l) => {
        let h = 5381;
        for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) & 0xffffffff;
        return Math.abs(h).toString(16).toUpperCase().padStart(l, "0").slice(0, l);
      };
      const email = "buyer@example.com", pid = "pay_Ab3dE5gH7jK9mN", dev = "DEV-MTAW-1A2B";
      localStorage.setItem("tablesnap_device_id", dev);
      localStorage.setItem("tablesnap_pro_license", JSON.stringify({ unlocked: true, email, paymentId: pid, deviceId: dev, signature: "TSPRO-" + dj(`${email}|${pid}|${dev}|TABLESNAP_2026`, 6), activatedAt: "2026-05-01T10:00:00.000Z" }));
    });
    await p.reload({ waitUntil: "networkidle" });
    check("existing v1.3.0 licence still unlocks Pro", (await text(p, "#planLabel")).includes("Lifetime Pro"));
    await p.evaluate(() => localStorage.clear());
    await p.reload({ waitUntil: "networkidle" });

    // activation form validation
    await p.click("#stripActivate");
    await p.fill("#actEmail", "buyer@example.com");
    await p.fill("#actId", "pay_1234567890abcd");
    await p.click("#actSubmit");
    check("fake-looking payment ID rejected", (await text(p, "#actMsg")).includes("doesn't look valid"));
    await p.fill("#actEmail", "");
    await p.fill("#actId", "pay_Ab3dE5gH7jK9mN");
    await p.click("#actSubmit");
    check("missing email rejected", (await text(p, "#actMsg")).includes("email"));

    // founder key → Pro
    await p.fill("#actId", FOUNDER);
    let syncEvents = 0;
    await p.exposeFunction("__countSync", () => syncEvents++);
    await p.evaluate(() => window.addEventListener("TABLESNAP_PRO_SYNC", () => window.__countSync()));
    await p.click("#actSubmit");
    await p.waitForTimeout(1200);
    check("founder key activates Pro", (await text(p, "#planLabel")).includes("Lifetime Pro"));
    check("TABLESNAP_PRO_SYNC fired for the extension", syncEvents > 0);
    const lic = await p.evaluate(() => JSON.parse(localStorage.getItem("tablesnap_pro_license")));
    check("licence uses the shared schema", ["unlocked", "email", "paymentId", "deviceId", "signature", "activatedAt"].every((k) => k in lic), Object.keys(lic));

    console.log("\nPlayground: Pro");
    check("no row lock in Pro", (await p.locator("#grid tr.locked").count()) === 0);
    const csv = fs.readFileSync(await download(p, '[data-export="csv"]'), "utf8").trim().split("\r\n");
    check("Pro CSV has all 62 rows", csv.length === 63, csv.length);
    await p.check("#optDedupe", { force: true });
    await p.check("#optNumbers", { force: true });
    await p.waitForTimeout(100);
    check("dedupe removes 2 duplicate rows", (await text(p, "#dsMeta")).startsWith("60 rows"), await text(p, "#dsMeta"));
    const heads = await p.$$eval("#grid thead th", (n) => n.map((x) => x.textContent));
    check("number cleaning renames Amount (₹)", heads.includes("Amount (₹)"), heads);
    const xlsx = await download(p, '[data-export="xlsx"]');
    check("xlsx downloaded (zip magic)", fs.readFileSync(xlsx).slice(0, 2).toString() === "PK");
    const json = JSON.parse(fs.readFileSync(await download(p, '[data-export="json"]'), "utf8"));
    check("JSON has 60 objects with numeric amounts", json.length === 60 && typeof json[0]["Amount (₹)"] === "number", json[0]);
    await p.click('[data-sample="pages"]');
    await p.click("#appendBtn");
    await p.click("#appendBtn");
    check("Next ▸ append stitches 3 pages = 36 rows", (await text(p, "#dsMeta")).startsWith("36 rows") && (await p.locator("#appendBtn").isDisabled()));
    await p.click('[data-sample="list"]');
    check("Smart List unlocked in Pro", !(await visible(p, "#listLock")));
    const listCsv = fs.readFileSync(await download(p, '[data-export="csv"]'), "utf8");
    check("Smart List CSV has links", listCsv.includes("https://example.com/p/1001"));
    check("no JS errors", p.errors.length === 0, p.errors);
    await p.screenshot({ path: path.join(OUT, "desktop-pro-playground.png"), clip: await p.locator("#app").boundingBox() });
    await c.close();
  }

  console.log("\nMobile");
  {
    const c = await ctx(browser, { viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true });
    const p = await open(c);
    const ov = await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    check("no horizontal page scroll at 375px", ov <= 0, ov);
    await p.screenshot({ path: path.join(OUT, "mobile-full.png"), fullPage: true });
    await c.close();
  }

  await browser.close();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
