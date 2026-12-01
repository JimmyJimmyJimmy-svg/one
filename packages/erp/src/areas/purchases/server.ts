/**
 * Purchases + bank data layer: expenses/bills (load, visibility, save, post, pay, void) and bank accounts/lines
 * (balances, import, suggestions, match/create/transfer/undo). All money posts through the shared core.
 */
import type { ModuleContext, Sql } from "@one/contract";
import { getBooks, toBooks, assertOpen, claimNumber, resolveRate, systemAccounts, taxRatesById, type Books } from "../../server/books.ts";
import { assertIssuable, ensureParty, loadLines, normaliseLines, saveLines, toDomainLines, type LineIn } from "../../server/documents.ts";
import { postEntry, reverseEntry } from "../../server/ledger.ts";
import { recordPayment, voidPayment } from "../../server/payments.ts";
import { PERM } from "../../server/permissions.ts";
import { bool, currencyField, dateField, day, dayOrNull, id as idField, idOrNull, json, listWith, moneyField, n, NotFoundError, str, today, UserError, type Input } from "../../server/util.ts";
import { postBankLine, postPurchaseDocument, postTransfer, type BankSplit } from "../../domain/posting.ts";
import { MoneyError } from "../../domain/money.ts";
import { LedgerError } from "../../domain/ledger.ts";
import { addDays, type IsoDay } from "../../domain/dates.ts";
import { transition, TransitionError, EXPENSE, BANK_LINE, type ExpenseAction, type ExpenseStatus, type BankLineAction, type BankLineStatus } from "../../domain/workflow.ts";
import { firstMatchingRule, suggestFromHistory, suggestMatches, type BankLineView, type BankRule, type HistorySuggestion, type MatchCandidate, type MatchSuggestion } from "../../domain/reconcile.ts";
import { money } from "../../ui/fmt.ts";
import { closingBalance, historyFromRows, tabStatuses, type ExpenseTab, type HistoryRow } from "./logic.ts";

/* ───────── errors ───────── */

/** Domain errors (money, ledger, status) become messages the user can act on. */
export async function friendly<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof MoneyError || e instanceof LedgerError || e instanceof TransitionError) throw new UserError(e.message);
    throw e;
  }
}

export function step(from: ExpenseStatus, action: ExpenseAction): ExpenseStatus {
  try {
    return transition(EXPENSE, from, action);
  } catch (e) {
    if (e instanceof TransitionError) throw new UserError(`This expense can't be changed that way now (${e.message.toLowerCase()}).`);
    throw e;
  }
}

/* ───────── expenses ───────── */

export interface ExpenseRow {
  id: string;
  number: string | null;
  partyId: string | null;
  partyName: string | null;
  day: IsoDay;
  dueDate: IsoDay | null;
  currency: string;
  fxRate: string;
  pricesIncludeTax: boolean;
  status: ExpenseStatus;
  description: string;
  reference: string;
  subtotal: number;
  taxTotal: number;
  total: number;
  amountDue: number;
  baseTotal: number;
  baseDue: number;
  paidFromAccountId: string | null;
  poId: string | null;
  receiptFileIds: string[];
  submittedBy: string | null;
  approvedBy: string | null;
  rejectedReason: string | null;
  entryId: string | null;
  createdAt: string;
}

export function toExpense(r: Record<string, unknown>): ExpenseRow {
  return {
    id: String(r.id),
    number: (r.number as string | null) ?? null,
    partyId: (r.party_id as string | null) ?? null,
    partyName: (r.party_name as string | null) ?? null,
    day: day(r.day),
    dueDate: dayOrNull(r.due_date),
    currency: String(r.currency),
    fxRate: String(r.fx_rate),
    pricesIncludeTax: Boolean(r.prices_include_tax),
    status: r.status as ExpenseStatus,
    description: String(r.description ?? ""),
    reference: String(r.reference ?? ""),
    subtotal: n(r.subtotal),
    taxTotal: n(r.tax_total),
    total: n(r.total),
    amountDue: n(r.amount_due),
    baseTotal: n(r.base_total),
    baseDue: n(r.base_due),
    paidFromAccountId: (r.paid_from_account_id as string | null) ?? null,
    poId: (r.po_id as string | null) ?? null,
    receiptFileIds: ((r.receipt_file_ids as string[] | null) ?? []).map(String),
    submittedBy: (r.submitted_by as string | null) ?? null,
    approvedBy: (r.approved_by as string | null) ?? null,
    rejectedReason: (r.rejected_reason as string | null) ?? null,
    entryId: (r.entry_id as string | null) ?? null,
    createdAt: new Date(r.created_at as string).toISOString(),
  };
}

export const canSeeAll = (ctx: ModuleContext) => ctx.can(PERM.expenseManage) || ctx.can(PERM.expenseApprove);

export async function getExpense(sql: Sql, ctx: ModuleContext, expenseId: string, opts: { lock?: boolean } = {}): Promise<ExpenseRow> {
  const [r] = opts.lock
    ? await sql`select e.*, (select name from one_erp.parties p where p.id = e.party_id) as party_name from one_erp.expenses e
        where e.workspace_id = ${ctx.workspace.id} and e.id = ${expenseId} for update`
    : await sql`select e.*, p.name as party_name from one_erp.expenses e left join one_erp.parties p on p.id = e.party_id
        where e.workspace_id = ${ctx.workspace.id} and e.id = ${expenseId}`;
  if (!r) throw new NotFoundError("Expense");
  const e = toExpense(r);
  // members only ever see their own expenses (not found, so ids don't leak)
  if (!canSeeAll(ctx) && e.submittedBy !== ctx.principal.id) throw new NotFoundError("Expense");
  return e;
}

export function isOwn(ctx: ModuleContext, e: ExpenseRow) {
  return e.submittedBy === ctx.principal.id;
}

export function canEditExpense(ctx: ModuleContext, e: ExpenseRow) {
  return ["draft", "rejected"].includes(e.status) && (ctx.can(PERM.expenseManage) || (isOwn(ctx, e) && ctx.can(PERM.expenseSubmit)));
}

/**
 * Nobody approves their own expense. Only exception: the workspace has exactly one human member (then it is
 * allowed and audit-logged as self-approved).
 */
export async function mayApprove(ctx: ModuleContext, e: ExpenseRow): Promise<boolean> {
  if (!ctx.can(PERM.expenseApprove)) return false;
  if (e.submittedBy !== ctx.principal.id) return true;
  const humans = (await ctx.members()).filter((m) => m.principal.kind === "user");
  return humans.length === 1 && humans[0]!.principal.id === ctx.principal.id;
}

