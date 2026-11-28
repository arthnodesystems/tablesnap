/*
 * TableSnap Pro website v2.0.0 — app controller
 * Free-tier rules match the extension exactly (extension/lib/config.js):
 *   10 rows per export · 3 CSV/TSV exports per day · Smart Lists, .xlsx, JSON,
 *   multi-page append, dedupe and number cleaning are Pro.
 */
import { applyCleaning, filterRows, selectColumns, cleanNumber } from "./lib/clean.js";
import { toCSV, toTSV, toJSON, toXLSX, downloadBlob, slugify } from "./lib/exporters.js";
import { getLicenseState, activateLicense, getDeviceId, readRedirectPaymentId, getExportsUsed, consumeExport } from "./license.js";
import { parsePasted, sampleInvoices, sampleMerged, sampleList, samplePages } from "./parse.js";

const FREE_ROW_LIMIT = 10;
const DAILY_FREE_EXPORTS = 3;
const PREVIEW_ROWS = 120;
const LOCK_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>';

/* Paste the exact listing URL here once it's public, e.g.
 * https://chromewebstore.google.com/detail/tablesnap-pro/<extension-id> */
const CHROME_WEBSTORE_URL = "https://chromewebstore.google.com/search/TableSnap%20Pro";

const PRICING = {
  IN: { region: "IN", price: "₹299", checkoutUrl: "https://rzp.io/rzp/tablesnap-pro" },
  GLOBAL: { region: "GLOBAL", price: "$19", checkoutUrl: "https://rzp.io/rzp/tablesnap-pro-usd" }
};

/** Silent auto-regional pricing: exactly one price is ever shown. */
function detectPricing() {
  let tz = "";
  try {
    tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
  } catch (e) {}
  return /Calcutta|Kolkata|Asia\/Colombo/i.test(tz) ? PRICING.IN : PRICING.GLOBAL;
}

const UPSELL = {
  list: ["SMART LIST SCRAPING", "Export product cards, directories and portals", "Smart Lists turn repeating cards (products, listings, GST and finance portals) into clean Title, Price, Rating and Link columns. Previewing is free; exporting them is Pro."],
  json: ["DEVELOPER EXPORT", "JSON export is part of Pro", "Get clean JSON arrays, with real numbers when number cleaning is on, ready for scripts, APIs and databases."],
  xlsx: ["NATIVE EXCEL", "Real .xlsx files with Pro", "Native Excel workbooks with a frozen header row, filters, and numbers that stay numbers. Long IDs and GSTINs never turn into 1.23E+15."],
  append: ["MULTI-PAGE APPEND", "Stitch every page into one file", "Add page 1, press Next, and TableSnap keeps adding pages 2, 3, 4… into one export, with duplicate rows removed."],
  quota: ["DAILY LIMIT REACHED", "You've used today's 3 free exports", "Free exports reset tomorrow. Go Pro for unlimited exports and every row, not just the first 10."],
  rows: ["FREE PLAN LIMIT", "Export every row, not just 10", "The free plan exports the first 10 rows of each table. Lifetime Pro exports them all, as often as you like."],
  clean: ["AUTO-CLEAN", "Pro data cleaning", "Remove duplicate rows and turn ₹1,23,456.00 or ($1,200) into real numbers Excel can sum."],
  general: ["LIFETIME PRO", "Every row. Every format. Forever.", "Unlimited rows and exports, Smart Lists, .xlsx and JSON, multi-page append and auto-clean. Pay once, use it for life."]
};

const $ = (id) => document.getElementById(id);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));
const fmt = (n) => Number(n).toLocaleString("en-IN");

const state = {
  pro: false,
  pricing: detectPricing(),
  ds: null,
  excluded: new Set(),
  query: "",
  opts: { trim: true, dropEmptyRows: true, dedupe: false, cleanNumbers: false },
  append: null // { rows, pages, keys }
};

