/*
 * TableSnap Pro — on-page extraction engine (v2.0.0)
 *
 * Every exported function here is injected into the active tab with
 * chrome.scripting.executeScript({ func }). Chrome serialises the function
 * source, so each function MUST be fully self-contained: no references to
 * module-level variables, imports or other exported functions.
 *
 * State that must survive between injections (element references for the
 * on-page highlighter, the mutation counter) lives on `window.__tablesnap`
 * inside the extension's isolated world. The page's own scripts cannot see
 * or modify it, and nothing is written into the page's DOM attributes.
 */

/* ------------------------------------------------------------------ */
/* 1. Full page scan: HTML tables, ARIA grids and Smart Repeating Lists */
/* ------------------------------------------------------------------ */
export function scanPage(opts) {
  const MAX_ROWS = (opts && opts.maxRows) || 20000;
  const MAX_COLS = 150;
  const CELL_BUDGET = 1500000;
  let cellsUsed = 0;

  const store = window.__tablesnap || (window.__tablesnap = { refs: new Map(), mutations: 0, observer: null });
  store.refs.clear();
  let seq = 0;
  const register = (el) => {
    const id = "ts" + ++seq;
    store.refs.set(id, el);
    return id;
  };

  /* ---------- text helpers ---------- */
  const NBSP = /[   ​﻿]/g;
  const rawText = (el) => {
    let t = el.innerText;
    if (typeof t !== "string") t = el.textContent || "";
    return t
      .replace(/\r/g, "")
      .replace(NBSP, (m) => (m === "​" || m === "﻿" ? "" : " "))
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{2,}/g, "\n")
      .trim();
  };
  const cellText = (cell) => {
    if (!cell.querySelector("table")) return rawText(cell);
    // nested tables are listed as their own datasets; keep only the outer text
    const clone = cell.cloneNode(true);
    clone.querySelectorAll("table").forEach((t) => t.remove());
    return (clone.textContent || "").replace(NBSP, " ").replace(/\s+/g, " ").trim();
  };
  const oneLine = (s) => (s || "").replace(/\s+/g, " ").trim();
  const isRendered = (el) => {
    try {
      return el.getClientRects().length > 0;
    } catch (e) {
      return true;
    }
  };
  const goodHref = (a) => {
    const raw = a.getAttribute("href") || "";
    if (!raw || raw === "#" || /^\s*javascript:/i.test(raw)) return "";
    return a.href || "";
  };

  /* ---------- roots: document + every open shadow root ---------- */
  const roots = [];
  const collect = (root) => {
    const all = root.querySelectorAll("*");
    roots.push({ root, all });
    for (let i = 0; i < all.length; i++) {
      if (all[i].shadowRoot) collect(all[i].shadowRoot);
    }
  };
  collect(document);

  /* ---------- naming ---------- */
  const headingNear = (el) => {
    let node = el;
    for (let depth = 0; depth < 4 && node; depth++) {
      let sib = node.previousElementSibling;
      for (let hops = 0; sib && hops < 6; hops++) {
        // a heading above another table belongs to that table, not to us
        if (sib.tagName === "TABLE" || (sib.querySelector && sib.querySelector("table,[role=grid],[role=table]"))) return "";
        if (/^H[1-6]$/.test(sib.tagName) || sib.getAttribute("role") === "heading") {
          const t = oneLine(sib.textContent);
          if (t) return t.slice(0, 70);
        }
        const inner = sib.querySelector && sib.querySelector("h1,h2,h3,h4,h5,h6,[role=heading]");
        if (inner && sib.children.length <= 3) {
          const t = oneLine(inner.textContent);
          if (t) return t.slice(0, 70);
        }
        sib = sib.previousElementSibling;
      }
      node = node.parentElement;
    }
    return "";
  };
  const labelOf = (el) => {
    const aria = el.getAttribute("aria-label");
    if (aria && oneLine(aria)) return oneLine(aria).slice(0, 70);
    const by = el.getAttribute("aria-labelledby");
    if (by) {
      const root = el.getRootNode ? el.getRootNode() : document;
      const t = by
        .split(/\s+/)
        .map((id) => {
          const n = root.getElementById ? root.getElementById(id) : document.getElementById(id);
          return n ? oneLine(n.textContent) : "";
        })
        .join(" ")
        .trim();
      if (t) return t.slice(0, 70);
    }
    return "";
  };

  /* ---------- shared: header combination & link columns ---------- */
  const combineHeaders = (headerRows, width) => {
    const headers = [];
    for (let c = 0; c < width; c++) {
      const parts = [];
      headerRows.forEach((r) => {
        const v = oneLine((r[c] && r[c].text) || "");
        if (v && parts[parts.length - 1] !== v) parts.push(v);
      });
      headers.push(parts.join(" › "));
    }
    return headers;
  };
  const dedupeHeaders = (headers) => {
    const seen = {};
    return headers.map((h, i) => {
      let base = oneLine(h) || "Column " + (i + 1);
      if (!seen[base]) {
        seen[base] = 1;
        return base;
      }
      seen[base] += 1;
      return base + " (" + seen[base] + ")";
    });
  };

  /** matrix rows: arrays of {text, href, origin} ; returns {headers, rows} with link columns */
  const finalizeMatrix = (headerRows, bodyRows, width) => {
    let headers = combineHeaders(headerRows, width);
    // which columns carry a meaningful link in >= 40% of body rows?
    const linkCols = [];
    if (bodyRows.length) {
      for (let c = 0; c < width; c++) {
        let n = 0;
        bodyRows.forEach((r) => {
          const cell = r[c];
          if (cell && cell.origin && cell.href && cell.href !== cell.text) n++;
        });
        if (n >= Math.max(1, Math.ceil(bodyRows.length * 0.4))) linkCols.push(c);
      }
    }
    let rows = bodyRows.map((r) => {
      const out = [];
      for (let c = 0; c < width; c++) {
        out.push((r[c] && r[c].text) || "");
        if (linkCols.includes(c)) out.push((r[c] && r[c].href) || "");
      }
      return out;
    });
    const outHeaders = [];
    headers.forEach((h, c) => {
      outHeaders.push(h);
      if (linkCols.includes(c)) outHeaders.push((h || "Column " + (c + 1)) + " URL");
    });
    // drop columns that are empty everywhere (spacer cells)
    const keep = outHeaders.map((h, c) => !!oneLine(h) || rows.some((r) => oneLine(r[c])));
    headers = dedupeHeaders(outHeaders.filter((_, c) => keep[c]));
    rows = rows.map((r) => r.filter((_, c) => keep[c]));
    return { headers, rows };
  };

  const datasets = [];

  /* ------------------------------------------------------------ */
  /* A. Native <table> elements with colspan / rowspan normalising */
  /* ------------------------------------------------------------ */
  const tableInfos = [];
  roots.forEach(({ all }) => {
    for (let i = 0; i < all.length; i++) {
      const tbl = all[i];
      if (tbl.tagName !== "TABLE") continue;
      const role = (tbl.getAttribute("role") || "").toLowerCase();
      if (role === "presentation" || role === "none") continue;
      if (cellsUsed > CELL_BUDGET) break;

      const visible = isRendered(tbl);
      const trs = Array.from(tbl.rows || []);
      if (!trs.length) continue;

      // Layout-table filter: nested tables in many rows => page scaffolding, not data.
      const nestedCount = tbl.querySelectorAll("table").length;
      if (nestedCount) {
        const rowsWithNested = trs.filter((tr) => tr.querySelector("table")).length;
        if (trs.length <= 4 || rowsWithNested / trs.length > 0.25) continue;
      }

      const matrix = [];
      const isHeaderRow = [];
      let truncated = false;
      let r = 0;
      for (let ri = 0; ri < trs.length; ri++) {
        const tr = trs[ri];
        if (visible && !isRendered(tr)) continue; // rows hidden on screen (collapsed/filtered)
        if (r >= MAX_ROWS) {
          truncated = true;
          break;
        }
        matrix[r] = matrix[r] || [];
        let c = 0;
        let thCells = 0;
        let allCells = 0;
        Array.from(tr.cells).forEach((cell) => {
          while (matrix[r][c] !== undefined) c++;
          if (c >= MAX_COLS) return;
          const text = cellText(cell);
          let cs = parseInt(cell.getAttribute("colspan"), 10);
          if (!(cs >= 1)) cs = 1;
          cs = Math.min(cs, MAX_COLS - c);
          let rs = parseInt(cell.getAttribute("rowspan"), 10);
          if (rs === 0) rs = trs.length - ri;
          if (!(rs >= 1)) rs = 1;
          rs = Math.min(rs, 1000);
          const links = cell.querySelectorAll("a[href]");
          const href = links.length === 1 ? goodHref(links[0]) : "";
          for (let dr = 0; dr < rs; dr++) {
            const row = (matrix[r + dr] = matrix[r + dr] || []);
            for (let dc = 0; dc < cs; dc++) {
              row[c + dc] = { text, href, origin: dr === 0 && dc === 0 };
            }
          }
          allCells++;
          if (cell.tagName === "TH") thCells++;
          c += cs;
        });
        const inThead = tr.parentElement && tr.parentElement.tagName === "THEAD";
        isHeaderRow[r] = inThead || (allCells > 0 && thCells === allCells);
        r++;
      }
      // rowspans that overflowed past the last rendered row
      matrix.length = Math.min(matrix.length, r);
      if (!matrix.length) continue;

      const width = Math.min(MAX_COLS, Math.max.apply(null, matrix.map((row) => row.length)));
      // leading header block (thead or rows made only of <th>)
      let headerCount = 0;
      while (headerCount < matrix.length && isHeaderRow[headerCount] && headerCount < 4) headerCount++;
      let headerRows = matrix.slice(0, headerCount);
      let bodyRows = matrix.slice(headerCount);
      const hadRealHeader = headerCount > 0;
      if (!hadRealHeader && bodyRows.length >= 2) {
        // no semantic header: first row acts as header (classic HTML tables)
        headerRows = bodyRows.slice(0, 1);
        bodyRows = bodyRows.slice(1);
      }
      bodyRows = bodyRows.filter((row) => row.some((cell) => cell && oneLine(cell.text)));
      cellsUsed += bodyRows.length * width;

      tableInfos.push({ tbl, visible, headerRows, bodyRows, width, truncated, hadRealHeader });
    }
  });

  // Sticky / split headers: a header-only table followed by a header-less body table.
  const consumed = new Set();
  tableInfos.forEach((info, idx) => {
    if (info.bodyRows.length || !info.headerRows.length) return;
    const scope = info.tbl.parentElement && info.tbl.parentElement.parentElement && info.tbl.parentElement.parentElement.parentElement;
    const next = tableInfos[idx + 1];
    if (scope && next && !next.hadRealHeader && scope.contains(next.tbl) && next.width === info.width) {
      next.bodyRows = next.headerRows.concat(next.bodyRows).filter((row) => row.some((c) => c && oneLine(c.text)));
      next.headerRows = info.headerRows;
      next.hadRealHeader = true;
      consumed.add(idx);
    }
  });

  tableInfos.forEach((info, idx) => {
    if (consumed.has(idx)) return;
    const { headers, rows } = finalizeMatrix(info.headerRows, info.bodyRows, info.width);
    if (!rows.length || headers.length < 2) return;
    const avgLen = rows.slice(0, 50).reduce((s, row) => s + row.join("").length, 0) / Math.min(rows.length, 50);
    if (avgLen > 1500) return; // giant text blobs => layout
    const tbl = info.tbl;
    const cap = tbl.querySelector("caption");
    const title =
      (cap && oneLine(cap.textContent).slice(0, 70)) || labelOf(tbl) || headingNear(tbl) || (tbl.id && /[a-z]{3}/i.test(tbl.id) && tbl.id.length < 40 ? "Table · " + tbl.id : "");
    datasets.push({
      id: register(tbl),
      kind: "table",
      title,
      headers,
      rows,
      visible: info.visible,
      truncated: info.truncated,
      note: ""
    });
  });

  /* ------------------------------------------------- */
  /* B. ARIA grids (React/Angular data grids, div tables) */
  /* ------------------------------------------------- */
  const GRID_SEL = '[role="grid"],[role="table"],[role="treegrid"]';
  roots.forEach(({ all }) => {
    for (let i = 0; i < all.length; i++) {
      const grid = all[i];
      if (grid.tagName === "TABLE") continue;
      const role = (grid.getAttribute("role") || "").toLowerCase();
      if (role !== "grid" && role !== "table" && role !== "treegrid") continue;
      if (cellsUsed > CELL_BUDGET) break;
      const rowEls = Array.from(grid.querySelectorAll('[role="row"]')).filter((row) => row.closest(GRID_SEL) === grid);
      if (rowEls.length < 2) continue;
      const matrix = [];
      const headerFlags = [];
      rowEls.slice(0, MAX_ROWS).forEach((rowEl) => {
        const cells = Array.from(
          rowEl.querySelectorAll('[role="columnheader"],[role="rowheader"],[role="gridcell"],[role="cell"]')
        ).filter((c) => c.closest('[role="row"]') === rowEl);
        if (!cells.length) return;
        const out = [];
        let col = 0;
        let headers = 0;
        cells.forEach((cell) => {
          const idxAttr = parseInt(cell.getAttribute("aria-colindex"), 10);
          if (idxAttr >= 1) col = idxAttr - 1;
          const links = cell.querySelectorAll("a[href]");
          const entry = { text: rawText(cell), href: links.length === 1 ? goodHref(links[0]) : "", origin: true };
          let span = parseInt(cell.getAttribute("aria-colspan"), 10);
          if (!(span >= 1)) span = 1;
          for (let s = 0; s < span && col < MAX_COLS; s++) {
            out[col++] = s === 0 ? entry : { text: entry.text, href: "", origin: false };
          }
          if (cell.getAttribute("role") === "columnheader") headers++;
        });
        matrix.push(out);
        headerFlags.push(headers === cells.length);
      });
      if (matrix.length < 2) continue;
      const width = Math.max.apply(null, matrix.map((row) => row.length));
      let hc = 0;
      while (hc < matrix.length && headerFlags[hc] && hc < 3) hc++;
      let headerRows = matrix.slice(0, hc);
      let bodyRows = matrix.slice(hc);
      if (!hc) {
        headerRows = bodyRows.slice(0, 1);
        bodyRows = bodyRows.slice(1);
      }
      bodyRows = bodyRows.filter((row) => row.some((c) => c && oneLine(c.text)));
      const { headers, rows } = finalizeMatrix(headerRows, bodyRows, width);
      if (!rows.length || headers.length < 2) continue;
      cellsUsed += rows.length * headers.length;
      const total = parseInt(grid.getAttribute("aria-rowcount"), 10);
      const note =
        total > 0 && total - hc > rows.length
          ? "Virtualised grid: " + rows.length + " of ~" + (total - hc) + " rows loaded. Scroll, then use Append."
          : "";
      datasets.push({
        id: register(grid),
        kind: "grid",
        title: labelOf(grid) || headingNear(grid) || "Data grid",
        headers,
        rows,
        visible: isRendered(grid),
        truncated: rowEls.length > MAX_ROWS,
        note
      });
    }
  });

  /* ------------------------------------------------------------ */
  /* C. Smart Repeating Lists (product cards, directories, portals) */
  /* ------------------------------------------------------------ */
  const STATE_CLASSES = /^(active|selected|current|odd|even|first|last|hover|focus|open|closed|is-.+|has-.+|ng-.+|visible|hidden|show|lazy.*|loaded)$/i;
  const SKIP_CONTAINERS = /^(TABLE|THEAD|TBODY|TFOOT|TR|SELECT|DATALIST|OPTGROUP|SVG|svg|G|HEAD|SCRIPT|STYLE|NOSCRIPT|TEMPLATE|PICTURE|VIDEO|AUDIO|MAP|DL|P|SPAN|A|BUTTON|LABEL|FORM)$/;
  const INLINE = /^(B|I|EM|STRONG|SMALL|SUP|SUB|BR|MARK|ABBR|CODE|U|S|DEL|INS|WBR|A|FONT|BDI|BDO|Q|CITE|DFN|KBD|SAMP|VAR)$/;
  const SKIP_FIELD_TAGS = /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|BUTTON|INPUT|SELECT|TEXTAREA|OPTION|SVG|svg|IFRAME|CANVAS|VIDEO|AUDIO|FORM|DIALOG)$/;
  const UTILITY = /^(-?[a-z]{1,3}[-:]|text-|font-|bg-|border|rounded|flex|grid|gap-|items-|justify-|leading-|tracking-|shadow|hover:|focus:|md:|lg:|sm:|xl:|w-|h-|min-|max-|overflow|relative|absolute|block|inline|hidden|col-|row-|d-|mb?-|mt-|pt-|pb-|px-|py-|mx-|my-|truncate|line-clamp|transition|duration|ease|z-|opacity|cursor|select-|object-|aspect-|space-|divide-|ring|outline|sr-only|clearfix|container|wrapper|inner|outer|css-|sc-|jsx-|_)/i;

  const classesOf = (el) =>
    typeof el.className === "string"
      ? el.className
          .split(/\s+/)
          .filter((c) => c && !STATE_CLASSES.test(c))
          .map((c) => c.replace(/\d+/g, "#"))
      : [];
  const sigOf = (el) => {
    const cls = classesOf(el).sort().join(".");
    if (cls) return el.tagName + "|" + cls;
    const kids = Array.from(el.children)
      .slice(0, 6)
      .map((k) => k.tagName)
      .join(",");
    return el.tagName + "|~" + kids;
  };
  const humanize = (s) =>
    s
      .replace(/^.*__/, "")
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .replace(/[-_]+/g, " ")
      .replace(/\d+/g, "")
      .trim()
      .split(/\s+/)
      .slice(0, 3)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
      .join(" ");
  const semanticName = (el) => {
    const ip = el.getAttribute("itemprop");
    if (ip) return humanize(ip);
    const dt = el.getAttribute("data-testid") || el.getAttribute("data-test") || el.getAttribute("data-qa") || el.getAttribute("data-field");
    if (dt && dt.length < 40) return humanize(dt);
    if (typeof el.className === "string") {
      const good = el.className.split(/\s+/).find((c) => c && c.length >= 3 && c.length < 40 && !UTILITY.test(c) && !STATE_CLASSES.test(c) && /[a-z]{3}/i.test(c));
      if (good) {
        const h = humanize(good);
        if (h.length >= 3) return h;
      }
    }
    const tag = el.tagName;
    if (/^H[1-6]$/.test(tag)) return "Title";
    if (tag === "A") return "Link Text";
    if (tag === "TIME") return "Date";
    if (tag === "IMG") return "Image";
    if (tag === "P") return "Description";
    return "Text";
  };

  const itemFields = (item) => {
    const fields = [];
    const itemVisible = isRendered(item);
    if (item.tagName === "A") {
      const h = goodHref(item);
      if (h) fields.push({ key: "@self@href", type: "link", value: h, name: "Link", order: 0 });
    }
    let order = 1;
    const walk = (node, path, depth) => {
      if (depth > 14) return;
      const counters = {};
      Array.from(node.children).forEach((child) => {
        const tag = child.tagName;
        if (SKIP_FIELD_TAGS.test(tag)) return;
        if (itemVisible && !isRendered(child) && tag !== "IMG") return;
        const cls0 = classesOf(child)[0] || "";
        const sk = tag + "." + cls0;
        counters[sk] = (counters[sk] || 0) + 1;
        const p = path + "/" + sk + ":" + counters[sk];
        if (tag === "IMG") {
          const src = child.currentSrc || child.getAttribute("data-src") || child.getAttribute("data-lazy-src") || child.src || "";
          if (/^https?:/i.test(src)) fields.push({ key: p + "@src", type: "img", value: src, name: "Image URL", order: order++ });
          const alt = oneLine(child.getAttribute("alt") || "");
          if (alt.length > 2) fields.push({ key: p + "@alt", type: "text", value: alt, name: "Image Alt", order: order++ });
          return;
        }
        if (tag === "A") {
          const h = goodHref(child);
          if (h) fields.push({ key: p + "@href", type: "link", value: h, name: semanticName(child) === "Link Text" ? "Link" : semanticName(child) + " Link", order: order++ });
        }
        const structural = Array.from(child.children).some(
          (k) => !INLINE.test(k.tagName) && !SKIP_FIELD_TAGS.test(k.tagName) && oneLine(k.textContent)
        );
        if (!structural) {
          const t = oneLine(child.innerText !== undefined ? child.innerText : child.textContent);
          if (t) fields.push({ key: p, type: "text", value: t, name: semanticName(child), order: order++ });
          // links nested inside an inline leaf (e.g. <h3><a href>)
          Array.from(child.querySelectorAll("a[href]")).forEach((a, ai) => {
            const h = goodHref(a);
            if (h) fields.push({ key: p + "/a:" + ai + "@href", type: "link", value: h, name: semanticName(child) + " Link", order: order++ });
          });
          Array.from(child.querySelectorAll("img")).forEach((im, ii) => {
            const src = im.currentSrc || im.getAttribute("data-src") || im.src || "";
            if (/^https?:/i.test(src)) fields.push({ key: p + "/img:" + ii + "@src", type: "img", value: src, name: "Image URL", order: order++ });
            const alt = oneLine(im.getAttribute("alt") || "");
            if (alt.length > 2) fields.push({ key: p + "/img:" + ii + "@alt", type: "text", value: alt, name: "Image Alt", order: order++ });
          });
        } else {
          // direct text nodes of a structural element (e.g. "₹499" next to a <span>)
          const own = Array.from(child.childNodes)
            .filter((n) => n.nodeType === 3)
            .map((n) => n.textContent)
            .join(" ");
          if (oneLine(own).length > 1) fields.push({ key: p + "#own", type: "text", value: oneLine(own), name: semanticName(child), order: order++ });
          walk(child, p, depth + 1);
        }
      });
    };
    walk(item, "", 0);
    return fields;
  };

  const candidates = [];
  roots.forEach(({ all }) => {
    for (let i = 0; i < all.length; i++) {
      const el = all[i];
      if (el.children.length < 4 || SKIP_CONTAINERS.test(el.tagName)) continue;
      if (el.closest("table, nav, header, footer, [role=navigation], [role=menu], [role=menubar], [role=tablist], [role=listbox], [role=grid], [role=table], [role=treegrid]")) continue;
      const groups = {};
      Array.from(el.children).forEach((k) => {
        if (SKIP_FIELD_TAGS.test(k.tagName) || k.tagName === "BR" || k.tagName === "HR") return;
        const s = sigOf(k);
        (groups[s] = groups[s] || []).push(k);
      });
      let best = null;
      Object.keys(groups).forEach((k) => {
        if (!best || groups[k].length > best.length) best = groups[k];
      });
      if (!best || best.length < 4 || best.length < el.children.length * 0.4) continue;
      const sample = best.slice(0, 12);
      const avgText = sample.reduce((s, it) => s + oneLine(it.textContent).length, 0) / sample.length;
      if (avgText < 12) continue; // menus, pagers, tag clouds
      candidates.push({ container: el, items: best });
    }
  });

  // Drop lists that live inside an item of another candidate (tags/chips inside cards).
  const isInsideItemOf = (cand, other) => other !== cand && other.items.some((it) => it !== cand.container && it.contains(cand.container));
  const lists = [];
  candidates.forEach((cand) => {
    if (candidates.some((o) => isInsideItemOf(cand, o) && o.items.length >= 3)) return;
    if (cellsUsed > CELL_BUDGET) return;
    const items = cand.items.slice(0, Math.min(MAX_ROWS, 5000));
    const perItem = items.map(itemFields);
    const presence = {};
    const meta = {};
    perItem.forEach((fields) => {
      const seen = new Set();
      fields.forEach((f) => {
        if (!seen.has(f.key)) {
          seen.add(f.key);
          presence[f.key] = (presence[f.key] || 0) + 1;
        }
        const m = (meta[f.key] = meta[f.key] || { name: f.name, type: f.type, orderSum: 0, n: 0 });
        m.orderSum += f.order;
        m.n++;
      });
    });
    const minPresence = Math.max(2, Math.ceil(items.length * 0.25));
    let keys = Object.keys(presence)
      .filter((k) => presence[k] >= minPresence)
      .sort((a, b) => meta[a].orderSum / meta[a].n - meta[b].orderSum / meta[b].n);
    const valueOf = (fields, key) =>
      fields
        .filter((f) => f.key === key)
        .map((f) => f.value)
        .filter((v, i, arr) => arr.indexOf(v) === i)
        .join(" | ");
    let rows = perItem.map((fields) => keys.map((k) => valueOf(fields, k)));
    // remove constant columns (e.g. "Add to cart" labels) and duplicate columns
    const keepIdx = [];
    const colSig = new Set();
    keys.forEach((k, c) => {
      const vals = rows.map((r) => r[c]);
      const nonEmpty = vals.filter(Boolean);
      if (!nonEmpty.length) return;
      if (items.length >= 4 && meta[k].type === "text" && new Set(nonEmpty).size === 1 && nonEmpty.length === vals.length) return;
      const s = vals.join("\u0001");
      if (colSig.has(s)) return;
      colSig.add(s);
      keepIdx.push(c);
    });
    keys = keepIdx.map((c) => keys[c]).slice(0, 30);
    const finalIdx = keepIdx.slice(0, 30);
    rows = rows.map((r) => finalIdx.map((c) => r[c])).filter((r) => r.some(Boolean));
    const textCols = keys.filter((k) => meta[k].type === "text").length;
    if (keys.length < 2 || textCols < 1 || rows.length < 3) return;
    const headers = dedupeHeaders(keys.map((k) => meta[k].name));
    cellsUsed += rows.length * headers.length;
    const named = semanticName(cand.items[0]);
    lists.push({
      score: rows.length * Math.min(headers.length, 8),
      ds: {
        id: register(cand.container),
        kind: "list",
        title: labelOf(cand.container) || headingNear(cand.container) || (named !== "Text" ? named + " list" : "Repeating list"),
        headers,
        rows,
        visible: isRendered(cand.container),
        truncated: cand.items.length > items.length,
        note: ""
      }
    });
  });
  lists
    .sort((a, b) => b.score - a.score)
    .slice(0, 10)
    .forEach((l) => datasets.push(l.ds));

  /* ---------- order: visible first, then by size ---------- */
  const weight = (d) => (d.visible ? 1e9 : 0) + (d.kind === "list" ? 0 : 1e8) + d.rows.length * d.headers.length;
  datasets.sort((a, b) => weight(b) - weight(a));

  // Start a lightweight change counter so the popup can offer "page changed, rescan".
  if (!store.observer && document.body) {
    try {
      store.observer = new MutationObserver((muts) => {
        store.mutations += muts.length;
      });
      store.observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    } catch (e) {}
  }
  store.scanMutations = store.mutations;

  return {
    url: location.href,
    pageTitle: document.title || location.hostname,
    datasets: datasets.slice(0, 60)
  };
}

