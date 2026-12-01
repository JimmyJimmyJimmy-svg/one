/**
 * Bank statement import: CSV (any bank's layout, via a remembered column mapping) and OFX/QFX.
 * Output lines carry a stable `externalHash` so re-importing an overlapping statement never duplicates lines.
 */
import { currencyExponent, toScaled, type Minor } from "./money.ts";
import { isIsoDay, makeDay, type IsoDay } from "./dates.ts";

export class ImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImportError";
  }
}

// ---------------------------------------------------------------- CSV

export function detectDelimiter(text: string): string {
  const first = (text.replace(/^﻿/, "").split(/\r?\n/).find((l) => l.trim() !== "") ?? "");
  let best = ",", bestN = -1;
  for (const d of [",", ";", "\t", "|"]) {
    let n = 0, q = false;
    for (const ch of first) {
      if (ch === '"') q = !q;
      else if (ch === d && !q) n++;
    }
    if (n > bestN) { best = d; bestN = n; }
  }
  return best;
}

/** RFC 4180-ish parser: quoted fields, escaped quotes, newlines inside quotes, CRLF, BOM. Drops blank rows. */
export function parseCsv(text: string, delimiter = detectDelimiter(text)): string[][] {
  const s = text.replace(/^﻿/, "");
  const rows: string[][] = [];
  let row: string[] = [], field = "", q = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (q) {
      if (ch === '"') {
        if (s[i + 1] === '"') { field += '"'; i++; } else q = false;
      } else field += ch;
      continue;
    }
    if (ch === '"' && field.trim() === "") { field = ""; q = true; }
    else if (ch === delimiter) { row.push(field); field = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && s[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.some((c) => c.trim() !== "")) rows.push(row);
      row = [];
    } else field += ch;
  }
  if (q) throw new ImportError("The file has an unclosed quote");
  row.push(field);
  if (row.some((c) => c.trim() !== "")) rows.push(row);
  return rows;
}

export type DateFormat = "YYYY-MM-DD" | "DD/MM/YYYY" | "MM/DD/YYYY" | "DD.MM.YYYY" | "YYYYMMDD" | "DD-MM-YYYY" | "MM-DD-YYYY";
export const DATE_FORMATS: readonly DateFormat[] = ["YYYY-MM-DD", "DD/MM/YYYY", "MM/DD/YYYY", "DD.MM.YYYY", "YYYYMMDD", "DD-MM-YYYY", "MM-DD-YYYY"];

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

export function parseDate(raw: string, fmt: DateFormat): IsoDay | null {
  const s = raw.trim().split(/[ T]/)[0]!;
  let y: number, m: number, d: number;
  const nums = s.split(/[\/.\-]/).map((x) => x.trim());
  // tolerate month names: 05-Nov-2026, 5 Nov 2026
  const named = /^(\d{1,2})[ \-\/]?([A-Za-z]{3})[A-Za-z]*[ \-\/]?(\d{2,4})$/.exec(raw.trim());
  if (named) {
    const mi = MONTHS.indexOf(named[2]!.toLowerCase());
    if (mi < 0) return null;
    y = +named[3]!; if (y < 100) y += 2000;
    m = mi + 1; d = +named[1]!;
  } else if (fmt === "YYYYMMDD") {
    if (!/^\d{8}$/.test(s)) return null;
    y = +s.slice(0, 4); m = +s.slice(4, 6); d = +s.slice(6, 8);
  } else {
    if (nums.length !== 3 || nums.some((n) => !/^\d+$/.test(n))) return null;
    const [a, b, c] = nums.map(Number) as [number, number, number];
    const yearPart = fmt === "YYYY-MM-DD" ? nums[0]! : nums[2]!;
    if (yearPart.length !== 4 && !(fmt !== "YYYY-MM-DD" && yearPart.length === 2)) return null;
    if (fmt === "YYYY-MM-DD") { y = a; m = b; d = c; }
    else if (fmt === "MM/DD/YYYY" || fmt === "MM-DD-YYYY") { m = a; d = b; y = c; }
    else { d = a; m = b; y = c; }
    if (y < 100) y += 2000;
  }
  const out = makeDay(y, m, d);
  return isIsoDay(out) ? out : null;
}

/** Pick the first format that parses every sample (ambiguous day/month samples keep the earlier candidate). */
export function guessDateFormat(samples: readonly string[]): DateFormat | null {
  const xs = samples.filter((s) => s.trim() !== "");
  if (xs.length === 0) return null;
  for (const f of DATE_FORMATS) if (xs.every((s) => parseDate(s, f) !== null)) return f;
  return null;
}

/**
 * Parse an amount as banks print it: "1,234.56", "1.234,56", "-12.00", "(12.00)", "12.00-", "$1 234,56",
 * "12.00 DR"/"CR". Decimal separator is inferred when not given: the last of "." / "," when both appear; a lone
 * "," is decimal only with 1-2 trailing digits. Ambiguous files should set `decimal` in the mapping.
 */
