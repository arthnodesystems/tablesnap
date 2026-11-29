/*
 * TableSnap Pro website — paste parser + sample datasets for the playground.
 * A lightweight cousin of the extension's lib/extractor.js: HTML <table> with
 * colspan/rowspan normalising, Smart List detection for repeating cards, and
 * CSV / TSV / pipe / fixed-space text.
 */

const oneLine = (s) => String(s == null ? "" : s).replace(/\s+/g, " ").trim();

/* ---------------- HTML tables (colspan / rowspan aware) ---------------- */
function tableToDataset(tbl) {
  const trs = Array.from(tbl.rows || []);
  const matrix = [];
  const isHead = [];
  trs.forEach((tr, ri) => {
    const row = (matrix[ri] = matrix[ri] || []);
    let c = 0;
    let th = 0;
    let all = 0;
    Array.from(tr.cells).forEach((cell) => {
      while (row[c] !== undefined) c++;
      let cs = parseInt(cell.getAttribute("colspan"), 10);
      if (!(cs >= 1)) cs = 1;
      cs = Math.min(cs, 200);
      let rs = parseInt(cell.getAttribute("rowspan"), 10);
      if (rs === 0) rs = trs.length - ri;
      if (!(rs >= 1)) rs = 1;
      rs = Math.min(rs, trs.length - ri);
      const text = oneLine(cell.textContent);
      for (let dr = 0; dr < rs; dr++) {
        const r2 = (matrix[ri + dr] = matrix[ri + dr] || []);
        for (let dc = 0; dc < cs; dc++) r2[c + dc] = { text, origin: dr === 0 && dc === 0, id: ri + ":" + c };
      }
      all++;
      if (cell.tagName === "TH") th++;
      c += cs;
    });
    isHead[ri] = (tr.parentElement && tr.parentElement.tagName === "THEAD") || (all > 0 && th === all);
  });
  if (!matrix.length) return null;
  const width = Math.max(...matrix.map((r) => r.length));
  let hc = 0;
  while (hc < matrix.length - 1 && isHead[hc] && hc < 4) hc++;
  if (hc === 0) hc = 1;
  const headRows = matrix.slice(0, hc);
  const headers = [];
  for (let c = 0; c < width; c++) {
    const parts = [];
    headRows.forEach((r) => {
      const t = r[c] && r[c].text;
      if (t && parts[parts.length - 1] !== t) parts.push(t);
    });
    headers.push(parts.join(" › ") || "Column " + (c + 1));
  }
  const rows = matrix
    .slice(hc)
    .map((r) => headers.map((_, c) => (r[c] ? r[c].text : "")))
    .filter((r) => r.some((v) => v));
  const merged = matrix.some((r) => r.some((cell, c) => cell && !cell.origin));
  const cap = tbl.querySelector("caption");
  return { kind: "table", title: cap ? oneLine(cap.textContent) : "Pasted table", headers, rows, merged };
}

/* ---------------- Smart Lists (repeating cards) ---------------- */
const PRICE = /(?:₹|Rs\.?\s?|\$|€|£)\s?\d[\d,]*(?:\.\d{1,2})?|\d[\d,]*(?:\.\d{1,2})?\s?(?:INR|USD)/i;
const RATING = /(\d(?:\.\d)?)\s*(?:\/\s*5|out of 5|★|stars?)|★+/i;

function cardSignature(el) {
  return el.tagName + "." + (el.classList[0] || "");
}

function findRepeatingGroup(root) {
  let best = null;
  root.querySelectorAll("*").forEach((parent) => {
    const kids = Array.from(parent.children);
    if (kids.length < 3) return;
    const counts = {};
    kids.forEach((k) => {
      const s = cardSignature(k);
      counts[s] = (counts[s] || 0) + 1;
    });
    Object.keys(counts).forEach((sig) => {
      const items = kids.filter((k) => cardSignature(k) === sig);
      const richness = items[0].querySelectorAll("*").length;
      if (items.length >= 3 && richness >= 1) {
        const score = items.length * Math.min(richness, 8);
        if (!best || score > best.score) best = { items, score };
      }
    });
  });
  return best && best.items;
}

