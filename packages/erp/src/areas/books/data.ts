/**
 * Books area data layer: overview summary + every report as plain JSON (shared by pages, agent reads, CSV).
 * Reports are folds over posted journal lines (domain/reports.ts); nothing here re-derives accounting rules.
 */
import type { ModuleContext, Sql } from "@one/contract";
import { accountsById, ensureSetup, getBooks, listAccounts, listTaxRates, toAccount, toBooks, type AccountRow, type Books } from "../../server/books.ts";
import { postedLines, postedLinesQuery, toPostedLine } from "../../server/ledger.ts";
import { PERM } from "../../server/permissions.ts";
import { APPROVAL_FALLBACK_DAYS } from "../people/lib.ts";
import { day, n, NotFoundError, today as todayOf, UserError } from "../../server/util.ts";
import { addDays, isIsoDay, type IsoDay } from "../../domain/dates.ts";
import { aging, AGING_BUCKETS, balanceSheet, balances, cashFlow, profitAndLoss, taxSummary, trialBalance, type AgingBucket, type OpenItem } from "../../domain/reports.ts";
import { isDebitNormal } from "../../domain/ledger.ts";
import { changePercent, previousPeriod, resolvePeriod, type Period } from "./period.ts";

export type Q = { get(k: string): string | null };

export function qFrom(searchParams: Record<string, string | string[] | undefined>): Q {
  return { get: (k) => { const v = searchParams[k]; return (Array.isArray(v) ? v[0] : v) ?? null; } };
}

export async function periodFrom(ctx: ModuleContext, books: Books, q: Q): Promise<Period> {
  const t = await todayOf(ctx);
  const from = q.get("from"), to = q.get("to");
  const key = q.get("period") ?? (from || to ? "custom" : undefined);
  return resolvePeriod(key ?? undefined, t, books.fiscalYearStartMonth, { from, to });
}

/** "as of" date for point-in-time reports: ?to= or ?asOf= or today. */
export async function asOfFrom(ctx: ModuleContext, q: Q): Promise<IsoDay> {
  const v = q.get("asOf") ?? q.get("to");
  if (v && isIsoDay(v)) return v;
  return todayOf(ctx);
}

const acctJson = (a: AccountRow) => ({ id: a.id, code: a.code, name: a.name, type: a.type });

/* ───────── overview ───────── */

export interface Todo {
  key: string;
  label: string;
  count: number;
  amount?: number;
  href: string;
  tone?: "danger" | "warning" | "accent";
}

export interface OverviewData {
  currency: string;
  today: IsoDay;
  finance: null | {
    cash: number;
    owedToYou: number;
    overdue: number;
    overdueCount: number;
    youOwe: number;
    billsDueSoon: number;
    billsDueSoonCount: number;
    /** Approved bills past their due date (base currency). */
    billsOverdue: number;
    billsOverdueCount: number;
    month: { from: IsoDay; to: IsoDay; income: number; expenses: number; profit: number };
  };
  todos: Todo[];
  mine: { expensesOpen: number; expensesRejected: number; timeOffPending: number; timeOffUpcoming: number };
  getStarted: null | { settingsReviewed: boolean; bankAccountAdded: boolean; firstInvoice: boolean; statementImported: boolean };
  findings: { id: string; kind: string; severity: string; detail: string; recordType: string; recordIds: string[]; createdAt: string }[];
}

/**
 * Overview numbers in ONE statement. Every part is independent, and each separate query costs two round trips on
 * this database (parameterized queries are described first; ~100 ms each on staging) and does not pipeline, so the
 * parts are scalar subqueries returning JSON. Pass `todayP` started before the transaction so the business-profile
 * read overlaps BEGIN (see overviewFor).
 */