/** Party / tax rate ids from forms and agents must belong to this workspace. */
export async function assertParty(sql: Sql, ctx: ModuleContext, partyId: string | null | undefined, field = "partyId"): Promise<void> {
  if (!partyId) return;
  const [p] = await sql`select 1 from one_erp.parties where workspace_id = ${ctx.workspace.id} and id = ${partyId}`;
  if (!p) throw new UserError("That contact doesn't exist", [{ path: field, message: "Not found" }]);
}
export async function assertTaxRate(sql: Sql, ctx: ModuleContext, taxRateId: string | null | undefined, field = "taxRateId"): Promise<void> {
  if (!taxRateId) return;
  const [t] = await sql`select 1 from one_erp.tax_rates where workspace_id = ${ctx.workspace.id} and id = ${taxRateId}`;
  if (!t) throw new UserError("That tax rate doesn't exist", [{ path: field, message: "Not found" }]);
}

/**
 * When a bill made from a purchase order is voided, recompute the PO lines' billed quantities from every
 * non-void bill of that PO (bill lines carry the PO quantities; matched by item, else by description, in order).
 */
export async function recomputePoBilled(sql: Sql, ctx: ModuleContext, poId: string): Promise<void> {
  const poLines = await sql`select id, item_id, description, quantity from one_erp.purchase_order_lines where workspace_id = ${ctx.workspace.id} and po_id = ${poId} order by position for update`;
  const billed = await sql`select l.item_id, l.description, l.quantity from one_erp.expense_lines l join one_erp.expenses e on e.id = l.expense_id
    where e.workspace_id = ${ctx.workspace.id} and e.po_id = ${poId} and e.status <> 'void'`;
  const pool = billed.map((b) => ({ item: (b.item_id as string | null) ?? null, desc: String(b.description ?? "").trim().toLowerCase(), qty: Number(b.quantity) }));
  for (const pl of poLines) {
    const item = (pl.item_id as string | null) ?? null;
    const desc = String(pl.description ?? "").trim().toLowerCase();
    let want = Number(pl.quantity);
    let got = 0;
    for (const b of pool) {
      if (want <= 0) break;
      if (b.qty <= 0 || (item ? b.item !== item : b.item !== null || b.desc !== desc)) continue;
      const take = Math.min(b.qty, want);
      b.qty -= take; want -= take; got += take;
    }
    await sql`update one_erp.purchase_order_lines set quantity_billed = ${String(Math.round(got * 10000) / 10000)} where workspace_id = ${ctx.workspace.id} and id = ${pl.id}`;
  }
}

/** People who approve expenses: owners and admins (users). Custom roles with the approve permission are not listed by core. */
export async function approverIds(ctx: ModuleContext): Promise<string[]> {
  const ms = await ctx.members();
  return ms.filter((m) => m.principal.kind === "user" && ["owner", "admin"].includes(m.roleId)).map((m) => m.principal.id);
}

async function accountByCode(sql: Sql, ctx: ModuleContext, code: string): Promise<string | null> {
  const [r] = await sql`select id from one_erp.accounts where workspace_id = ${ctx.workspace.id} and code = ${code} and archived_at is null`;
  return r ? String(r.id) : null;
}

/** Default account for expense lines without one: "Other expenses", else the first expense account. */
export async function defaultExpenseAccount(sql: Sql, ctx: ModuleContext): Promise<string> {
  const other = await accountByCode(sql, ctx, "7900");
  if (other) return other;
  const [r] = await sql`select id from one_erp.accounts where workspace_id = ${ctx.workspace.id} and type = 'expense' and subtype = 'other' and archived_at is null order by code limit 1`;
  if (!r) throw new UserError("Add an expense account in Accounts first.");
  return String(r.id);
}

export async function assertMoneyAccount(sql: Sql, ctx: ModuleContext, accountId: string, field = "paidFrom"): Promise<{ subtype: string; name: string }> {
  const [a] = await sql`select subtype, name from one_erp.accounts where workspace_id = ${ctx.workspace.id} and id = ${accountId} and archived_at is null`;
  if (!a || !["bank", "cash"].includes(String(a.subtype))) throw new UserError("Pick the bank or cash account the money came from", [{ path: field, message: "Invalid" }]);
  return { subtype: String(a.subtype), name: String(a.name) };
}

export interface ExpenseFields {
  partyId: string | null;
  day: IsoDay;
  dueDate: IsoDay | null;
  paidFromAccountId: string | null;
  currency: string;
  fxRate: string | null;
  description: string;
  reference: string;
  lines: LineIn[];
  pricesIncludeTax: boolean;
}

/**
 * Read the expense form / agent JSON. Supplier: partyId, or supplierName (found or added). Payment: paidFrom =
 * "later" (a bill, due date from dueDate or terms) or a bank/cash account id (paid now). Lines: `lines` JSON, or a
 * one-line shortcut for agents: amount + accountId? + taxRateId?.
 */
export async function readExpenseFields(sql: Sql, ctx: ModuleContext, i: Input, books: Books, current?: ExpenseRow): Promise<ExpenseFields> {
  let partyId = idOrNull(i, "partyId");
  const supplierName = str(i, "supplierName", { max: 200 });
  if (partyId) {
    const [p] = await sql`select id from one_erp.parties where workspace_id = ${ctx.workspace.id} and id = ${partyId}`;
    if (!p) throw new UserError("Supplier not found", [{ path: "partyId", message: "Not found" }]);
  } else if (supplierName) {
    partyId = (await ensureParty(sql, ctx, { name: supplierName, kind: "supplier" })).id;
  } else partyId = current?.partyId ?? null;
  const d = dateField(i, "day", { label: "Date" }) ?? current?.day ?? (await today(ctx));
  const currency = currencyField(i, "currency", current?.currency ?? books.baseCurrency);
  const paidFrom = str(i, "paidFrom");
  let dueDate = dateField(i, "dueDate", { label: "Due date" });
  let paidFromAccountId: string | null = idOrNull(i, "paidFromAccountId");
  const isBill = paidFrom === "later" ? true
    : paidFrom ? false
    : dueDate !== null ? true
    : paidFromAccountId ? false
    : current ? current.dueDate !== null
    : false;
  if (isBill) {
    paidFromAccountId = null;
    if (!dueDate) {
      let terms = books.paymentTermsDays;
      if (partyId) {
        const [p] = await sql`select payment_terms_days from one_erp.parties where workspace_id = ${ctx.workspace.id} and id = ${partyId}`;
        if (p?.payment_terms_days != null) terms = n(p.payment_terms_days);
      }
      dueDate = current?.dueDate ?? addDays(d, terms);
    }
  } else {
    dueDate = null;
    if (paidFrom) paidFromAccountId = idField(i, "paidFrom", { label: "Paid from" });
    if (!paidFromAccountId) paidFromAccountId = current?.paidFromAccountId ?? (await systemAccounts(sql, ctx)).bank;
    await assertMoneyAccount(sql, ctx, paidFromAccountId);
  }
  const defaultAcct = await defaultExpenseAccount(sql, ctx);
  let lines: LineIn[];
  const rawLines = json<unknown>(i, "lines", null);
  if (Array.isArray(rawLines) && rawLines.length) lines = normaliseLines(rawLines, defaultAcct);
  else if (i.amount !== undefined || i.amountCents !== undefined) {
    const amount = moneyField(i, "amount", currency, { required: true, label: "Amount" })!;
    lines = [{ description: str(i, "description", { max: 2000 }) || "Expense", quantity: 1, unitPrice: amount, taxRateId: idOrNull(i, "taxRateId"), accountId: idOrNull(i, "accountId") ?? defaultAcct }];
  } else lines = current ? (await loadLines(sql, ctx, "expense", current.id)) : [];
  // Quick receipts: a line with a price but no description takes the expense note or the supplier name.
  const fallbackDesc = str(i, "description", { max: 2000 }) || str(i, "supplierName", { max: 200 }) || "Expense";
  lines = lines.map((l) => (l.description.trim() || l.itemId ? l : { ...l, description: fallbackDesc }));
  for (const l of lines) {
    if (l.accountId && l.accountId !== defaultAcct) {
      const [a] = await sql`select subtype from one_erp.accounts where workspace_id = ${ctx.workspace.id} and id = ${l.accountId} and archived_at is null`;
      if (!a) throw new UserError("One of the lines uses an account that doesn't exist");
    }
  }
  const fx = str(i, "fxRate");
  return {
    partyId,
    day: d,
    dueDate,
    paidFromAccountId,
    currency,
    fxRate: fx || (current?.fxRate ?? null),
    description: i.description !== undefined ? str(i, "description", { max: 2000 }) : current?.description ?? "",
    reference: i.reference !== undefined ? str(i, "reference", { max: 200 }) : current?.reference ?? "",
    lines,
    pricesIncludeTax: i.pricesIncludeTax === undefined && current ? current.pricesIncludeTax : bool(i, "pricesIncludeTax", true),
  };
}

