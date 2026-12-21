/**
 * Table exports that work offline, with no libraries: an Excel workbook (.xlsx, a
 * stored zip of SpreadsheetML parts) and a PDF table (A4 landscape, Helvetica).
 * Both take the same rows and columns as the CSV export.
 */

export type ExportColumn = { key: string; label: string };
type Rows = Record<string, any>[];

const cellText = (v: unknown): string => {
  if (v === null || v === undefined) return '';
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  return String(v);
};

/** A plain decimal that is safe to store as a number (no leading zeros, so codes stay text). */
const NUMERIC = /^-?(0|[1-9]\d{0,14})(\.\d+)?$/;
const isNumeric = (v: unknown) => typeof v === 'number' ? Number.isFinite(v) : typeof v === 'string' && NUMERIC.test(v);

export function saveBlob(filename: string, blob: Blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ---------------------------------------------------------------- zip (stored)

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Builds a zip archive with every entry stored uncompressed. */
export function zipStore(files: { name: string; data: Uint8Array }[], when = new Date()): Uint8Array {
  const enc = new TextEncoder();
  const dosTime = (when.getHours() << 11) | (when.getMinutes() << 5) | (when.getSeconds() >> 1);
  const dosDate = ((when.getFullYear() - 1980) << 9) | ((when.getMonth() + 1) << 5) | when.getDate();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name);
    const crc = crc32(f.data);
    const local = new Uint8Array(30 + name.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true); // names are UTF-8
    lv.setUint16(8, 0, true); // stored
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, f.data.length, true);
    lv.setUint32(22, f.data.length, true);
    lv.setUint16(26, name.length, true);
    local.set(name, 30);
    const central = new Uint8Array(46 + name.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, f.data.length, true);
    cv.setUint32(24, f.data.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    central.set(name, 46);
    locals.push(local, f.data);
    centrals.push(central);
    offset += local.length + f.data.length;
  }
  const centralSize = centrals.reduce((s, c) => s + c.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  const parts = [...locals, ...centrals, end];
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

// ---------------------------------------------------------------- xlsx

const xmlEsc = (s: string) => s
  // Characters XML 1.0 does not allow at all.
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/g, '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const colName = (i: number) => {
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
};

export function toXlsx(sheetName: string, columns: ExportColumn[], rows: Rows): Uint8Array {
  const enc = new TextEncoder();
  const widths = columns.map((c) => Math.min(60, Math.max(8, c.label.length + 2, ...rows.map((r) => cellText(r[c.key]).length + 1))));
  const cell = (ref: string, v: unknown, style: number) => {
    const s = style ? ` s="${style}"` : '';
    if (isNumeric(v)) return `<c r="${ref}"${s}><v>${Number(v)}</v></c>`;
    const t = cellText(v);
    if (!t) return '';
    return `<c r="${ref}"${s} t="inlineStr"><is><t xml:space="preserve">${xmlEsc(t)}</t></is></c>`;
  };
  // Header labels are always text, even when they look like numbers.
  const headerRow = `<row r="1">${columns.map((c, i) => `<c r="${colName(i)}1" s="1" t="inlineStr"><is><t xml:space="preserve">${xmlEsc(c.label)}</t></is></c>`).join('')}</row>`;
  const body = rows.map((r, ri) => `<row r="${ri + 2}">${columns.map((c, ci) => cell(`${colName(ci)}${ri + 2}`, r[c.key], 0)).join('')}</row>`).join('');
  const lastRef = `${colName(Math.max(columns.length - 1, 0))}${rows.length + 1}`;
  const sheet = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>'
    + '<sheetFormatPr defaultRowHeight="15"/>'
    + `<cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>`
    + `<sheetData>${headerRow}${body}</sheetData>`
    + (columns.length ? `<autoFilter ref="A1:${lastRef}"/>` : '')
    + '</worksheet>';
  const safeName = xmlEsc(sheetName.replace(/[\\/?*[\]:]/g, ' ').slice(0, 31).trim() || 'Sheet1');
  const files: Record<string, string> = {
    '[Content_Types].xml': '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
      + '<Default Extension="xml" ContentType="application/xml"/>'
      + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
      + '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
      + '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
      + '</Types>',
    '_rels/.rels': '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
      + '</Relationships>',
    'xl/workbook.xml': '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
      + `<sheets><sheet name="${safeName}" sheetId="1" r:id="rId1"/></sheets>`
      + (columns.length ? `<definedNames><definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">'${safeName.replace(/'/g, "''")}'!$A$1:$${lastRef.replace(/(\d+)$/, '$$$1')}</definedName></definedNames>` : '')
      + '</workbook>',
    'xl/_rels/workbook.xml.rels': '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>'
      + '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
      + '</Relationships>',
    'xl/styles.xml': '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
      + '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>'
      + '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>'
      + '<fill><patternFill patternType="solid"><fgColor rgb="FFE8EEF6"/><bgColor indexed="64"/></patternFill></fill></fills>'
      + '<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border>'
      + '<border><left/><right/><top/><bottom style="thin"><color rgb="FF8A8A8A"/></bottom><diagonal/></border></borders>'
      + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
      + '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
      + '<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/></cellXfs>'
      + '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'
      + '</styleSheet>',
    'xl/worksheets/sheet1.xml': sheet,
  };
  return zipStore(Object.keys(files).map((name) => ({ name, data: enc.encode(files[name]) })));
}