function listToDataset(items, baseUrl) {
  const rows = items.map((card) => {
    const heading = card.querySelector("h1,h2,h3,h4,h5,h6,[class*=title],[class*=name]");
    const link = card.querySelector("a[href]");
    const text = oneLine(card.textContent);
    const title = oneLine((heading || link || card).textContent).slice(0, 140);
    const priceM = text.match(PRICE);
    const ratingEl = card.querySelector("[aria-label*=star i],[class*=rating],[class*=stars]");
    let rating = "";
    const rSrc = ratingEl ? ratingEl.getAttribute("aria-label") || ratingEl.textContent : text;
    const rM = String(rSrc).match(RATING);
    if (rM) rating = rM[1] || String(rM[0].length);
    let href = "";
    if (link) {
      try {
        href = new URL(link.getAttribute("href"), baseUrl).href;
      } catch (e) {
        href = link.getAttribute("href");
      }
    }
    return { title, price: priceM ? oneLine(priceM[0]) : "", rating, href };
  });
  const headers = ["Title"];
  if (rows.some((r) => r.price)) headers.push("Price");
  if (rows.some((r) => r.rating)) headers.push("Rating");
  if (rows.some((r) => r.href)) headers.push("Link");
  const map = { Title: "title", Price: "price", Rating: "rating", Link: "href" };
  return { kind: "list", title: "Smart List · repeating cards", headers, rows: rows.map((r) => headers.map((h) => r[map[h]])) };
}

/* ---------------- delimited text ---------------- */
function splitCsvLine(line, sep) {
  const out = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') q = false;
      else cur += ch;
    } else if (ch === '"' && cur.trim() === "") {
      q = true;
      cur = "";
    } else if (ch === sep) {
      out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

function textToDataset(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() && !/^\s*\|?[\s:|-]+\|?\s*$/.test(l)); // drop markdown --- rows
  if (!lines.length) return null;
  const first = lines[0];
  let rows;
  if (first.includes("\t")) rows = lines.map((l) => l.split("\t").map((s) => s.trim()));
  else if (first.includes("|")) rows = lines.map((l) => l.replace(/^\s*\|/, "").replace(/\|\s*$/, "").split("|").map((s) => s.trim()));
  else if (first.includes(",") || first.includes(";")) {
    const sep = (first.match(/;/g) || []).length > (first.match(/,/g) || []).length ? ";" : ",";
    rows = lines.map((l) => splitCsvLine(l, sep));
  } else rows = lines.map((l) => l.trim().split(/\s{2,}/));
  const width = Math.max(...rows.map((r) => r.length));
  if (width < 2 && rows.length < 2) return null;
  const headers = rows[0].map((h, i) => h || "Column " + (i + 1));
  while (headers.length < width) headers.push("Column " + (headers.length + 1));
  return { kind: "table", title: "Pasted data", headers, rows: rows.slice(1).map((r) => headers.map((_, i) => r[i] || "")) };
}

/** Parse anything a user might paste. Returns a dataset or null. */
export function parsePasted(raw) {
  const text = String(raw || "").trim();
  if (!text) return null;
  if (/<\s*(table|tr|td|div|li|article|section|ul)\b/i.test(text)) {
    const doc = new DOMParser().parseFromString(text, "text/html"); // inert: scripts never run
    const tables = Array.from(doc.querySelectorAll("table"))
      .map(tableToDataset)
      .filter((d) => d && d.rows.length && d.headers.length >= 2);
    if (tables.length) return tables.sort((a, b) => b.rows.length * b.headers.length - a.rows.length * a.headers.length)[0];
    const group = findRepeatingGroup(doc.body);
    if (group) return listToDataset(group, "https://example.com/");
  }
  return textToDataset(text);
}

/* ---------------- samples ---------------- */
export function sampleInvoices() {
  const vendors = ["Arthnode Systems LLP", "Kalyan Freight Co.", "Sharma Tax Associates", "NextGen Sellers Hub", "Mumbai Port Logistics", "Apex Cloud Services", "Prime Retail Distro"];
  const cats = ["GST Input Tax", "IT Consulting", "Warehouse Fulfilment", "API Settlement", "FBA Thermal Labels"];
  const states = ["Maharashtra", "Karnataka", "Gujarat", "Delhi", "Tamil Nadu"];
  const rows = [];
  for (let i = 1; i <= 60; i++) {
    const amt = 12000 + ((i * 7919) % 58000);
    rows.push([
      "INV-2026-" + String(i).padStart(3, "0"),
      "  " + vendors[i % vendors.length] + " ",
      "27AAB" + "CDEFGHJKLMNP".charAt(i % 12) + String(1000 + i * 37).slice(-4) + "A1Z" + (i % 9),
      cats[i % cats.length],
      states[i % states.length],
      "₹ " + amt.toLocaleString("en-IN") + ".00",
      i % 4 === 0 ? "Audited" : i % 7 === 0 ? "Pending" : "Settled"
    ]);
    if (i === 23 || i === 41) rows.push(rows[rows.length - 1].slice()); // duplicates for Auto-Clean
    if (i === 30) rows.push(["", "", "", "", "", "", ""]); // empty row
  }
  return { kind: "table", title: "GST invoices · FY 2026", headers: ["Invoice #", "Vendor", "GSTIN", "Category", "State", "Amount", "Status"], rows, sample: "gst" };
}