export function parseAmount(raw: string, currency: string, decimal?: "." | ","): Minor | null {
  let s = raw.trim().replace(/[\u2212\u2012\u2013\uFE63\uFF0D]/g, "-");
  if (s === "") return null;
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  if (/\s*(DR|DB)$/i.test(s)) { neg = true; s = s.replace(/\s*(DR|DB)$/i, ""); }
  else s = s.replace(/\s*CR$/i, "");
  if (s.endsWith("-")) { neg = !neg; s = s.slice(0, -1); }
  s = s.replace(/[^\d.,\-+]/g, "");
  if (s.startsWith("-")) { neg = !neg; s = s.slice(1); } else if (s.startsWith("+")) s = s.slice(1);
  if (!/^[\d.,]+$/.test(s)) return null;
  let dec = decimal;
  if (!dec) {
    const lastDot = s.lastIndexOf("."), lastComma = s.lastIndexOf(",");
    if (lastDot >= 0 && lastComma >= 0) dec = lastDot > lastComma ? "." : ",";
    else {
      const sep = lastComma >= 0 ? "," : ".";
      const n = s.split(sep).length - 1;
      const tail = n === 0 ? -1 : s.length - s.lastIndexOf(sep) - 1;
      const e = currencyExponent(currency);
      // repeated separator = thousands; a lone one is decimal when the digits after it fit the currency's decimals
      // (a lone "." with 3 digits stays decimal unless the currency has none: "1.234" USD = 1.23 rounded)
      const decimalOk = n === 1 && tail >= 1 && (sep === "." ? e > 0 : tail <= e && (tail !== 3 || e >= 3));
      dec = decimalOk ? sep : sep === "," ? "." : ",";
    }
  }
  const thousands = dec === "." ? "," : ".";
  s = s.split(thousands).join("");
  if (dec === ",") s = s.replace(",", ".");
  if (!/^\d*(\.\d*)?$/.test(s) || s === "" || s === ".") return null;
  const v = Number(toScaled(s, currencyExponent(currency)));
  return neg ? -v : v;
}

export interface CsvMapping {
  hasHeader: boolean;
  dateColumn: number;
  descriptionColumns: number[];
  /** either one signed amount column, or separate money-out / money-in columns */
  amountColumn?: number;
  debitColumn?: number; // money out
  creditColumn?: number; // money in
  /** flip sign when the bank shows money out as positive in the amount column */
  invertAmount?: boolean;
  balanceColumn?: number;
  referenceColumn?: number;
  dateFormat: DateFormat;
  decimal?: "." | ",";
}

export interface StatementLine {
  date: IsoDay;
  description: string;
  amount: Minor; // + in, - out
  balance?: Minor;
  reference?: string;
  externalHash: string;
}

export interface ImportResult {
  lines: StatementLine[];
  errors: { row: number; message: string }[];
}

/** Suggest a mapping from the header row (user confirms in the mapping step). */
export function suggestMapping(header: readonly string[], sampleDates: readonly string[] = []): Partial<CsvMapping> {
  const h = header.map((x) => x.trim().toLowerCase());
  const find = (...keys: string[]) => {
    const i = h.findIndex((c) => keys.some((k) => c === k || c.includes(k)));
    return i >= 0 ? i : undefined;
  };
  const m: Partial<CsvMapping> = { hasHeader: true };
  m.dateColumn = find("transaction date", "posting date", "date", "datum", "fecha");
  const desc = find("description", "details", "narrative", "payee", "memo", "name", "particulars");
  m.descriptionColumns = desc === undefined ? [] : [desc];
  m.debitColumn = find("debit", "withdrawal", "money out", "paid out");
  m.creditColumn = find("credit", "deposit", "money in", "paid in");
  if (m.debitColumn === undefined || m.creditColumn === undefined) {
    delete m.debitColumn; delete m.creditColumn;
    m.amountColumn = find("amount", "value", "betrag", "importe");
  }
  m.balanceColumn = find("balance", "running");
  m.referenceColumn = find("reference", "ref", "check", "cheque");
  const f = guessDateFormat(sampleDates);
  if (f) m.dateFormat = f;
  return m;
}

export function normalizeDescription(s: string): string {
  return s.toLowerCase().replace(/\s+/g, " ").trim();
}

/** FNV-1a 64-bit, hex. Stable across runtimes; not cryptographic (dedupe key only). */
export function fnv1a64(s: string): string {
  let h = 0xcbf29ce484222325n;
  const p = 0x100000001b3n;
  for (const b of new TextEncoder().encode(s)) {
    h ^= BigInt(b);
    h = (h * p) & 0xffffffffffffffffn;
  }
  return h.toString(16).padStart(16, "0");
}

/**
 * Identical lines (same date, amount, description) in one file get an occurrence index, so two genuine
 * same-day coffees stay two lines, while re-importing the same file maps onto the same hashes.
 */