// ---------------------------------------------------------------- pdf

/** Helvetica advance widths for characters 32 to 126, in 1/1000 em (Adobe AFM). */
const HELV = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
  556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];

/** Unicode characters that WinAnsiEncoding places in 0x80-0x9F. */
const WIN_ANSI: Record<number, number> = {
  0x20ac: 0x80, 0x201a: 0x82, 0x0192: 0x83, 0x201e: 0x84, 0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87, 0x02c6: 0x88,
  0x2030: 0x89, 0x0160: 0x8a, 0x2039: 0x8b, 0x0152: 0x8c, 0x017d: 0x8e, 0x2018: 0x91, 0x2019: 0x92, 0x201c: 0x93,
  0x201d: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97, 0x02dc: 0x98, 0x2122: 0x99, 0x0161: 0x9a, 0x203a: 0x9b,
  0x0153: 0x9c, 0x017e: 0x9e, 0x0178: 0x9f,
};

/** Maps text to WinAnsi bytes (as a binary string); characters the base fonts lack become "?". */
export function winAnsi(s: string): string {
  let out = '';
  for (const ch of s.replace(/[\r\n\t]+/g, ' ')) {
    const c = ch.codePointAt(0)!;
    if (c >= 32 && c <= 126) out += ch;
    else if (c >= 0xa0 && c <= 0xff) out += String.fromCharCode(c);
    else if (WIN_ANSI[c]) out += String.fromCharCode(WIN_ANSI[c]);
    else out += '?';
  }
  return out;
}

const charWidth = (code: number) => (code >= 32 && code <= 126 ? HELV[code - 32] : 556);
/** Width in points of a WinAnsi string; bold is wider, so it is scaled up a little. */
export const textWidth = (s: string, size: number, bold = false) => {
  let w = 0;
  for (let i = 0; i < s.length; i++) w += charWidth(s.charCodeAt(i));
  return (w * size * (bold ? 1.08 : 1)) / 1000;
};
const pdfStr = (s: string) => `(${s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')})`;

const fit = (s: string, width: number, size: number, bold = false) => {
  if (textWidth(s, size, bold) <= width) return s;
  let t = s;
  while (t.length > 1 && textWidth(`${t}...`, size, bold) > width) t = t.slice(0, -1);
  return `${t}...`;
};