export async function updateExpenseDraft(sql: Sql, ctx: ModuleContext, e: ExpenseRow, f: ExpenseFields): Promise<void> {
  await sql`update one_erp.expenses set party_id = ${f.partyId}, day = ${f.day}, due_date = ${f.dueDate}, currency = ${f.currency}, fx_rate = ${f.fxRate ?? "1"},
    description = ${f.description}, reference = ${f.reference}, paid_from_account_id = ${f.paidFromAccountId}, updated_at = now()
    where workspace_id = ${ctx.workspace.id} and id = ${e.id}`;
  await saveLines(sql, ctx, "expense", e.id, f.lines, f.pricesIncludeTax);
}

function checkReady(e: ExpenseRow, lines: readonly LineIn[]) {
  if (!e.partyId) throw new UserError("Who did you pay? Add the supplier first.", [{ path: "supplierName", message: "Required" }]);
  assertIssuable("expense", e.currency, e.day, e.dueDate, e.partyId, lines);
  if (lines.every((l) => Number(l.unitPrice) === 0)) throw new UserError("Add the amount you paid", [{ path: "lines", message: "Required" }]);
}

/** Submit for approval: notify approvers, emit erp.expense.submitted. */
export async function submitExpense(sql: Sql, ctx: ModuleContext, expenseId: string): Promise<void> {
  const e = await getExpense(sql, ctx, expenseId, { lock: true });
  const status = step(e.status, "submit");
  checkReady(e, await loadLines(sql, ctx, "expense", e.id));
  await sql`update one_erp.expenses set status = ${status}, submitted_by = coalesce(submitted_by, ${ctx.principal.id}), rejected_reason = null, updated_at = now()
    where workspace_id = ${ctx.workspace.id} and id = ${e.id}`;
  await ctx.audit.log({ action: "erp.expense.submitted", targetType: "expense", targetId: e.id });
  await ctx.events.publish("erp.expense.submitted", { expenseId: e.id, totalCents: e.total, currency: e.currency, submittedBy: e.submittedBy ?? ctx.principal.id });
  const to = (await approverIds(ctx)).filter((x) => x !== ctx.principal.id);
  if (to.length)
    await ctx.notify({ to, kind: "erp.approval_needed", groupKey: `expense:${e.id}`, title: `Expense to approve: ${e.partyName ?? "expense"} ${money(e.total, e.currency)}`, link: ctx.href("expenses", e.id) });
}


/**
 * Post to the books: number, purchase entry (lines vs money owed to suppliers), then for receipts paid now a
 * payment out of the paid-from account, which clears it at once. One path keeps supplier balances and aging right.
 */
export async function postExpense(sql: Sql, ctx: ModuleContext, expenseId: string, action: "post" = "post", opts: { allowArchived?: boolean } = {}): Promise<ExpenseRow> {
  const e = await getExpense(sql, ctx, expenseId, { lock: true });
  const status = step(e.status, action);
  const lines = await loadLines(sql, ctx, "expense", e.id);
  checkReady(e, lines);
  const books = await getBooks(sql, ctx);
  assertOpen(books, e.day);
  const rate = await resolveRate(sql, ctx, e.currency, e.day, e.fxRate === "1" || Number(e.fxRate) === 1 ? null : e.fxRate);
  const sys = await systemAccounts(sql, ctx);
  const posted = await friendly(async () =>
    postPurchaseDocument({
      id: e.id, date: e.day, partyId: e.partyId, fx: { currency: e.currency, baseCurrency: books.baseCurrency, rate },
      lines: toDomainLines(lines), pricesIncludeTax: e.pricesIncludeTax, taxRates: await taxRatesById(sql, ctx), creditAccountId: sys.payable,
    }),
  );
  const number = e.number ?? (await claimNumber(sql, ctx, "expense"));
  if (posted.entry) posted.entry.memo = `Expense ${number}${e.partyName ? ` · ${e.partyName}` : ""}`;
  const entryId = posted.entry ? await postEntry(sql, ctx, posted.entry, { allowArchived: opts.allowArchived }) : null;
  await sql`update one_erp.expenses set number = ${number}, status = ${status}, entry_id = ${entryId}, fx_rate = ${rate}, amount_due = ${posted.totals.total},
    base_total = ${posted.baseTotal}, base_due = ${posted.baseTotal}, updated_at = now() where workspace_id = ${ctx.workspace.id} and id = ${e.id}`;
  if (!e.dueDate && e.paidFromAccountId && posted.totals.total > 0) {
    const acct = await assertMoneyAccount(sql, ctx, e.paidFromAccountId);
    await friendly(() =>
      recordPayment(sql, ctx, {
        direction: "out", partyId: e.partyId!, day: e.day, amount: posted.totals.total, currency: e.currency, fxRate: rate, accountId: e.paidFromAccountId!,
        method: acct.subtype === "cash" ? "cash" : "bank", reference: number, allocations: [{ docId: e.id, amount: posted.totals.total }],
      }),
    );
  }
  await ctx.audit.log({ action: "erp.expense.posted", targetType: "expense", targetId: e.id, data: { number, total: posted.totals.total } });
  await indexExpense(sql, ctx, e.id);
  await ctx.realtime.publish(`erp:expense:${e.id}`, { changed: true });
  return getExpense(sql, ctx, e.id);
}

