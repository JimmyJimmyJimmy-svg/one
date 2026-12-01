/**
 * Minimal .xlsx (Office Open XML SpreadsheetML) reader and writer. Dependency-free; server-only (zip.ts uses node:zlib).
 * Reader: sheet list, shared strings (incl. rich text), inline strings, booleans, numbers, formula cached values,
 * date cells (built-in and custom date formats -> YYYY-MM-DD or ISO). Writer: one or more sheets, inline strings,
 * numbers, booleans; bold header row; frozen header.
 */
import { readZip, writeZip } from "./zip.ts";
import { TabularError, TABLE_LIMITS, tooManyColumns, tooManyRows, type TableLimits } from "./csv.ts";

const dec = new TextDecoder();
const enc = new TextEncoder();

function unescapeXml(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, e: string) => {
    if (e[0] === "#") { const n = e[1] === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return n >= 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : ""; }
    return ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" } as Record<string, string>)[e] ?? "";
  }).replace(/_x([0-9A-Fa-f]{4})_/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
}
function escapeXml(s: string): string {
  // Drop characters XML 1.0 cannot carry.
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function attr(tag: string, name: string): string | null {
  const m = new RegExp(`\\s${name}="([^"]*)"`).exec(tag);
  return m ? unescapeXml(m[1] as string) : null;
}
/**
 * Elements named `tag` in document order, scanned with indexOf only (linear time; no backtracking regex on
 * attacker-controlled XML). Yields the open tag's attribute text and inner content ("" for self-closing).
 * Stops at the first unclosed element (malformed tail is ignored). Same-name nesting is not supported (not used by
 * the parts we read).
 */
export function* elements(xml: string, tag: string): Generator<{ attrs: string; body: string }> {
  const open = `<${tag}`, close = `</${tag}>`;
  let i = 0;
  for (;;) {
    const at = xml.indexOf(open, i);
    if (at < 0) return;
    const next = xml[at + open.length];
    if (next !== " " && next !== ">" && next !== "/" && next !== "\t" && next !== "\n" && next !== "\r") { i = at + open.length; continue; }
    const gt = xml.indexOf(">", at);
    if (gt < 0) return;
    const selfClosing = xml[gt - 1] === "/";
    const attrs = xml.slice(at + open.length, selfClosing ? gt - 1 : gt);
    if (selfClosing) { yield { attrs, body: "" }; i = gt + 1; continue; }
    const end = xml.indexOf(close, gt + 1);
    if (end < 0) return;
    yield { attrs, body: xml.slice(gt + 1, end) };
    i = end + close.length;
  }
}

/** Text of all <t> elements inside a fragment (handles rich-text runs; ignores phonetic <rPh>). */
function textOf(fragment: string): string {
  let noPh = "", i = 0;
  for (;;) {
    const a = fragment.indexOf("<rPh", i);
    if (a < 0) { noPh += fragment.slice(i); break; }
    noPh += fragment.slice(i, a);
    const b = fragment.indexOf("</rPh>", a);
    if (b < 0) break;
    i = b + 6;
  }
  let out = "";
  for (const t of elements(noPh, "t")) out += unescapeXml(t.body);
  return out;
}

export function colIndex(ref: string): number {
  const letters = /^[A-Z]+/.exec(ref)?.[0] ?? "A";
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}
export function colName(i: number): string {
  let s = "", n = i + 1;
  while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

const BUILTIN_DATE_FMTS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 30, 36, 45, 46, 47, 50, 57]);
const TIME_ONLY_FMTS = new Set([18, 19, 20, 21, 45, 46, 47]);

/** Excel serial (1900 system, with the 1900 leap-year bug) -> ISO date or datetime string. */
export function serialToIso(serial: number, date1904 = false): string {
  const days = date1904 ? serial + 1462 : serial;
  const ms = Math.round((days - 25569) * 86400000);
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return String(serial);
  const iso = d.toISOString();
  return Math.abs(serial - Math.round(serial)) < 1e-9 ? iso.slice(0, 10) : iso.replace(/\.\d{3}Z$/, "Z");
}

/** `lines[i]` = the sheet row number of `rows[i]` (blank rows are dropped, so they can differ). */
export interface WorkbookSheet { name: string; rows: string[][]; lines?: number[] }

