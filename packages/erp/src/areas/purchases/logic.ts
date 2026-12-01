/**
 * Pure helpers for expenses + bank (no DB, no UI). Unit-tested in ./test/logic.test.ts.
 */
import { DATE_FORMATS, type CsvMapping, type DateFormat, type StatementLine } from "../../domain/bankImport.ts";
import type { PastCategorisation } from "../../domain/reconcile.ts";

/* ───────── expense list tabs ───────── */

export type ExpenseTab = "" | "approve" | "unpaid" | "paid" | "drafts" | "mine";
export const EXPENSE_TABS: readonly ExpenseTab[] = ["", "approve", "unpaid", "paid", "drafts", "mine"];

export function parseTab(v: string | undefined): ExpenseTab {
  return (EXPENSE_TABS as readonly string[]).includes(v ?? "") ? (v as ExpenseTab) : "";
}

/** Statuses a tab shows (null = any status). */
export function tabStatuses(tab: ExpenseTab): string[] | null {
  switch (tab) {
    case "approve": return ["submitted"];
    case "unpaid": return ["posted"];
    case "paid": return ["paid"];
    case "drafts": return ["draft", "rejected"];
    default: return null;
  }
}

/** What happens after an expense is saved. Managers record straight to the books; others submit. */
export type AfterSave = "draft" | "submit" | "post";
export function afterSave(requested: string, canManage: boolean): AfterSave {
  if (requested === "draft" || requested === "submit") return requested;
  if (requested === "post") return canManage ? "post" : "submit";
  return canManage ? "post" : "submit";
}

/* ───────── bank accounts ───────── */

/** Next free ledger code for a new bank account: 1001..1049 (1000 is the main bank, 1050 is cash). */
export function nextBankCode(existing: readonly string[]): string {
  const used = new Set(existing);
  for (let c = 1001; c <= 1049; c++) if (!used.has(String(c))) return String(c);
  for (let c = 1051; c <= 1099; c++) if (!used.has(String(c))) return String(c);
  throw new Error("No free account code between 1001 and 1099");
}

/**
 * Closing balance of a statement: among lines carrying a balance on the latest day, the one no other line on that
 * day continues from (end of the running-balance chain). Null when the file had no balances.
 */
export function closingBalance(lines: readonly { day: string; amount: number; balance: number | null }[]): { balance: number; day: string } | null {
  const withBal = lines.filter((l) => l.balance !== null) as { day: string; amount: number; balance: number }[];
  if (!withBal.length) return null;
  const last = withBal.reduce((m, l) => (l.day > m ? l.day : m), withBal[0]!.day);
  const sameDay = withBal.filter((l) => l.day === last);
  const starts = new Set(sameDay.map((l) => l.balance - l.amount));
  const end = sameDay.find((l) => !starts.has(l.balance) || sameDay.length === 1) ?? sameDay[sameDay.length - 1]!;
  return { balance: end.balance, day: last };
}

/* ───────── CSV column mapping (form or JSON) ───────── */

const col = (v: unknown): number | undefined => {
  if (v === undefined || v === null || v === "" || v === "none") return undefined;
  const x = Number(v);
  return Number.isInteger(x) && x >= 0 && x < 200 ? x : undefined;
};

/** Mapping from the mapping step (string fields) or an agent's JSON. Returns null when incomplete. */
export function mappingFromInput(i: Record<string, unknown>): CsvMapping | null {
  const src = (i.mapping && typeof i.mapping === "object" ? i.mapping : i) as Record<string, unknown>;
  const dateColumn = col(src.dateColumn);
  const fmt = String(src.dateFormat ?? "");
  if (dateColumn === undefined || !(DATE_FORMATS as readonly string[]).includes(fmt)) return null;
  const rawDesc = src.descriptionColumns ?? src.descriptionColumn;
  const descriptionColumns = (Array.isArray(rawDesc) ? rawDesc : [rawDesc]).map(col).filter((x): x is number => x !== undefined);
  const amountColumn = col(src.amountColumn);
  const debitColumn = col(src.debitColumn);
  const creditColumn = col(src.creditColumn);
  const flag = (v: unknown) => v === true || ["true", "on", "1", "yes"].includes(String(v ?? "").toLowerCase());
  const m: CsvMapping = { hasHeader: src.hasHeader === undefined ? !src.headerChoice : flag(src.hasHeader), dateColumn, descriptionColumns, dateFormat: fmt as DateFormat };
  if (amountColumn !== undefined) {
    m.amountColumn = amountColumn;
    if (flag(src.invertAmount)) m.invertAmount = true;
  } else if (debitColumn !== undefined && creditColumn !== undefined) {
    m.debitColumn = debitColumn;
    m.creditColumn = creditColumn;
  } else return null;
  const bal = col(src.balanceColumn);
  if (bal !== undefined) m.balanceColumn = bal;
  const ref = col(src.referenceColumn);
  if (ref !== undefined) m.referenceColumn = ref;
  if (src.decimal === "." || src.decimal === ",") m.decimal = src.decimal;
  return m;
}