export async function overviewData(sql: Sql, ctx: ModuleContext, todayP: Promise<IsoDay> = todayOf(ctx)): Promise<OverviewData> {
  const ws = ctx.workspace.id;
  const me = ctx.principal.id;
  const finance = ctx.can(PERM.financeView);
  const membersP = ctx.members();
  const t = await todayP;
  const humans = (await membersP).filter((m) => m.principal.kind === "user").map((m) => m.principal.id);
  const monthStart = `${t.slice(0, 7)}-01`;
  const soon = addDays(t, 7);
  const off = sql`null::jsonb`;
  const row = (on: boolean, q: unknown) => (on ? sql`(select to_jsonb(x) from (${q}) x)` : off);
  const rows = (on: boolean, q: unknown) => (on ? sql`(select coalesce(jsonb_agg(to_jsonb(x)), '[]'::jsonb) from (${q}) x)` : off);
  const [r] = await sql`select
    ${row(true, sql`select * from one_erp.books where workspace_id = ${ws}`)} as books,
    ${rows(finance, sql`select * from one_erp.accounts where workspace_id = ${ws} order by code`)} as accounts,
    ${rows(finance, postedLinesQuery(sql, ctx, { to: resolvePeriod("this-month", t, 1).to }))} as lines,
    ${row(finance, sql`select coalesce(sum(case when kind = 'credit_note' then -base_due else base_due end), 0) as due,
        coalesce(sum(base_due) filter (where kind = 'invoice' and due_date < ${t}), 0) as overdue,
        count(*) filter (where kind = 'invoice' and due_date < ${t}) as overdue_count
      from one_erp.invoices where workspace_id = ${ws} and status in ('issued','partially_paid') and base_due > 0`)} as ar,
    ${row(finance, sql`select coalesce(sum(base_due), 0) as due,
        coalesce(sum(base_due) filter (where due_date is not null and due_date <= ${soon}), 0) as soon,
        count(*) filter (where due_date is not null and due_date <= ${soon}) as soon_count,
        coalesce(sum(base_due) filter (where due_date is not null and due_date < ${t}), 0) as overdue,
        count(*) filter (where due_date is not null and due_date < ${t}) as overdue_count
      from one_erp.expenses where workspace_id = ${ws} and entry_id is not null and status not in ('paid','void','rejected') and base_due > 0`)} as ap,
    ${row(finance, sql`select (select count(*) from one_erp.journal_entries where workspace_id = ${ws}) as entries,
        (b.updated_at > b.setup_at + interval '1 second') as reviewed,
        (select count(*) from one_erp.bank_accounts where workspace_id = ${ws} and archived_at is null) as banks,
        (select count(*) from one_erp.invoices where workspace_id = ${ws}) as invoices,
        (select count(*) from one_erp.bank_imports where workspace_id = ${ws}) as imports
      from one_erp.books b where b.workspace_id = ${ws}`)} as started,
    ${rows(finance, sql`select * from one_erp.findings where workspace_id = ${ws} and dismissed_at is null order by created_at desc limit 20`)} as findings,
    ${row(ctx.can(PERM.invoiceView), sql`select count(*) filter (where status = 'draft') as drafts,
        count(*) filter (where status in ('issued','partially_paid') and sent_at is null) as unsent,
        count(*) filter (where status in ('issued','partially_paid') and due_date < ${t} and base_due > 0) as overdue,
        coalesce(sum(base_due) filter (where status in ('issued','partially_paid') and due_date < ${t}), 0) as overdue_amount
      from one_erp.invoices where workspace_id = ${ws} and kind = 'invoice'`)} as inv,
    ${row(ctx.can(PERM.invoiceManage), sql`select count(*) as c from one_erp.held_items where workspace_id = ${ws} and resolved_at is null`)} as held,
    ${row(ctx.can(PERM.expenseApprove), sql`select count(*) as c, coalesce(sum(base_total), 0) as amt from one_erp.expenses where workspace_id = ${ws} and status = 'submitted'`)} as ex_approve,
    ${row(ctx.can(PERM.bankReconcile), sql`select count(*) as c from one_erp.bank_lines where workspace_id = ${ws} and status = 'unmatched'`)} as bank,
    ${row(ctx.can(PERM.inventoryView), sql`select count(*) as c from (
        select i.id from one_erp.items i left join one_erp.stock_levels l on l.workspace_id = i.workspace_id and l.item_id = i.id
        where i.workspace_id = ${ws} and i.archived_at is null and i.kind = 'stock' and i.reorder_point is not null
        group by i.id, i.reorder_point having coalesce(sum(l.on_hand), 0) <= i.reorder_point) y`)} as low,
    ${row(true, sql`select count(*) as c from one_erp.timeoff_requests r join one_erp.people pe on pe.id = r.person_id and pe.workspace_id = r.workspace_id
        left join one_erp.people mgr on mgr.id = pe.manager_id and mgr.workspace_id = pe.workspace_id
      where r.workspace_id = ${ws} and r.status = 'pending' and pe.principal_id is distinct from ${me}
        and (mgr.principal_id = ${me} or (${ctx.can(PERM.timeoffApprove)} and (mgr.principal_id is null or mgr.principal_id <> all(${humans}::uuid[])
          or r.created_at < now() - make_interval(days => ${APPROVAL_FALLBACK_DAYS}))))`)} as to_approve,
    ${row(true, sql`select count(*) filter (where status in ('draft','submitted')) as open, count(*) filter (where status = 'rejected') as rejected
      from one_erp.expenses where workspace_id = ${ws} and (submitted_by = ${me} or created_by = ${me})`)} as ex,
    ${row(true, sql`select count(*) filter (where r.status = 'pending') as pending,
        count(*) filter (where r.status = 'approved' and r.end_date >= ${t}) as upcoming
      from one_erp.timeoff_requests r join one_erp.people p on p.id = r.person_id and p.workspace_id = r.workspace_id
      where r.workspace_id = ${ws} and p.principal_id = ${me}`)} as to_mine`;
  type J = Record<string, unknown> | null;
  if (!r?.books) {
    // first visit before activation finished: set up, then read again (once)
    await ensureSetup(sql, ctx);
    return overviewData(sql, ctx, Promise.resolve(t));
  }
  const books = toBooks(r.books as Record<string, unknown>);
  const accounts = (r.accounts as Record<string, unknown>[] | null)?.map(toAccount) ?? null;
  const lines = (r.lines as Record<string, unknown>[] | null)?.map(toPostedLine) ?? null;
  const [ar, ap, started, inv, exApprove, bank, low, toApprove, ex, to, held] = [r.ar, r.ap, r.started, r.inv, r.ex_approve, r.bank, r.low, r.to_approve, r.ex, r.to_mine, r.held] as J[];
  const fr = r.findings as Record<string, unknown>[] | null;

  const todos: Todo[] = [];
  let fin: OverviewData["finance"] = null;
  let getStarted: OverviewData["getStarted"] = null;
  let findings: OverviewData["findings"] = [];

  if (finance && accounts && lines) {
    const period = resolvePeriod("this-month", t, books.fiscalYearStartMonth);
    const bal = balances(accounts, lines, null, t);
    const cash = bal.filter((b) => b.account.subtype === "bank" || b.account.subtype === "cash").reduce((s, b) => s + b.balance, 0);
    const pl = profitAndLoss(accounts, lines, monthStart, period.to);
    fin = {
      cash,
      owedToYou: n(ar?.due),
      overdue: n(ar?.overdue),
      overdueCount: n(ar?.overdue_count),
      youOwe: n(ap?.due),
      billsDueSoon: n(ap?.soon),
      billsDueSoonCount: n(ap?.soon_count),
      billsOverdue: n(ap?.overdue),
      billsOverdueCount: n(ap?.overdue_count),
      month: { from: monthStart, to: period.to, income: pl.income.total, expenses: pl.costOfSales.total + pl.expenses.total, profit: pl.netProfit },
    };
    if (n(started?.entries) === 0) {
      const s = started;
      getStarted = { settingsReviewed: Boolean(s?.reviewed), bankAccountAdded: n(s?.banks) > 1, firstInvoice: n(s?.invoices) > 0, statementImported: n(s?.imports) > 0 };
    }
    findings = (fr ?? []).map((r) => ({ id: String(r.id), kind: String(r.kind), severity: String(r.severity), detail: String(r.detail), recordType: String(r.record_type), recordIds: ((r.record_ids as string[]) ?? []).map(String), createdAt: new Date(String(r.created_at)).toISOString() }));
  }

  // Bills past their due date (finance only); the expenses Unpaid tab lists them, overdue ones flagged.
  if (fin?.billsOverdueCount) todos.push({ key: "bills_overdue", label: fin.billsOverdueCount === 1 ? "Overdue bill to pay" : "Overdue bills to pay", count: fin.billsOverdueCount, amount: fin.billsOverdue, href: ctx.href("expenses") + "?status=unpaid", tone: "danger" });

  if (inv) {
    // Two to-dos, each matching the invoices tab it opens: drafts (Drafts tab) and issued-but-never-sent (Unpaid tab).
    const drafts = n(inv.drafts), unsent = n(inv.unsent);
    if (drafts) todos.push({ key: "invoices_to_send", label: drafts === 1 ? "Draft invoice to finish" : "Draft invoices to finish", count: drafts, href: ctx.href("invoices") + "?status=draft", tone: "accent" });
    if (unsent) todos.push({ key: "invoices_unsent", label: unsent === 1 ? "Invoice not emailed yet" : "Invoices not emailed yet", count: unsent, href: ctx.href("invoices") + "?status=unpaid", tone: "accent" });
    if (n(inv.overdue)) todos.push({ key: "invoices_overdue", label: n(inv.overdue) === 1 ? "Overdue invoice" : "Overdue invoices", count: n(inv.overdue), amount: n(inv.overdue_amount), href: ctx.href("invoices") + "?status=overdue", tone: "danger" });
  }
  // Won deals that arrived while Operations was off (same count and review screen as the Invoices notice).
  if (n(held?.c)) todos.push({ key: "held_items", label: n(held?.c) === 1 ? "Won deal to review (arrived while off)" : "Won deals to review (arrived while off)", count: n(held?.c), href: ctx.href("invoices", "held"), tone: "warning" });
  if (n(exApprove?.c)) todos.push({ key: "expenses_to_approve", label: n(exApprove?.c) === 1 ? "Expense to approve" : "Expenses to approve", count: n(exApprove?.c), amount: n(exApprove?.amt), href: ctx.href("expenses") + "?status=submitted", tone: "warning" });
  if (n(bank?.c)) todos.push({ key: "bank_lines", label: n(bank?.c) === 1 ? "Bank line to review" : "Bank lines to review", count: n(bank?.c), href: ctx.href("bank"), tone: "warning" });
  if (n(low?.c)) todos.push({ key: "low_stock", label: n(low?.c) === 1 ? "Item low on stock" : "Items low on stock", count: n(low?.c), href: ctx.href("inventory"), tone: "warning" });
  if (n(toApprove?.c)) todos.push({ key: "timeoff_to_approve", label: n(toApprove?.c) === 1 ? "Time off request to approve" : "Time off requests to approve", count: n(toApprove?.c), href: ctx.href("people", "time-off"), tone: "warning" });

  const mine = { expensesOpen: n(ex?.open), expensesRejected: n(ex?.rejected), timeOffPending: n(to?.pending), timeOffUpcoming: n(to?.upcoming) };
  if (!finance) {
    if (mine.expensesRejected) todos.push({ key: "my_expenses_rejected", label: mine.expensesRejected === 1 ? "Your expense needs changes" : "Your expenses need changes", count: mine.expensesRejected, href: ctx.href("expenses") + "?status=rejected", tone: "danger" });
    if (mine.expensesOpen) todos.push({ key: "my_expenses_open", label: "Your expenses in progress", count: mine.expensesOpen, href: ctx.href("expenses"), tone: "accent" });
    if (mine.timeOffPending) todos.push({ key: "my_timeoff_pending", label: "Your time off waiting for approval", count: mine.timeOffPending, href: ctx.href("people", "time-off"), tone: "accent" });
  }

  return { currency: books.baseCurrency, today: t, finance: fin, todos, mine, getStarted, findings };
}