export function toPdf(title: string, columns: ExportColumn[], rows: Rows, subtitle = ''): Uint8Array {
  const W = 842; const H = 595; const M = 36; // A4 landscape, half-inch margins
  const SIZE = 8; const ROW = 14; const PAD = 4;
  const usable = W - 2 * M;
  const head = columns.map((c) => winAnsi(c.label));
  const body = rows.map((r) => columns.map((c) => winAnsi(cellText(r[c.key]))));
  const numericCol = columns.map((c) => rows.some((r) => cellText(r[c.key]) !== '') && rows.every((r) => cellText(r[c.key]) === '' || isNumeric(r[c.key])));

  // A header may wrap onto two lines at a space; this is its best split.
  const split2 = (h: string): string[] => {
    let best = [h]; let bestW = textWidth(h, SIZE, true);
    for (let k = h.indexOf(' '); k > 0; k = h.indexOf(' ', k + 1)) {
      const a = h.slice(0, k); const b = h.slice(k + 1);
      const w = Math.max(textWidth(a, SIZE, true), textWidth(b, SIZE, true));
      if (w < bestW) { best = [a, b]; bestW = w; }
    }
    return best;
  };
  // Natural width: the widest cell, or the header on at most two lines. Too-wide tables are capped below.
  const natural = columns.map((_, i) => Math.max(...split2(head[i]).map((l) => textWidth(l, SIZE, true)), ...body.map((r) => textWidth(r[i], SIZE)), 24) + 2 * PAD);
  const total = natural.reduce((s, w) => s + w, 0) || 1;
  // Shrink to the page when too wide, narrowing wide columns before narrow ones.
  let widths = natural;
  if (total > usable) {
    let cap = Math.max(...natural);
    const sumCapped = (c: number) => natural.reduce((s, w) => s + Math.min(w, c), 0);
    let lo = 0;
    while (cap - lo > 0.5) { const mid = (cap + lo) / 2; if (sumCapped(mid) > usable) cap = mid; else lo = mid; }
    widths = natural.map((w) => Math.min(w, lo));
    const left = usable - widths.reduce((s, w) => s + w, 0);
    if (left < 0) widths = widths.map((w) => (w * usable) / widths.reduce((s, x) => s + x, 0));
  }
  const xs: number[] = [];
  widths.reduce((x, w) => { xs.push(x); return x + w; }, M);
  const headLines = head.map((h, i) => (textWidth(h, SIZE, true) <= widths[i] - 2 * PAD ? [h] : split2(h)));
  const twoLine = headLines.some((l) => l.length > 1);
  const LINE2 = 9;

  const top = H - M;
  const firstRowY = top - 46 - (twoLine ? LINE2 : 0); // under the title block
  const perPage = Math.max(1, Math.floor((firstRowY - ROW - (M + 18)) / ROW));
  const pageCount = Math.max(1, Math.ceil(body.length / perPage));
  const t = winAnsi(title);
  const sub = winAnsi(subtitle);

  const pages: string[] = [];
  for (let p = 0; p < pageCount; p++) {
    const ops: string[] = [];
    const text = (x: number, y: number, s: string, font: 'F1' | 'F2', size: number, gray = 0) =>
      ops.push(`BT ${gray ? `${gray} g ` : '0 g '}/${font} ${size} Tf ${x.toFixed(2)} ${y.toFixed(2)} Td ${pdfStr(s)} Tj ET`);
    const cellAt = (i: number, y: number, s: string, font: 'F1' | 'F2') => {
      const bold = font === 'F2';
      const shown = fit(s, widths[i] - 2 * PAD, SIZE, bold);
      const x = numericCol[i] ? xs[i] + widths[i] - PAD - textWidth(shown, SIZE, bold) : xs[i] + PAD;
      text(x, y, shown, font, SIZE);
    };
    text(M, top - 14, fit(t, usable, 14, true), 'F2', 14);
    if (sub) text(M, top - 28, fit(sub, usable, 9), 'F1', 9, 0.35);

    // Header band.
    let y = firstRowY;
    ops.push(`0.91 0.93 0.96 rg ${M} ${(y - 4).toFixed(2)} ${usable} ${ROW + (twoLine ? LINE2 : 0)} re f`);
    headLines.forEach((lines, i) => lines.forEach((l, k) => cellAt(i, lines.length > 1 && k === 0 ? y + LINE2 : y, l, 'F2')));
    ops.push(`0.45 G 0.6 w ${M} ${(y - 4).toFixed(2)} m ${M + usable} ${(y - 4).toFixed(2)} l S`);
    const slice = body.slice(p * perPage, (p + 1) * perPage);
    slice.forEach((r) => {
      y -= ROW;
      r.forEach((v, i) => cellAt(i, y, v, 'F1'));
      ops.push(`0.86 G 0.3 w ${M} ${(y - 4).toFixed(2)} m ${M + usable} ${(y - 4).toFixed(2)} l S`);
    });
    if (!body.length) text(M + PAD, y - ROW, 'No rows', 'F1', SIZE, 0.35);
    const footer = winAnsi(`Page ${p + 1} of ${pageCount}`);
    text(W - M - textWidth(footer, 8), M - 14, footer, 'F1', 8, 0.35);
    text(M, M - 14, winAnsi(`${body.length} row${body.length === 1 ? '' : 's'}`), 'F1', 8, 0.35);
    pages.push(ops.join('\n'));
  }

  // Objects: 1 catalog, 2 pages, 3 Helvetica, 4 Helvetica-Bold, 5 info, then a page and its content per page.
  const objs: string[] = [];
  const pageIds = pages.map((_, i) => 6 + i * 2);
  objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objs[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`;
  objs[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
  objs[4] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>';
  objs[5] = `<< /Title ${pdfStr(t)} /Producer (ILWMS) >>`;
  pages.forEach((content, i) => {
    const id = pageIds[i];
    objs[id] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${id + 1} 0 R >>`;
    objs[id + 1] = `<< /Length ${content.length} >>\nstream\n${content}\nendstream`;
  });
  let out = '%PDF-1.4\n%âãÏÓ\n';
  const offsets: number[] = [];
  for (let id = 1; id < objs.length; id++) {
    offsets[id] = out.length;
    out += `${id} 0 obj\n${objs[id]}\nendobj\n`;
  }
  const xref = out.length;
  out += `xref\n0 ${objs.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objs.length; id++) out += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length} /Root 1 0 R /Info 5 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  // Every character is below 256 here, so each maps to one byte.
  const bytes = new Uint8Array(out.length);
  for (let i = 0; i < out.length; i++) bytes[i] = out.charCodeAt(i);
  return bytes;
}

/** "payroll-2026-11-run3" -> "Payroll 2026-11 run3": dashes join numbers, otherwise they become spaces. */
export function titleFromFilename(base: string): string {
  const parts = base.split('-');
  let s = parts[0] || '';
  for (let i = 1; i < parts.length; i++) {
    const joinDash = /^\d+$/.test(parts[i - 1]) && /^\d+$/.test(parts[i]);
    s += (joinDash ? '-' : ' ') + parts[i];
  }
  return s.charAt(0).toUpperCase() + s.slice(1);
}
