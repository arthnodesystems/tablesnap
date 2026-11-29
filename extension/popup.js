/*
 * TableSnap Pro — popup controller (v2.0.0)
 * Loaded as an ES module: nothing here is reachable from the DevTools console
 * as a global (no `isProUnlocked = true` one-liner like v1.3.0).
 */
import { DAILY_FREE_EXPORTS, FREE_ROW_LIMIT, KEYS, detectPricing } from "./lib/config.js";
import { activateLicense, clearLicense, getLicenseState } from "./lib/license.js";
import { consumeExport, getQuota, refundExport } from "./lib/quota.js";
import { applyCleaning, filterRows, selectColumns } from "./lib/clean.js";
import { downloadBlob, slugify, toCSV, toJSON, toTSV, toXLSX } from "./lib/exporters.js";
import { clearHighlight, clickNextPage, highlightDataset, pollChanges, scanPage } from "./lib/extractor.js";
import { djb2Hex } from "./lib/hash.js";

const PREVIEW_ROWS = 200;
const $ = (id) => document.getElementById(id);

const state = {
  tabId: null,
  host: "",
  pro: false,
  licence: { pro: false },
  quotaLeft: DAILY_FREE_EXPORTS,
  pricing: detectPricing(),
  datasets: [],
  selected: null, // uid
  excluded: new Map(), // uid -> Set(colIndex)
  query: "",
  opts: { trim: true, dropEmptyRows: true, dedupe: false, cleanNumbers: false },
  append: null, // { sig, title, headers, rows, pages, lastPageKey }
  scope: "page",
  pendingScan: null,
  busy: false
};

/* ===================================================================== */
/* small DOM helpers                                                     */
/* ===================================================================== */
function el(tag, attrs, ...kids) {
  const n = document.createElement(tag);
  if (attrs) {
    Object.keys(attrs).forEach((k) => {
      if (k === "class") n.className = attrs[k];
      else if (k === "text") n.textContent = attrs[k];
      else if (k.startsWith("on")) n.addEventListener(k.slice(2), attrs[k]);
      else n.setAttribute(k, attrs[k]);
    });
  }
  kids.flat().forEach((k) => k != null && n.append(k.nodeType ? k : String(k)));
  return n;
}
const fmt = (n) => Number(n).toLocaleString("en-IN");
let toastTimer = 0;
function toast(msg, isErr) {
  const t = $("toast");
  t.textContent = msg;
  t.title = msg;
  t.classList.toggle("err", !!isErr);
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), 3200);
}
const svgIcon = (kind) => {
  const paths = {
    table: "M4 5h16v14H4zM4 10h16M4 15h16M10 5v14",
    grid: "M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z",
    list: "M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01"
  };
  const ns = "http://www.w3.org/2000/svg";
  const s = document.createElementNS(ns, "svg");
  s.setAttribute("viewBox", "0 0 24 24");
  s.setAttribute("width", "15");
  s.setAttribute("height", "15");
  const p = document.createElementNS(ns, "path");
  p.setAttribute("d", paths[kind] || paths.table);
  p.setAttribute("fill", "none");
  p.setAttribute("stroke", "currentColor");
  p.setAttribute("stroke-width", "2");
  p.setAttribute("stroke-linecap", "round");
  p.setAttribute("stroke-linejoin", "round");
  s.appendChild(p);
  return s;
};
const KIND_LABEL = { table: "TABLE", grid: "GRID", list: "SMART LIST" };

/* ===================================================================== */
/* plan / pricing                                                        */
/* ===================================================================== */
async function refreshPlan() {
  const [lic, q] = await Promise.all([getLicenseState(), getQuota()]);
  state.licence = lic;
  state.pro = !!lic.pro;
  state.quotaLeft = q.left;
  renderPlan();
  if (lic.message) toast(lic.message, true);
}