/** Overview in one transaction, with the business-profile read (for "today") overlapping the transaction start. */
export function overviewFor(ctx: ModuleContext): Promise<OverviewData> {
  const todayP = todayOf(ctx);
  todayP.catch(() => {}); // awaited inside overviewData; this keeps a failed BEGIN from leaving it unhandled
  return ctx.db.tx((sql) => overviewData(sql, ctx, todayP));
}

/* ───────── reports ───────── */

export const REPORTS = {
  "profit-and-loss": "Profit and loss",
  "balance-sheet": "Balance sheet",
  "cash-flow": "Cash flow",
  "trial-balance": "Trial balance",
  aging: "Who owes what",
  tax: "Tax summary",
  journal: "Journal",
} as const;
export type ReportKey = keyof typeof REPORTS;
export const isReport = (k: string): k is ReportKey => k in REPORTS;

export interface AmountRow {
  account: { id: string; code: string; name: string; type: string };
  amount: number;
  previous?: number;
  change?: number | null;
}

export async function pnlReport(sql: Sql, ctx: ModuleContext, q: Q) {
  const books = await getBooks(sql, ctx);
  const p = await periodFrom(ctx, books, q);
  const compare = q.get("compare") === "1" || q.get("compare") === "true" || q.get("compare") === "on";
  const prev = compare ? previousPeriod(p) : null;
  const accounts = await listAccounts(sql, ctx, { includeArchived: true });
  const lines = await postedLines(sql, ctx, { from: prev ? prev.from : p.from, to: p.to });
  const cur = profitAndLoss(accounts, lines, p.from, p.to);
  const old = prev ? profitAndLoss(accounts, lines, prev.from, prev.to) : null;
  const sec = (k: "income" | "costOfSales" | "expenses"): AmountRow[] => {
    const ids = new Set([...cur[k].rows.map((r) => r.account.id), ...(old ? old[k].rows.map((r) => r.account.id) : [])]);
    const byId = new Map(accounts.map((a) => [a.id, a]));
    return [...ids].map((id) => {
      const amount = cur[k].rows.find((r) => r.account.id === id)?.amount ?? 0;
      const previous = old ? (old[k].rows.find((r) => r.account.id === id)?.amount ?? 0) : undefined;
      return { account: acctJson(byId.get(id)!), amount, ...(old ? { previous, change: changePercent(amount, previous!) } : {}) };
    }).sort((a, b) => a.account.code.localeCompare(b.account.code));
  };
  const tot = (a: number, b: number | undefined) => (old ? { amount: a, previous: b!, change: changePercent(a, b!) } : { amount: a });
  return {
    report: "profit-and-loss" as const,
    currency: books.baseCurrency,
    period: p,
    previousPeriod: prev,
    income: { rows: sec("income"), total: tot(cur.income.total, old?.income.total) },
    costOfSales: { rows: sec("costOfSales"), total: tot(cur.costOfSales.total, old?.costOfSales.total) },
    grossProfit: tot(cur.grossProfit, old?.grossProfit),
    expenses: { rows: sec("expenses"), total: tot(cur.expenses.total, old?.expenses.total) },
    netProfit: tot(cur.netProfit, old?.netProfit),
  };
}

