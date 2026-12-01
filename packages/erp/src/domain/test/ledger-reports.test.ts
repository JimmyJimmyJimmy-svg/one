import { test } from "node:test";
import assert from "node:assert/strict";
import { cr, dr, LedgerError, reverseEntry, validateEntry, type Account, type JournalDraft } from "../ledger.ts";
import { postBankLine, postPayment, postPayroll, postPurchaseDocument, postSalesDocument, postStockAdjustment, postStockReceipt, postTransfer, type Fx } from "../posting.ts";
import { aging, agingBucket, balanceSheet, cashFlow, profitAndLoss, taxSummary, trialBalance, type PostedLine } from "../reports.ts";
import { BASE_ACCOUNTS, SYSTEM_ACCOUNTS } from "../coa.ts";
import type { TaxRate } from "../tax.ts";
import type { DocLineInput } from "../documents.ts";
import { emptyStock, issue, receive } from "../inventory.ts";

const ACCOUNTS: Account[] = BASE_ACCOUNTS.map((a) => ({ id: a.code, code: a.code, name: a.name, type: a.type, subtype: a.subtype, ...(a.cashFlowCategory ? { cashFlowCategory: a.cashFlowCategory } : {}) }));
const S = SYSTEM_ACCOUNTS;
const GST: TaxRate = { id: "gst", name: "GST", components: [{ id: "gst", name: "GST", ratePercent: 5, accountId: S.salesTax }] };
const QC: TaxRate = { id: "qc", name: "GST+QST", components: [{ id: "gst", name: "GST", ratePercent: 5, accountId: S.salesTax }, { id: "qst", name: "QST", ratePercent: 9.975, accountId: S.salesTax }] };
const RATES = new Map([["gst", GST], ["qc", QC]]);
const CAD: Fx = { currency: "CAD", baseCurrency: "CAD", rate: 1 };
const SALES = { receivable: S.receivable, cogs: S.cogs, inventory: S.inventory };

/** Collect posted entries as report lines. */
class Book {
  lines: PostedLine[] = [];
  n = 0;
  post(e: JournalDraft | null) {
    if (!e) return;
    validateEntry(e);
    const id = `e${++this.n}`;
    for (const l of e.lines) this.lines.push({ entryId: id, date: e.date, accountId: l.accountId, debit: l.debit, credit: l.credit, partyId: l.partyId ?? null, taxRateId: l.taxRateId ?? null, taxComponentId: l.taxComponentId ?? null, ...(l.taxBase !== undefined ? { taxBase: l.taxBase } : {}), ...(l.taxSide ? { taxSide: l.taxSide } : {}) });
  }
}

test("entry validation: balance, sides, lock date, reversal", () => {
  const e: JournalDraft = { date: "2026-11-20", sourceType: "manual", lines: [dr("1000", 500), cr("3000", 500)] };
  validateEntry(e);
  assert.throws(() => validateEntry({ ...e, lines: [dr("1000", 500), cr("3000", 400)] }), LedgerError);
  assert.throws(() => validateEntry({ ...e, lines: [{ accountId: "1000", debit: 5, credit: 5 }, cr("3000", 0)] }), LedgerError);
  assert.throws(() => validateEntry(e, { lockDate: "2026-11-20" }), /locked/);
  validateEntry(e, { lockDate: "2026-11-19" });
  const accounts = new Map(ACCOUNTS.map((a) => [a.id, a]));
  assert.throws(() => validateEntry({ ...e, lines: [dr("9999", 1), cr("3000", 1)] }, { accounts }), /Unknown account/);
  const r = reverseEntry(e, "2026-11-21");
  assert.deepEqual(r.lines.map((l) => [l.debit, l.credit]), [[0, 500], [500, 0]]);
  // dr() with a negative amount flips to a credit
  assert.deepEqual(dr("x", -7), { accountId: "x", debit: 0, credit: 7 });
});