/* ----------------------------------------- */
/* 2. On-page visual highlighter (hover sync) */
/* ----------------------------------------- */
export function highlightDataset(id, label, scroll) {
  const store = window.__tablesnap;
  if (!store) return false;
  const el = store.refs.get(id);
  if (store.hl) {
    cancelAnimationFrame(store.hl.raf);
    store.hl.host.remove();
    store.hl = null;
  }
  if (!el || !el.isConnected) return false;

  const host = document.createElement("tablesnap-highlight");
  host.style.cssText = "all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;";
  const shadow = host.attachShadow({ mode: "closed" });
  const box = document.createElement("div");
  box.style.cssText =
    "position:fixed;box-sizing:border-box;border:2px solid #14B8A6;border-radius:6px;background:rgba(20,184,166,0.10);" +
    "box-shadow:0 0 0 4px rgba(20,184,166,0.18),0 12px 40px rgba(9,13,22,0.35);transition:all .12s ease;pointer-events:none;";
  const tag = document.createElement("div");
  tag.textContent = label || "TableSnap";
  tag.style.cssText =
    "position:absolute;left:-2px;top:-24px;background:#14B8A6;color:#04211d;font:700 11px/1.2 ui-monospace,SFMono-Regular,Menlo,monospace;" +
    "padding:4px 8px;border-radius:6px 6px 6px 0;white-space:nowrap;";
  box.appendChild(tag);
  shadow.appendChild(box);
  document.documentElement.appendChild(host);

  if (scroll) {
    try {
      el.scrollIntoView({ behavior: "smooth", block: "center", inline: "nearest" });
    } catch (e) {
      el.scrollIntoView();
    }
  }
  const state = { host, raf: 0, until: Date.now() + 20000 };
  const tick = () => {
    if (!el.isConnected || Date.now() > state.until) {
      host.remove();
      return;
    }
    const r = el.getBoundingClientRect();
    box.style.left = r.left - 3 + "px";
    box.style.top = r.top - 3 + "px";
    box.style.width = r.width + 6 + "px";
    box.style.height = r.height + 6 + "px";
    tag.style.top = r.top < 30 ? "auto" : "-24px";
    tag.style.bottom = r.top < 30 ? "-24px" : "auto";
    state.raf = requestAnimationFrame(tick);
  };
  tick();
  store.hl = state;
  return true;
}

