/**
 * Payments in (against invoices) and out (against expenses/bills). Shared by every area: change it additively.
 * Used by: sales (record payment, online payment webhook), purchases (pay a bill, bank match).
 */
import type { ModuleContext, Sql } from "@one/contract";
import { postPayment, type Allocation } from "../domain/posting.ts";
import { invoiceStatusFor, type InvoiceStatus } from "../domain/workflow.ts";
import type { IsoDay } from "../domain/dates.ts";
import type { Minor } from "../domain/money.ts";
import { MoneyError } from "../domain/money.ts";
import { LedgerError } from "../domain/ledger.ts";
import { assertOpen, getBooks, resolveRate, systemAccounts } from "./books.ts";
import { postEntry, reverseEntry } from "./ledger.ts";
import { n, UserError } from "./util.ts";

export type PaymentMethod = "bank" | "cash" | "card" | "online" | "other";

export interface PaymentInputRow {
  direction: "in" | "out";
  partyId: string;
  day: IsoDay;
  /** document currency minor units */
  amount: Minor;
  currency: string;
  fxRate?: string | number | null;
  /** ledger account the money moved through (bank / cash account id) */
  accountId: string;
  /** imports: a dated-in-the-past payment may go through a bank/cash account archived since (closed at the source) */
  historic?: boolean;
  method?: PaymentMethod;
  reference?: string;
  providerRef?: string | null;
  bankLineId?: string | null;
  /** invoice ids for "in", expense ids for "out" */
  allocations: { docId: string; amount: Minor }[];
  /** imports: no "invoice paid" notifications for history (events still go out, marked with their source) */
  quiet?: boolean;
}

export interface RecordedPayment {
  paymentId: string;
  entryId: string;
  paidInvoiceIds: string[];
}

/** Record a payment, clear the documents, post the ledger entry, emit events. Call inside ctx.db.tx. */
export async function recordPayment(sql: Sql, ctx: ModuleContext, p: PaymentInputRow): Promise<RecordedPayment> {
  const books = await getBooks(sql, ctx);
  assertOpen(books, p.day);
  if (!Number.isSafeInteger(p.amount) || p.amount <= 0) throw new UserError("Payment amount must be more than zero", [{ path: "amount", message: "Invalid" }]);
  const [acct] = await sql`select subtype, archived_at from one_erp.accounts where workspace_id = ${ctx.workspace.id} and id = ${p.accountId}`;
  if (!acct || (acct.archived_at && !p.historic) || !["bank", "cash"].includes(String(acct.subtype)))
    throw new UserError("Pick the bank or cash account the money moved through", [{ path: "accountId", message: "Invalid" }]);
  const seen = new Set<string>();
  for (const a of p.allocations) {
    if (seen.has(a.docId)) throw new UserError("The same document is listed twice in this payment");
    seen.add(a.docId);
  }
  const rate = await resolveRate(sql, ctx, p.currency, p.day, p.fxRate ?? null);
  const sys = await systemAccounts(sql, ctx);
  const table = p.direction === "in" ? "invoices" : "expenses";
  const allocations: Allocation[] = [];
  const docs = new Map<string, Record<string, unknown>>();
  for (const a of p.allocations) {
    const [d] = p.direction === "in"
      ? await sql`select * from one_erp.invoices where workspace_id = ${ctx.workspace.id} and id = ${a.docId} for update`
      : await sql`select * from one_erp.expenses where workspace_id = ${ctx.workspace.id} and id = ${a.docId} for update`;
    if (!d) throw new UserError(`${p.direction === "in" ? "Invoice" : "Bill"} not found`);
    const open = p.direction === "in" ? ["issued", "partially_paid"].includes(String(d.status)) && d.kind === "invoice" : String(d.status) === "posted";
    if (!open) throw new UserError(`${d.number ?? "This document"} is not open for payment`);
    if (String(d.currency) !== p.currency) throw new UserError(`${d.number ?? "This document"} is in ${d.currency}; record the payment in the same currency`);
    if (d.party_id && String(d.party_id) !== p.partyId) throw new UserError(`${d.number ?? "This document"} belongs to another ${p.direction === "in" ? "customer" : "supplier"}`);
    docs.set(a.docId, d);
    allocations.push({ doc: { docId: a.docId, docOutstanding: n(d.amount_due), baseOutstanding: n(d.base_due) }, amount: a.amount });
  }
  let posted;
  try {
    posted = postPayment({
      direction: p.direction,
      id: "pending",
      date: p.day,
      partyId: p.partyId,
      fx: { currency: p.currency, baseCurrency: books.baseCurrency, rate },
      amount: p.amount,
      bankAccountId: p.accountId,
      controlAccountId: p.direction === "in" ? sys.receivable : sys.payable,
      fxGainLossAccountId: sys.fxGainLoss,
      allocations,
    });
  } catch (e) {
    if (e instanceof MoneyError || e instanceof LedgerError) throw new UserError(e.message);
    throw e;
  }
  const [pay] = await sql`insert into one_erp.payments (workspace_id, direction, party_id, day, amount, currency, fx_rate, account_id, method, reference, provider_ref, bank_line_id)
    values (${ctx.workspace.id}, ${p.direction}, ${p.partyId}, ${p.day}, ${p.amount}, ${p.currency}, ${rate}, ${p.accountId}, ${p.method ?? "bank"}, ${p.reference ?? ""},
      ${p.providerRef ?? null}, ${p.bankLineId ?? null}) returning id`;
  const paymentId = String(pay!.id);
  posted.entry.sourceId = paymentId;
  const entryId = await postEntry(sql, ctx, posted.entry, { allowArchived: p.historic });
  await sql`update one_erp.payments set entry_id = ${entryId} where workspace_id = ${ctx.workspace.id} and id = ${paymentId}`;
  const paidInvoiceIds: string[] = [];
  for (const r of posted.results) {
    const d = docs.get(r.docId)!;
    const amt = p.allocations.find((a) => a.docId === r.docId)!.amount;
    await sql`insert into one_erp.payment_allocations (workspace_id, payment_id, invoice_id, expense_id, amount, base_cleared)
      values (${ctx.workspace.id}, ${paymentId}, ${p.direction === "in" ? r.docId : null}, ${p.direction === "out" ? r.docId : null}, ${amt}, ${r.clearedBase})`;
    if (p.direction === "in") {
      const status = invoiceStatusFor(n(d.total), r.docOutstanding, d.status as InvoiceStatus);
      await sql`update one_erp.invoices set amount_due = ${r.docOutstanding}, base_due = ${r.baseOutstanding}, status = ${status}, updated_at = now()
        where workspace_id = ${ctx.workspace.id} and id = ${r.docId}`;
      if (status === "paid") {
        paidInvoiceIds.push(r.docId);
        await ctx.events.publish("erp.invoice.paid", {
          invoiceId: r.docId, number: String(d.number ?? ""), partyId: p.partyId, crmCompanyId: await crmCompanyOf(sql, ctx, p.partyId),
          crmDealId: (d.crm_deal_id as string | null) ?? null, amountCents: n(d.total), currency: p.currency,
        });
        if (!p.quiet) await notifyInvoicePaid(ctx, String(d.number ?? ""), r.docId, d.created_by as string | null);
      }
      await ctx.realtime.publish(`erp:invoice:${r.docId}`, { changed: true });
    } else {
      await sql`update one_erp.expenses set amount_due = ${r.docOutstanding}, base_due = ${r.baseOutstanding},
        status = ${r.docOutstanding === 0 ? "paid" : "posted"}, updated_at = now() where workspace_id = ${ctx.workspace.id} and id = ${r.docId}`;
    }
  }
  if (p.direction === "in")
    await ctx.events.publish("erp.payment.received", { paymentId, invoiceIds: p.allocations.map((a) => a.docId), amountCents: p.amount, currency: p.currency });
  await ctx.audit.log({ action: p.direction === "in" ? "erp.payment.received" : "erp.payment.made", targetType: "payment", targetId: paymentId, data: { amount: p.amount, currency: p.currency, docs: p.allocations.map((a) => a.docId), table } });
  return { paymentId, entryId, paidInvoiceIds };
}