/* ------------------------------------------------------------------ */
/* small helpers                                                       */
/* ------------------------------------------------------------------ */
function el(tag, props, ...kids) {
  const n = document.createElement(tag);
  if (props) Object.keys(props).forEach((k) => {
    if (k === "text") n.textContent = props[k];
    else if (k === "class") n.className = props[k];
    else if (k.startsWith("on")) n.addEventListener(k.slice(2), props[k]);
    else n.setAttribute(k, props[k]);
  });
  kids.flat().forEach((k) => k != null && n.append(k.nodeType ? k : String(k)));
  return n;
}

let toastTimer;
function toast(msg, isErr) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.toggle("err", !!isErr);
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), 3800);
}

/* ------------------------------------------------------------------ */
/* pricing + links                                                     */
/* ------------------------------------------------------------------ */
function applyPricing() {
  const p = state.pricing;
  $$("[data-price]").forEach((n) => (n.textContent = p.price));
  $$("a[data-buy]").forEach((a) => (a.href = p.checkoutUrl));
  $$("a[data-store]").forEach((a) => (a.href = CHROME_WEBSTORE_URL));
  document.documentElement.dataset.region = p.region;
}

/* ------------------------------------------------------------------ */
/* plan status                                                         */
/* ------------------------------------------------------------------ */
function exportsLeft() {
  return Math.max(0, DAILY_FREE_EXPORTS - getExportsUsed(DAILY_FREE_EXPORTS));
}

function renderPlan(licState) {
  const left = exportsLeft();
  const label = $("planLabel");
  label.textContent = "";
  label.classList.toggle("pro", state.pro);
  if (state.pro) label.append(el("b", { text: licState && licState.pending ? "Pro (confirming)" : "Lifetime Pro" }));
  else label.append(el("b", { text: "Free" }), ` · ${left}/${DAILY_FREE_EXPORTS} today`);
  const act = $("stripActivate");
  act.textContent = state.pro ? "Pro active" : "Activate Pro";
  act.disabled = state.pro;

  $("quota").classList.toggle("pro", state.pro);
  $("quotaDots").classList.toggle("hidden", state.pro);
  Array.from($("quotaDots").children).forEach((d, i) => d.classList.toggle("used", i >= left));
  $("quotaText").textContent = state.pro ? "Lifetime Pro · unlimited exports" : `${left} of ${DAILY_FREE_EXPORTS} free exports left today`;
  $("xlsxTag").textContent = state.pro ? "" : "PRO";
  $("jsonTag").textContent = state.pro ? "" : "PRO";
}

async function refreshLicence() {
  const s = await getLicenseState();
  state.pro = !!s.pro;
  if (!state.pro) {
    state.opts.dedupe = false;
    state.opts.cleanNumbers = false;
    $("optDedupe").checked = false;
    $("optNumbers").checked = false;
  }
  if (s.message) toast(s.message, true);
  renderPlan(s);
  render();
}

/* ------------------------------------------------------------------ */
/* data pipeline                                                       */
/* ------------------------------------------------------------------ */
function sourceRows() {
  const ds = state.ds;
  if (!ds) return { headers: [], rows: [] };
  if (state.append) return { headers: ds.headers, rows: state.append.rows };
  return { headers: ds.headers, rows: ds.rows };
}

/** cleaned + filtered + column-selected. `all` is what Pro would export. */
function pipeline() {
  const src = sourceRows();
  const cleaned = applyCleaning(src.headers, src.rows, {
    trim: state.opts.trim,
    dropEmptyRows: state.opts.dropEmptyRows,
    dedupe: state.pro && state.opts.dedupe,
    cleanNumbers: state.pro && state.opts.cleanNumbers
  });
  const filtered = filterRows(cleaned.rows, state.query);
  return { cleaned: { headers: cleaned.headers, rows: filtered }, total: src.rows.length };
}