function hashLines<T extends { date: IsoDay; amount: Minor; description: string; reference?: string }>(xs: T[], accountKey: string): (T & { externalHash: string })[] {
  const seen = new Map<string, number>();
  return xs.map((x) => {
    const base = [accountKey, x.date, x.amount, normalizeDescription(x.description), x.reference ?? ""].join("|");
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return { ...x, externalHash: fnv1a64(`${base}|${n}`) };
  });
}

export function importCsv(text: string, mapping: CsvMapping, currency: string, accountKey = ""): ImportResult {
  const rows = parseCsv(text);
  const errors: ImportResult["errors"] = [];
  const raw: Omit<StatementLine, "externalHash">[] = [];
  rows.forEach((r, idx) => {
    if (idx === 0 && mapping.hasHeader) return;
    const rowNo = idx + 1;
    const cell = (i: number | undefined) => (i === undefined ? "" : (r[i] ?? "").trim());
    const date = parseDate(cell(mapping.dateColumn), mapping.dateFormat);
    if (!date) { errors.push({ row: rowNo, message: `Can't read the date "${cell(mapping.dateColumn)}"` }); return; }
    let amount: Minor | null;
    if (mapping.amountColumn !== undefined) {
      amount = parseAmount(cell(mapping.amountColumn), currency, mapping.decimal);
      if (amount !== null && mapping.invertAmount) amount = -amount;
    } else {
      const out = cell(mapping.debitColumn) ? parseAmount(cell(mapping.debitColumn), currency, mapping.decimal) : 0;
      const inn = cell(mapping.creditColumn) ? parseAmount(cell(mapping.creditColumn), currency, mapping.decimal) : 0;
      amount = out === null || inn === null ? null : Math.abs(inn) - Math.abs(out);
    }
    if (amount === null) { errors.push({ row: rowNo, message: "Can't read the amount" }); return; }
    if (amount === 0) return; // informational rows (e.g. opening balance markers)
    const description = mapping.descriptionColumns.map((i) => cell(i)).filter(Boolean).join(" · ");
    const line: Omit<StatementLine, "externalHash"> = { date, description, amount };
    if (mapping.balanceColumn !== undefined) {
      const b = parseAmount(cell(mapping.balanceColumn), currency, mapping.decimal);
      if (b !== null) line.balance = b;
    }
    const ref = cell(mapping.referenceColumn);
    if (ref) line.reference = ref;
    raw.push(line);
  });
  return { lines: hashLines(raw, accountKey), errors };
}

// ---------------------------------------------------------------- OFX / QFX

function ofxTag(block: string, tag: string): string | undefined {
  const m = new RegExp(`<${tag}>([^<\\r\\n]*)`, "i").exec(block);
  return m ? m[1]!.trim() : undefined;
}

export function importOfx(text: string, currency: string, accountKey = ""): ImportResult {
  const errors: ImportResult["errors"] = [];
  const blocks = text.split(/<STMTTRN>/i).slice(1).map((b) => b.split(/<\/STMTTRN>/i)[0]!);
  if (blocks.length === 0 && !/<OFX>/i.test(text)) throw new ImportError("This doesn't look like an OFX/QFX file");
  const lines: StatementLine[] = [];
  const fallback: Omit<StatementLine, "externalHash">[] = [];
  blocks.forEach((b, i) => {
    const dt = ofxTag(b, "DTPOSTED") ?? "";
    const date = parseDate(dt.slice(0, 8), "YYYYMMDD");
    // OFX amounts never carry thousands separators; some banks write a decimal comma
    const amount = parseAmount((ofxTag(b, "TRNAMT") ?? "").replace(",", "."), currency, ".");
    if (!date || amount === null) { errors.push({ row: i + 1, message: "Unreadable transaction" }); return; }
    const description = [ofxTag(b, "NAME"), ofxTag(b, "MEMO")].filter(Boolean).join(" · ");
    const fitid = ofxTag(b, "FITID");
    const ref = ofxTag(b, "CHECKNUM") ?? ofxTag(b, "REFNUM");
    const line: Omit<StatementLine, "externalHash"> = { date, description, amount };
    if (ref) line.reference = ref;
    if (fitid) lines.push({ ...line, externalHash: fnv1a64(`${accountKey}|fitid|${fitid}`) });
    else fallback.push(line);
  });
  return { lines: [...lines, ...hashLines(fallback, accountKey)], errors };
}

/** Split new lines from ones already imported (by hash). */
export function dedupe(lines: readonly StatementLine[], existingHashes: ReadonlySet<string>): { fresh: StatementLine[]; duplicates: number } {
  const fresh = lines.filter((l) => !existingHashes.has(l.externalHash));
  return { fresh, duplicates: lines.length - fresh.length };
}

/** Running-balance check when the file carries balances: flags rows where prev + amount != balance. */
export function balanceBreaks(lines: readonly StatementLine[]): number[] {
  const out: number[] = [];
  for (let i = 1; i < lines.length; i++) {
    const p = lines[i - 1]!, c = lines[i]!;
    if (p.balance !== undefined && c.balance !== undefined && p.balance + c.amount !== c.balance) out.push(i);
  }
  return out;
}