function renderPlan() {
  const pill = $("planPill");
  document.body.classList.toggle("pro", state.pro);
  if (state.pro) {
    pill.textContent = "PRO · LIFETIME";
    pill.className = "pill pill-pro";
    pill.title = "Lifetime Pro is active";
    $("upgradeCard").classList.add("hidden");
    $("proCard").classList.remove("hidden");
    const email = state.licence.email || "";
    const masked = email.includes("@") ? email.replace(/^(.)(.*)(@.*)$/, (m, a, b, c) => a + "•".repeat(Math.min(b.length, 6)) + c) : email;
    $("proText").textContent = "Lifetime Pro active" + (masked ? " · " + masked : "") + (state.licence.pending ? " (verifying)" : "");
  } else {
    pill.textContent = `FREE · ${state.quotaLeft}/${DAILY_FREE_EXPORTS} LEFT`;
    pill.className = "pill pill-free" + (state.quotaLeft === 0 ? " empty" : "");
    pill.title = `Free plan: ${FREE_ROW_LIMIT} rows per export, ${DAILY_FREE_EXPORTS} exports per day. Click to see Pro.`;
    $("upgradeCard").classList.remove("hidden");
    $("proCard").classList.add("hidden");
    ["optDedupe", "optNumbers"].forEach((id) => ($(id).checked = false));
  }
  renderPreview();
  renderAppend();
}

function applyPricing() {
  const p = state.pricing;
  [$("buyBtn"), $("sheetBuy")].forEach((a) => (a.href = p.checkoutUrl));
  $("buyPrice").textContent = p.price;
  $("sheetPrice").textContent = p.price;
}

const UPSELL = {
  list: ["SMART LIST SCRAPING", "Export product cards, directories & portals", "Smart Lists turn repeating cards (products, listings, GST/finance portals) into clean columns. Free users can preview them; exporting them is a Pro feature."],
  json: ["DEVELOPER EXPORT", "JSON export is part of Pro", "Get clean, typed JSON arrays ready for scripts, APIs and databases."],
  xlsx: ["NATIVE EXCEL", "Real .xlsx files with Pro", "Native Excel workbooks with a frozen header row, filters, and numbers that stay numbers (long IDs and GSTINs never turn into 1.23E+15)."],
  append: ["MULTI-PAGE APPEND", "Stitch every page into one file", "Add page 1, press Next, and TableSnap keeps adding pages 2, 3, 4… into one export, with duplicate rows removed."],
  quota: ["DAILY LIMIT REACHED", "You've used today's 3 free exports", "Free exports reset tomorrow. Go Pro for unlimited exports and every row, not just the first 10."],
  rows: ["FREE PLAN LIMIT", "Export every row, not just 10", "The free plan exports the first 10 rows of each table. Lifetime Pro exports them all, as often as you like."],
  clean: ["AUTO-CLEAN", "Pro data cleaning", "Remove duplicate rows and turn ₹1,23,456.00 or ($1,200) into real numbers Excel can sum."],
  general: ["LIFETIME PRO", "Every row. Every format. Forever.", "Unlimited rows and exports, Smart List scraping, .xlsx and JSON, multi-page append and auto-clean. Pay once, use it for life."]
};
function upsell(kind) {
  const [k, t, x] = UPSELL[kind] || UPSELL.general;
  $("sheetKicker").textContent = k;
  $("sheetTitle").textContent = t;
  $("sheetText").textContent = x;
  $("sheet").classList.remove("hidden");
  $("sheetBuy").focus();
}

/* ===================================================================== */
/* scanning                                                              */
/* ===================================================================== */
function setStatus(title, text, done) {
  $("statusCard").classList.remove("hidden");
  $("statusCard").classList.toggle("done", !!done);
  $("statusTitle").textContent = title;
  $("statusText").textContent = text || "";
}

async function getTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

async function inject(func, args, frameIds) {
  const target = frameIds ? { tabId: state.tabId, frameIds } : { tabId: state.tabId, allFrames: true };
  try {
    return await chrome.scripting.executeScript({ target, func, args: args || [] });
  } catch (e) {
    if (frameIds) throw e;
    // some cross-origin frames refuse injection: fall back to the top frame
    return chrome.scripting.executeScript({ target: { tabId: state.tabId, frameIds: [0] }, func, args: args || [] });
  }
}

const dsSig = (ds) => ds.headers.map((h) => h.toLowerCase().replace(/\s+/g, " ").trim()).join("\u0001");
const pageKey = (rows) => djb2Hex(rows.slice(0, 3).map((r) => r.join("\u0001")).join("\u0002") + "|" + rows.length, 8);

async function runScan() {
  const results = await inject(scanPage, [{}]);
  const out = [];
  (results || []).forEach((r) => {
    if (!r || !r.result || !Array.isArray(r.result.datasets)) return;
    r.result.datasets.forEach((d) => out.push({ ...d, frameId: r.frameId || 0, uid: (r.frameId || 0) + ":" + d.id }));
  });
  // top frame first, then frames
  out.sort((a, b) => (a.frameId === 0 ? 0 : 1) - (b.frameId === 0 ? 0 : 1));
  return out;
}

