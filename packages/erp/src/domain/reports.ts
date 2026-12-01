/**
 * Financial reports computed from posted journal lines. One ledger underneath everything: reports are
 * pure folds over lines, so they can never disagree with each other.
 */
import { allocate, type Minor } from "./money.ts";
import { addDays, compareDay, diffDays, fiscalYearStart, type IsoDay } from "./dates.ts";
import { isDebitNormal, type Account, type AccountType, type CashFlowCategory } from "./ledger.ts";

export interface PostedLine {
  entryId: string;
  date: IsoDay;
  accountId: string;
  debit: Minor;
  credit: Minor;
  partyId?: string | null;
  taxRateId?: string | null;
  taxComponentId?: string | null;
  taxBase?: Minor;
  taxSide?: "sales" | "purchase";
}

export interface AccountBalance {
  account: Account;
  debit: Minor;
  credit: Minor;
  /** in the account's normal direction (positive = normal balance) */
  balance: Minor;
}

function inRange(d: IsoDay, from: IsoDay | null, to: IsoDay | null): boolean {
  return (from === null || d >= from) && (to === null || d <= to);
}

export function balances(accounts: readonly Account[], lines: readonly PostedLine[], from: IsoDay | null, to: IsoDay | null): AccountBalance[] {
  const byId = new Map(accounts.map((a) => [a.id, { account: a, debit: 0, credit: 0, balance: 0 }]));
  for (const l of lines) {
    if (!inRange(l.date, from, to)) continue;
    const b = byId.get(l.accountId);
    if (!b) throw new Error(`Line references unknown account ${l.accountId}`);
    b.debit += l.debit;
    b.credit += l.credit;
  }
  for (const b of byId.values()) b.balance = isDebitNormal(b.account.type) ? b.debit - b.credit : b.credit - b.debit;
  return [...byId.values()].sort((a, b) => a.account.code.localeCompare(b.account.code));
}

export interface TrialBalance {
  rows: AccountBalance[];
  totalDebit: Minor;
  totalCredit: Minor;
}

export function trialBalance(accounts: readonly Account[], lines: readonly PostedLine[], asOf: IsoDay): TrialBalance {
  const rows = balances(accounts, lines, null, asOf).filter((r) => r.debit !== 0 || r.credit !== 0);
  // present each account on one side
  let td = 0, tc = 0;
  for (const r of rows) {
    const net = r.debit - r.credit;
    if (net >= 0) td += net; else tc -= net;
  }
  return { rows, totalDebit: td, totalCredit: tc };
}

export interface Section {
  rows: { account: Account; amount: Minor }[];
  total: Minor;
}

function section(bs: AccountBalance[], pred: (a: Account) => boolean): Section {
  const rows = bs.filter((b) => pred(b.account) && b.balance !== 0).map((b) => ({ account: b.account, amount: b.balance }));
  return { rows, total: rows.reduce((a, r) => a + r.amount, 0) };
}

export interface ProfitAndLoss {
  from: IsoDay;
  to: IsoDay;
  income: Section;
  costOfSales: Section;
  grossProfit: Minor;
  expenses: Section;
  netProfit: Minor;
}

export function profitAndLoss(accounts: readonly Account[], lines: readonly PostedLine[], from: IsoDay, to: IsoDay): ProfitAndLoss {
  const bs = balances(accounts, lines, from, to);
  const income = section(bs, (a) => a.type === "income");
  const costOfSales = section(bs, (a) => a.type === "expense" && a.subtype === "cogs");
  const expenses = section(bs, (a) => a.type === "expense" && a.subtype !== "cogs");
  const grossProfit = income.total - costOfSales.total;
  return { from, to, income, costOfSales, grossProfit, expenses, netProfit: grossProfit - expenses.total };
}

function netProfitOf(accounts: readonly Account[], lines: readonly PostedLine[], from: IsoDay | null, to: IsoDay): Minor {
  const types = new Map(accounts.map((a) => [a.id, a.type]));
  let n = 0;
  for (const l of lines) {
    if (!inRange(l.date, from, to)) continue;
    const t = types.get(l.accountId);
    if (t === "income" || t === "expense") n += l.credit - l.debit;
  }
  return n;
}

export interface BalanceSheet {
  asOf: IsoDay;
  assets: Section;
  liabilities: Section;
  equity: Section;
  /** P&L of prior fiscal years not closed into an equity account */
  retainedEarnings: Minor;
  currentYearEarnings: Minor;
  totalEquity: Minor;
  /** assets - (liabilities + equity); always 0 for a valid ledger */
  imbalance: Minor;
}

/** No closing entries needed: retained and current-year earnings are computed from income/expense lines. */
export function balanceSheet(accounts: readonly Account[], lines: readonly PostedLine[], asOf: IsoDay, fiscalStartMonth: number): BalanceSheet {
  const bs = balances(accounts, lines, null, asOf);
  const assets = section(bs, (a) => a.type === "asset");
  const liabilities = section(bs, (a) => a.type === "liability");
  const equity = section(bs, (a) => a.type === "equity");
  const fy = fiscalYearStart(asOf, fiscalStartMonth);
  const retainedEarnings = netProfitOf(accounts, lines, null, addDays(fy, -1));
  const currentYearEarnings = netProfitOf(accounts, lines, fy, asOf);
  const totalEquity = equity.total + retainedEarnings + currentYearEarnings;
  return { asOf, assets, liabilities, equity, retainedEarnings, currentYearEarnings, totalEquity, imbalance: assets.total - liabilities.total - totalEquity };
}

