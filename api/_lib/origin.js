/*
 * Shared origin check for the licence API (not a route: Vercel skips files
 * under api/ whose path starts with an underscore).
 *
 * Browsers attach an Origin header to these calls. A call from a Chrome
 * extension carries "chrome-extension://<id>"; only the published TableSnap Pro
 * extension may use the API, so other extensions (for example a re-uploaded copy
 * of ours) are refused. Override with the ALLOWED_EXTENSION_IDS env var
 * (comma separated) if a second listing is ever added.
 *
 * Web pages keep working from any origin, and calls without an Origin header
 * (curl, server-to-server) are allowed: an Origin check is a browser-level
 * guard, not authentication. Payments are still verified with Razorpay.
 */
"use strict";

const DEFAULT_EXTENSION_IDS = ["icfjekpkhopfmnbimpikffdminkmfehp"]; // TableSnap Pro on the Chrome Web Store

function allowedExtensionIds() {
  const fromEnv = String(process.env.ALLOWED_EXTENSION_IDS || "")
    .split(/[\s,]+/)
    .map((s) => s.trim().toLowerCase())
    .filter((s) => /^[a-p]{32}$/.test(s));
  return new Set(fromEnv.length ? fromEnv : DEFAULT_EXTENSION_IDS);
}

/** false when the request comes from a Chrome extension that isn't ours. */
function originAllowed(req) {
  const origin = String((req.headers && (req.headers.origin || req.headers.Origin)) || "");
  const m = origin.match(/^chrome-extension:\/\/([a-z]+)\/?$/i);
  if (!m) return true;
  return allowedExtensionIds().has(m[1].toLowerCase());
}

module.exports = { originAllowed, allowedExtensionIds, DEFAULT_EXTENSION_IDS };