test("invoice -> payment -> reports (the invoice-to-cash smoke in pure form)", () => {
  const b = new Book();
  b.post({ date: "2026-01-02", sourceType: "opening", lines: [dr(S.bank, 100000), cr("3000", 100000)] });
  const lines: DocLineInput[] = [{ description: "Consulting", quantity: 10, unitPrice: 15000, taxRateId: "gst", accountId: "4100" }];
  const inv = postSalesDocument({ kind: "invoice", id: "inv1", date: "2026-03-01", partyId: "acme", fx: CAD, lines, pricesIncludeTax: false, taxRates: RATES, accounts: SALES });
  assert.equal(inv.totals.total, 157500);
  assert.equal(inv.baseTotal, 157500);
  b.post(inv.entry);
  const pay = postPayment({ direction: "in", id: "p1", date: "2026-03-20", partyId: "acme", fx: CAD, amount: 157500, bankAccountId: S.bank, controlAccountId: S.receivable, fxGainLossAccountId: S.fxGainLoss, allocations: [{ doc: { docId: "inv1", docOutstanding: 157500, baseOutstanding: 157500 }, amount: 157500 }] });
  assert.equal(pay.results[0]!.docOutstanding, 0);
  assert.equal(pay.results[0]!.fxDiff, 0);
  b.post(pay.entry);

  const tb = trialBalance(ACCOUNTS, b.lines, "2026-12-31");
  assert.equal(tb.totalDebit, tb.totalCredit);
  const pl = profitAndLoss(ACCOUNTS, b.lines, "2026-01-01", "2026-12-31");
  assert.equal(pl.income.total, 150000);
  assert.equal(pl.netProfit, 150000);
  const bs = balanceSheet(ACCOUNTS, b.lines, "2026-12-31", 1);
  assert.equal(bs.imbalance, 0);
  assert.equal(bs.currentYearEarnings, 150000);
  assert.equal(bs.assets.rows.find((r) => r.account.id === S.receivable), undefined); // AR = 0
  const tax = taxSummary(b.lines, "2026-01-01", "2026-12-31");
  assert.deepEqual(tax.map((t) => [t.collected, t.salesBase, t.paid]), [[7500, 150000, 0]]);
  const cf = cashFlow(ACCOUNTS, b.lines, "2026-02-01", "2026-12-31");
  assert.equal(cf.opening, 100000);
  assert.equal(cf.byCategory.operating, 157500);
  assert.equal(cf.closing, 257500);
});

test("multi-currency invoice paid at a different rate books realised FX", () => {
  const usd: Fx = { currency: "USD", baseCurrency: "CAD", rate: "1.35" };
  const inv = postSalesDocument({ kind: "invoice", id: "i", date: "2026-05-01", partyId: "us", fx: usd, lines: [{ description: "x", quantity: 1, unitPrice: 100000, accountId: "4000" }], pricesIncludeTax: false, taxRates: RATES, accounts: SALES });
  assert.equal(inv.baseTotal, 135000);
  const ar = inv.entry!.lines.find((l) => l.accountId === S.receivable)!;
  assert.deepEqual([ar.debit, ar.currency, ar.amountDoc], [135000, "USD", 100000]);
  // half paid at 1.40, then the rest at 1.30
  const p1 = postPayment({ direction: "in", id: "p1", date: "2026-06-01", partyId: "us", fx: { ...usd, rate: "1.40" }, amount: 50000, bankAccountId: S.bank, controlAccountId: S.receivable, fxGainLossAccountId: S.fxGainLoss, allocations: [{ doc: { docId: "i", docOutstanding: 100000, baseOutstanding: 135000 }, amount: 50000 }] });
  assert.equal(p1.bankBase, 70000);
  assert.equal(p1.results[0]!.clearedBase, 67500);
  assert.equal(p1.results[0]!.fxDiff, 2500);
  const r = p1.results[0]!;
  const p2 = postPayment({ direction: "in", id: "p2", date: "2026-07-01", partyId: "us", fx: { ...usd, rate: "1.30" }, amount: 50000, bankAccountId: S.bank, controlAccountId: S.receivable, fxGainLossAccountId: S.fxGainLoss, allocations: [{ doc: { docId: "i", docOutstanding: r.docOutstanding, baseOutstanding: r.baseOutstanding }, amount: 50000 }] });
  assert.equal(p2.results[0]!.baseOutstanding, 0);
  assert.equal(p2.results[0]!.fxDiff, -2500);
  const b = new Book();
  b.post(inv.entry); b.post(p1.entry); b.post(p2.entry);
  const pl = profitAndLoss(ACCOUNTS, b.lines, "2026-01-01", "2026-12-31");
  assert.equal(pl.netProfit, 135000); // gain and loss cancel
  assert.equal(balanceSheet(ACCOUNTS, b.lines, "2026-12-31", 1).imbalance, 0);
});