export async function approveExpense(sql: Sql, ctx: ModuleContext, expenseId: string): Promise<ExpenseRow> {
  const e = await getExpense(sql, ctx, expenseId, { lock: true });
  const status = step(e.status, "approve");
  const self = e.submittedBy === ctx.principal.id;
  if (!(await mayApprove(ctx, e))) throw new UserError("You can't approve your own expense. Someone else with approval rights needs to approve it.");
  await sql`update one_erp.expenses set status = ${status}, approved_by = ${ctx.principal.id}, updated_at = now() where workspace_id = ${ctx.workspace.id} and id = ${e.id}`;
  await ctx.audit.log({ action: "erp.expense.approved", targetType: "expense", targetId: e.id, data: self ? { selfApproved: true, reason: "only person in the workspace" } : undefined });
  await ctx.events.publish("erp.expense.approved", { expenseId: e.id, totalCents: e.total, currency: e.currency });
  const done = await postExpense(sql, ctx, e.id);
  await notifySubmitter(ctx, e, `Your expense ${done.number ?? ""} was approved`.replace("  ", " "));
  return done;
}

export async function rejectExpense(sql: Sql, ctx: ModuleContext, expenseId: string, reason: string): Promise<void> {
  const e = await getExpense(sql, ctx, expenseId, { lock: true });
  const status = step(e.status, "reject");
  await sql`update one_erp.expenses set status = ${status}, rejected_reason = ${reason}, updated_at = now() where workspace_id = ${ctx.workspace.id} and id = ${e.id}`;
  await ctx.audit.log({ action: "erp.expense.rejected", targetType: "expense", targetId: e.id, data: { reason } });
  await notifySubmitter(ctx, e, `Your expense from ${e.partyName ?? "a supplier"} was sent back: ${reason}`.slice(0, 200));
}

async function notifySubmitter(ctx: ModuleContext, e: ExpenseRow, title: string) {
  if (!e.submittedBy || e.submittedBy === ctx.principal.id) return;
  const ms = await ctx.members();
  const m = ms.find((x) => x.principal.id === e.submittedBy);
  if (m) await ctx.notify({ to: [e.submittedBy], kind: "erp.decision", groupKey: `expense:${e.id}`, title, link: ctx.href("expenses", e.id), ...(m.principal.kind === "agent" ? { channels: ["in_app" as const] } : {}) });
}

/** Void: drafts are discarded; posted bills/receipts have their payments voided and their entry reversed. */
export async function voidExpense(sql: Sql, ctx: ModuleContext, expenseId: string): Promise<void> {
  const e = await getExpense(sql, ctx, expenseId, { lock: true });
  const posted = ["posted", "paid"].includes(e.status);
  if (posted || !isOwn(ctx, e)) ctx.requirePermission(PERM.expenseManage);
  const status = step(e.status === "paid" ? "posted" : e.status, "void");
  const books = await getBooks(sql, ctx);
  const t = await today(ctx);
  const onDay = (d: IsoDay) => (books.lockDate && d <= books.lockDate ? t : d);
  const pays = await sql`select p.id, p.day, p.bank_line_id from one_erp.payments p join one_erp.payment_allocations a on a.payment_id = p.id
    where p.workspace_id = ${ctx.workspace.id} and a.expense_id = ${e.id} and p.voided_at is null`;
  for (const p of pays) {
    if (p.bank_line_id) throw new UserError("A payment for this expense is matched to a bank line. Undo that match in Bank first.");
    await voidPayment(sql, ctx, String(p.id), onDay(day(p.day)));
  }
  if (e.entryId) await reverseEntry(sql, ctx, e.entryId, onDay(e.day), `Expense ${e.number ?? ""} voided`);
  await sql`update one_erp.expenses set status = ${status}, amount_due = 0, base_due = 0, updated_at = now() where workspace_id = ${ctx.workspace.id} and id = ${e.id}`;
  if (e.poId) await recomputePoBilled(sql, ctx, e.poId);
  await ctx.audit.log({ action: "erp.expense.voided", targetType: "expense", targetId: e.id });
  await ctx.search.remove("expense", e.id);
}

export async function payExpense(sql: Sql, ctx: ModuleContext, e: ExpenseRow, p: { accountId: string; day: IsoDay; amount: number; reference: string; bankLineId?: string | null }) {
  if (e.status !== "posted") throw new UserError(e.status === "paid" ? "This bill is already paid" : "Record the bill in the books before paying it");
  if (!e.partyId) throw new UserError("Add the supplier first");
  const acct = await assertMoneyAccount(sql, ctx, p.accountId, "accountId");
  return friendly(() =>
    recordPayment(sql, ctx, {
      direction: "out", partyId: e.partyId!, day: p.day, amount: p.amount, currency: e.currency, accountId: p.accountId,
      method: acct.subtype === "cash" ? "cash" : "bank", reference: p.reference || e.number || "", bankLineId: p.bankLineId ?? null,
      allocations: [{ docId: e.id, amount: p.amount }],
    }),
  );
}

export async function indexExpense(sql: Sql, ctx: ModuleContext, expenseId: string) {
  const [r] = await sql`select e.*, p.name as party_name from one_erp.expenses e left join one_erp.parties p on p.id = e.party_id where e.workspace_id = ${ctx.workspace.id} and e.id = ${expenseId}`;
  if (!r) return;
  const e = toExpense(r);
  const visibleTo = [...new Set([e.submittedBy, ...(await approverIds(ctx))].filter((x): x is string => !!x))];
  await ctx.search.index({
    type: "expense", id: e.id, title: `${e.number ?? "Draft expense"} · ${e.partyName ?? "No supplier"}`,
    body: [e.description, e.reference].filter(Boolean).join(" "), url: ctx.href("expenses", e.id), permission: PERM.expenseSubmit, visibleTo,
  });
}

export interface PaymentView {
  id: string;
  day: IsoDay;
  amount: number;
  currency: string;
  accountName: string;
  reference: string;
  voided: boolean;
  bankLineId: string | null;
}

