/**
 * Posting rules: business documents -> balanced journal entries (DATA_MODEL.md "Posting rules").
 * Pure: callers resolve account ids and persist the returned drafts. Every function returns entries that pass
 * validateEntry (asserted in tests by a randomised property check).
 *
 * FX: document amounts are converted with the document's rate; the base total is computed once and spread
 * across the lines by largest remainder so the receivable/payable equals round(total x rate) exactly.
 */
import { allocate, convert, MoneyError, multiplyQty, mulDivRound, sum, type Minor } from "./money.ts";
import { computeTotals, type DocLineInput, type DocTotals } from "./documents.ts";
import type { TaxRate } from "./tax.ts";
import { compact, consolidate, cr, dr, LedgerError, validateEntry, type JournalDraft, type JournalLine } from "./ledger.ts";
import type { IsoDay } from "./dates.ts";

export interface Fx {
  currency: string;
  baseCurrency: string;
  /** 1 unit of `currency` = rate units of base. Ignored when currency = baseCurrency. */
  rate: number | string;
}

function fxRate(fx: Fx): number | string {
  return fx.currency === fx.baseCurrency ? 1 : fx.rate;
}

function docExtra(fx: Fx, amountDoc: Minor): Partial<JournalLine> {
  return fx.currency === fx.baseCurrency ? {} : { currency: fx.currency, amountDoc };
}

function finish(e: JournalDraft): JournalDraft | null {
  e.lines = consolidate(e.lines);
  if (e.lines.length === 0) return null;
  validateEntry(e);
  return e;
}

function taxAccount(rates: ReadonlyMap<string, TaxRate>, rateId: string, componentId: string): string {
  const c = rates.get(rateId)?.components.find((x) => x.id === componentId);
  if (!c?.accountId) throw new LedgerError(`Tax ${rateId}/${componentId} has no account`);
  return c.accountId;
}

interface Part {
  accountId: string;
  doc: Minor;
  extra: Partial<JournalLine>;
}

/** Split the document side of a sale/purchase into parts (net per line + tax per component). */
function docParts(totals: DocTotals, lines: readonly DocLineInput[], rates: ReadonlyMap<string, TaxRate>, partyId: string | null | undefined, taxIntoLine: boolean, taxSide: "sales" | "purchase"): Part[] {
  const parts: Part[] = [];
  totals.lines.forEach((t, i) => {
    const l = lines[i]!;
    parts.push({ accountId: l.accountId, doc: taxIntoLine ? t.gross : t.net, extra: { partyId: partyId ?? null } });
  });
  if (!taxIntoLine) {
    for (const tb of totals.taxes) {
      parts.push({
        accountId: taxAccount(rates, tb.taxRateId, tb.componentId),
        doc: tb.amount,
        extra: { taxRateId: tb.taxRateId, taxComponentId: tb.componentId, taxBase: tb.base, taxSide },
      });
    }
  }
  return parts;
}

function spread(parts: Part[], baseTotal: Minor, fx: Fx): { part: Part; base: Minor }[] {
  const bases = allocate(baseTotal, parts.map((p) => p.doc));
  return parts.map((part, i) => {
    const extra = { ...part.extra, ...docExtra(fx, part.doc) };
    if (extra.taxBase !== undefined) extra.taxBase = convert(extra.taxBase, fxRate(fx), fx.currency, fx.baseCurrency);
    return { part: { ...part, extra }, base: bases[i]! };
  });
}

// ---------------------------------------------------------------- sales

export interface SalesAccounts {
  receivable: string;
  cogs: string;
  inventory: string;
}

export interface CostLine {
  itemId: string;
  /** base-currency cost already computed from stock (see inventory.ts) */
  cost: Minor;
}

export interface SalesDocInput {
  kind: "invoice" | "credit_note";
  id: string;
  date: IsoDay;
  partyId: string;
  fx: Fx;
  lines: readonly DocLineInput[];
  pricesIncludeTax: boolean;
  taxRates: ReadonlyMap<string, TaxRate>;
  accounts: SalesAccounts;
  costs?: readonly CostLine[];
}