test("payment out to a supplier, overpayment stays unallocated, guards", () => {
  const bill = postPurchaseDocument({ id: "b1", date: "2026-04-01", partyId: "sup", fx: CAD, lines: [{ description: "Paper", quantity: 1, unitPrice: 10000, taxRateId: "gst", accountId: "6500" }], pricesIncludeTax: false, taxRates: RATES, creditAccountId: S.payable });
  assert.equal(bill.baseTotal, 10500);
  const p = postPayment({ direction: "out", id: "po", date: "2026-04-10", partyId: "sup", fx: CAD, amount: 11000, bankAccountId: S.bank, controlAccountId: S.payable, fxGainLossAccountId: S.fxGainLoss, allocations: [{ doc: { docId: "b1", docOutstanding: 10500, baseOutstanding: 10500 }, amount: 10500 }] });
  assert.equal(p.unallocated, 500);
  const bank = p.entry.lines.find((l) => l.accountId === S.bank)!;
  assert.equal(bank.credit, 11000);
  const apDebits = p.entry.lines.filter((l) => l.accountId === S.payable).reduce((a, l) => a + l.debit, 0);
  assert.equal(apDebits, 11000);
  const base = { direction: "in" as const, id: "x", date: "2026-04-10", partyId: "c", fx: CAD, bankAccountId: S.bank, controlAccountId: S.receivable, fxGainLossAccountId: S.fxGainLoss };
  assert.throws(() => postPayment({ ...base, amount: 100, allocations: [{ doc: { docId: "d", docOutstanding: 50, baseOutstanding: 50 }, amount: 60 }] }), /exceed/);
  assert.throws(() => postPayment({ ...base, amount: 0, allocations: [] }), /more than zero/);
});

test("credit note mirrors the invoice and reduces tax collected", () => {
  const lines: DocLineInput[] = [{ description: "x", quantity: 2, unitPrice: 5000, taxRateId: "qc", accountId: "4000" }];
  const b = new Book();
  b.post(postSalesDocument({ kind: "invoice", id: "i", date: "2026-02-01", partyId: "c", fx: CAD, lines, pricesIncludeTax: false, taxRates: RATES, accounts: SALES }).entry);
  b.post(postSalesDocument({ kind: "credit_note", id: "cn", date: "2026-02-05", partyId: "c", fx: CAD, lines: [{ ...lines[0]!, quantity: 1 }], pricesIncludeTax: false, taxRates: RATES, accounts: SALES }).entry);
  const t = taxSummary(b.lines, "2026-01-01", "2026-12-31");
  const gst = t.find((x) => x.taxComponentId === "gst")!;
  assert.deepEqual([gst.collected, gst.salesBase, gst.paid], [250, 5000, 0]);
  assert.equal(profitAndLoss(ACCOUNTS, b.lines, "2026-01-01", "2026-12-31").income.total, 5000);
});

test("stock: PO receipt, sale with COGS, write-off; inventory value ties to the ledger", () => {
  const b = new Book();
  let st = emptyStock("widget");
  const r = receive(st, "main", 10, 400);
  st = r.stock;
  b.post(postStockReceipt("rcv1", "2026-03-01", [{ itemId: "widget", qty: 10, unitCost: 400 }], S.inventory, S.goodsReceivedClearing));
  // supplier bill clears the received-not-billed account
  b.post(postPurchaseDocument({ id: "bill", date: "2026-03-02", partyId: "sup", fx: CAD, lines: [{ description: "Widgets", quantity: 10, unitPrice: 400, accountId: S.goodsReceivedClearing, itemId: "widget" }], pricesIncludeTax: false, taxRates: RATES, creditAccountId: S.payable }).entry);
  const sale = issue(st, "main", 3);
  st = sale.stock;
  assert.equal(sale.cost, 1200);
  b.post(postSalesDocument({ kind: "invoice", id: "inv", date: "2026-03-05", partyId: "c", fx: CAD, lines: [{ description: "Widget", quantity: 3, unitPrice: 1000, accountId: "4000", itemId: "widget" }], pricesIncludeTax: false, taxRates: RATES, accounts: SALES, costs: [{ itemId: "widget", cost: sale.cost }] }).entry);
  const wo = issue(st, "main", 1);
  st = wo.stock;
  b.post(postStockAdjustment("adj", "2026-03-06", -wo.cost, S.inventory, S.stockAdjustments));
  const bs = balanceSheet(ACCOUNTS, b.lines, "2026-12-31", 1);
  assert.equal(bs.assets.rows.find((x) => x.account.id === S.inventory)!.amount, st.value);
  assert.equal(st.value, 2400);
  assert.equal(bs.liabilities.rows.find((x) => x.account.id === S.goodsReceivedClearing), undefined);
  const pl = profitAndLoss(ACCOUNTS, b.lines, "2026-01-01", "2026-12-31");
  assert.equal(pl.costOfSales.total, 1600);
  assert.equal(pl.grossProfit, 3000 - 1600);
  assert.equal(bs.imbalance, 0);
});