export async function balanceSheetReport(sql: Sql, ctx: ModuleContext, q: Q) {
  const books = await getBooks(sql, ctx);
  const asOf = await asOfFrom(ctx, q);
  const accounts = await listAccounts(sql, ctx, { includeArchived: true });
  const lines = await postedLines(sql, ctx, { to: asOf });
  const bs = balanceSheet(accounts, lines, asOf, books.fiscalYearStartMonth);
  const rows = (s: { rows: { account: AccountRow | { id: string; code: string; name: string; type: string } ; amount: number }[] }) => s.rows.map((r) => ({ account: acctJson(r.account as AccountRow), amount: r.amount }));
  return {
    report: "balance-sheet" as const,
    currency: books.baseCurrency,
    asOf,
    assets: { rows: rows(bs.assets), total: bs.assets.total },
    liabilities: { rows: rows(bs.liabilities), total: bs.liabilities.total },
    equity: { rows: rows(bs.equity), total: bs.equity.total },
    retainedEarnings: bs.retainedEarnings,
    currentYearEarnings: bs.currentYearEarnings,
    totalEquity: bs.totalEquity,
    liabilitiesAndEquity: bs.liabilities.total + bs.totalEquity,
    balanced: bs.imbalance === 0,
  };
}

export async function cashFlowReport(sql: Sql, ctx: ModuleContext, q: Q) {
  const books = await getBooks(sql, ctx);
  const p = await periodFrom(ctx, books, q);
  const accounts = await listAccounts(sql, ctx, { includeArchived: true });
  const lines = await postedLines(sql, ctx, { to: p.to });
  const cf = cashFlow(accounts, lines, p.from, p.to);
  return { report: "cash-flow" as const, currency: books.baseCurrency, period: p, opening: cf.opening, operating: cf.byCategory.operating, investing: cf.byCategory.investing, financing: cf.byCategory.financing, net: cf.net, closing: cf.closing };
}