export async function expensePayments(sql: Sql, ctx: ModuleContext, expenseId: string): Promise<PaymentView[]> {
  const rows = await sql`select p.*, a.amount as alloc, ac.name as account_name from one_erp.payment_allocations a join one_erp.payments p on p.id = a.payment_id
    join one_erp.accounts ac on ac.id = p.account_id where a.workspace_id = ${ctx.workspace.id} and a.expense_id = ${expenseId} order by p.day, p.created_at`;
  return rows.map((r) => ({ id: String(r.id), day: day(r.day), amount: n(r.alloc), currency: String(r.currency), accountName: String(r.account_name), reference: String(r.reference ?? ""), voided: r.voided_at != null, bankLineId: (r.bank_line_id as string | null) ?? null }));
}

/* ───────── bank accounts ───────── */

export interface BankAccountView {
  id: string;
  accountId: string;
  name: string;
  code: string;
  currency: string;
  ledgerBalance: number;
  statementBalance: number | null;
  statementDay: IsoDay | null;
  toReview: number;
  /** Sum of the lines still to review (signed, minor units): money the bank shows that the books don't have yet. */
  toReviewTotal: number;
  lines: number;
  csvMapping: unknown;
}

/**
 * Bank accounts with balances in ONE statement (the latest statement-balance lines ride along as JSON; it was one
 * extra statement per account). `preview` adds up to that many lines still to review per account.
 */
export async function listBankAccounts(sql: Sql, ctx: ModuleContext, onlyId?: string, preview = 0): Promise<(BankAccountView & { preview?: BankLineRow[] })[]> {
  const ws = ctx.workspace.id;
  const rows = await sql`select ba.*, a.code, a.name as account_name,
      (select coalesce(sum(jl.debit - jl.credit), 0) from one_erp.journal_lines jl where jl.workspace_id = ba.workspace_id and jl.account_id = ba.account_id) as ledger,
      (select count(*) from one_erp.bank_lines bl where bl.workspace_id = ba.workspace_id and bl.bank_account_id = ba.id and bl.status = 'unmatched') as to_review,
      (select coalesce(sum(bl.amount), 0) from one_erp.bank_lines bl where bl.workspace_id = ba.workspace_id and bl.bank_account_id = ba.id and bl.status = 'unmatched') as to_review_total,
      (select count(*) from one_erp.bank_lines bl where bl.workspace_id = ba.workspace_id and bl.bank_account_id = ba.id) as line_count,
      (select coalesce(jsonb_agg(jsonb_build_object('day', l.day, 'amount', l.amount, 'balance', l.balance)), '[]'::jsonb) from one_erp.bank_lines l
        where l.workspace_id = ba.workspace_id and l.bank_account_id = ba.id and l.balance is not null
          and l.day = (select max(day) from one_erp.bank_lines where workspace_id = ba.workspace_id and bank_account_id = ba.id and balance is not null)) as last_lines,
      ${preview > 0 ? sql`(select coalesce(jsonb_agg(to_jsonb(p) order by p.day desc, p.amount), '[]'::jsonb) from (select * from one_erp.bank_lines bl
        where bl.workspace_id = ba.workspace_id and bl.bank_account_id = ba.id and bl.status = 'unmatched' order by bl.day desc, bl.amount limit ${preview}) p)` : sql`'[]'::jsonb`} as preview
    from one_erp.bank_accounts ba join one_erp.accounts a on a.id = ba.account_id
    where ba.workspace_id = ${ws} and ba.archived_at is null ${onlyId ? sql`and ba.id = ${onlyId}` : sql``} order by a.code`;
  return rows.map((r) => {
    const last = (r.last_lines as Record<string, unknown>[] | null) ?? [];
    const cb = closingBalance(last.map((l) => ({ day: day(l.day), amount: n(l.amount), balance: n(l.balance) })));
    return {
      id: String(r.id), accountId: String(r.account_id), name: String(r.name), code: String(r.code), currency: String(r.currency),
      ledgerBalance: n(r.ledger), statementBalance: cb?.balance ?? null, statementDay: cb?.day ?? null, toReview: n(r.to_review), toReviewTotal: n(r.to_review_total), lines: n(r.line_count), csvMapping: r.csv_mapping ?? null,
      ...(preview > 0 ? { preview: ((r.preview as Record<string, unknown>[] | null) ?? []).map(toBankLine) } : {}),
    };
  });
}

export async function getBankAccount(sql: Sql, ctx: ModuleContext, bankAccountId: string): Promise<BankAccountView> {
  const [b] = await listBankAccounts(sql, ctx, bankAccountId);
  if (!b) throw new NotFoundError("Bank account");
  return b;
}

/* ───────── bank lines ───────── */

export interface BankLineRow {
  id: string;
  bankAccountId: string;
  importId: string | null;
  day: IsoDay;
  description: string;
  reference: string;
  amount: number;
  balance: number | null;
  status: BankLineStatus;
  entryId: string | null;
  paymentId: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
}

export function toBankLine(r: Record<string, unknown>): BankLineRow {
  return {
    id: String(r.id), bankAccountId: String(r.bank_account_id), importId: (r.import_id as string | null) ?? null, day: day(r.day),
    description: String(r.description ?? ""), reference: String(r.reference ?? ""), amount: n(r.amount), balance: r.balance == null ? null : n(r.balance),
    status: r.status as BankLineStatus, entryId: (r.entry_id as string | null) ?? null, paymentId: (r.payment_id as string | null) ?? null,
    decidedBy: (r.decided_by as string | null) ?? null, decidedAt: r.decided_at ? new Date(r.decided_at as string).toISOString() : null,
  };
}

export async function listBankLines(sql: Sql, ctx: ModuleContext, bankAccountId: string, statuses: string[], limit = 200): Promise<BankLineRow[]> {
  const rows = await sql`select * from one_erp.bank_lines where workspace_id = ${ctx.workspace.id} and bank_account_id = ${bankAccountId} and status in ${sql(statuses)}
    order by day desc, amount limit ${limit}`;
  return rows.map(toBankLine);
}

/** Lock a line and its account (the line must belong to this workspace). */
export async function lockLine(sql: Sql, ctx: ModuleContext, lineId: string): Promise<{ line: BankLineRow; account: BankAccountView }> {
  const [r] = await sql`select * from one_erp.bank_lines where workspace_id = ${ctx.workspace.id} and id = ${lineId} for update`;
  if (!r) throw new NotFoundError("Bank line");
  const line = toBankLine(r);
  return { line, account: await getBankAccount(sql, ctx, line.bankAccountId) };
}

export function lineStep(from: BankLineStatus, action: BankLineAction): BankLineStatus {
  try {
    return transition(BANK_LINE, from, action);
  } catch (e) {
    if (e instanceof TransitionError) throw new UserError(from === "unmatched" ? "This line is still to review" : "This line was already dealt with. Undo it first.");
    throw e;
  }
}

async function setLine(sql: Sql, ctx: ModuleContext, lineId: string, status: BankLineStatus, entryId: string | null, paymentId: string | null) {
  const decided = status === "unmatched" ? null : ctx.principal.id;
  await sql`update one_erp.bank_lines set status = ${status}, entry_id = ${entryId}, payment_id = ${paymentId}, decided_by = ${decided}, decided_at = ${status === "unmatched" ? null : new Date()}
    where workspace_id = ${ctx.workspace.id} and id = ${lineId}`;
}