test("bank line create (tax-inclusive split), transfers, payroll", () => {
  const b = new Book();
  b.post({ date: "2026-01-01", sourceType: "opening", lines: [dr(S.bank, 500000), cr("3000", 500000)] });
  const e = postBankLine({ id: "bl1", date: "2026-02-03", bankAccountId: S.bank, amount: -10500, splits: [{ accountId: "6200", amount: 10500, taxRateId: "gst" }], taxRates: RATES });
  assert.deepEqual(e.lines.map((l) => [l.accountId, l.debit, l.credit]), [[S.bank, 0, 10500], ["6200", 10000, 0], [S.salesTax, 500, 0]]);
  b.post(e);
  assert.throws(() => postBankLine({ id: "bl2", date: "2026-02-03", bankAccountId: S.bank, amount: -100, splits: [{ accountId: "6200", amount: 90 }], taxRates: RATES }), /add up/);
  b.post(postTransfer("t", "2026-02-04", S.bank, "1050", 20000));
  const pr = postPayroll("run1", "2026-02-28", [
    { personId: "ana", gross: 500000, deductions: [{ label: "Income tax", amount: 100000 }, { label: "Pension", amount: 25000 }], employerCosts: [{ label: "Pension", amount: 25000 }] },
    { personId: "ben", gross: 300000, deductions: [{ label: "Income tax", amount: 50000 }], employerCosts: [] },
  ], { wagesExpense: S.wages, employerCostsExpense: S.employerCosts, wagesPayable: S.wagesPayable, liabilityFor: () => S.deductionsPayable });
  b.post(pr);
  const wp = pr!.lines.find((l) => l.accountId === S.wagesPayable)!;
  assert.equal(wp.credit, 375000 + 250000);
  assert.throws(() => postPayroll("bad", "2026-02-28", [{ personId: "x", gross: 10, deductions: [{ label: "t", amount: 11 }], employerCosts: [] }], { wagesExpense: S.wages, employerCostsExpense: S.employerCosts, wagesPayable: S.wagesPayable, liabilityFor: () => S.deductionsPayable }));
  const tax = taxSummary(b.lines, "2026-01-01", "2026-12-31");
  assert.deepEqual(tax.map((t) => [t.paid, t.purchasesBase, t.net]), [[500, 10000, -500]]);
  const cf = cashFlow(ACCOUNTS, b.lines, "2026-02-01", "2026-02-28");
  assert.equal(cf.opening, 500000);
  assert.equal(cf.net, -10500); // transfer between cash accounts nets out
  assert.equal(balanceSheet(ACCOUNTS, b.lines, "2026-02-28", 1).imbalance, 0);
});

test("retained vs current-year earnings across fiscal years", () => {
  const b = new Book();
  b.post({ date: "2025-06-01", sourceType: "manual", lines: [dr(S.bank, 1000), cr("4000", 1000)] });
  b.post({ date: "2026-05-01", sourceType: "manual", lines: [dr(S.bank, 300), cr("4000", 300)] });
  const bs = balanceSheet(ACCOUNTS, b.lines, "2026-05-31", 4); // FY starts April
  assert.equal(bs.retainedEarnings, 1000);
  assert.equal(bs.currentYearEarnings, 300);
  assert.equal(bs.imbalance, 0);
});

