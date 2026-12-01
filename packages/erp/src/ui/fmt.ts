/** Display formatting shared by every ERP screen (server and client safe). Shared by every area: change it additively. */
import { currencyExponent } from "../domain/money.ts";

export function money(minor: number, currency: string, opts: { sign?: boolean } = {}): string {
  let exp = 2;
  try { exp = currencyExponent(currency); } catch { /* keep 2 */ }
  const v = minor / 10 ** exp;
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency, minimumFractionDigits: exp, maximumFractionDigits: exp, signDisplay: opts.sign ? "exceptZero" : "auto" }).format(v);
  } catch {
    return `${v.toFixed(exp)} ${currency}`;
  }
}

/** Major-unit string for inputs: 123450 USD -> "1234.50". */
export function majorString(minor: number | null | undefined, currency: string): string {
  if (minor === null || minor === undefined) return "";
  let exp = 2;
  try { exp = currencyExponent(currency); } catch { /* keep 2 */ }
  const neg = minor < 0;
  const s = String(Math.abs(minor)).padStart(exp + 1, "0");
  return (neg ? "-" : "") + (exp ? `${s.slice(0, -exp)}.${s.slice(-exp)}` : s);
}

export function dateLabel(d: string | null | undefined): string {
  if (!d) return "—";
  const dt = new Date(`${d.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(dt.getTime())) return d;
  return dt.toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });
}

/** Compact rows: "Dec 26" in the given year, "Dec 26, 2027" otherwise (P-Invoices card rows). */
export function shortDate(d: string | null | undefined, year: string): string {
  if (!d || d.slice(0, 4) !== year) return dateLabel(d);
  const dt = new Date(`${d.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(dt.getTime())) return d;
  return dt.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

export function qty(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
}

export function percent(p: number): string {
  return `${Math.round(p * 1000) / 1000}%`;
}
