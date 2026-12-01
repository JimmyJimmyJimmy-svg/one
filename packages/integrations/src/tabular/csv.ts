/**
 * RFC 4180 CSV parse/serialize. Pure, dependency-free. Same semantics as CRM's domain/csv.ts (BOM strip,
 * delimiter sniff over , ; tab, unclosed-quote error, formula-injection escaping), generalised for every record type.
 */

export class TabularError extends Error {
  constructor(message: string) { super(message); this.name = "TabularError"; }
}

/**
 * Size limits checked while a file is read, before any row object is built: a small file
 * can otherwise describe millions of columns or one-cell rows. maxRows counts the header row and skips blank rows.
 */
export interface TableLimits { maxColumns: number; maxRows: number; maxCells: number; maxTextChars: number }
/** maxTextChars: total characters of all cells. A CSV is already bounded by its upload size; a workbook can repeat one
 * long shared string in every cell. */
export const TABLE_LIMITS: TableLimits = { maxColumns: 500, maxRows: 50_001, maxCells: 2_000_000, maxTextChars: 16_000_000 };

export const tooManyColumns = (max: number) => new TabularError(`The file has more than ${max.toLocaleString("en")} columns. Remove the columns you do not need, or split the file.`);
export const tooManyRows = (max: number) => new TabularError(`The file has more than ${(max - 1).toLocaleString("en")} rows. Import up to ${(max - 1).toLocaleString("en")} at a time.`);
export const tooManyCells = () => new TabularError("This file has too many cells to import at once. Split it into smaller files.");

/** Parse CSV text into rows of cells. Blank lines are dropped. Throws TabularError on an unclosed quote. */
export function parseCsv(text: string, delimiter?: string, limits: TableLimits = TABLE_LIMITS): string[][] {
  return parseCsvLines(text, delimiter, limits).rows;
}

/**
 * parseCsv plus the line in the file where each kept row starts (1-based), so messages can say "line 4" for the line
 * a person sees in their editor even when blank lines or multi-line cells come before it (check A m6).
 */
export function parseCsvLines(text: string, delimiter?: string, limits: TableLimits = TABLE_LIMITS): { rows: string[][]; lines: number[] } {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const d = delimiter ?? sniffDelimiter(src);
  const rows: string[][] = [];
  const starts: number[] = [];
  let row: string[] = [], field = "", inQ = false, quoted = false, i = 0, line = 1, rowStart = 1, cells = 0;
  // Blank rows are dropped as they end (never kept in memory); kept rows count toward the row and cell limits.
  const push = (f: string) => { if (row.length >= limits.maxColumns) throw tooManyColumns(limits.maxColumns); row.push(f); };
  const endRow = (start: number) => {
    if (!row.some((c) => c.trim() !== "")) return;
    if (rows.length >= limits.maxRows) throw tooManyRows(limits.maxRows);
    cells += row.length;
    if (cells > limits.maxCells) throw tooManyCells();
    rows.push(row); starts.push(start);
  };
  while (i < src.length) {
    const ch = src[i] as string;
    if (inQ) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i += 2; continue; }
        inQ = false; i++; continue;
      }
      if (ch === "\n" || (ch === "\r" && src[i + 1] !== "\n")) line++;
      field += ch; i++; continue;
    }
    if (ch === '"' && field === "" && !quoted) { inQ = true; quoted = true; i++; continue; }
    if (ch === d) { push(field); field = ""; quoted = false; i++; continue; }
    if (ch === "\r" || ch === "\n") {
      push(field); field = ""; quoted = false;
      endRow(rowStart); row = [];
      if (ch === "\r" && src[i + 1] === "\n") i++;
      i++; line++; rowStart = line; continue;
    }
    field += ch; i++;
  }
  if (inQ) throw new TabularError(`A quoted value in row ${rows.length + 1} is never closed. Check the file for a stray quote mark.`);
  if (field !== "" || row.length > 0) { push(field); endRow(rowStart); }
  return { rows, lines: starts };
}

/** Most frequent of , ; tab outside quotes on the first record; tie -> comma. */
export function sniffDelimiter(text: string): string {
  const counts: Record<string, number> = { ",": 0, ";": 0, "\t": 0 };
  let inQ = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (ch === '"') { inQ = !inQ; continue; }
    if (inQ) continue;
    if (ch === "\n" || ch === "\r") break;
    if (ch in counts) counts[ch] = (counts[ch] as number) + 1;
  }
  let best = ",";
  for (const d of [";", "\t"]) if ((counts[d] as number) > (counts[best] as number)) best = d;
  return best;
}

/** Text that a spreadsheet would run as a formula gets a leading '. Numbers and numeric-looking text are left alone. */
export function guardFormula(value: unknown): string {
  const s = value === null || value === undefined ? "" : value instanceof Date ? value.toISOString() : Array.isArray(value) ? value.join("; ") : String(value);
  if (typeof value !== "number" && /^[=+\-@\t\r]/.test(s) && !/^[+-]?\d[\d\s().-]*$/.test(s)) return `'${s}`;
  return s;
}

export function escapeCsvCell(value: unknown): string {
  const s = guardFormula(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** CSV text with CRLF line ends and a UTF-8 BOM so Excel opens accents correctly. */
export function toCsv(header: string[], rows: unknown[][], opts: { bom?: boolean } = {}): string {
  const body = [header, ...rows].map((r) => r.map(escapeCsvCell).join(",")).join("\r\n") + "\r\n";
  return (opts.bom ?? true) ? "﻿" + body : body;
}

/** Rows -> objects keyed by the (trimmed) header row; duplicate headers get " (2)", " (3)". */
export function rowsToObjects(rows: string[][], limits: TableLimits = TABLE_LIMITS): { header: string[]; records: Record<string, string>[] } {
  const [first, ...rest] = rows;
  if (!first) return { header: [], records: [] };
  // Every record gets every header key: short rows under a wide header still cost header x rows cells.
  if (first.length > limits.maxColumns) throw tooManyColumns(limits.maxColumns);
  if (rest.length + 1 > limits.maxRows) throw tooManyRows(limits.maxRows);
  if (first.length * rest.length > limits.maxCells) throw tooManyCells();
  const seen = new Map<string, number>();
  const header = first.map((h, i) => {
    const base = h.trim() || `Column ${i + 1}`;
    const n = (seen.get(base.toLowerCase()) ?? 0) + 1;
    seen.set(base.toLowerCase(), n);
    return n === 1 ? base : `${base} (${n})`;
  });
  const records = rest.map((r) => Object.fromEntries(header.map((h, i) => [h, (r[i] ?? "").trim()])));
  return { header, records };
}