export interface PostedDoc {
  entry: JournalDraft | null;
  totals: DocTotals;
  /** receivable/payable in base currency (what payments clear against) */
  baseTotal: Minor;
}

export function postSalesDocument(i: SalesDocInput): PostedDoc {
  const totals = computeTotals(i.lines, i.taxRates, i.pricesIncludeTax);
  const baseTotal = convert(totals.total, fxRate(i.fx), i.fx.currency, i.fx.baseCurrency);
  const sign = i.kind === "invoice" ? 1 : -1;
  const lines: JournalLine[] = [dr(i.accounts.receivable, sign * baseTotal, { partyId: i.partyId, ...docExtra(i.fx, totals.total) })];
  for (const { part, base } of spread(docParts(totals, i.lines, i.taxRates, i.partyId, false, "sales"), baseTotal, i.fx))
    lines.push(cr(part.accountId, sign * base, part.extra));
  for (const c of i.costs ?? []) {
    if (c.cost < 0) throw new MoneyError("cost can't be negative");
    lines.push(dr(i.accounts.cogs, sign * c.cost), cr(i.accounts.inventory, sign * c.cost));
  }
  const entry = finish({ date: i.date, sourceType: i.kind, sourceId: i.id, memo: i.kind === "invoice" ? "Invoice" : "Credit note", lines: compact(lines) });
  return { entry, totals, baseTotal };
}

// ---------------------------------------------------------------- purchases

export interface PurchaseDocInput {
  id: string;
  date: IsoDay;
  partyId?: string | null;
  fx: Fx;
  lines: readonly DocLineInput[];
  pricesIncludeTax: boolean;
  taxRates: ReadonlyMap<string, TaxRate>;
  /** AP for a bill, or the bank/cash account when paid now */
  creditAccountId: string;
  /** false = tax is a cost (not reclaimable): it is folded into each line's account */
  taxRecoverable?: boolean;
}

export function postPurchaseDocument(i: PurchaseDocInput): PostedDoc {
  const totals = computeTotals(i.lines, i.taxRates, i.pricesIncludeTax);
  const baseTotal = convert(totals.total, fxRate(i.fx), i.fx.currency, i.fx.baseCurrency);
  const lines: JournalLine[] = [cr(i.creditAccountId, baseTotal, { partyId: i.partyId ?? null, ...docExtra(i.fx, totals.total) })];
  for (const { part, base } of spread(docParts(totals, i.lines, i.taxRates, i.partyId, i.taxRecoverable === false, "purchase"), baseTotal, i.fx))
    lines.push(dr(part.accountId, base, part.extra));
  const entry = finish({ date: i.date, sourceType: "expense", sourceId: i.id, memo: "Expense", lines: compact(lines) });
  return { entry, totals, baseTotal };
}

// ---------------------------------------------------------------- settlement (payments in and out)

export interface OpenDocBalance {
  docId: string;
  /** what is still owed, in document currency */
  docOutstanding: Minor;
  /** the same balance as carried in the ledger, in base currency */
  baseOutstanding: Minor;
}

export interface Allocation {
  doc: OpenDocBalance;
  amount: Minor; // document currency (= payment currency)
}

export interface PaymentInput {
  direction: "in" | "out";
  id: string;
  date: IsoDay;
  partyId: string;
  fx: Fx;
  amount: Minor;
  bankAccountId: string;
  /** AR for "in", AP for "out" */
  controlAccountId: string;
  fxGainLossAccountId: string;
  allocations: readonly Allocation[];
}

export interface AllocationResult {
  docId: string;
  clearedBase: Minor;
  fxDiff: Minor; // >0 gain for the business
  docOutstanding: Minor;
  baseOutstanding: Minor;
}

export interface PostedPayment {
  entry: JournalDraft;
  bankBase: Minor;
  unallocated: Minor; // document currency; sits on the control account as a credit/prepayment
  results: AllocationResult[];
}

