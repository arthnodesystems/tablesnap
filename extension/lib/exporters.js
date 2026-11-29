/*
 * TableSnap Pro — exporters (v2.0.0)
 * CSV (UTF-8 BOM), TSV (clipboard for Excel/Sheets), JSON and native .xlsx.
 * The .xlsx writer is a dependency-free Office Open XML package inside a
 * "stored" (uncompressed) ZIP, so no third-party library or eval is needed.
 */

/* ---------- spreadsheet formula-injection guard (CSV/TSV) ----------
 * Cells such as =HYPERLINK(...) or -cmd|'/C calc'!A0 execute when a CSV is
 * opened in Excel. Prefix them with an apostrophe. Plain numbers ("-12.5")
 * and phone numbers ("+91 98765 43210") are left untouched. */
export function guardFormula(value) {
  const s = String(value == null ? "" : value);
  if (!s) return s;
  const first = s.charAt(0);
  if (first === "=" || first === "@" || first === "\t" || first === "\r") return "'" + s;
  if ((first === "+" || first === "-") && s.length > 1) {
    if (/^[+-]?\d[\d,]*(\.\d+)?%?$/.test(s)) return s;
    if (/[(|!=A-Za-z]/.test(s.slice(1))) return "'" + s;
  }
  return s;
}

export function toCSV(headers, rows) {
  const esc = (v) => {
    const s = guardFormula(v);
    return /[",\r\n]/.test(s) || /^\s|\s$/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  return "﻿" + [headers, ...rows].map((r) => r.map(esc).join(",")).join("\r\n") + "\r\n";
}

export function toTSV(headers, rows) {
  const esc = (v) => guardFormula(String(v == null ? "" : v).replace(/[\t\r\n]+/g, " "));
  return [headers, ...rows].map((r) => r.map(esc).join("\t")).join("\n");
}

/** A string that can safely become a JS/Excel number without losing digits. */
export function asSafeNumber(v) {
  const s = String(v == null ? "" : v).trim();
  if (!/^-?(0|[1-9]\d*)(\.\d+)?$/.test(s)) return null;
  if (s.replace(/[-.]/g, "").length > 15) return null; // IDs, GSTINs, card-like numbers stay text
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

export function toJSON(headers, rows, typedNumbers) {
  const seen = {};
  const keys = headers.map((h, i) => {
    const k = String(h || "").trim() || "column_" + (i + 1);
    seen[k] = (seen[k] || 0) + 1;
    return seen[k] > 1 ? k + "_" + seen[k] : k;
  });
  const arr = rows.map((r) => {
    const o = {};
    keys.forEach((k, i) => {
      const v = r[i] == null ? "" : r[i];
      const n = typedNumbers ? asSafeNumber(v) : null;
      o[k] = n === null ? v : n;
    });
    return o;
  });
  return JSON.stringify(arr, null, 2);
}

/* ------------------------------ XLSX ------------------------------ */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Minimal ZIP (method 0 = stored). files: [{name, data:Uint8Array}] */
export function zipStore(files) {
  const enc = new TextEncoder();
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const chunks = [];
  const central = [];
  let offset = 0;
  files.forEach((f) => {
    const name = enc.encode(f.name);
    const crc = crc32(f.data);
    const size = f.data.length;
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true);
    lh.setUint16(4, 20, true);
    lh.setUint16(6, 0x0800, true); // UTF-8 names
    lh.setUint16(8, 0, true);
    lh.setUint16(10, dosTime, true);
    lh.setUint16(12, dosDate, true);
    lh.setUint32(14, crc, true);
    lh.setUint32(18, size, true);
    lh.setUint32(22, size, true);
    lh.setUint16(26, name.length, true);
    lh.setUint16(28, 0, true);
    chunks.push(new Uint8Array(lh.buffer), name, f.data);

    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true);
    ch.setUint16(4, 20, true);
    ch.setUint16(6, 20, true);
    ch.setUint16(8, 0x0800, true);
    ch.setUint16(10, 0, true);
    ch.setUint16(12, dosTime, true);
    ch.setUint16(14, dosDate, true);
    ch.setUint32(16, crc, true);
    ch.setUint32(20, size, true);
    ch.setUint32(24, size, true);
    ch.setUint16(28, name.length, true);
    ch.setUint32(42, offset, true);
    central.push(new Uint8Array(ch.buffer), name);
    offset += 30 + name.length + size;
  });
  const centralSize = central.reduce((s, c) => s + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  return new Blob([...chunks, ...central, new Uint8Array(end.buffer)], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  });
}

const xmlEsc = (s) =>
  String(s == null ? "" : s)
    // characters that are illegal in XML 1.0
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const colName = (i) => {
  let s = "";
  i += 1;
  while (i > 0) {
    const m = (i - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    i = Math.floor((i - 1) / 26);
  }
  return s;
};

export function toXLSX(headers, rows, sheetTitle) {
  const enc = new TextEncoder();
  const sheetName = (String(sheetTitle || "TableSnap").replace(/[\[\]:*?/\\]/g, " ").trim() || "TableSnap").slice(0, 31);
  const widths = headers.map((h) => Math.min(60, Math.max(8, String(h).length + 2)));
  rows.slice(0, 500).forEach((r) =>
    r.forEach((v, i) => {
      if (i < widths.length) widths[i] = Math.min(60, Math.max(widths[i], String(v == null ? "" : v).length + 2));
    })
  );
  const lastCol = colName(Math.max(0, headers.length - 1));
  const cell = (v, ref, header) => {
    const n = header ? null : asSafeNumber(v);
    if (n !== null) return `<c r="${ref}"><v>${n}</v></c>`;
    const s = String(v == null ? "" : v);
    if (!s) return "";
    return `<c r="${ref}" t="inlineStr"${header ? ' s="1"' : ""}><is><t xml:space="preserve">${xmlEsc(s.slice(0, 32767))}</t></is></c>`;
  };
  const sheetRows = [headers, ...rows]
    .map((r, ri) => `<row r="${ri + 1}">${headers.map((_, ci) => cell(r[ci], colName(ci) + (ri + 1), ri === 0)).join("")}</row>`)
    .join("");
  const sheet =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' +
    `<cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join("")}</cols>` +
    `<sheetData>${sheetRows}</sheetData>` +
    `<autoFilter ref="A1:${lastCol}${rows.length + 1}"/>` +
    "</worksheet>";
  const files = {
    "[Content_Types].xml":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
      '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
      '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>',
    "_rels/.rels":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/></Relationships>',
    "docProps/app.xml":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>TableSnap Pro</Application></Properties>',
    "xl/workbook.xml":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
      `<sheets><sheet name="${xmlEsc(sheetName)}" sheetId="1" r:id="rId1"/></sheets>` +
      `<definedNames><definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">'${xmlEsc(sheetName.replace(/'/g, "''"))}'!$A$1:$${lastCol}$${rows.length + 1}</definedName></definedNames></workbook>`,
    "xl/_rels/workbook.xml.rels":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>',
    "xl/styles.xml":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font></fonts>' +
      '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF0F766E"/><bgColor indexed="64"/></patternFill></fill></fills>' +
      '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
      '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
      '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/></cellXfs>' +
      '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>',
    "xl/worksheets/sheet1.xml": sheet
  };
  return zipStore(Object.keys(files).map((name) => ({ name, data: enc.encode(files[name]) })));
}

/* ---------- delivery helpers ---------- */

export function slugify(text) {
  return (
    String(text || "tablesnap_export")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_|_$/g, "")
      .slice(0, 40) || "tablesnap_export"
  );
}

export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    a.remove();
    URL.revokeObjectURL(url);
  }, 1500);
}