/** A suggested mapping is usable without asking when it found a date, a format and money columns. */
export function completeMapping(m: Partial<CsvMapping>): CsvMapping | null {
  return mappingFromInput(m as Record<string, unknown>);
}

/** Lines whose dates fall outside a sane window are usually a wrong date format (e.g. DD/MM read as MM/DD). */
export function looksWrong(lines: readonly StatementLine[], today: string): boolean {
  if (!lines.length) return true;
  const y = Number(today.slice(0, 4));
  return lines.some((l) => Math.abs(Number(l.date.slice(0, 4)) - y) > 15);
}

/* ───────── history (how similar bank lines were recorded before) ───────── */

export interface HistoryRow {
  lineId: string;
  description: string;
  amount: number;
  accountId: string;
  partyId: string | null;
  taxRateId: string | null;
  taxSide: string | null;
}

/** Collapse joined (bank line x journal line) rows into one past categorisation per bank line. */
export function historyFromRows(rows: readonly HistoryRow[]): PastCategorisation[] {
  const by = new Map<string, HistoryRow[]>();
  for (const r of rows) by.set(r.lineId, [...(by.get(r.lineId) ?? []), r]);
  const out: PastCategorisation[] = [];
  for (const rs of by.values()) {
    const main = rs.find((r) => !r.taxSide);
    if (!main) continue;
    const tax = rs.find((r) => r.taxSide && r.taxRateId);
    out.push({ description: main.description, direction: main.amount >= 0 ? "in" : "out", accountId: main.accountId, partyId: main.partyId, taxRateId: tax?.taxRateId ?? null });
  }
  return out;
}

/* ───────── receipts ───────── */

export const RECEIPT_TYPES = ["image/", "application/pdf"];
export function isReceiptType(contentType: string): boolean {
  return RECEIPT_TYPES.some((t) => contentType.startsWith(t));
}

/**
 * Best-effort text from a PDF: literal strings inside text objects of uncompressed streams. Scanned or compressed
 * PDFs return "" (the caller then asks the user to type the details).
 */
export function pdfText(data: Uint8Array): string {
  const s = new TextDecoder("latin1").decode(data.subarray(0, 2_000_000));
  if (!s.startsWith("%PDF")) return "";
  const out: string[] = [];
  for (const block of s.match(/BT[\s\S]*?ET/g) ?? []) {
    for (const m of block.matchAll(/\(((?:\\.|[^\\)])*)\)\s*Tj|\[((?:[^\]])*)\]\s*TJ/g)) {
      const raw = m[1] ?? (m[2] ?? "").match(/\(((?:\\.|[^\\)])*)\)/g)?.map((x) => x.slice(1, -1)).join("") ?? "";
      out.push(raw.replace(/\\([()\\])/g, "$1").replace(/\\n/g, " "));
    }
  }
  return out.join("\n").replace(/[^\x20-\x7e\n -ÿ]/g, "").trim().slice(0, 8000);
}

export interface ReceiptGuess {
  supplier: string | null;
  date: string | null;
  total: string | null;
  tax: string | null;
}

/** Parse the model's JSON reply ({ supplier, date, total, tax }); tolerant of prose around the JSON. */
export function parseReceiptGuess(text: string): ReceiptGuess | null {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return null;
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(m[0]) as Record<string, unknown>;
  } catch {
    return null;
  }
  const s = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 200) : typeof v === "number" ? String(v) : null);
  const amt = (v: unknown) => {
    const x = s(v)?.replace(/[^\d.,-]/g, "").replace(/,(?=\d{3}\b)/g, "").replace(",", ".");
    return x && /^-?\d+(\.\d+)?$/.test(x) ? x : null;
  };
  const date = s(o.date);
  return { supplier: s(o.supplier), date: date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : null, total: amt(o.total), tax: amt(o.tax) };
}

/** Parse the categoriser's JSON reply: [{ line, account, party? }] with account codes; unknown codes dropped. */
export function parseCategoriseReply(text: string, lineIds: readonly string[], accountByCode: ReadonlyMap<string, string>): Record<string, { accountId: string; note: string }> {
  const m = text.match(/\[[\s\S]*\]/);
  if (!m) return {};
  let arr: unknown;
  try {
    arr = JSON.parse(m[0]);
  } catch {
    return {};
  }
  const out: Record<string, { accountId: string; note: string }> = {};
  if (!Array.isArray(arr)) return out;
  for (const x of arr as Record<string, unknown>[]) {
    const idx = Number(x?.line);
    const lineId = Number.isInteger(idx) ? lineIds[idx - 1] : undefined;
    const accountId = accountByCode.get(String(x?.account ?? ""));
    if (lineId && accountId) out[lineId] = { accountId, note: String(x?.why ?? "").slice(0, 120) };
  }
  return out;
}