async function scan() {
  if (state.busy) return;
  state.busy = true;
  $("rescanBtn").classList.add("spinning");
  $("changedBar").classList.add("hidden");
  state.pendingScan = null;
  setStatus("Scanning this page…", "Looking for tables, data grids and repeating lists.");
  try {
    const tab = await getTab();
    state.tabId = tab && tab.id;
    let url = null;
    try {
      url = new URL(tab.url || "");
    } catch (e) {}
    state.host = url ? url.hostname || url.protocol.replace(":", "") : "";
    $("pageHost").textContent = state.host || "This tab";
    if (!tab || !url || !/^(https?|file):$/.test(url.protocol) || /^(chrome\.google\.com|chromewebstore\.google\.com)$/.test(url.hostname)) {
      showEmpty("This page can't be read", "Chrome blocks extensions on browser pages and the Web Store. Open any normal website with a table or list.");
      return;
    }
    const prevSel = currentDataset();
    const datasets = await runScan();
    applyDatasets(datasets, prevSel);
    startChangeWatch();
  } catch (e) {
    const fileHint = state.host === "file" ? " For local files, enable “Allow access to file URLs” in chrome://extensions." : "";
    showEmpty("Couldn't scan this page", "The page may still be loading or blocks extensions. Try Rescan." + fileHint);
  } finally {
    state.busy = false;
    $("rescanBtn").classList.remove("spinning");
  }
}

function showEmpty(title, text) {
  state.datasets = [];
  setStatus(title, text, true);
  $("datasetSection").classList.add("hidden");
  $("previewSection").classList.add("hidden");
  $("exportDock").classList.add("hidden");
}

function applyDatasets(datasets, prevSel) {
  state.datasets = datasets;
  if (!datasets.length) {
    showEmpty("No tables or lists found", "Scroll to load the data or wait for it to appear, then press Rescan. Data inside images, canvas charts or PDFs can't be read.");
    return;
  }
  $("statusCard").classList.add("hidden");
  // keep selection: same uid, else same columns, else the stitched dataset, else the first
  let sel = null;
  if (prevSel) sel = datasets.find((d) => d.uid === prevSel.uid && dsSig(d) === dsSig(prevSel)) || datasets.find((d) => dsSig(d) === dsSig(prevSel));
  if (!sel && state.append) sel = bestMatch(datasets, state.append);
  state.selected = (sel || datasets[0]).uid;
  const tables = datasets.filter((d) => d.kind !== "list").length;
  const lists = datasets.length - tables;
  $("datasetCount").textContent =
    `${datasets.length} dataset${datasets.length === 1 ? "" : "s"}` + (lists ? ` · ${tables} table${tables === 1 ? "" : "s"}, ${lists} list${lists === 1 ? "" : "s"}` : "");
  $("pageHost").textContent = state.host + " · " + datasets.length + " found";
  renderList();
  renderPreview();
  renderAppend();
}

function currentDataset() {
  return state.datasets.find((d) => d.uid === state.selected) || null;
}

/* ---------- dynamic pages: offer a refresh when data changes ---------- */
let watchTimer = 0;
function startChangeWatch() {
  clearInterval(watchTimer);
  watchTimer = setInterval(async () => {
    if (state.busy || !state.tabId) return;
    try {
      const [r] = await inject(pollChanges, [], [0]);
      if (!r || !(r.result > 0)) return;
      const fresh = await runScan();
      const fp = (list) => list.map((d) => d.kind + d.rows.length + "x" + d.headers.length + pageKey(d.rows)).join("|");
      if (fp(fresh) !== fp(state.datasets)) {
        state.pendingScan = fresh;
        $("changedBar").classList.remove("hidden");
      }
    } catch (e) {}
  }, 3000);
}

/* ===================================================================== */
/* dataset list + on-page highlight                                     */
/* ===================================================================== */
let hoverTimer = 0;
function hoverHighlight(ds) {
  clearTimeout(hoverTimer);
  hoverTimer = setTimeout(() => {
    if (!ds) {
      inject(clearHighlight, [], undefined).catch(() => {});
      return;
    }
    const label = `${KIND_LABEL[ds.kind]} · ${fmt(ds.rows.length)} rows × ${ds.headers.length} cols`;
    inject(highlightDataset, [ds.id, label, true], [ds.frameId]).catch(() => {});
  }, 140);
}