function markText(text, terms) {
  const frag = document.createDocumentFragment();
  if (!terms.length || !text) {
    frag.append(text);
    return frag;
  }
  const lower = text.toLowerCase();
  let i = 0;
  while (i < text.length) {
    let hit = -1;
    let len = 0;
    terms.forEach((t) => {
      const j = lower.indexOf(t, i);
      if (j !== -1 && (hit === -1 || j < hit)) {
        hit = j;
        len = t.length;
      }
    });
    if (hit === -1) {
      frag.append(text.slice(i));
      break;
    }
    if (hit > i) frag.append(text.slice(i, hit));
    frag.append(el("mark", { text: text.slice(hit, hit + len) }));
    i = hit + len;
  }
  return frag;
}

function render() {
  const ds = state.ds;
  if (!ds) return;
  const { cleaned, total } = pipeline();
  const excluded = state.excluded;
  const isList = ds.kind === "list";
  const rows = cleaned.rows;
  const terms = state.query.trim().toLowerCase().split(/\s+/).filter(Boolean);

  // header + meta
  $("dsTitle").textContent = state.append ? ds.title.replace(/page 1 of \d+/, `${state.append.pages} pages stitched`) : ds.title;
  const keptCols = cleaned.headers.length - excluded.size;
  const bits = [`${fmt(rows.length)} rows × ${keptCols} cols`];
  if (rows.length !== total) bits.push(`${fmt(total)} before clean/filter`);
  if (ds.merged) bits.push("merged cells normalised");
  if (isList) bits.push("Smart List");
  $("dsMeta").textContent = bits.join(" · ");

  // column chips
  const chips = $("colChips");
  chips.textContent = "";
  cleaned.headers.forEach((h, i) => {
    chips.append(
      el("button", {
        type: "button",
        class: "col-chip" + (excluded.has(i) ? " off" : ""),
        "aria-pressed": String(!excluded.has(i)),
        text: h || "Column " + (i + 1),
        onclick: () => toggleColumn(i, cleaned.headers.length)
      })
    );
  });

  // grid
  const table = $("grid");
  table.textContent = "";
  const hr = el("tr", null, el("th", { class: "rn", scope: "col", text: "#" }));
  cleaned.headers.forEach((h, i) =>
    hr.append(
      el("th", {
        scope: "col",
        class: excluded.has(i) ? "excluded" : "",
        title: (excluded.has(i) ? "Excluded. Click to include " : "Click to exclude ") + "“" + (h || "column") + "”",
        text: h || "Column " + (i + 1),
        onclick: () => toggleColumn(i, cleaned.headers.length)
      })
    )
  );
  table.append(el("thead", null, hr));
  const tbody = el("tbody");
  const limit = Math.min(rows.length, PREVIEW_ROWS);
  const capRows = !state.pro && !isList;
  for (let r = 0; r < limit; r++) {
    if (capRows && r === FREE_ROW_LIMIT) {
      const td = el("td", { colspan: String(cleaned.headers.length + 1) });
      td.innerHTML = LOCK_SVG;
      td.append(`Rows ${FREE_ROW_LIMIT + 1}–${fmt(rows.length)} are included with Pro. Free exports contain the first ${FREE_ROW_LIMIT}.`);
      tbody.append(el("tr", { class: "lock-div" }, td));
    }
    const tr = el("tr", { class: capRows && r >= FREE_ROW_LIMIT ? "locked" : "" }, el("td", { class: "rn", text: String(r + 1) }));
    cleaned.headers.forEach((_, c) => {
      const v = rows[r][c] || "";
      const numeric = cleanNumber(v) !== null;
      const td = el("td", { class: (excluded.has(c) ? "excluded " : "") + (numeric ? "num" : "") });
      if (v.length > 30) td.title = v.slice(0, 300);
      if (isList && /^https?:\/\//.test(v)) td.append(el("a", { href: v, rel: "nofollow noopener", target: "_blank", text: v.replace(/^https?:\/\/(www\.)?/, "") }));
      else td.append(markText(v, terms));
      tr.append(td);
    });
    tbody.append(tr);
  }
  if (!rows.length) tbody.append(el("tr", null, el("td", { colspan: String(cleaned.headers.length + 1), class: "grid-empty", text: state.query ? "No rows match this filter." : "No rows after cleaning." })));
  else if (rows.length > limit) tbody.append(el("tr", { class: "more" }, el("td", { colspan: String(cleaned.headers.length + 1), text: `…and ${fmt(rows.length - limit)} more rows in the export.` })));
  table.append(tbody);

  // Smart List lock overlay
  $("listLock").classList.toggle("hidden", !(isList && !state.pro));
  if (isList) $("listLockTitle").textContent = `${fmt(rows.length)} product cards found: ${cleaned.headers.join(", ")}`;

  // pagination append bar
  const bar = $("appendBar");
  bar.classList.toggle("hidden", !ds.pages);
  if (ds.pages) {
    const pagesDone = state.append ? state.append.pages : 1;
    const more = pagesDone < ds.pages.length;
    $("appendText").textContent = "";
    $("appendText").append(
      state.append ? el("b", { text: `${pagesDone} of ${ds.pages.length} pages stitched` }) : el("b", { text: `Page 1 of ${ds.pages.length}` }),
      state.append ? ` · ${fmt(state.append.rows.length)} rows in one export` : " · the site has a Next ▸ button"
    );
    $("appendBtn").disabled = !more;
    $("appendBtn").firstChild.textContent = more ? `Append page ${pagesDone + 1} ▸ ` : "All pages added ";
    $("appendReset").classList.toggle("hidden", !state.append);
  }

  // status line
  const st = $("statusLine");
  st.textContent = "";
  if (isList && !state.pro) st.append(el("span", { class: "warn", text: "Smart List preview. Exporting lists is a Pro feature." }));
  else if (!state.pro && rows.length > FREE_ROW_LIMIT) st.append(el("span", { class: "warn", text: `Free export: first ${FREE_ROW_LIMIT} of ${fmt(rows.length)} rows.` }), " ", el("button", { class: "textlink", type: "button", text: "Export all rows with Pro", onclick: () => upsell("rows") }));
  else if (rows.length) st.append(el("span", { class: "ok", text: `All ${fmt(rows.length)} rows ready to export.` }));
}

function toggleColumn(i, width) {
  if (state.excluded.has(i)) state.excluded.delete(i);
  else if (state.excluded.size < width - 1) state.excluded.add(i);
  else return toast("Keep at least one column.", true);
  render();
}

function loadDataset(ds, sampleKey) {
  if (!ds || !ds.headers || !ds.headers.length) return toast("Couldn't find a table in that. Paste copied cells, CSV, or HTML with a <table>.", true);
  state.ds = ds;
  state.excluded = new Set();
  state.query = "";
  state.append = null;
  $("filterBox").value = "";
  selectTab(sampleKey || "paste");
  render();
}

function selectTab(key) {
  $$("[data-sample]").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.sample === key)));
  $("pastePanel").classList.toggle("hidden", key !== "paste");
}