export function clearHighlight() {
  const store = window.__tablesnap;
  if (store && store.hl) {
    cancelAnimationFrame(store.hl.raf);
    store.hl.host.remove();
    store.hl = null;
  }
  return true;
}

/* ------------------------------------------------- */
/* 3. Change detection for dynamic SPA tables        */
/* ------------------------------------------------- */
export function pollChanges() {
  const store = window.__tablesnap;
  if (!store) return -1;
  return store.mutations - (store.scanMutations || 0);
}

/* ------------------------------------------------- */
/* 4. Pagination: find and click the "Next" control  */
/* ------------------------------------------------- */
export function clickNextPage(id) {
  const store = window.__tablesnap;
  const anchor = store && store.refs.get(id);
  const TEXT = /^(next|next page|next ›|next »|next >|›|»|>|→|›››|older|older posts|load more|show more|more results|see more|view more|aage|अगला)$/i;
  const isDisabled = (el) =>
    el.disabled ||
    el.getAttribute("aria-disabled") === "true" ||
    /(^|\s)(disabled|is-disabled)(\s|$)/i.test(typeof el.className === "string" ? el.className : "") ||
    (el.parentElement && /(^|\s)disabled(\s|$)/i.test(typeof el.parentElement.className === "string" ? el.parentElement.className : ""));
  const visible = (el) => el.getClientRects().length > 0;
  const pool = Array.from(document.querySelectorAll('a, button, [role="button"], input[type="button"], input[type="submit"], li'));
  const scored = [];
  pool.forEach((el) => {
    if (!visible(el) || isDisabled(el)) return;
    const label = (el.getAttribute("aria-label") || el.getAttribute("title") || el.value || el.innerText || "").replace(/\s+/g, " ").trim();
    const cls = typeof el.className === "string" ? el.className : "";
    let score = 0;
    if (el.getAttribute("rel") === "next") score += 10;
    if (TEXT.test(label)) score += 8;
    else if (/\bnext\b/i.test(label) && label.length < 25) score += 6;
    if (/(^|[\s_-])next([\s_-]|$)/i.test(cls) || /pagination-next|page-next|next-page/i.test(cls)) score += 5;
    if (el.tagName === "LI") score = score ? score - 2 : 0;
    if (!score) return;
    if (el.closest('.pagination, .pager, nav[aria-label*="agination" i], [class*="paginat" i], [class*="pager" i]')) score += 3;
    if (anchor) {
      // prefer controls close to the dataset
      let common = anchor;
      let depth = 0;
      while (common && !common.contains(el) && depth < 12) {
        common = common.parentElement;
        depth++;
      }
      score += Math.max(0, 6 - depth / 2);
    }
    scored.push({ el, score, label });
  });
  scored.sort((a, b) => b.score - a.score);
  const best = scored[0];
  if (!best) return { clicked: false };
  const target = best.el.tagName === "LI" ? best.el.querySelector("a,button") || best.el : best.el;
  try {
    target.click();
  } catch (e) {
    return { clicked: false };
  }
  return { clicked: true, label: best.label.slice(0, 40) };
}
