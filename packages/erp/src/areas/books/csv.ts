/** CSV building for report downloads (pure). RFC 4180 quoting + spreadsheet formula-injection guard. */
import { majorString } from "../../ui/fmt.ts";

export type CsvValue = string | number | null | undefined;

/** Amount column value: minor units -> "1234.50" (kept numeric-looking, never formula-escaped). */
export class CsvAmount {
  readonly minor: number;
  readonly currency: string;
  constructor(minor: number, currency: string) {
    this.minor = minor;
    this.currency = currency;
  }
  toString(): string {
    return majorString(this.minor, this.currency);
  }
}

export function csvCell(v: CsvValue | CsvAmount): string {
  if (v === null || v === undefined) return "";
  let s: string;
  if (v instanceof CsvAmount || typeof v === "number") s = String(v);
  else {
    s = v;
    // a cell starting with = + - @ (or tab/CR) can run as a formula in spreadsheet apps; plain negative numbers are fine
    if (/^[=+@\t\r]/.test(s) || (/^-/.test(s) && !/^-\d+(\.\d+)?$/.test(s))) s = `'${s}`;
  }
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(rows: readonly (readonly (CsvValue | CsvAmount)[])[]): string {
  return rows.map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

/** Safe file name: "profit-and-loss_2026-01-01_2026-01-31.csv". */
export function csvFileName(report: string, from: string | null, to: string): string {
  const clean = (s: string) => s.replace(/[^A-Za-z0-9_-]+/g, "-");
  return `${clean(report)}${from ? `_${clean(from)}` : ""}_${clean(to)}.csv`;
}