/** Void a payment: reverse its entry and reopen the documents it cleared. */
export async function voidPayment(sql: Sql, ctx: ModuleContext, paymentId: string, onDay: IsoDay): Promise<void> {
  const [pay] = await sql`select * from one_erp.payments where workspace_id = ${ctx.workspace.id} and id = ${paymentId} for update`;
  if (!pay) throw new UserError("Payment not found");
  if (pay.voided_at) throw new UserError("This payment was already voided");
  if (pay.bank_line_id) throw new UserError("This payment is matched to a bank line. Undo the match in Bank first.");
  if (pay.entry_id) await reverseEntry(sql, ctx, String(pay.entry_id), onDay, "Payment voided");
  const allocs = await sql`select * from one_erp.payment_allocations where workspace_id = ${ctx.workspace.id} and payment_id = ${paymentId}`;
  for (const a of allocs) {
    if (a.invoice_id) {
      const [d] = await sql`select * from one_erp.invoices where workspace_id = ${ctx.workspace.id} and id = ${a.invoice_id} for update`;
      const due = n(d!.amount_due) + n(a.amount);
      const status = invoiceStatusFor(n(d!.total), due, d!.status as InvoiceStatus);
      await sql`update one_erp.invoices set amount_due = ${due}, base_due = base_due + ${n(a.base_cleared)}, status = ${status}, updated_at = now()
        where workspace_id = ${ctx.workspace.id} and id = ${a.invoice_id}`;
    } else if (a.expense_id) {
      await sql`update one_erp.expenses set amount_due = amount_due + ${n(a.amount)}, base_due = base_due + ${n(a.base_cleared)}, status = 'posted', updated_at = now()
        where workspace_id = ${ctx.workspace.id} and id = ${a.expense_id}`;
    }
  }
  await sql`update one_erp.payments set voided_at = now() where workspace_id = ${ctx.workspace.id} and id = ${paymentId}`;
  await ctx.audit.log({ action: "erp.payment.voided", targetType: "payment", targetId: paymentId });
}

async function crmCompanyOf(sql: Sql, ctx: ModuleContext, partyId: string): Promise<string | null> {
  const [r] = await sql`select crm_company_id from one_erp.parties where workspace_id = ${ctx.workspace.id} and id = ${partyId}`;
  return (r?.crm_company_id as string | null) ?? null;
}

async function notifyInvoicePaid(ctx: ModuleContext, number: string, invoiceId: string, createdBy: string | null): Promise<void> {
  const ms = await ctx.members();
  const to = new Set(ms.filter((m) => m.principal.kind === "user" && ["owner", "admin"].includes(m.roleId)).map((m) => m.principal.id));
  if (createdBy && ms.some((m) => m.principal.id === createdBy && m.principal.kind === "user")) to.add(createdBy);
  if (to.size) await ctx.notify({ to: [...to], kind: "erp.invoice_paid", groupKey: `invoice:${invoiceId}`, title: `Invoice ${number} is paid`, link: ctx.href("invoices", invoiceId) });
}
