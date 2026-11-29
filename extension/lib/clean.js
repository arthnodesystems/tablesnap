/*
 * TableSnap Pro — Auto-Clean pipeline (v2.0.0)
 * Pure functions: (headers, rows, options) -> { headers, rows }
 */

const CURRENCY = /(₹|\$|€|£|¥|Rs\.?|INR|USD|EUR|GBP)/i;
const NUMERIC_LIKE =
  /^\(?\s*[-+−]?\s*(?:₹|\$|€|£|¥|Rs\.?|INR|USD|EUR|GBP)?\s*[-+−]?\s*\d[\d,\s]*(?:\.\d+)?\s*(?:₹|\$|€|£|¥|INR|USD|EUR|GBP|\/-)?\s*\)?$/i;

/** "₹ 1,23,456.50/-" -> "123456.50", "(1,200)" -> "-1200". Returns null when not a number. */
export function cleanNumber(value) {
  const s = String(value == null ? "" : value).trim();
  if (!s || !NUMERIC_LIKE.test(s) || !/\d/.test(s)) return null;
  // keep IDs, phone numbers & PINs as text: digit groups separated by spaces
  if (/\d\s+\d/.test(s.replace(/,/g, ""))) return null;
  const negative = /^\(.*\)$/.test(s) || /^[(\s]*[-−]/.test(s) || /(₹|\$|€|£|¥|Rs\.?|INR|USD|EUR|GBP)\s*[-−]/i.test(s);
  const digits = s.replace(/(₹|\$|€|£|¥|Rs\.?|INR|USD|EUR|GBP|\/-)/gi, "").replace(/[^\d.]/g, "");
  if (!/^\d+(\.\d+)?$/.test(digits)) return null;
  // leading-zero codes (e.g. 007, 0612) stay text
  if (/^0\d/.test(digits)) return null;
  return (negative ? "-" : "") + digits;
}

const collapse = (s) => String(s == null ? "" : s).replace(/\s+/g, " ").trim();

/**
 * @param {string[]} headers
 * @param {string[][]} rows
 * @param {{trim?:boolean, dropEmptyRows?:boolean, dedupe?:boolean, cleanNumbers?:boolean}} opts
 */
export function applyCleaning(headers, rows, opts) {
  let h = headers.slice();
  let r = rows.map((row) => h.map((_, i) => (row[i] == null ? "" : String(row[i]))));

  if (opts.trim) {
    h = h.map(collapse);
    r = r.map((row) => row.map(collapse));
  }
  if (opts.dropEmptyRows) {
    r = r.filter((row) => row.some((c) => c.trim() !== ""));
  }
  if (opts.cleanNumbers) {
    h = h.map((name, ci) => {
      let numeric = 0;
      let nonEmpty = 0;
      const symbols = {};
      r.forEach((row) => {
        const v = row[ci];
        if (!v || !v.trim()) return;
        nonEmpty++;
        const n = cleanNumber(v);
        if (n !== null) {
          numeric++;
          const m = v.match(CURRENCY);
          if (m) symbols[m[1].replace(/^Rs\.?$/i, "₹")] = (symbols[m[1].replace(/^Rs\.?$/i, "₹")] || 0) + 1;
        }
      });
      // only convert columns that are mostly numeric
      if (!nonEmpty || numeric / nonEmpty < 0.6) return name;
      r.forEach((row) => {
        const n = cleanNumber(row[ci]);
        if (n !== null) row[ci] = n;
      });
      const sym = Object.keys(symbols).sort((a, b) => symbols[b] - symbols[a])[0];
      if (sym && symbols[sym] >= numeric * 0.5 && !name.includes(sym)) return (name ? name + " " : "") + "(" + sym + ")";
      return name;
    });
  }
  if (opts.dedupe) {
    const seen = new Set();
    r = r.filter((row) => {
      const k = row.join("\u0001");
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  }
  return { headers: h, rows: r };
}

/** Case-insensitive "contains" filter across all visible columns. */
export function filterRows(rows, query) {
  const q = collapse(query).toLowerCase();
  if (!q) return rows;
  const terms = q.split(" ");
  return rows.filter((row) => {
    const hay = row.join(" ").toLowerCase();
    return terms.every((t) => hay.includes(t));
  });
}

/** Keep only the selected column indices. */
export function selectColumns(headers, rows, excluded) {
  if (!excluded || !excluded.size) return { headers, rows };
  const keep = headers.map((_, i) => !excluded.has(i));
  return {
    headers: headers.filter((_, i) => keep[i]),
    rows: rows.map((r) => r.filter((_, i) => keep[i]))
  };
}