/** Read every sheet (or only `sheet` by name/index) into string cells. */
export function readXlsx(bytes: Uint8Array, opts: { sheet?: string | number; maxCells?: number; limits?: TableLimits } = {}): WorkbookSheet[] {
  const limits = opts.limits ?? TABLE_LIMITS;
  const maxCells = opts.maxCells ?? limits.maxCells;
  const tooBig = () => new TabularError("This workbook has too many cells to import at once. Split it into smaller files.");
  const files = readZip(bytes, { only: (n) => n.startsWith("xl/") || n === "[Content_Types].xml" });
  const get = (n: string) => { const b = files.get(n); return b ? dec.decode(b) : null; };
  const wb = get("xl/workbook.xml");
  if (!wb) throw new TabularError("This file is not an Excel workbook (.xlsx). Older .xls files: save as .xlsx or CSV first.");
  const date1904 = /<workbookPr\b[^>]*date1904="(1|true)"/.test(wb);
  const rels = get("xl/_rels/workbook.xml.rels") ?? "";
  const relTarget = new Map<string, string>();
  for (const m of elements(rels, "Relationship")) {
    const id = attr(" " + m.attrs, "Id"), target = attr(" " + m.attrs, "Target");
    if (id && target) relTarget.set(id, target.startsWith("/") ? target.slice(1) : `xl/${target.replace(/^\.\//, "")}`);
  }
  const shared: string[] = [];
  const sst = get("xl/sharedStrings.xml");
  // A cell can only use a shared string it points at, so more than maxCells of them is never a real workbook.
  if (sst) for (const m of elements(sst, "si")) { if (shared.length >= maxCells) throw tooBig(); shared.push(textOf(m.body)); }
  const dateStyles = new Set<number>(), timeStyles = new Set<number>();
  const styles = get("xl/styles.xml");
  if (styles) {
    const custom = new Map<number, string>();
    for (const m of elements(styles, "numFmt")) {
      const id = Number(attr(" " + m.attrs, "numFmtId")), code = attr(" " + m.attrs, "formatCode") ?? "";
      custom.set(id, code);
    }
    const xfs = elements(styles, "cellXfs").next().value?.body ?? "";
    let i = 0;
    for (const m of elements(xfs, "xf")) {
      const id = Number(attr(" " + m.attrs, "numFmtId") ?? 0);
      const code = (custom.get(id) ?? "").replace(/"[^"]*"|\[[^\]]*\]|\\./g, "");
      if (BUILTIN_DATE_FMTS.has(id) || /[dmy]/i.test(code) && !/^[#0.,%\s]*$/.test(code)) dateStyles.add(i);
      if (TIME_ONLY_FMTS.has(id) || (code && /[hs]/i.test(code) && !/[dy]/i.test(code))) timeStyles.add(i);
      i++;
    }
  }
  const sheets = [...elements(wb, "sheet")].map((m) => ({ name: attr(" " + m.attrs, "name") ?? "Sheet", rid: attr(" " + m.attrs, "r:id") ?? "" }));
  const picked = opts.sheet === undefined ? sheets : sheets.filter((s, i) => (typeof opts.sheet === "number" ? i === opts.sheet : s.name === opts.sheet));
  if (picked.length === 0) throw new TabularError(`The workbook has no sheet named "${String(opts.sheet)}".`);
  let cells = 0, chars = 0;
  return picked.map((s) => {
    const xml = get(relTarget.get(s.rid) ?? "") ?? "";
    // Rows are kept compact (sorted by their r= number, blank rows dropped): row numbers from the file never
    // allocate memory. Columns are capped at Excel's limit and every padded cell counts toward maxCells.
    const rows: { n: number; cells: string[] }[] = [];
    let padded = 0;
    for (const rm of elements(xml, "row")) {
      const rNum = Number(/\sr="(\d{1,9})"/.exec(" " + rm.attrs)?.[1] ?? rows.length + 1);
      const row: string[] = [];
      let next = 0;
      for (const cm of elements(rm.body, "c")) {
        const a = " " + cm.attrs, body = cm.body;
        const ref = /\sr="([A-Z]{1,3})\d*"/.exec(a)?.[1];
        const ci = ref ? colIndex(ref) : next;
        if (ci > 16383) throw new TabularError("This workbook uses columns beyond Excel's limit. Save it again from Excel or export it as CSV.");
        next = ci + 1;
        const t = /\st="([^"]+)"/.exec(a)?.[1] ?? "n";
        const style = Number(/\ss="(\d+)"/.exec(a)?.[1] ?? -1);
        const v = elements(body, "v").next().value?.body;
        let out = "";
        if (t === "s") out = shared[Number(v)] ?? "";
        else if (t === "inlineStr") out = textOf(elements(body, "is").next().value?.body ?? "");
        else if (t === "b") out = v === "1" ? "TRUE" : "FALSE";
        else if (t === "str" || t === "e" || t === "d") out = unescapeXml(v ?? "");
        else if (v !== undefined) {
          const num = Number(v);
          if (dateStyles.has(style) && Number.isFinite(num)) out = timeStyles.has(style) && num < 1 ? serialToIso(num, date1904).slice(11, 19) : serialToIso(num, date1904);
          else out = v;
        }
        if (out === "") continue; // empty cells never widen a row
        if (ci >= limits.maxColumns) throw tooManyColumns(limits.maxColumns);
        if ((chars += out.length) > limits.maxTextChars) throw tooBig();
        padded += Math.max(0, ci - row.length) + 1;
        if (++cells > maxCells || padded > maxCells) throw tooBig();
        while (row.length < ci) row.push("");
        row[ci] = out;
      }
      if (row.some((x) => x.trim() !== "")) {
        if (rows.length >= limits.maxRows) throw tooManyRows(limits.maxRows);
        rows.push({ n: rNum, cells: row });
      }
    }
    rows.sort((x, y) => x.n - y.n);
    const width = rows.reduce((w, r) => Math.max(w, r.cells.length), 0);
    if (width * rows.length > maxCells) throw tooBig();
    return { name: s.name, rows: rows.map((r) => { const c = r.cells; while (c.length < width) c.push(""); return c; }), lines: rows.map((r) => r.n) };
  });
}