export function postPayment(p: PaymentInput): PostedPayment {
  if (!Number.isSafeInteger(p.amount) || p.amount <= 0) throw new MoneyError("Payment amount must be more than zero");
  const allocated = sum(p.allocations.map((a) => a.amount));
  if (allocated > p.amount) throw new MoneyError("Allocations exceed the payment amount");
  const unallocated = p.amount - allocated;
  const bankBase = convert(p.amount, fxRate(p.fx), p.fx.currency, p.fx.baseCurrency);
  const shares = allocate(bankBase, [...p.allocations.map((a) => a.amount), unallocated]);
  const results: AllocationResult[] = [];
  const s = p.direction === "in" ? 1 : -1; // in: Dr bank / Cr AR ; out: Dr AP / Cr bank
  const lines: JournalLine[] = [dr(p.bankAccountId, s * bankBase, docExtra(p.fx, p.amount))];
  let fxTotal = 0;
  p.allocations.forEach((a, i) => {
    if (a.amount <= 0) throw new MoneyError("Allocation must be more than zero");
    if (a.amount > a.doc.docOutstanding) throw new MoneyError(`Allocation to ${a.doc.docId} exceeds what is owed`);
    const clearedBase = a.amount === a.doc.docOutstanding ? a.doc.baseOutstanding : mulDivRound(a.doc.baseOutstanding, a.amount, a.doc.docOutstanding);
    // in: received more base than carried = gain. out: paid more base than carried = loss.
    const fxDiff = s * (shares[i]! - clearedBase);
    fxTotal += fxDiff;
    lines.push(cr(p.controlAccountId, s * clearedBase, { partyId: p.partyId, ...docExtra(p.fx, a.amount) }));
    results.push({
      docId: a.doc.docId,
      clearedBase,
      fxDiff,
      docOutstanding: a.doc.docOutstanding - a.amount,
      baseOutstanding: a.doc.baseOutstanding - clearedBase,
    });
  });
  const unallocBase = shares[shares.length - 1]!;
  if (unallocBase !== 0) lines.push(cr(p.controlAccountId, s * unallocBase, { partyId: p.partyId, ...docExtra(p.fx, unallocated), memo: "Unallocated" }));
  if (fxTotal !== 0) lines.push(cr(p.fxGainLossAccountId, fxTotal, { memo: "Exchange difference" }));
  const entry = finish({ date: p.date, sourceType: "payment", sourceId: p.id, memo: p.direction === "in" ? "Payment received" : "Payment made", lines: compact(lines) });
  if (!entry) throw new LedgerError("Payment produced no ledger lines");
  return { entry, bankBase, unallocated, results };
}

// ---------------------------------------------------------------- bank "create from line"

export interface BankSplit {
  /** tax return side; defaults from money direction (in = sales). Set "purchase" for supplier refunds, "sales" for customer refunds. */
  taxSide?: "sales" | "purchase";
  accountId: string;
  /** gross amount, positive, in bank currency (= base at v1) */
  amount: Minor;
  taxRateId?: string | null;
  partyId?: string | null;
}

export interface BankLineInput {
  id: string;
  date: IsoDay;
  bankAccountId: string;
  /** signed: + money in, - money out */
  amount: Minor;
  splits: readonly BankSplit[];
  taxRates: ReadonlyMap<string, TaxRate>;
}