export async function trialBalanceReport(sql: Sql, ctx: ModuleContext, q: Q) {
  const books = await getBooks(sql, ctx);
  const asOf = await asOfFrom(ctx, q);
  const accounts = await listAccounts(sql, ctx, { includeArchived: true });
  const lines = await postedLines(sql, ctx, { to: asOf });
  const tb = trialBalance(accounts, lines, asOf);
  return {
    report: "trial-balance" as const,
    currency: books.baseCurrency,
    asOf,
    rows: tb.rows.map((r) => {
      const net = r.debit - r.credit;
      return { account: acctJson(r.account as AccountRow), debit: net > 0 ? net : 0, credit: net < 0 ? -net : 0 };
    }),
    totalDebit: tb.totalDebit,
    totalCredit: tb.totalCredit,
    balanced: tb.totalDebit === tb.totalCredit,
  };
}

export async function agingReport(sql: Sql, ctx: ModuleContext, q: Q) {
  const books = await getBooks(sql, ctx);
  const asOf = await asOfFrom(ctx, q);
  const ws = ctx.workspace.id;
  const inv = await sql`select id, party_id, kind, coalesce(due_date, issue_date) as due, base_due from one_erp.invoices
    where workspace_id = ${ws} and status in ('issued','partially_paid') and base_due > 0 and party_id is not null and issue_date <= ${asOf}`;
  const exp = await sql`select id, party_id, coalesce(due_date, day) as due, base_due from one_erp.expenses
    where workspace_id = ${ws} and entry_id is not null and status not in ('paid','void','rejected') and base_due > 0 and day <= ${asOf}`;
  const parties = new Map((await sql`select id, name from one_erp.parties where workspace_id = ${ws}`).map((r) => [String(r.id), String(r.name)]));
  const recvItems: OpenItem[] = inv.map((r) => ({ id: String(r.id), partyId: String(r.party_id), dueDate: day(r.due), amount: r.kind === "credit_note" ? -n(r.base_due) : n(r.base_due) }));
  const payItems: OpenItem[] = exp.map((r) => ({ id: String(r.id), partyId: r.party_id ? String(r.party_id) : "none", dueDate: day(r.due), amount: n(r.base_due) }));
  const shape = (a: ReturnType<typeof aging>) => ({
    rows: a.rows.map((r) => ({ partyId: r.partyId === "none" ? null : r.partyId, party: parties.get(r.partyId) ?? "No supplier", buckets: r.buckets, total: r.total })),
    totals: a.totals,
    total: a.total,
  });
  return { report: "aging" as const, currency: books.baseCurrency, asOf, buckets: AGING_BUCKETS as readonly AgingBucket[], receivables: shape(aging(recvItems, asOf)), payables: shape(aging(payItems, asOf)) };
}