function renderList() {
  const ul = $("datasetList");
  ul.textContent = "";
  $("datasetSection").classList.remove("hidden");
  state.datasets.forEach((ds, i) => {
    const locked = ds.kind === "list" && !state.pro;
    const title = ds.title || (ds.kind === "list" ? "Repeating list" : ds.kind === "grid" ? "Data grid" : "Table " + (i + 1));
    const meta = `${fmt(ds.rows.length)} rows × ${ds.headers.length} cols` + (ds.visible ? "" : " · hidden") + (ds.frameId ? " · frame" : "") + " · " + ds.headers.slice(0, 3).join(", ");
    const li = el(
      "li",
      {
        class: "ds" + (ds.uid === state.selected ? " active" : ""),
        role: "option",
        tabindex: "0",
        "aria-selected": String(ds.uid === state.selected),
        onclick: () => select(ds.uid),
        onkeydown: (e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            select(ds.uid);
          }
        },
        onmouseenter: () => hoverHighlight(ds),
        onfocus: () => hoverHighlight(ds)
      },
      el("span", { class: "ds-icon " + ds.kind }, svgIcon(ds.kind)),
      el("div", { class: "ds-main" }, el("div", { class: "ds-title", text: title, title }), el("div", { class: "ds-meta", text: meta, title: meta })),
      el("span", { class: "ds-tag" + (locked ? " pro" : ""), text: locked ? "PRO" : KIND_LABEL[ds.kind] })
    );
    ul.appendChild(li);
  });
  ul.onmouseleave = () => hoverHighlight(null);
}

function select(uid) {
  if (state.selected === uid) return;
  state.selected = uid;
  state.query = "";
  $("searchInput").value = "";
  Array.from($("datasetList").children).forEach((li, i) => {
    const on = state.datasets[i] && state.datasets[i].uid === uid;
    li.classList.toggle("active", on);
    li.setAttribute("aria-selected", String(on));
  });
  renderPreview();
  renderAppend();
}

/* ===================================================================== */
/* data pipeline                                                         */
/* ===================================================================== */
function effectiveOpts() {
  return {
    trim: state.opts.trim,
    dropEmptyRows: state.opts.dropEmptyRows,
    dedupe: state.pro && state.opts.dedupe,
    cleanNumbers: state.pro && state.opts.cleanNumbers
  };
}

function excludedFor(uid) {
  if (!state.excluded.has(uid)) state.excluded.set(uid, new Set());
  return state.excluded.get(uid);
}

/** @returns {{headers:string[], rows:string[][], total:number}} after clean + columns + filter */
function pipeline(source, uid) {
  const cleaned = applyCleaning(source.headers, source.rows, effectiveOpts());
  const cols = selectColumns(cleaned.headers, cleaned.rows, excludedFor(uid));
  const rows = filterRows(cols.rows, state.query);
  return { headers: cols.headers, rows, total: cols.rows.length, allHeaders: cleaned.headers };
}

function exportSource() {
  const ds = currentDataset();
  if (state.scope === "stitched" && state.append && ds && bestMatch([ds], state.append)) {
    return { source: { headers: state.append.headers, rows: state.append.rows }, title: state.append.title + " (" + state.append.pages + " pages)", stitched: true };
  }
  return ds ? { source: ds, title: ds.title || (ds.kind === "list" ? "smart_list" : "table"), stitched: false } : null;
}