export function sampleMerged() {
  const html = `<table><caption>Quarterly sales by region</caption>
  <thead><tr><th rowspan="2">Region</th><th rowspan="2">Manager</th><th colspan="2">Q1 2026</th><th colspan="2">Q2 2026</th></tr>
  <tr><th>Units</th><th>Revenue</th><th>Units</th><th>Revenue</th></tr></thead>
  <tbody>
  <tr><td rowspan="2">North</td><td>A. Mehta</td><td>1,240</td><td>₹ 18,60,000</td><td>1,410</td><td>₹ 21,15,000</td></tr>
  <tr><td>R. Kapoor</td><td>980</td><td>₹ 14,70,000</td><td>1,020</td><td>₹ 15,30,000</td></tr>
  <tr><td rowspan="2">South</td><td>S. Iyer</td><td>1,530</td><td>₹ 22,95,000</td><td>1,605</td><td>₹ 24,07,500</td></tr>
  <tr><td>K. Reddy</td><td>870</td><td>₹ 13,05,000</td><td>910</td><td>₹ 13,65,000</td></tr>
  <tr><td>West</td><td>P. Shah</td><td>2,110</td><td>₹ 31,65,000</td><td>2,240</td><td>₹ 33,60,000</td></tr>
  <tr><td>East</td><td>M. Das</td><td>760</td><td>₹ 11,40,000</td><td>815</td><td>₹ 12,22,500</td></tr>
  </tbody></table>`;
  const ds = parsePasted(html);
  ds.sample = "merged";
  ds.html = html;
  return ds;
}

export function sampleList() {
  const items = [
    ["Noise-cancelling headphones", "₹ 7,999", "4.5"],
    ["Mechanical keyboard, 87-key", "₹ 4,299", "4.3"],
    ["USB-C hub, 8-in-1", "₹ 2,149", "4.1"],
    ["27-inch 4K monitor", "₹ 24,990", "4.6"],
    ["Wireless mouse, silent", "₹ 899", "4.0"],
    ["Laptop stand, aluminium", "₹ 1,499", "4.4"],
    ["1080p webcam with mic", "₹ 2,799", "3.9"],
    ["Portable SSD 1 TB", "₹ 6,499", "4.7"],
    ["Smart LED desk lamp", "₹ 1,899", "4.2"],
    ["Ergonomic office chair", "₹ 11,500", "4.3"],
    ["Bluetooth speaker", "₹ 2,499", "4.1"],
    ["Graphics tablet", "₹ 3,999", "4.4"]
  ];
  const html =
    '<div class="grid">' +
    items
      .map(
        (it, i) =>
          `<div class="card"><img alt=""><h3 class="title"><a href="/p/${1001 + i}">${it[0]}</a></h3><span class="price">${it[1]}</span><span class="rating" aria-label="${it[2]} out of 5 stars">${"★".repeat(Math.round(+it[2]))}</span><button>Add to cart</button></div>`
      )
      .join("") +
    "</div>";
  const ds = parsePasted(html);
  ds.sample = "list";
  ds.html = html;
  ds.title = "Product cards · electronics";
  return ds;
}

/** Paginated results: page 1 of 3 (for the Next ▸ append demo). */
export function samplePages() {
  const names = ["Aarav Traders", "Bluebell Foods", "Cedar Pharma", "Delta Textiles", "Evergreen Agro", "Falcon Motors", "Ganges Exports", "Harbor Steel", "Indigo Paints", "Jasmine Tea Co.", "Kaveri Mills", "Lotus Ceramics"];
  const cities = ["Pune", "Surat", "Chennai", "Indore", "Kochi", "Jaipur"];
  const pages = [0, 1, 2].map((p) =>
    Array.from({ length: 12 }, (_, i) => {
      const n = p * 12 + i;
      return [String(n + 1), names[(n * 5) % names.length] + (p ? " " + (p + 1) : ""), cities[n % cities.length], (8 + ((n * 13) % 90)) + "." + (n % 10) + " Cr", n % 3 ? "Active" : "Review"];
    })
  );
  return { kind: "table", title: "Supplier directory · page 1 of 3", headers: ["#", "Company", "City", "Turnover", "Status"], rows: pages[0], pages, page: 1, sample: "pages" };
}