test("aging buckets", () => {
  assert.equal(agingBucket("2026-11-20", "2026-11-20"), "current");
  assert.equal(agingBucket("2026-11-19", "2026-11-20"), "1-30");
  assert.equal(agingBucket("2026-08-01", "2026-11-20"), "90+");
  const a = aging([{ id: "1", partyId: "a", dueDate: "2026-11-30", amount: 100 }, { id: "2", partyId: "a", dueDate: "2026-10-01", amount: 50 }, { id: "3", partyId: "b", dueDate: "2026-11-01", amount: 500 }], "2026-11-20");
  assert.equal(a.total, 650);
  assert.equal(a.rows[0]!.partyId, "b");
  assert.equal(a.totals["31-60"], 50);
});

// ---------------------------------------------------------------- property test

function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

test("property: random documents always post balanced; trial balance and balance sheet always tie", () => {
  const r = rng(20261120);
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
  const incomeAccts = ["4000", "4100", "4900"], expenseAccts = ["6100", "6200", "6300", "6500", "6800"];
  const taxIds = [null, "gst", "qc"];
  const ccys: Fx[] = [CAD, { currency: "USD", baseCurrency: "CAD", rate: "1.3712" }, { currency: "JPY", baseCurrency: "CAD", rate: "0.00913" }, { currency: "EUR", baseCurrency: "CAD", rate: "1.4987" }];
  const b = new Book();
  for (let i = 0; i < 400; i++) {
    const fx = pick(ccys);
    const n = 1 + Math.floor(r() * 5);
    const lines: DocLineInput[] = Array.from({ length: n }, () => ({
      description: "line",
      quantity: pick([1, 2, 0.5, 1.25, 3.3333, 7]),
      unitPrice: Math.floor(r() * 200000),
      discountBps: pick([0, 0, 500, 1250]),
      taxRateId: pick(taxIds),
      accountId: "",
    }));
    const date = `2026-${String(1 + Math.floor(r() * 12)).padStart(2, "0")}-${String(1 + Math.floor(r() * 28)).padStart(2, "0")}`;
    const inclusive = r() < 0.3;
    if (r() < 0.6) {
      const kind = r() < 0.85 ? "invoice" : "credit_note";
      const d = postSalesDocument({ kind, id: `s${i}`, date, partyId: "p", fx, lines: lines.map((l) => ({ ...l, accountId: pick(incomeAccts) })), pricesIncludeTax: inclusive, taxRates: RATES, accounts: SALES });
      b.post(d.entry);
      if (d.entry && kind === "invoice" && r() < 0.7) {
        const amt = r() < 0.5 ? d.totals.total : Math.max(1, Math.floor(d.totals.total * r()));
        if (d.totals.total > 0) {
          const p = postPayment({ direction: "in", id: `p${i}`, date, partyId: "p", fx: { ...fx, rate: fx.currency === "CAD" ? 1 : (Number(fx.rate) * (0.9 + r() * 0.2)).toFixed(6) }, amount: amt, bankAccountId: S.bank, controlAccountId: S.receivable, fxGainLossAccountId: S.fxGainLoss, allocations: [{ doc: { docId: `s${i}`, docOutstanding: d.totals.total, baseOutstanding: d.baseTotal }, amount: Math.min(amt, d.totals.total) }] });
          b.post(p.entry);
          const res = p.results[0]!;
          if (res.docOutstanding === 0) assert.equal(res.baseOutstanding, 0);
        }
      }
    } else {
      const d = postPurchaseDocument({ id: `x${i}`, date, partyId: "s", fx, lines: lines.map((l) => ({ ...l, accountId: pick(expenseAccts) })), pricesIncludeTax: inclusive, taxRates: RATES, creditAccountId: pick([S.payable, S.bank]), taxRecoverable: r() < 0.8 });
      b.post(d.entry);
    }
  }
  assert.ok(b.n > 300);
  const tb = trialBalance(ACCOUNTS, b.lines, "2026-12-31");
  assert.equal(tb.totalDebit, tb.totalCredit);
  for (const m of ["2026-03-31", "2026-06-30", "2026-12-31"]) assert.equal(balanceSheet(ACCOUNTS, b.lines, m, 1).imbalance, 0);
  const cf = cashFlow(ACCOUNTS, b.lines, "2026-04-01", "2026-09-30");
  const bankAt = (d: string) => b.lines.filter((l) => l.accountId === S.bank && l.date <= d).reduce((a, l) => a + l.debit - l.credit, 0);
  assert.equal(cf.opening, bankAt("2026-03-31"));
  assert.equal(cf.closing, bankAt("2026-09-30"));
});