const SAMPLES = { gst: sampleInvoices, merged: sampleMerged, list: sampleList, pages: samplePages };

/* ------------------------------------------------------------------ */
/* export                                                              */
/* ------------------------------------------------------------------ */
async function doExport(format) {
  const ds = state.ds;
  if (!ds) return;
  if (!state.pro) {
    if (ds.kind === "list") return upsell("list");
    if (format === "xlsx") return upsell("xlsx");
    if (format === "json") return upsell("json");
    if (state.append) return upsell("append");
  }
  const { cleaned } = pipeline();
  const picked = selectColumns(cleaned.headers, cleaned.rows, state.excluded);
  if (!picked.rows.length) return toast("Nothing to export. Clear the filter or turn off a cleaning option.", true);

  let rows = picked.rows;
  let capped = false;
  if (!state.pro) {
    if (exportsLeft() <= 0) return upsell("quota");
    if (rows.length > FREE_ROW_LIMIT) {
      rows = rows.slice(0, FREE_ROW_LIMIT);
      capped = true;
    }
  }
  const base = "tablesnap_" + slugify(ds.title);
  try {
    if (format === "csv") downloadBlob(new Blob([toCSV(picked.headers, rows)], { type: "text/csv;charset=utf-8" }), base + ".csv");
    else if (format === "xlsx") downloadBlob(toXLSX(picked.headers, rows, ds.title), base + ".xlsx");
    else if (format === "json") downloadBlob(new Blob([toJSON(picked.headers, rows, state.opts.cleanNumbers)], { type: "application/json" }), base + ".json");
    else if (format === "tsv") await navigator.clipboard.writeText(toTSV(picked.headers, rows));
  } catch (e) {
    return toast(format === "tsv" ? "Your browser blocked the clipboard. Click the page and try again." : "Export failed. Please try again.", true);
  }
  if (!state.pro) consumeExport(DAILY_FREE_EXPORTS);
  renderPlan();
  const what = format === "tsv" ? "Copied" : "Exported";
  const where = format === "tsv" ? ". Paste into Excel or Google Sheets." : ".";
  if (capped) {
    toast(`${what} ${FREE_ROW_LIMIT} of ${fmt(picked.rows.length)} rows (free plan)${where}`);
  } else toast(`${what} ${fmt(rows.length)} rows${where}`);
}