export async function taxReport(sql: Sql, ctx: ModuleContext, q: Q) {
  const books = await getBooks(sql, ctx);
  const p = await periodFrom(ctx, books, q);
  const rates = new Map((await listTaxRates(sql, ctx, { includeArchived: true })).map((t) => [t.id, t]));
  const lines = await postedLines(sql, ctx, { from: p.from, to: p.to });
  const rows = taxSummary(lines, p.from, p.to).map((r) => {
    const rate = rates.get(r.taxRateId);
    const comp = rate?.components.find((c) => c.id === r.taxComponentId);
    const name = rate ? (rate.components.length > 1 ? `${rate.name}: ${comp?.name ?? r.taxComponentId}` : rate.name) : "Removed tax rate";
    return { name, ratePercent: comp?.ratePercent ?? null, ...r };
  }).sort((a, b) => a.name.localeCompare(b.name));
  const sum = (k: "collected" | "paid" | "net") => rows.reduce((s, r) => s + r[k], 0);
  return { report: "tax" as const, currency: books.baseCurrency, period: p, rows, collected: sum("collected"), paid: sum("paid"), net: sum("net") };
}

const SOURCE_LABEL: Record<string, string> = {
  manual: "Journal entry", invoice: "Invoice", credit_note: "Credit note", payment: "Payment", expense: "Expense", bank: "Bank",
  stock: "Stock", payroll: "Payroll", fx: "Exchange", opening: "Opening balance",
};
export const sourceLabel = (s: string) => SOURCE_LABEL[s] ?? s;