function sameCurrency(account: BankAccountView, currency: string) {
  if (account.currency !== currency) throw new UserError(`This bank account is in ${account.currency}; the document is in ${currency}.`);
}

/** Match a line to an open invoice (money in), an unpaid bill (money out) or a recorded payment (link only). */
export async function matchLine(sql: Sql, ctx: ModuleContext, lineId: string, targetType: string, targetId: string): Promise<string> {
  const { line, account } = await lockLine(sql, ctx, lineId);
  const status = lineStep(line.status, "match");
  const abs = Math.abs(line.amount);
  if (targetType === "invoice") {
    if (line.amount <= 0) throw new UserError("Money going out can't pay a customer invoice");
    const [inv] = await sql`select * from one_erp.invoices where workspace_id = ${ctx.workspace.id} and id = ${targetId}`;
    if (!inv) throw new NotFoundError("Invoice");
    sameCurrency(account, String(inv.currency));
    if (abs > n(inv.amount_due)) throw new UserError(`The bank line is more than what is still owed on ${inv.number ?? "the invoice"}`);
    const rp = await friendly(() =>
      recordPayment(sql, ctx, {
        direction: "in", partyId: String(inv.party_id), day: line.day, amount: abs, currency: String(inv.currency), accountId: account.accountId, method: "bank",
        reference: line.reference || line.description.slice(0, 100), bankLineId: line.id, allocations: [{ docId: targetId, amount: abs }],
      }),
    );
    await setLine(sql, ctx, line.id, status, rp.entryId, rp.paymentId);
    return `Matched to ${inv.number ?? "the invoice"}`;
  }
  if (targetType === "expense") {
    if (line.amount >= 0) throw new UserError("Money coming in can't pay a supplier bill");
    const e = await getExpense(sql, ctx, targetId, { lock: true });
    sameCurrency(account, e.currency);
    if (abs > e.amountDue) throw new UserError(`The bank line is more than what is still owed on ${e.number ?? "the bill"}`);
    const rp = await payExpense(sql, ctx, e, { accountId: account.accountId, day: line.day, amount: abs, reference: line.reference || line.description.slice(0, 100), bankLineId: line.id });
    await setLine(sql, ctx, line.id, status, rp.entryId, rp.paymentId);
    return `Matched to ${e.number ?? "the bill"}`;
  }
  if (targetType === "payment") {
    const [p] = await sql`select * from one_erp.payments where workspace_id = ${ctx.workspace.id} and id = ${targetId} for update`;
    if (!p || p.voided_at) throw new NotFoundError("Payment");
    if (p.bank_line_id) throw new UserError("That payment is already matched to another bank line");
    if (String(p.account_id) !== account.accountId) throw new UserError("That payment went through a different account");
    const signed = (p.direction === "in" ? 1 : -1) * n(p.amount);
    if (signed !== line.amount) throw new UserError("The amounts are different");
    await sql`update one_erp.payments set bank_line_id = ${line.id} where workspace_id = ${ctx.workspace.id} and id = ${targetId}`;
    await setLine(sql, ctx, line.id, status, null, targetId);
    await ctx.audit.log({ action: "erp.bank.matched", targetType: "bank_line", targetId: line.id, data: { paymentId: targetId } });
    return "Matched to the recorded payment";
  }
  throw new UserError("Pick an invoice, a bill or a payment to match");
}

export interface SplitIn {
  accountId: string;
  amount?: number;
  taxRateId?: string | null;
  partyId?: string | null;
}

/** Record a bank line straight to accounts (fees, sales without an invoice, owner money...). */
export async function createFromLine(sql: Sql, ctx: ModuleContext, lineId: string, splitsIn: SplitIn[]): Promise<void> {
  const { line, account } = await lockLine(sql, ctx, lineId);
  const status = lineStep(line.status, "create");
  const books = await getBooks(sql, ctx);
  if (account.currency !== books.baseCurrency) throw new UserError(`Recording lines directly works for ${books.baseCurrency} accounts only for now. Match it to an invoice or bill instead.`);
  if (!splitsIn.length) throw new UserError("Pick an account");
  const abs = Math.abs(line.amount);
  const splits: BankSplit[] = [];
  let rest = abs;
  for (const [i, s] of splitsIn.entries()) {
    const [a] = await sql`select subtype from one_erp.accounts where workspace_id = ${ctx.workspace.id} and id = ${s.accountId} and archived_at is null`;
    if (!a) throw new UserError("Pick an account", [{ path: "accountId", message: "Required" }]);
    if (a.subtype === "ar" || a.subtype === "ap") throw new UserError("To pay or receive money for invoices and bills, use Match instead");
    if (s.accountId === account.accountId) throw new UserError("Pick a different account than this bank account");
    const amount = i === splitsIn.length - 1 && s.amount === undefined ? rest : Number(s.amount ?? 0);
    rest -= amount;
    await assertParty(sql, ctx, s.partyId);
    await assertTaxRate(sql, ctx, s.taxRateId);
    splits.push({ accountId: s.accountId, amount, taxRateId: s.taxRateId || null, partyId: s.partyId || null });
  }
  if (rest !== 0) throw new UserError("The split amounts must add up to the bank line");
  const entry = await friendly(async () => postBankLine({ id: line.id, date: line.day, bankAccountId: account.accountId, amount: line.amount, splits, taxRates: await taxRatesById(sql, ctx) }));
  entry.memo = line.description.slice(0, 200) || "Bank transaction";
  const entryId = await postEntry(sql, ctx, entry);
  await setLine(sql, ctx, line.id, status, entryId, null);
  await ctx.audit.log({ action: "erp.bank.recorded", targetType: "bank_line", targetId: line.id, data: { entryId } });
}