/* ===================================================================== */
/* preview                                                               */
/* ===================================================================== */
function markText(text, terms) {
  if (!terms.length || !text) return document.createTextNode(text);
  const lower = text.toLowerCase();
  const frag = document.createDocumentFragment();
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

function renderPreview() {
  const ds = currentDataset();
  const section = $("previewSection");
  if (!ds) {
    section.classList.add("hidden");
    $("exportDock").classList.add("hidden");
    return;
  }
  section.classList.remove("hidden");
  $("exportDock").classList.remove("hidden");
  $("previewKind").textContent = KIND_LABEL[ds.kind];
  $("previewTitle").textContent = ds.title || (ds.kind === "list" ? "Repeating list" : "Table");
  $("previewTitle").title = ds.title || "";
  const noteParts = [];
  if (ds.note) noteParts.push(ds.note);
  if (ds.truncated) noteParts.push("Very large dataset: only the first 20,000 rows were read.");
  if (ds.kind === "list" && !state.pro) noteParts.push("Smart List preview is free. Exporting Smart Lists needs Pro.");
  $("datasetNote").textContent = noteParts.join(" ");
  $("datasetNote").classList.toggle("hidden", !noteParts.length);

  const cleaned = applyCleaning(ds.headers, ds.rows, effectiveOpts());
  const excluded = excludedFor(ds.uid);
  const filtered = filterRows(
    cleaned.rows.map((r) => r.filter((_, i) => !excluded.has(i))),
    state.query
  );
  // keep full rows for the preview (excluded columns shown faded)
  const visibleRows = state.query
    ? cleaned.rows.filter((r) => {
        const hay = r.filter((_, i) => !excluded.has(i)).join(" ").toLowerCase();
        return state.query.toLowerCase().split(/\s+/).filter(Boolean).every((t) => hay.includes(t));
      })
    : cleaned.rows;

  $("previewStats").textContent = `${fmt(cleaned.rows.length)} × ${cleaned.headers.length - excluded.size}`;
  $("filterCount").textContent = state.query ? `${fmt(filtered.length)} match` : "";

  const terms = state.query.toLowerCase().split(/\s+/).filter(Boolean);
  const table = $("previewTable");
  table.textContent = "";
  const thead = el("thead");
  const hr = el("tr", null, el("th", { class: "rn", text: "#" }));
  cleaned.headers.forEach((h, i) => {
    const th = el("th", {
      class: excluded.has(i) ? "excluded" : "",
      text: h || "Column " + (i + 1),
      title: (excluded.has(i) ? "Excluded. Click to include " : "Click to exclude ") + "“" + (h || "column") + "”",
      onclick: () => {
        if (excluded.has(i)) excluded.delete(i);
        else if (excluded.size < cleaned.headers.length - 1) excluded.add(i);
        else return toast("Keep at least one column.", true);
        renderPreview();
      }
    });
    hr.appendChild(th);
  });
  thead.appendChild(hr);
  table.appendChild(thead);

  const tbody = el("tbody");
  const limit = Math.min(visibleRows.length, PREVIEW_ROWS);
  for (let r = 0; r < limit; r++) {
    if (!state.pro && r === FREE_ROW_LIMIT) {
      const msg = `🔒 Rows ${FREE_ROW_LIMIT + 1}–${fmt(visibleRows.length)} export with Pro. Free exports include the first ${FREE_ROW_LIMIT}.`;
      tbody.appendChild(el("tr", { class: "lock-divider" }, el("td", { colspan: String(cleaned.headers.length + 1), text: msg })));
    }
    const tr = el("tr", { class: !state.pro && r >= FREE_ROW_LIMIT ? "locked" : "" }, el("td", { class: "rn", text: String(r + 1) }));
    cleaned.headers.forEach((_, c) => {
      const v = visibleRows[r][c] || "";
      const td = el("td", { class: excluded.has(c) ? "excluded" : "", title: v.length > 24 ? v.slice(0, 300) : "" });
      td.appendChild(markText(v, terms));
      tr.appendChild(td);
    });
    tbody.appendChild(tr);
  }
  if (!visibleRows.length) {
    tbody.appendChild(el("tr", null, el("td", { colspan: String(cleaned.headers.length + 1), text: state.query ? "No rows match this filter." : "No rows after cleaning." })));
  } else if (visibleRows.length > PREVIEW_ROWS) {
    tbody.appendChild(el("tr", null, el("td", { colspan: String(cleaned.headers.length + 1), text: `…and ${fmt(visibleRows.length - PREVIEW_ROWS)} more rows in the export.` })));
  }
  table.appendChild(tbody);
  renderExportMeta();
}

function renderExportMeta() {
  const src = exportSource();
  const meta = $("exportMeta");
  if (!src) return;
  const { rows } = pipeline(src.source, state.selected);
  const n = rows.length;
  if (state.pro) {
    meta.textContent = `${fmt(n)} rows will export`;
    meta.classList.remove("warn");
  } else {
    meta.textContent =
      (n > FREE_ROW_LIMIT ? `Free export: first ${FREE_ROW_LIMIT} of ${fmt(n)} rows` : `${fmt(n)} rows will export`) +
      ` · ${state.quotaLeft} of ${DAILY_FREE_EXPORTS} free exports left today`;
    meta.classList.toggle("warn", n > FREE_ROW_LIMIT);
  }
  const ds = currentDataset();
  $("csvBtn").querySelector("span").textContent = ds && ds.kind === "list" && !state.pro ? "CSV · Pro" : "CSV";
}

/* ===================================================================== */
/* export                                                                */
/* ===================================================================== */
async function doExport(format) {
  const src = exportSource();
  if (!src) return;
  const ds = currentDataset();
  // never trust in-memory state for the paywall: re-read storage now
  await refreshPlan();
  const pro = state.pro;
  if (!pro) {
    if (ds.kind === "list") return upsell("list");
    if (format === "json") return upsell("json");
    if (format === "xlsx") return upsell("xlsx");
    if (src.stitched) return upsell("append");
  }
  let { headers, rows } = pipeline(src.source, state.selected);
  if (!rows.length) return toast(state.query ? "No rows match the filter." : "Nothing to export.", true);
  const total = rows.length;
  if (!pro) rows = rows.slice(0, FREE_ROW_LIMIT);

  const base = slugify((state.host ? state.host.replace(/^www\./, "") + "_" : "") + src.title);
  let deliver;
  if (format === "csv") {
    const blob = new Blob([toCSV(headers, rows)], { type: "text/csv;charset=utf-8" });
    deliver = async () => downloadBlob(blob, base + ".csv");
  } else if (format === "tsv") {
    const text = toTSV(headers, rows);
    deliver = () => navigator.clipboard.writeText(text);
  } else if (format === "json") {
    const blob = new Blob([toJSON(headers, rows, state.opts.cleanNumbers)], { type: "application/json" });
    deliver = async () => downloadBlob(blob, base + ".json");
  } else if (format === "xlsx") {
    const blob = toXLSX(headers, rows, src.title);
    deliver = async () => downloadBlob(blob, base + ".xlsx");
  } else return;

  let left = null;
  if (!pro) {
    const q = await consumeExport();
    state.quotaLeft = q.left;
    renderPlan();
    if (!q.allowed) return upsell("quota");
    left = q.left;
  }
  try {
    await deliver();
  } catch (e) {
    if (!pro) {
      await refundExport();
      state.quotaLeft = (await getQuota()).left;
      renderPlan();
    }
    return toast(format === "tsv" ? "Clipboard blocked. Click inside the popup and try again." : "Export failed. Please try again.", true);
  }
  const verb = format === "tsv" ? "Copied" : "Exported";
  if (pro) toast(`${verb} ${fmt(rows.length)} rows${format === "tsv" ? ". Paste into Excel or Sheets." : "."}`);
  else if (total > rows.length) toast(`${verb} ${rows.length} of ${fmt(total)} rows · ${left} free export${left === 1 ? "" : "s"} left today`);
  else toast(`${verb} ${rows.length} rows · ${left} free export${left === 1 ? "" : "s"} left today`);
}

/* ===================================================================== */
/* pagination append (Pro)                                               */
/* ===================================================================== */
function bestMatch(datasets, buf) {
  const want = buf.sig.split("\u0001");
  let best = null;
  let bestScore = 0;
  datasets.forEach((d) => {
    const have = dsSig(d).split("\u0001");
    const inter = have.filter((h) => want.includes(h)).length;
    const score = inter / Math.max(want.length, have.length);
    if (score > bestScore) {
      best = d;
      bestScore = score;
    }
  });
  return bestScore >= 0.6 ? best : null;
}

async function loadAppend() {
  try {
    const s = await (chrome.storage.session || chrome.storage.local).get(KEYS.append);
    state.append = s[KEYS.append] || null;
  } catch (e) {
    state.append = null;
  }
}
async function saveAppend() {
  const area = chrome.storage.session || chrome.storage.local;
  try {
    if (state.append) await area.set({ [KEYS.append]: state.append });
    else await area.remove(KEYS.append);
  } catch (e) {
    toast("Stitched data is too large to keep. Export it now.", true);
  }
}

/** @returns {number} rows added, or -1 if already added / incompatible */
function addPage(ds) {
  const key = pageKey(ds.rows);
  if (!state.append) {
    state.append = { sig: dsSig(ds), title: ds.title || "stitched", headers: ds.headers.slice(), rows: [], pages: 0, lastPageKey: "", host: state.host, keys: [] };
  }
  const buf = state.append;
  if (buf.keys.includes(key)) return -1;
  if (!bestMatch([ds], buf)) return -2;
  // align columns by header name
  const map = buf.headers.map((h) => ds.headers.findIndex((x) => x.toLowerCase().trim() === h.toLowerCase().trim()));
  const seen = new Set(buf.rows.map((r) => r.join("\u0001")));
  let added = 0;
  ds.rows.forEach((r) => {
    const row = map.map((i) => (i >= 0 ? r[i] || "" : ""));
    const k = row.join("\u0001");
    if (seen.has(k)) return;
    seen.add(k);
    buf.rows.push(row);
    added++;
  });
  buf.pages += 1;
  buf.lastPageKey = key;
  buf.keys.push(key);
  return added;
}

async function onAddPage() {
  if (!state.pro) return upsell("append");
  const ds = currentDataset();
  if (!ds) return;
  const n = addPage(ds);
  if (n === -1) return toast("This page is already in the stitched export.", true);
  if (n === -2) return toast("Columns differ from the stitched pages. Clear (✕) to start a new stitch.", true);
  await saveAppend();
  if (state.append.pages > 1) state.scope = "stitched";
  renderAppend();
  toast(`Page ${state.append.pages} added (+${fmt(n)} rows)`);
}

async function onNextPage() {
  if (!state.pro) return upsell("append");
  const ds = currentDataset();
  if (!ds || state.busy) return;
  if (!state.append || !state.append.keys.includes(pageKey(ds.rows))) {
    const n = addPage(ds);
    if (n === -2) return toast("Columns differ from the stitched pages. Clear (✕) to start a new stitch.", true);
    await saveAppend();
  }
  const btn = $("appendNextBtn");
  btn.disabled = true;
  btn.textContent = "Loading…";
  try {
    const [r] = await inject(clickNextPage, [ds.id], [ds.frameId]);
    if (!r || !r.result || !r.result.clicked) {
      toast("No Next button found. Open the next page yourself, then press + Add page.", true);
      return;
    }
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      await new Promise((res) => setTimeout(res, 900));
      let fresh;
      try {
        fresh = await runScan();
      } catch (e) {
        continue; // page still navigating
      }
      const match = bestMatch(fresh, state.append);
      if (match && !state.append.keys.includes(pageKey(match.rows))) {
        applyDatasets(fresh, null);
        state.selected = match.uid;
        renderList();
        const n = addPage(match);
        await saveAppend();
        state.scope = "stitched";
        renderPreview();
        renderAppend();
        toast(`Page ${state.append.pages} added (+${fmt(Math.max(0, n))} rows)`);
        return;
      }
    }
    toast("The next page didn't load in time. Press + Add page once it shows.", true);
  } finally {
    btn.disabled = false;
    btn.textContent = "Next ▸";
  }
}