export async function journalReport(sql: Sql, ctx: ModuleContext, q: Q) {
  const books = await getBooks(sql, ctx);
  const p = await periodFrom(ctx, books, q);
  const source = q.get("source");
  const rows = await sql`select e.id, e.number, e.day, e.source_type, e.source_id, e.memo, e.reversed_by, e.reverses_id, coalesce(sum(l.debit), 0) as total
    from one_erp.journal_entries e join one_erp.journal_lines l on l.entry_id = e.id and l.workspace_id = e.workspace_id
    where e.workspace_id = ${ctx.workspace.id} and e.day >= ${p.from} and e.day <= ${p.to}
    ${source ? sql`and e.source_type = ${source}` : sql``}
    group by e.id order by e.day desc, e.number desc limit 500`;
  return {
    report: "journal" as const,
    currency: books.baseCurrency,
    period: p,
    entries: rows.map((r) => ({ id: String(r.id), number: n(r.number), date: day(r.day), source: String(r.source_type), sourceId: (r.source_id as string | null) ?? null, memo: String(r.memo ?? ""), total: n(r.total), reversed: r.reversed_by != null, reversesId: (r.reverses_id as string | null) ?? null })),
  };
}

export async function entryDetail(sql: Sql, ctx: ModuleContext, entryId: string) {
  const books = await getBooks(sql, ctx);
  const [e] = await sql`select * from one_erp.journal_entries where workspace_id = ${ctx.workspace.id} and id = ${entryId}`;
  if (!e) throw new NotFoundError("Journal entry");
  const accts = await accountsById(sql, ctx);
  const lines = await sql`select l.*, p.name as party_name from one_erp.journal_lines l left join one_erp.parties p on p.id = l.party_id
    where l.workspace_id = ${ctx.workspace.id} and l.entry_id = ${entryId} order by l.debit desc, l.credit desc`;
  const [rv] = e.reversed_by ? await sql`select number from one_erp.journal_entries where workspace_id = ${ctx.workspace.id} and id = ${e.reversed_by}` : [];
  const [rs] = e.reverses_id ? await sql`select number from one_erp.journal_entries where workspace_id = ${ctx.workspace.id} and id = ${e.reverses_id}` : [];
  return {
    currency: books.baseCurrency,
    id: String(e.id),
    number: n(e.number),
    date: day(e.day),
    source: String(e.source_type),
    sourceId: (e.source_id as string | null) ?? null,
    memo: String(e.memo ?? ""),
    reversedBy: e.reversed_by ? { id: String(e.reversed_by), number: n(rv?.number) } : null,
    reverses: e.reverses_id ? { id: String(e.reverses_id), number: n(rs?.number) } : null,
    lines: lines.map((l) => {
      const a = accts.get(String(l.account_id));
      return { account: a ? acctJson(a) : { id: String(l.account_id), code: "", name: "Unknown account", type: "" }, debit: n(l.debit), credit: n(l.credit), party: (l.party_name as string | null) ?? null, memo: String(l.memo ?? ""), currency: (l.currency as string | null) ?? null, amountDoc: l.amount_doc == null ? null : n(l.amount_doc) };
    }),
  };
}