/* ------------------------------------------------------------------ */
/* pagination append demo                                              */
/* ------------------------------------------------------------------ */
function onAppend() {
  const ds = state.ds;
  if (!ds || !ds.pages) return;
  if (!state.pro) return upsell("append");
  if (!state.append) state.append = { rows: ds.pages[0].slice(), pages: 1, keys: new Set(ds.pages[0].map((r) => r.join("\u0001"))) };
  const next = ds.pages[state.append.pages];
  if (!next) return;
  let added = 0;
  next.forEach((r) => {
    const k = r.join("\u0001");
    if (!state.append.keys.has(k)) {
      state.append.keys.add(k);
      state.append.rows.push(r);
      added++;
    }
  });
  state.append.pages++;
  render();
  toast(`Page ${state.append.pages} added (+${added} rows)`);
}

/* ------------------------------------------------------------------ */
/* modals                                                              */
/* ------------------------------------------------------------------ */
let lastFocus = null;
function openModal(id) {
  $$(".modal").forEach((m) => m.classList.add("hidden"));
  lastFocus = document.activeElement;
  const m = $(id);
  m.classList.remove("hidden");
  const first = m.querySelector("input, .btn, button");
  if (first) setTimeout(() => first.focus(), 30);
}
function closeModals() {
  $$(".modal").forEach((m) => m.classList.add("hidden"));
  if (lastFocus && lastFocus.focus) lastFocus.focus();
}

function upsell(kind) {
  const [k, t, x] = UPSELL[kind] || UPSELL.general;
  $("upKicker").textContent = k;
  $("upTitle").textContent = t;
  $("upText").textContent = x;
  openModal("upsellModal");
}

function openActivate(prefillId) {
  $("actDevice").textContent = getDeviceId();
  $("actMsg").classList.add("hidden");
  if (prefillId) {
    $("actId").value = prefillId;
    $("actTitle").textContent = "Thanks for buying! One last step";
    $("actIntro").textContent = "Enter the email you used at checkout to finish activating Lifetime Pro in this browser. Your payment ID is filled in from Razorpay.";
  }
  openModal("activateModal");
  if (prefillId) setTimeout(() => $("actEmail").focus(), 40);
}

async function onActivateSubmit(e) {
  e.preventDefault();
  const btn = $("actSubmit");
  const msg = $("actMsg");
  btn.disabled = true;
  btn.textContent = "Checking…";
  const res = await activateLicense($("actEmail").value, $("actId").value);
  btn.disabled = false;
  btn.textContent = "Activate Lifetime Pro";
  msg.textContent = res.message;
  msg.className = "form-msg " + (res.ok ? "ok" : "err");
  if (res.ok) {
    await refreshLicence();
    setTimeout(closeModals, 900);
    toast(res.message);
  }
}