async function onClearAppend() {
  state.append = null;
  state.scope = "page";
  await saveAppend();
  renderAppend();
  renderPreview();
  toast("Stitched pages cleared.");
}

function renderAppend() {
  const ds = currentDataset();
  const buf = state.append;
  const bar = $("appendBar");
  const matches = !!(buf && ds && bestMatch([ds], buf));
  bar.classList.toggle("active", !!buf);
  $("appendClearBtn").classList.toggle("hidden", !buf);
  $("appendStatus").textContent = buf
    ? `${buf.pages} page${buf.pages === 1 ? "" : "s"} · ${fmt(buf.rows.length)} rows stitched` + (matches ? "" : " (different table selected)")
    : state.pro
    ? "Add this page, then press Next to stitch the following pages."
    : "Stitch pages 1, 2, 3… into one export.";
  $("exportScope").classList.toggle("hidden", !(buf && matches && buf.pages > 0));
  if (!(buf && matches)) state.scope = "page";
  $("scopeStitchedLabel").textContent = buf ? `All ${buf.pages} page${buf.pages === 1 ? "" : "s"} (${fmt(buf.rows.length)} rows)` : "All stitched pages";
  document.querySelectorAll('input[name="scope"]').forEach((r) => (r.checked = r.value === state.scope));
  renderExportMeta();
}