export type XlsxCell = string | number | boolean | null | undefined | Date | string[];

/** Build a workbook. First row of each sheet is the header (bold, frozen). Strings are always data, never formulas. */
export function writeXlsx(sheets: { name: string; header: string[]; rows: XlsxCell[][] }[]): Uint8Array {
  const used = new Set<string>();
  const names = sheets.map((s, i) => {
    let n = s.name.replace(/[\\/?*[\]:]/g, " ").trim().slice(0, 31) || `Sheet${i + 1}`;
    let k = 2;
    while (used.has(n.toLowerCase())) n = `${n.slice(0, 28)} ${k++}`;
    used.add(n.toLowerCase());
    return n;
  });
  const cell = (v: XlsxCell, ref: string, bold: boolean): string => {
    const s = bold ? ' s="1"' : "";
    if (v === null || v === undefined || v === "") return "";
    if (typeof v === "number" && Number.isFinite(v)) return `<c r="${ref}"${s}><v>${v}</v></c>`;
    if (typeof v === "boolean") return `<c r="${ref}" t="b"${s}><v>${v ? 1 : 0}</v></c>`;
    const text = v instanceof Date ? v.toISOString() : Array.isArray(v) ? v.join("; ") : String(v);
    return `<c r="${ref}" t="inlineStr"${s}><is><t xml:space="preserve">${escapeXml(text)}</t></is></c>`;
  };
  const sheetXml = (s: { header: string[]; rows: XlsxCell[][] }) => {
    const all: XlsxCell[][] = [s.header, ...s.rows];
    const body = all.map((r, ri) => `<row r="${ri + 1}">${r.map((v, ci) => cell(v, `${colName(ci)}${ri + 1}`, ri === 0)).join("")}</row>`).join("");
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><sheetData>${body}</sheetData></worksheet>`;
  };
  const files = [
    { name: "[Content_Types].xml", xml: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${names.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("")}</Types>` },
    { name: "_rels/.rels", xml: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>` },
    { name: "xl/workbook.xml", xml: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${names.map((n, i) => `<sheet name="${escapeXml(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>` },
    { name: "xl/_rels/workbook.xml.rels", xml: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${names.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}<Relationship Id="rId${names.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>` },
    { name: "xl/styles.xml", xml: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="2"><xf fontId="0"/><xf fontId="1" applyFont="1"/></cellXfs></styleSheet>` },
    ...sheets.map((s, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, xml: sheetXml(s) })),
  ];
  return writeZip(files.map((f) => ({ name: f.name, data: enc.encode(f.xml) })));
}

/** Sniff: zip magic -> xlsx; else treat as CSV text. */
export function isXlsx(bytes: Uint8Array): boolean {
  return bytes.length > 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
}