export function postBankLine(b: BankLineInput): JournalDraft {
  if (b.amount === 0) throw new MoneyError("Bank line amount is zero");
  const abs = Math.abs(b.amount);
  if (sum(b.splits.map((x) => x.amount)) !== abs) throw new MoneyError("Splits must add up to the bank line amount");
  const docLines: DocLineInput[] = b.splits.map((x) => ({ description: "", quantity: 1, unitPrice: x.amount, taxRateId: x.taxRateId ?? null, accountId: x.accountId }));
  const totals = computeTotals(docLines, b.taxRates, true);
  const s = b.amount > 0 ? 1 : -1;
  const lines: JournalLine[] = [dr(b.bankAccountId, b.amount)];
  totals.lines.forEach((t, i) => {
    const sp = b.splits[i]!;
    lines.push(cr(sp.accountId, s * t.net, { partyId: sp.partyId ?? null }));
    for (const c of t.components)
      lines.push(cr(taxAccount(b.taxRates, sp.taxRateId!, c.componentId), s * c.amount, { taxRateId: sp.taxRateId!, taxComponentId: c.componentId, taxBase: t.net, taxSide: sp.taxSide ?? (s > 0 ? "sales" : "purchase") }));
  });
  const e = finish({ date: b.date, sourceType: "bank", sourceId: b.id, memo: "Bank transaction", lines: compact(lines) });
  if (!e) throw new LedgerError("Bank line produced no ledger lines");
  return e;
}

export function postTransfer(id: string, date: IsoDay, fromAccountId: string, toAccountId: string, amount: Minor): JournalDraft {
  if (fromAccountId === toAccountId) throw new LedgerError("Pick two different accounts");
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new MoneyError("Transfer amount must be more than zero");
  const e: JournalDraft = { date, sourceType: "bank", sourceId: id, memo: "Transfer", lines: [dr(toAccountId, amount), cr(fromAccountId, amount)] };
  validateEntry(e);
  return e;
}

// ---------------------------------------------------------------- stock

export interface ReceiptLine {
  itemId: string;
  qty: number | string;
  /** base minor units per unit */
  unitCost: Minor;
}

export function postStockReceipt(id: string, date: IsoDay, lines: readonly ReceiptLine[], inventoryAccountId: string, clearingAccountId: string): JournalDraft | null {
  const value = sum(lines.map((l) => multiplyQty(l.unitCost, l.qty)));
  return finish({ date, sourceType: "stock", sourceId: id, memo: "Goods received", lines: [dr(inventoryAccountId, value), cr(clearingAccountId, value)] });
}

/** valueDelta > 0: stock found (Dr inventory); < 0: stock written off (Dr adjustment expense). */
export function postStockAdjustment(id: string, date: IsoDay, valueDelta: Minor, inventoryAccountId: string, adjustmentAccountId: string): JournalDraft | null {
  return finish({ date, sourceType: "stock", sourceId: id, memo: "Stock adjustment", lines: [dr(inventoryAccountId, valueDelta), cr(adjustmentAccountId, valueDelta)] });
}

// ---------------------------------------------------------------- payroll

export interface PayslipAmounts {
  personId: string;
  gross: Minor;
  deductions: readonly { label: string; amount: Minor }[];
  employerCosts: readonly { label: string; amount: Minor }[];
}

export interface PayrollAccounts {
  wagesExpense: string;
  employerCostsExpense: string;
  wagesPayable: string;
  /** liability account per deduction / employer-cost label (tax withheld, pension, ...) */
  liabilityFor: (label: string) => string;
}

export function postPayroll(runId: string, date: IsoDay, slips: readonly PayslipAmounts[], a: PayrollAccounts): JournalDraft | null {
  const lines: JournalLine[] = [];
  for (const s of slips) {
    const ded = sum(s.deductions.map((d) => d.amount));
    const net = s.gross - ded;
    if (net < 0) throw new MoneyError(`Deductions exceed gross pay for ${s.personId}`);
    lines.push(dr(a.wagesExpense, s.gross), cr(a.wagesPayable, net));
    for (const d of s.deductions) lines.push(cr(a.liabilityFor(d.label), d.amount, { memo: d.label }));
    for (const c of s.employerCosts) lines.push(dr(a.employerCostsExpense, c.amount, { memo: c.label }), cr(a.liabilityFor(c.label), c.amount, { memo: c.label }));
  }
  return finish({ date, sourceType: "payroll", sourceId: runId, memo: "Payroll", lines: compact(lines) });
}
