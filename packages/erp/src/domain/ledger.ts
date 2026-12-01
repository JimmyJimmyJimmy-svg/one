/**
 * Double-entry ledger core: account types, entry validation, reversal, lock date.
 * Every money movement in the module becomes a balanced JournalDraft built by posting.ts.
 */
import { assertMinor, MoneyError, sum, type Minor } from "./money.ts";
import { compareDay, isIsoDay, type IsoDay } from "./dates.ts";

export const ACCOUNT_TYPES = ["asset", "liability", "equity", "income", "expense"] as const;
export type AccountType = (typeof ACCOUNT_TYPES)[number];

export const ACCOUNT_SUBTYPES = [
  "bank", "cash", "ar", "ap", "tax", "inventory", "cogs", "fx", "retained", "wages", "clearing", "other",
] as const;
export type AccountSubtype = (typeof ACCOUNT_SUBTYPES)[number];

export type CashFlowCategory = "operating" | "investing" | "financing";

export interface Account {
  id: string;
  code: string;
  name: string;
  type: AccountType;
  subtype: AccountSubtype;
  cashFlowCategory?: CashFlowCategory;
  archived?: boolean;
}

/** Normal balance side: assets and expenses increase with debits. */
export function isDebitNormal(type: AccountType): boolean {
  return type === "asset" || type === "expense";
}

export type SourceType = "manual" | "invoice" | "credit_note" | "payment" | "expense" | "bank" | "stock" | "payroll" | "fx" | "opening";

export interface JournalLine {
  accountId: string;
  /** base-currency minor units; exactly one of debit/credit is > 0 */
  debit: Minor;
  credit: Minor;
  partyId?: string | null;
  /** document currency + amount, when different from base */
  currency?: string;
  amountDoc?: Minor;
  taxRateId?: string | null;
  taxComponentId?: string | null;
  /** taxable base carried on tax lines, for the tax summary report */
  taxBase?: Minor;
  /** which side of the tax return this tax line belongs to */
  taxSide?: "sales" | "purchase";
  memo?: string;
}

export interface JournalDraft {
  date: IsoDay;
  sourceType: SourceType;
  sourceId?: string | null;
  memo?: string;
  lines: JournalLine[];
}

export class LedgerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LedgerError";
  }
}

export function dr(accountId: string, amount: Minor, extra: Partial<JournalLine> = {}): JournalLine {
  return amount >= 0 ? { ...extra, accountId, debit: amount, credit: 0 } : { ...extra, accountId, debit: 0, credit: -amount };
}

export function cr(accountId: string, amount: Minor, extra: Partial<JournalLine> = {}): JournalLine {
  return dr(accountId, -amount, extra);
}

/** Drop zero lines; keep order. */
export function compact(lines: readonly JournalLine[]): JournalLine[] {
  return lines.filter((l) => l.debit !== 0 || l.credit !== 0);
}

export interface ValidateOptions {
  lockDate?: IsoDay | null;
  /** when provided, every accountId must exist and not be archived */
  accounts?: ReadonlyMap<string, Account>;
}

export function validateEntry(e: JournalDraft, opts: ValidateOptions = {}): void {
  if (!isIsoDay(e.date)) throw new LedgerError(`Invalid entry date ${e.date}`);
  if (opts.lockDate && compareDay(e.date, opts.lockDate) <= 0)
    throw new LedgerError(`The books are locked up to ${opts.lockDate}. Pick a later date.`);
  if (e.lines.length < 2) throw new LedgerError("An entry needs at least two lines");
  for (const l of e.lines) {
    assertMinor(l.debit, "debit");
    assertMinor(l.credit, "credit");
    if (l.debit < 0 || l.credit < 0) throw new LedgerError("Debit and credit can't be negative");
    if ((l.debit > 0) === (l.credit > 0)) throw new LedgerError("Each line needs exactly one of debit or credit");
    if (opts.accounts) {
      const a = opts.accounts.get(l.accountId);
      if (!a) throw new LedgerError(`Unknown account ${l.accountId}`);
      if (a.archived) throw new LedgerError(`Account ${a.code} ${a.name} is archived`);
    }
  }
  const d = sum(e.lines.map((l) => l.debit));
  const c = sum(e.lines.map((l) => l.credit));
  if (d !== c) throw new LedgerError(`Entry does not balance: debits ${d} vs credits ${c}`);
}

export function isBalanced(e: JournalDraft): boolean {
  try {
    validateEntry(e);
    return true;
  } catch {
    return false;
  }
}

/** Reversal entry: posted entries are never edited; they are reversed and re-posted. */
export function reverseEntry(e: JournalDraft, date: IsoDay, memo?: string): JournalDraft {
  return {
    date,
    sourceType: e.sourceType,
    sourceId: e.sourceId ?? null,
    memo: memo ?? `Reversal${e.memo ? `: ${e.memo}` : ""}`,
    lines: e.lines.map((l) => ({ ...l, debit: l.credit, credit: l.debit })),
  };
}

/** Merge lines on the same side with identical account/party/tax/currency/memo keys. Drops zero lines. */
export function consolidate(lines: readonly JournalLine[]): JournalLine[] {
  const map = new Map<string, JournalLine>();
  for (const l of compact(lines)) {
    const side = l.debit > 0 ? "D" : "C";
    const k = [side, l.accountId, l.partyId ?? "", l.taxRateId ?? "", l.taxComponentId ?? "", l.taxSide ?? "", l.currency ?? "", l.memo ?? ""].join("|");
    const cur = map.get(k);
    if (!cur) {
      map.set(k, { ...l });
      continue;
    }
    cur.debit += l.debit;
    cur.credit += l.credit;
    if (l.amountDoc !== undefined) cur.amountDoc = (cur.amountDoc ?? 0) + l.amountDoc;
    if (l.taxBase !== undefined) cur.taxBase = (cur.taxBase ?? 0) + l.taxBase;
  }
  return [...map.values()];
}

export function assertPositive(n: Minor, what: string): void {
  assertMinor(n, what);
  if (n <= 0) throw new MoneyError(`${what} must be more than zero`);
}