export async function transferLine(sql: Sql, ctx: ModuleContext, lineId: string, otherAccountId: string): Promise<{ paired: boolean }> {
  const { line, account } = await lockLine(sql, ctx, lineId);
  const status = lineStep(line.status, "transfer");
  await assertMoneyAccount(sql, ctx, otherAccountId, "otherAccountId");
  if (otherAccountId === account.accountId) throw new UserError("Pick a different account");
  // the other side may already be marked as this transfer on the other bank account: link instead of posting twice
  const [twin] = await sql`select bl.* from one_erp.bank_lines bl join one_erp.bank_accounts ba on ba.id = bl.bank_account_id
    where bl.workspace_id = ${ctx.workspace.id} and ba.account_id = ${otherAccountId} and bl.amount = ${-line.amount}
      and bl.day between ${addDays(line.day, -3)} and ${addDays(line.day, 3)}
      and (bl.status = 'unmatched' or (bl.status = 'transfer' and bl.entry_id is not null
        and not exists (select 1 from one_erp.bank_lines o where o.workspace_id = bl.workspace_id and o.entry_id = bl.entry_id and o.id <> bl.id)))
    order by (bl.status = 'transfer') desc, abs(bl.day - ${line.day}::date), bl.id limit 1 for update of bl`;
  if (twin?.status === "transfer") {
    await setLine(sql, ctx, line.id, status, String(twin.entry_id), null);
    await ctx.audit.log({ action: "erp.bank.transfer", targetType: "bank_line", targetId: line.id, data: { entryId: twin.entry_id, pairedWith: twin.id } });
    return { paired: true };
  }
  const abs = Math.abs(line.amount);
  const [from, to] = line.amount < 0 ? [account.accountId, otherAccountId] : [otherAccountId, account.accountId];
  const entry = await friendly(async () => postTransfer(line.id, line.day, from, to, abs));
  const entryId = await postEntry(sql, ctx, entry);
  await setLine(sql, ctx, line.id, status, entryId, null);
  if (twin) await setLine(sql, ctx, String(twin.id), "transfer", entryId, null);
  await ctx.audit.log({ action: "erp.bank.transfer", targetType: "bank_line", targetId: line.id, data: { entryId, pairedWith: twin?.id ?? null } });
  return { paired: !!twin };
}

export async function skipLine(sql: Sql, ctx: ModuleContext, lineId: string): Promise<void> {
  const { line } = await lockLine(sql, ctx, lineId);
  await setLine(sql, ctx, line.id, lineStep(line.status, "skip"), null, null);
  await ctx.audit.log({ action: "erp.bank.skipped", targetType: "bank_line", targetId: line.id });
}

/** Undo: void the payment a match created (or just unlink an existing payment), reverse what was recorded. */
export async function undoLine(sql: Sql, ctx: ModuleContext, lineId: string): Promise<void> {
  const { line } = await lockLine(sql, ctx, lineId);
  const status = lineStep(line.status, "undo");
  const books = await getBooks(sql, ctx);
  const onDay = books.lockDate && line.day <= books.lockDate ? await today(ctx) : line.day;
  if (line.paymentId) {
    await sql`update one_erp.payments set bank_line_id = null where workspace_id = ${ctx.workspace.id} and id = ${line.paymentId}`;
    if (line.entryId) await voidPayment(sql, ctx, line.paymentId, onDay); // the match created this payment
  } else if (line.entryId) {
    await reverseEntry(sql, ctx, line.entryId, onDay, "Bank line undone");
    // a transfer shared with the line on the other account goes back to review too
    const twins = await sql`select id from one_erp.bank_lines where workspace_id = ${ctx.workspace.id} and entry_id = ${line.entryId} and id <> ${line.id} for update`;
    for (const t of twins) await setLine(sql, ctx, String(t.id), "unmatched", null, null);
  }
  await setLine(sql, ctx, line.id, status, null, null);
  await ctx.audit.log({ action: "erp.bank.undone", targetType: "bank_line", targetId: line.id, data: { was: line.status } });
}

/* ───────── suggestions ───────── */

export interface LineSuggestions {
  matches: MatchSuggestion[];
  rule: BankRule | null;
  history: HistorySuggestion | null;
}

export async function matchCandidates(sql: Sql, ctx: ModuleContext, account: BankAccountView): Promise<MatchCandidate[]> {
  const [invs, exps, pays] = await Promise.all([
    sql`select i.id, i.number, i.amount_due, coalesce(i.due_date, i.issue_date) as d, p.name from one_erp.invoices i left join one_erp.parties p on p.id = i.party_id
      where i.workspace_id = ${ctx.workspace.id} and i.kind = 'invoice' and i.status in ('issued','partially_paid') and i.currency = ${account.currency} order by d limit 500`,
    sql`select e.id, e.number, e.amount_due, coalesce(e.due_date, e.day) as d, p.name from one_erp.expenses e left join one_erp.parties p on p.id = e.party_id
      where e.workspace_id = ${ctx.workspace.id} and e.status = 'posted' and e.currency = ${account.currency} order by d limit 500`,
    sql`select py.id, py.direction, py.amount, py.day, py.reference, p.name from one_erp.payments py left join one_erp.parties p on p.id = py.party_id
      where py.workspace_id = ${ctx.workspace.id} and py.account_id = ${account.accountId} and py.voided_at is null and py.bank_line_id is null order by py.day desc limit 500`,
  ]);
  return [
    ...invs.map((r) => ({ id: String(r.id), type: "invoice" as const, amount: n(r.amount_due), date: day(r.d), number: (r.number as string | null) ?? null, partyName: (r.name as string | null) ?? null })),
    ...exps.map((r) => ({ id: String(r.id), type: "expense" as const, amount: -n(r.amount_due), date: day(r.d), number: (r.number as string | null) ?? null, partyName: (r.name as string | null) ?? null })),
    ...pays.map((r) => ({ id: String(r.id), type: "payment" as const, amount: (r.direction === "in" ? 1 : -1) * n(r.amount), date: day(r.day), number: (r.reference as string) || null, partyName: (r.name as string | null) ?? null })),
  ];
}

export async function loadRules(sql: Sql, ctx: ModuleContext): Promise<(BankRule & { name: string; active: boolean })[]> {
  const rows = await sql`select * from one_erp.bank_rules where workspace_id = ${ctx.workspace.id} order by priority, name`;
  return rows.map((r) => {
    const m = (r.match ?? {}) as BankRule["match"];
    const a = (r.action ?? {}) as BankRule["action"];
    return { id: String(r.id), name: String(r.name), priority: n(r.priority), active: Boolean(r.active), bankAccountId: (r.bank_account_id as string | null) ?? null, match: m, action: a };
  });
}

export async function loadHistory(sql: Sql, ctx: ModuleContext, account: BankAccountView) {
  const rows = await sql`select bl.id as line_id, bl.description, bl.amount, jl.account_id, jl.party_id, jl.tax_rate_id, jl.tax_side
    from one_erp.bank_lines bl join one_erp.journal_lines jl on jl.entry_id = bl.entry_id
    where bl.workspace_id = ${ctx.workspace.id} and bl.status = 'created' and jl.account_id <> ${account.accountId}
    order by bl.decided_at desc nulls last limit 2000`;
  return historyFromRows(rows.map((r): HistoryRow => ({ lineId: String(r.line_id), description: String(r.description), amount: n(r.amount), accountId: String(r.account_id), partyId: (r.party_id as string | null) ?? null, taxRateId: (r.tax_rate_id as string | null) ?? null, taxSide: (r.tax_side as string | null) ?? null })));
}