/* ------------------------------------------------------------------ */
/* legal tabs                                                          */
/* ------------------------------------------------------------------ */
function showLegal(name) {
  ["terms", "privacy", "refund"].forEach((n) => {
    const on = n === name;
    const tab = $("tab-" + n);
    tab.setAttribute("aria-selected", String(on));
    tab.tabIndex = on ? 0 : -1;
    $("legal-" + n).hidden = !on;
  });
}

/* ------------------------------------------------------------------ */
/* wiring                                                              */
/* ------------------------------------------------------------------ */
function wire() {
  const tabEls = $$("[data-sample]");
  tabEls.forEach((b, i) => {
    b.addEventListener("click", () => {
      if (b.dataset.sample === "paste") {
        selectTab("paste");
        $("pasteBox").focus();
      } else loadDataset(SAMPLES[b.dataset.sample](), b.dataset.sample);
    });
    b.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
      const n = tabEls[(i + (e.key === "ArrowRight" ? 1 : tabEls.length - 1)) % tabEls.length];
      n.focus();
      n.click();
    });
  });
  $("parseBtn").addEventListener("click", () => {
    const raw = $("pasteBox").value;
    if (!raw.trim()) return toast("Paste a table, CSV or HTML first.", true);
    const ds = parsePasted(raw);
    if (ds) {
      loadDataset(ds, null);
      toast(`Found ${fmt(ds.rows.length)} rows × ${ds.headers.length} columns${ds.kind === "list" ? " (Smart List)" : ""}.`);
    } else toast("Couldn't find a table in that. Paste copied cells, CSV, or HTML with a <table>.", true);
  });
  $("clearBtn").addEventListener("click", () => {
    $("pasteBox").value = "";
    $("pasteBox").focus();
  });
  let ft;
  $("filterBox").addEventListener("input", (e) => {
    clearTimeout(ft);
    ft = setTimeout(() => {
      state.query = e.target.value;
      render();
    }, 120);
  });

  const toggles = { optTrim: "trim", optEmpty: "dropEmptyRows", optDedupe: "dedupe", optNumbers: "cleanNumbers" };
  Object.keys(toggles).forEach((id) => {
    const box = $(id);
    box.addEventListener("change", () => {
      if (box.dataset.pro !== undefined && !state.pro && box.checked) {
        box.checked = false;
        return upsell("clean");
      }
      state.opts[toggles[id]] = box.checked;
      render();
    });
  });

  $$("[data-export]").forEach((b) => b.addEventListener("click", () => doExport(b.dataset.export)));
  $("appendBtn").addEventListener("click", onAppend);
  $("appendReset").addEventListener("click", () => {
    state.append = null;
    render();
  });

  document.addEventListener("click", (e) => {
    const t = e.target.closest("[data-activate],[data-upsell],[data-close],[data-legal]");
    if (!t) {
      if (e.target.classList && e.target.classList.contains("modal")) closeModals();
      return;
    }
    if (t.hasAttribute("data-activate")) openActivate();
    else if (t.hasAttribute("data-upsell")) upsell(t.dataset.upsell);
    else if (t.hasAttribute("data-close")) closeModals();
    else if (t.hasAttribute("data-legal")) showLegal(t.dataset.legal);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeModals();
  });
  $("activateForm").addEventListener("submit", onActivateSubmit);

  const tabs = ["terms", "privacy", "refund"];
  tabs.forEach((n, i) => {
    const tab = $("tab-" + n);
    tab.addEventListener("click", () => showLegal(n));
    tab.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
      const next = tabs[(i + (e.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
      showLegal(next);
      $("tab-" + next).focus();
    });
  });

  // the extension (sync.js) or another tab may change the licence
  window.addEventListener("storage", (e) => {
    if (e.key === "tablesnap_pro_license" || e.key === "tablesnap_web_daily_quota") refreshLicence();
  });
}

function init() {
  applyPricing();
  wire();
  const redirectPid = readRedirectPaymentId(); // never unlocks; only pre-fills
  loadDataset(SAMPLES.gst(), "gst");
  refreshLicence().then(() => {
    if (redirectPid && !state.pro) openActivate(redirectPid);
  });
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
else init();