export interface CashFlow {
  from: IsoDay;
  to: IsoDay;
  opening: Minor;
  byCategory: Record<CashFlowCategory, Minor>;
  net: Minor;
  closing: Minor;
}

const isCash = (a: Account | undefined) => !!a && (a.subtype === "bank" || a.subtype === "cash");

/**
 * Direct-method cash flow. Each entry's cash movement is attributed to the cash-flow category of its non-cash
 * counter lines (proportionally when they differ). Transfers between cash accounts net to zero.
 */
export function cashFlow(accounts: readonly Account[], lines: readonly PostedLine[], from: IsoDay, to: IsoDay): CashFlow {
  const acc = new Map(accounts.map((a) => [a.id, a]));
  const cat = (a: Account): CashFlowCategory => a.cashFlowCategory ?? (a.type === "equity" ? "financing" : "operating");
  let opening = 0;
  const entries = new Map<string, PostedLine[]>();
  for (const l of lines) {
    const a = acc.get(l.accountId);
    if (compareDay(l.date, from) < 0) {
      if (isCash(a)) opening += l.debit - l.credit;
      continue;
    }
    if (compareDay(l.date, to) > 0) continue;
    const arr = entries.get(l.entryId) ?? [];
    arr.push(l);
    entries.set(l.entryId, arr);
  }
  const byCategory: Record<CashFlowCategory, Minor> = { operating: 0, investing: 0, financing: 0 };
  for (const ls of entries.values()) {
    const cash = ls.filter((l) => isCash(acc.get(l.accountId))).reduce((s, l) => s + l.debit - l.credit, 0);
    if (cash === 0) continue;
    const counters = ls.filter((l) => !isCash(acc.get(l.accountId)));
    const weights = counters.map((l) => l.credit - l.debit);
    const parts = weights.reduce((a, b) => a + b, 0) === 0 ? null : allocate(cash, weights);
    if (!parts) {
      byCategory.operating += cash;
      continue;
    }
    counters.forEach((l, i) => { byCategory[cat(acc.get(l.accountId)!)] += parts[i]!; });
  }
  const net = byCategory.operating + byCategory.investing + byCategory.financing;
  return { from, to, opening, byCategory, net, closing: opening + net };
}

// ---------------------------------------------------------------- aging

export interface OpenItem {
  id: string;
  partyId: string;
  dueDate: IsoDay;
  /** outstanding, base currency */
  amount: Minor;
}

export const AGING_BUCKETS = ["current", "1-30", "31-60", "61-90", "90+"] as const;
export type AgingBucket = (typeof AGING_BUCKETS)[number];

export function agingBucket(dueDate: IsoDay, asOf: IsoDay): AgingBucket {
  const d = diffDays(asOf, dueDate);
  return d <= 0 ? "current" : d <= 30 ? "1-30" : d <= 60 ? "31-60" : d <= 90 ? "61-90" : "90+";
}

export interface AgingRow {
  partyId: string;
  buckets: Record<AgingBucket, Minor>;
  total: Minor;
}

export function aging(items: readonly OpenItem[], asOf: IsoDay): { rows: AgingRow[]; totals: Record<AgingBucket, Minor>; total: Minor } {
  const zero = (): Record<AgingBucket, Minor> => ({ current: 0, "1-30": 0, "31-60": 0, "61-90": 0, "90+": 0 });
  const rows = new Map<string, AgingRow>();
  const totals = zero();
  let total = 0;
  for (const it of items) {
    if (it.amount === 0) continue;
    const b = agingBucket(it.dueDate, asOf);
    const r = rows.get(it.partyId) ?? { partyId: it.partyId, buckets: zero(), total: 0 };
    r.buckets[b] += it.amount;
    r.total += it.amount;
    rows.set(it.partyId, r);
    totals[b] += it.amount;
    total += it.amount;
  }
  return { rows: [...rows.values()].sort((a, b) => b.total - a.total), totals, total };
}

// ---------------------------------------------------------------- tax summary

export interface TaxSummaryRow {
  taxRateId: string;
  taxComponentId: string;
  /** output tax on sales, net of credit notes */
  collected: Minor;
  /** input tax on purchases, net of refunds */
  paid: Minor;
  /** collected - paid: positive = owed to the tax authority */
  net: Minor;
  salesBase: Minor;
  purchasesBase: Minor;
}

export function taxSummary(lines: readonly PostedLine[], from: IsoDay, to: IsoDay): TaxSummaryRow[] {
  const m = new Map<string, TaxSummaryRow>();
  for (const l of lines) {
    if (!l.taxRateId || !l.taxComponentId || !inRange(l.date, from, to)) continue;
    const k = `${l.taxRateId}|${l.taxComponentId}`;
    const r = m.get(k) ?? { taxRateId: l.taxRateId, taxComponentId: l.taxComponentId, collected: 0, paid: 0, net: 0, salesBase: 0, purchasesBase: 0 };
    const base = l.taxBase ?? 0;
    // side defaults from the line direction when not recorded
    const side = l.taxSide ?? (l.credit > 0 ? "sales" : "purchase");
    if (side === "sales") {
      const sgn = l.credit > 0 ? 1 : -1;
      r.collected += l.credit - l.debit;
      r.salesBase += sgn * base;
    } else {
      const sgn = l.debit > 0 ? 1 : -1;
      r.paid += l.debit - l.credit;
      r.purchasesBase += sgn * base;
    }
    r.net = r.collected - r.paid;
    m.set(k, r);
  }
  return [...m.values()];
}

export function sumByType(rows: readonly AccountBalance[], type: AccountType): Minor {
  return rows.filter((r) => r.account.type === type).reduce((a, r) => a + r.balance, 0);
}