export async function suggestionsFor(sql: Sql, ctx: ModuleContext, account: BankAccountView, lines: readonly BankLineRow[]): Promise<Map<string, LineSuggestions>> {
  const out = new Map<string, LineSuggestions>();
  const open = lines.filter((l) => l.status === "unmatched");
  if (!open.length) return out;
  const [cands, rules, history] = await Promise.all([matchCandidates(sql, ctx, account), loadRules(sql, ctx), loadHistory(sql, ctx, account)]);
  const active = rules.filter((r) => r.active);
  for (const l of open) {
    const view: BankLineView = { id: l.id, date: l.day, description: l.description, amount: l.amount, reference: l.reference };
    out.set(l.id, { matches: suggestMatches(view, cands, 3), rule: firstMatchingRule(active, view, account.id), history: suggestFromHistory(view, history) });
  }
  return out;
}

/** Apply bank rules to every line still to review that a rule matches and that has no exact match waiting. */
export async function applyRules(sql: Sql, ctx: ModuleContext, bankAccountId: string): Promise<number> {
  const account = await getBankAccount(sql, ctx, bankAccountId);
  const lines = await listBankLines(sql, ctx, account.id, ["unmatched"], 1000);
  const sugg = await suggestionsFor(sql, ctx, account, lines);
  let done = 0;
  for (const l of lines) {
    const s = sugg.get(l.id);
    if (!s?.rule || s.matches.length) continue;
    await createFromLine(sql, ctx, l.id, [{ accountId: s.rule.action.accountId, taxRateId: s.rule.action.taxRateId ?? null, partyId: s.rule.action.partyId ?? null }]);
    done++;
  }
  return done;
}

/** Ids of what a done line points to, for display. */
export async function lineTargets(sql: Sql, ctx: ModuleContext, account: BankAccountView, lines: readonly BankLineRow[]): Promise<Map<string, { label: string; href: string | null }>> {
  const out = new Map<string, { label: string; href: string | null }>();
  const payIds = lines.map((l) => l.paymentId).filter((x): x is string => !!x);
  if (payIds.length) {
    const rows = await sql`select a.payment_id, a.invoice_id, a.expense_id, i.number as inv_no, e.number as exp_no from one_erp.payment_allocations a
      left join one_erp.invoices i on i.id = a.invoice_id left join one_erp.expenses e on e.id = a.expense_id
      where a.workspace_id = ${ctx.workspace.id} and a.payment_id in ${sql(payIds)}`;
    for (const l of lines) {
      const r = rows.find((x) => String(x.payment_id) === l.paymentId);
      if (r?.invoice_id) out.set(l.id, { label: `Invoice ${r.inv_no ?? ""}`.trim(), href: ctx.href("invoices", String(r.invoice_id)) });
      else if (r?.expense_id) out.set(l.id, { label: `Expense ${r.exp_no ?? ""}`.trim(), href: ctx.href("expenses", String(r.expense_id)) });
      else if (l.paymentId) out.set(l.id, { label: "Recorded payment", href: null });
    }
  }
  const entryIds = lines.filter((l) => !l.paymentId && l.entryId).map((l) => l.entryId!);
  if (entryIds.length) {
    const rows = await sql`select jl.entry_id, a.name from one_erp.journal_lines jl join one_erp.accounts a on a.id = jl.account_id
      where jl.workspace_id = ${ctx.workspace.id} and jl.entry_id in ${sql(entryIds)} and a.subtype <> 'tax' and jl.account_id <> ${account.accountId} order by jl.credit desc`;
    for (const l of lines) {
      if (l.paymentId || !l.entryId) continue;
      const names = [...new Set(rows.filter((r) => String(r.entry_id) === l.entryId).map((r) => String(r.name)))];
      out.set(l.id, { label: names.join(" · "), href: null });
    }
  }
  return out;
}

export type { MatchSuggestion, HistorySuggestion, BankRule };

/** Receipt link that works for the submitter, approvers and managers (checked against the expense). */
export function receiptUrl(ctx: ModuleContext, expenseId: string, fileId: string): string {
  return `/api/w/${ctx.workspace.slug}/erp/receipts/${expenseId}/${fileId}`;
}

/* ───────── expense list reads ───────── */

function expensesQuery(sql: Sql, ctx: ModuleContext, opts: { tab?: ExpenseTab; q?: string; partyId?: string; limit?: number }) {
  const own = !canSeeAll(ctx) || opts.tab === "mine";
  const statuses = tabStatuses(opts.tab ?? "");
  const q = (opts.q ?? "").trim();
  const like = `%${q}%`;
  return sql`select e.*, p.name as party_name from one_erp.expenses e left join one_erp.parties p on p.id = e.party_id
    where e.workspace_id = ${ctx.workspace.id}
    ${own ? sql`and e.submitted_by = ${ctx.principal.id}` : sql``}
    ${statuses ? sql`and e.status in ${sql(statuses)}` : sql``}
    ${opts.partyId ? sql`and e.party_id = ${opts.partyId}` : sql``}
    ${q ? sql`and (e.number ilike ${like} or e.description ilike ${like} or e.reference ilike ${like} or p.name ilike ${like})` : sql``}
    order by e.day desc, e.created_at desc limit ${opts.limit ?? 200}`;
}

export async function listExpenses(sql: Sql, ctx: ModuleContext, opts: { tab?: ExpenseTab; q?: string; partyId?: string; limit?: number }) {
  return (await expensesQuery(sql, ctx, opts)).map(toExpense);
}

/** List, tab counts and books in one statement (three separate statements cost ~6 round trips). */
export async function expensesListData(sql: Sql, ctx: ModuleContext, opts: { tab?: ExpenseTab; q?: string }) {
  const own = !canSeeAll(ctx);
  const { rows, extra } = await listWith(sql, expensesQuery(sql, ctx, opts), sql`
    (select to_jsonb(b) from one_erp.books b where b.workspace_id = ${ctx.workspace.id}) as _books,
    (select coalesce(jsonb_agg(jsonb_build_object('status', status, 'c', c, 'due', due)), '[]'::jsonb) from (
      select status, count(*) as c, sum(base_due) as due from one_erp.expenses where workspace_id = ${ctx.workspace.id}
      ${own ? sql`and submitted_by = ${ctx.principal.id}` : sql``} group by status) s) as _counts`);
  const by = new Map(((extra._counts as Record<string, unknown>[] | null) ?? []).map((r) => [String(r.status), { c: n(r.c), due: n(r.due) }]));
  const c = (s: string) => by.get(s)?.c ?? 0;
  const counts = { approve: c("submitted"), unpaid: c("posted"), paid: c("paid"), drafts: c("draft") + c("rejected"), unpaidBase: by.get("posted")?.due ?? 0 };
  const books = extra._books ? toBooks(extra._books as Record<string, unknown>) : await getBooks(sql, ctx);
  return { rows: rows.map(toExpense), counts, books };
}
