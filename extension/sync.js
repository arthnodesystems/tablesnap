/*
 * TableSnap Pro — website → extension licence sync (v2.0.0)
 *
 * Runs only on the official TableSnap website (see manifest "matches"; v1.3.0
 * ran on every *.vercel.app site, which let any Vercel page push a licence).
 * Reads the website's `tablesnap_pro_license` (same schema as v1.3.0),
 * re-validates it, and mirrors it into chrome.storage.local + sync.
 *
 * Content scripts cannot import ES modules, so the validators are duplicated
 * from lib/license.js. Keep the two byte-for-byte compatible.
 */
(function () {
  "use strict";

  function djb2Hex(str, len) {
    var h = 5381;
    for (var i = 0; i < str.length; i++) {
      h = (((h << 5) + h) + str.charCodeAt(i)) & 0xffffffff;
    }
    return Math.abs(h).toString(16).toUpperCase().padStart(len, "0").slice(0, len);
  }

  function verifyRazorpayPaymentId(payId) {
    if (typeof payId !== "string" || !/^pay_[A-Za-z0-9]{14}$/.test(payId)) return false;
    var rand = payId.slice(4);
    if (!(/[A-Z]/.test(rand) && /[a-z]/.test(rand) && /[0-9]/.test(rand))) return false;
    if (new Set(rand).size < 7) return false;
    if (/^(1234|abcd|0000|9999|test|fake|demo|pass|free|hack)/i.test(rand)) return false;
    return true;
  }

  function verifyFounderLicenseKey(key) {
    if (!key || typeof key !== "string") return false;
    var m = key.trim().toUpperCase().match(/^TSPRO-([A-Z0-9]{4})-([A-Z0-9]{4})-([A-Z0-9]{4})$/);
    if (!m) return false;
    return m[3] === djb2Hex(m[1] + "-" + m[2] + "-TABLESNAP_INDIA_2026", 4);
  }

  function computeDeviceSignature(email, paymentId, devId) {
    var cleanEmail = (email || "customer@tablesnap.pro").trim().toLowerCase();
    var cleanPay = (paymentId || "").trim();
    return "TSPRO-" + djb2Hex(cleanEmail + "|" + cleanPay + "|" + (devId || "DEV") + "|TABLESNAP_2026", 6);
  }

  function isValid(lic) {
    if (!lic || typeof lic !== "object" || lic.unlocked !== true) return false;
    var pid = String(lic.paymentId || "").trim();
    var email = String(lic.email || "").trim().toLowerCase();
    if (!(verifyRazorpayPaymentId(pid) || verifyFounderLicenseKey(pid))) return false;
    return lic.signature === computeDeviceSignature(email, pid, lic.deviceId || "DEV");
  }

  var lastSynced = "";

  function syncLicenseFromWebsite() {
    var raw;
    try {
      raw = window.localStorage.getItem("tablesnap_pro_license");
    } catch (e) {
      return;
    }
    if (!raw || raw === lastSynced) return;
    var parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      return;
    }
    if (!isValid(parsed)) return;

    // Copy only the known fields (never arbitrary page-controlled keys).
    var lic = {
      unlocked: true,
      email: String(parsed.email || "").trim().toLowerCase(),
      paymentId: String(parsed.paymentId || "").trim(),
      deviceId: String(parsed.deviceId || "DEV"),
      signature: parsed.signature,
      activatedAt: String(parsed.activatedAt || new Date().toISOString())
    };
    // Phase 3: carry the server-signed token and when it was confirmed. A
    // missing verifiedAt counts as "never", so the extension re-checks it.
    if (typeof parsed.serverToken === "string" && parsed.serverToken.length < 4096) {
      lic.serverToken = parsed.serverToken;
      lic.verifiedAt = Math.min(Number(parsed.verifiedAt) || 0, Date.now());
    }
    lastSynced = raw;
    try {
      chrome.storage.local.set({ tablesnap_license_data: lic });
      chrome.storage.sync.set({ tablesnap_license_data: lic }).catch(function () {});
    } catch (e) {
      // extension was reloaded/updated while this tab stayed open
    }
  }

  syncLicenseFromWebsite();
  window.addEventListener("TABLESNAP_PRO_SYNC", syncLicenseFromWebsite);
  window.addEventListener("storage", function (e) {
    if (e.key === "tablesnap_pro_license") syncLicenseFromWebsite();
  });
})();