/* ===================================================================== */
/* prefs, activation, wiring                                             */
/* ===================================================================== */
async function loadPrefs() {
  try {
    const s = await chrome.storage.local.get(KEYS.prefs);
    if (s[KEYS.prefs]) Object.assign(state.opts, s[KEYS.prefs]);
  } catch (e) {}
  $("optTrim").checked = state.opts.trim;
  $("optEmpty").checked = state.opts.dropEmptyRows;
  $("optDedupe").checked = state.opts.dedupe;
  $("optNumbers").checked = state.opts.cleanNumbers;
}
function savePrefs() {
  chrome.storage.local.set({ [KEYS.prefs]: state.opts }).catch(() => {});
}

function wireToggle(id, key, proOnly, kind) {
  $(id).addEventListener("change", (e) => {
    if (proOnly && !state.pro) {
      e.target.checked = false;
      return upsell(kind);
    }
    state.opts[key] = e.target.checked;
    savePrefs();
    renderPreview();
  });
}

function wire() {
  $("rescanBtn").addEventListener("click", scan);
  $("changedRescan").addEventListener("click", () => {
    if (state.pendingScan) {
      const prev = currentDataset();
      const fresh = state.pendingScan;
      state.pendingScan = null;
      $("changedBar").classList.add("hidden");
      applyDatasets(fresh, prev);
    } else scan();
  });
  $("planPill").addEventListener("click", () => !state.pro && upsell("general"));
  $("csvBtn").addEventListener("click", () => doExport("csv"));
  $("tsvBtn").addEventListener("click", () => doExport("tsv"));
  $("jsonBtn").addEventListener("click", () => doExport("json"));
  $("xlsxBtn").addEventListener("click", () => doExport("xlsx"));
  $("appendAddBtn").addEventListener("click", onAddPage);
  $("appendNextBtn").addEventListener("click", onNextPage);
  $("appendClearBtn").addEventListener("click", onClearAppend);
  document.querySelectorAll('input[name="scope"]').forEach((r) =>
    r.addEventListener("change", () => {
      state.scope = r.value;
      renderExportMeta();
    })
  );

  wireToggle("optTrim", "trim", false);
  wireToggle("optEmpty", "dropEmptyRows", false);
  wireToggle("optDedupe", "dedupe", true, "clean");
  wireToggle("optNumbers", "cleanNumbers", true, "clean");

  let searchTimer = 0;
  $("searchInput").addEventListener("input", (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.query = e.target.value;
      renderPreview();
    }, 110);
  });

  $("sheetClose").addEventListener("click", () => $("sheet").classList.add("hidden"));
  $("sheet").addEventListener("click", (e) => e.target === $("sheet") && $("sheet").classList.add("hidden"));

  $("activateToggle").addEventListener("click", () => {
    const f = $("activateForm");
    f.classList.toggle("hidden");
    $("activateToggle").setAttribute("aria-expanded", String(!f.classList.contains("hidden")));
    if (!f.classList.contains("hidden")) $("emailInput").focus();
  });
  $("activateForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = $("activateBtn");
    const msg = $("activateMsg");
    btn.disabled = true;
    btn.textContent = "Verifying…";
    try {
      const res = await activateLicense($("emailInput").value, $("licenseInput").value);
      msg.textContent = res.message;
      msg.className = "activate-msg " + (res.ok ? "ok" : "err");
      if (res.ok) {
        await refreshPlan();
        renderList();
        toast("🎉 " + res.message);
      }
    } finally {
      btn.disabled = false;
      btn.textContent = "Activate Pro";
    }
  });

  let armed = false;
  $("deactivateBtn").addEventListener("click", async () => {
    if (!armed) {
      armed = true;
      $("deactivateBtn").textContent = "Click again to remove Pro from this browser";
      setTimeout(() => {
        armed = false;
        $("deactivateBtn").textContent = "Deactivate";
      }, 4000);
      return;
    }
    await clearLicense();
    await refreshPlan();
    renderList();
    toast("Pro removed from this browser.");
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("sheet").classList.contains("hidden")) {
      $("sheet").classList.add("hidden");
      return;
    }
    const typing = /^(INPUT|TEXTAREA)$/.test(document.activeElement && document.activeElement.tagName);
    if (typing) return;
    if (e.key === "/") {
      e.preventDefault();
      $("searchInput").focus();
    } else if (e.key === "r" || e.key === "R") {
      scan();
    } else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && state.datasets.length) {
      e.preventDefault();
      const i = state.datasets.findIndex((d) => d.uid === state.selected);
      const next = state.datasets[Math.max(0, Math.min(state.datasets.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)))];
      select(next.uid);
      hoverHighlight(next);
      const li = $("datasetList").children[state.datasets.indexOf(next)];
      if (li) li.scrollIntoView({ block: "nearest" });
    }
  });

  // licence synced from the website while the popup is open
  chrome.storage.onChanged.addListener((changes) => {
    if (changes[KEYS.license]) refreshPlan().then(renderList);
  });
}

async function init() {
  applyPricing();
  wire();
  await Promise.all([loadPrefs(), loadAppend()]);
  await refreshPlan();
  await scan();
}

// best effort: remove the on-page highlight when the popup closes
window.addEventListener("pagehide", () => {
  if (state.tabId) inject(clearHighlight, [], undefined).catch(() => {});
});

init();