export async function ledgerReport(sql: Sql, ctx: ModuleContext, accountId: string, q: Q) {
  const books = await getBooks(sql, ctx);
  const accts = await accountsById(sql, ctx);
  const a = accts.get(accountId);
  if (!a) throw new NotFoundError("Account");
  const p = await periodFrom(ctx, books, q);
  const sign = isDebitNormal(a.type) ? 1 : -1;
  const [ob] = await sql`select coalesce(sum(debit - credit), 0) as net from one_erp.journal_lines where workspace_id = ${ctx.workspace.id} and account_id = ${accountId} and day < ${p.from}`;
  const opening = sign * n(ob?.net);
  const rows = await sql`select l.id, l.entry_id, l.day, l.debit, l.credit, l.memo as line_memo, e.number, e.memo, e.source_type, p.name as party_name
    from one_erp.journal_lines l join one_erp.journal_entries e on e.id = l.entry_id and e.workspace_id = l.workspace_id
    left join one_erp.parties p on p.id = l.party_id
    where l.workspace_id = ${ctx.workspace.id} and l.account_id = ${accountId} and l.day >= ${p.from} and l.day <= ${p.to}
    order by l.day, e.number, l.id limit 2000`;
  let running = opening;
  const lines = rows.map((r) => {
    running += sign * (n(r.debit) - n(r.credit));
    return { entryId: String(r.entry_id), number: n(r.number), date: day(r.day), description: String(r.line_memo || r.memo || sourceLabel(String(r.source_type))), party: (r.party_name as string | null) ?? null, source: String(r.source_type), debit: n(r.debit), credit: n(r.credit), balance: running };
  });
  const [{ c }] = (await sql`select count(*) as c from one_erp.journal_lines where workspace_id = ${ctx.workspace.id} and account_id = ${accountId}`) as [{ c: string }];
  return { report: "account" as const, currency: books.baseCurrency, account: { ...acctJson(a), subtype: a.subtype, isSystem: a.isSystem, archived: !!a.archived, description: a.description, cashFlowCategory: a.cashFlowCategory ?? null, hasPostings: n(c) > 0 }, period: p, opening, closing: running, lines };
}

export async function runReport(sql: Sql, ctx: ModuleContext, key: string, q: Q) {
  switch (key) {
    case "profit-and-loss": return pnlReport(sql, ctx, q);
    case "balance-sheet": return balanceSheetReport(sql, ctx, q);
    case "cash-flow": return cashFlowReport(sql, ctx, q);
    case "trial-balance": return trialBalanceReport(sql, ctx, q);
    case "aging": return agingReport(sql, ctx, q);
    case "tax": return taxReport(sql, ctx, q);
    case "journal": return journalReport(sql, ctx, q);
    default: throw new UserError(`Unknown report. Pick one of: ${Object.keys(REPORTS).join(", ")}`);
  }
}

/* ───────── accounts / settings data ───────── */

/** Books plus "anything posted yet" in one statement (the settings page; two statements cost ~2 round trips more). */
export async function booksWithPostings(sql: Sql, ctx: ModuleContext): Promise<{ b: Books; posted: boolean }> {
  const [r] = await sql`select (select to_jsonb(b) from one_erp.books b where b.workspace_id = ${ctx.workspace.id}) as books,
    exists(select 1 from one_erp.journal_entries where workspace_id = ${ctx.workspace.id}) as posted`;
  return { b: r?.books ? toBooks(r.books as Record<string, unknown>) : await getBooks(sql, ctx), posted: Boolean(r?.posted) };
}

export async function hasPostings(sql: Sql, ctx: ModuleContext): Promise<boolean> {
  const [r] = await sql`select exists(select 1 from one_erp.journal_entries where workspace_id = ${ctx.workspace.id}) as e`;
  return Boolean(r?.e);
}

export async function accountsWithBalances(sql: Sql, ctx: ModuleContext, includeArchived: boolean) {
  const accounts = await listAccounts(sql, ctx, { includeArchived });
  const rows = await sql`select account_id, coalesce(sum(debit), 0) as d, coalesce(sum(credit), 0) as c, count(*) as k
    from one_erp.journal_lines where workspace_id = ${ctx.workspace.id} group by account_id`;
  const by = new Map(rows.map((r) => [String(r.account_id), { d: n(r.d), c: n(r.c), k: n(r.k) }]));
  return accounts.map((a) => {
    const b = by.get(a.id) ?? { d: 0, c: 0, k: 0 };
    return { ...a, balance: isDebitNormal(a.type) ? b.d - b.c : b.c - b.d, lines: b.k };
  });
}

export async function fxRates(sql: Sql, ctx: ModuleContext) {
  const rows = await sql`select id, currency, day, rate::text as rate from one_erp.fx_rates where workspace_id = ${ctx.workspace.id} order by currency, day desc limit 500`;
  return rows.map((r) => ({ id: String(r.id), currency: String(r.currency), date: day(r.day), rate: String(r.rate).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "") }));
}

