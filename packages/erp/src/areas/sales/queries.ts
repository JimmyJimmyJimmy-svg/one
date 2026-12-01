/** Read models for sales pages and agent reads (same data for humans and agents). */
import type { ModuleContext, Sql } from "@one/contract";
import { getBooks } from "../../server/books.ts";
import { getInvoice, getParty, loadLines, toInvoice, toParty, type InvoiceRow, type LineRow, type PartyRow } from "../../server/documents.ts";
import { day, dayOrNull, listWith, n } from "../../server/util.ts";
import type { IsoDay } from "../../domain/dates.ts";
import { displayStatus, parseTab, tabsFor, type ListTab } from "./logic.ts";

export interface InvoiceListRow extends InvoiceRow {
  customerName: string | null;
  displayStatus: string;
}

type InvoiceListOpts = { tab?: string | null; q?: string | null; partyId?: string | null; limit?: number };

function invoicesQuery(sql: Sql, ctx: ModuleContext, opts: InvoiceListOpts) {
  const q = (opts.q ?? "").trim();
  const like = `%${q.replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
  return sql`select i.*, p.name as customer_name from one_erp.invoices i left join one_erp.parties p on p.id = i.party_id and p.workspace_id = i.workspace_id
    where i.workspace_id = ${ctx.workspace.id}
    ${opts.partyId ? sql`and i.party_id = ${opts.partyId}` : sql``}
    ${q ? sql`and (i.number ilike ${like} or p.name ilike ${like} or i.reference ilike ${like})` : sql``}
    order by i.issue_date desc, i.created_at desc limit 2000`;
}

function invoiceList(rows: Record<string, unknown>[], today: IsoDay, opts: InvoiceListOpts): { rows: InvoiceListRow[]; counts: Record<ListTab, number> } {
  const tab = parseTab(opts.tab);
  const all = rows.map((r) => {
    const inv = toInvoice(r);
    return { ...inv, customerName: (r.customer_name as string | null) ?? null, displayStatus: displayStatus(inv.kind, inv.status, inv.dueDate, today) };
  });
  const counts = { "": 0, draft: 0, unpaid: 0, overdue: 0, paid: 0, void: 0, credit: 0 } as Record<ListTab, number>;
  const filtered: InvoiceListRow[] = [];
  for (const r of all) {
    const tabs = tabsFor(r, today);
    for (const t of tabs) counts[t]++;
    if (tabs.includes(tab)) filtered.push(r);
  }
  return { rows: filtered.slice(0, opts.limit ?? 500), counts };
}

export async function listInvoices(sql: Sql, ctx: ModuleContext, today: IsoDay, opts: InvoiceListOpts = {}): Promise<{ rows: InvoiceListRow[]; counts: Record<ListTab, number> }> {
  return invoiceList(await invoicesQuery(sql, ctx, opts), today, opts);
}

/** The invoices page: list plus deals waiting for review, in one statement (was two: ~2 round trips more). */
export async function invoicesPageData(sql: Sql, ctx: ModuleContext, today: IsoDay, opts: InvoiceListOpts, withHeld: boolean) {
  const { rows, extra } = await listWith(sql, invoicesQuery(sql, ctx, opts), withHeld
    ? sql`(select count(*)::int from one_erp.held_items where workspace_id = ${ctx.workspace.id} and resolved_at is null) as _held,
        (select count(*)::int from one_erp.held_items where workspace_id = ${ctx.workspace.id} and resolved_at is null and payload->>'heldReason' = 'sync') as _held_sync`
    : sql`0 as _held, 0 as _held_sync`);
  return { ...invoiceList(rows, today, opts), held: n(extra._held), heldSynced: n(extra._held_sync) };
}

export interface PaymentView {
  id: string;
  day: IsoDay;
  amount: number;
  currency: string;
  method: string;
  reference: string;
  voided: boolean;
  createdAt: string;
}

export interface ActivityItem {
  at: string;
  label: string;
}

export interface InvoiceDetail {
  invoice: InvoiceRow;
  displayStatus: string;
  customer: PartyRow | null;
  lines: LineRow[];
  payments: PaymentView[];
  credits: { id: string; number: string | null; status: string; applied: number; total: number }[];
  creditFor: { id: string; number: string | null } | null;
  recurring: { id: string; interval: string; intervalCount: number; nextDate: IsoDay | null; active: boolean } | null;
  reminders: { offsetDays: number; status: string; sentAt: string }[];
  lastViewedAt: string | null;
  issuedAt: string | null;
  activity: ActivityItem[];
}

export async function invoiceDetail(sql: Sql, ctx: ModuleContext, invoiceId: string, today: IsoDay): Promise<InvoiceDetail | null> {
  const invoice = await getInvoice(sql, ctx, invoiceId);
  if (!invoice) return null;
  const [customer, lines, payRows, creditRows, recRows, remRows, extra] = await Promise.all([
    invoice.partyId ? getParty(sql, ctx, invoice.partyId) : Promise.resolve(null),
    loadLines(sql, ctx, "invoice", invoice.id),
    sql`select p.*, a.amount as alloc from one_erp.payment_allocations a join one_erp.payments p on p.id = a.payment_id and p.workspace_id = a.workspace_id
      where a.workspace_id = ${ctx.workspace.id} and a.invoice_id = ${invoice.id} order by p.day, p.created_at`,
    sql`select id, number, status, total, amount_due from one_erp.invoices where workspace_id = ${ctx.workspace.id} and credit_for_id = ${invoice.id} and kind = 'credit_note' order by created_at`,
    sql`select * from one_erp.recurring_invoices where workspace_id = ${ctx.workspace.id} and (template_invoice_id = ${invoice.id} ${invoice.recurringId ? sql`or id = ${invoice.recurringId}` : sql``}) order by created_at limit 1`,
    sql`select offset_days, status, sent_at from one_erp.invoice_reminders where workspace_id = ${ctx.workspace.id} and invoice_id = ${invoice.id} order by sent_at`,
    sql`select i.last_viewed_at, i.voided_at, e.created_at as issued_at, cf.number as credit_for_number from one_erp.invoices i
      left join one_erp.journal_entries e on e.id = i.entry_id and e.workspace_id = i.workspace_id
      left join one_erp.invoices cf on cf.id = i.credit_for_id and cf.workspace_id = i.workspace_id
      where i.workspace_id = ${ctx.workspace.id} and i.id = ${invoice.id}`,
  ]);
  const payments: PaymentView[] = payRows.map((p) => ({
    id: String(p.id), day: day(p.day), amount: n(p.alloc), currency: String(p.currency), method: String(p.method), reference: String(p.reference ?? ""),
    voided: p.voided_at != null, createdAt: new Date(p.created_at as string).toISOString(),
  }));
  const credits = creditRows.map((c) => ({ id: String(c.id), number: (c.number as string | null) ?? null, status: String(c.status), applied: n(c.total) - n(c.amount_due), total: n(c.total) }));
  const r = recRows[0];
  const x = extra[0] ?? {};
  const lastViewedAt = x.last_viewed_at ? new Date(x.last_viewed_at as string).toISOString() : null;
  const issuedAt = x.issued_at ? new Date(x.issued_at as string).toISOString() : null;
  const reminders = remRows.map((m) => ({ offsetDays: n(m.offset_days), status: String(m.status), sentAt: new Date(m.sent_at as string).toISOString() }));
  const what = invoice.kind === "credit_note" ? "Credit note" : "Invoice";
  const activity: ActivityItem[] = [{ at: invoice.createdAt, label: `${what} drafted` }];
  if (issuedAt) activity.push({ at: issuedAt, label: `Issued as ${invoice.number}` });
  if (invoice.sentAt) activity.push({ at: invoice.sentAt, label: "Emailed to the customer" });
  // a skipped row written in the same run as a later reminder was only caught up (superseded), not a missing address
  const superseded = (m: (typeof reminders)[number]) => m.status === "skipped" && reminders.some((o) => o.sentAt === m.sentAt && o.offsetDays > m.offsetDays);
  for (const m of reminders) if (!superseded(m)) activity.push({ at: m.sentAt, label: m.status === "sent" ? `Reminder sent (${m.offsetDays < 0 ? `${-m.offsetDays} days before due` : m.offsetDays === 0 ? "due date" : `${m.offsetDays} days overdue`})` : m.status === "skipped" ? "Reminder skipped (no email address)" : "Reminder failed to send" });
  if (lastViewedAt) activity.push({ at: lastViewedAt, label: "Viewed by the customer" });
  for (const p of payments) activity.push({ at: p.createdAt, label: `${p.voided ? "Payment voided" : "Payment recorded"}` });
  if (invoice.status === "void" && x.voided_at) activity.push({ at: new Date(x.voided_at as string).toISOString(), label: invoice.number ? "Voided" : "Discarded" });
  activity.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  return {
    invoice,
    displayStatus: displayStatus(invoice.kind, invoice.status, invoice.dueDate, today),
    customer,
    lines,
    payments,
    credits,
    creditFor: invoice.creditForId ? { id: invoice.creditForId, number: (x.credit_for_number as string | null) ?? null } : null,
    recurring: r ? { id: String(r.id), interval: String(r.interval), intervalCount: n(r.interval_count), nextDate: dayOrNull(r.next_date), active: Boolean(r.active) } : null,
    reminders,
    lastViewedAt,
    issuedAt,
    activity,
  };
}

export interface CustomerListRow extends PartyRow {
  owedBase: number;
  overdueBase: number;
  creditBase: number;
  openCount: number;
}

export async function listCustomers(sql: Sql, ctx: ModuleContext, today: IsoDay, opts: { q?: string | null; includeArchived?: boolean } = {}): Promise<{ baseCurrency: string; rows: CustomerListRow[] }> {
  const books = await getBooks(sql, ctx);
  const q = (opts.q ?? "").trim();
  const rows = await sql`select p.*,
      coalesce(sum(i.base_due) filter (where i.kind = 'invoice' and i.status in ('issued','partially_paid')), 0) as owed,
      coalesce(sum(i.base_due) filter (where i.kind = 'invoice' and i.status in ('issued','partially_paid') and i.due_date < ${today}), 0) as overdue,
      coalesce(sum(i.base_due) filter (where i.kind = 'credit_note' and i.status in ('issued','partially_paid')), 0) as credit,
      count(i.id) filter (where i.kind = 'invoice' and i.status in ('issued','partially_paid')) as open_count
    from one_erp.parties p left join one_erp.invoices i on i.party_id = p.id and i.workspace_id = p.workspace_id
    where p.workspace_id = ${ctx.workspace.id} and p.kind in ('customer','both')
    ${opts.includeArchived ? sql`` : sql`and p.archived_at is null`}
    ${q ? sql`and (p.name ilike ${"%" + q + "%"} or p.email ilike ${"%" + q + "%"})` : sql``}
    group by p.id order by lower(p.name) limit 1000`;
  return {
    baseCurrency: books.baseCurrency,
    rows: rows.map((r) => ({ ...toParty(r), owedBase: n(r.owed), overdueBase: n(r.overdue), creditBase: n(r.credit), openCount: n(r.open_count) })),
  };
}

export interface RecurringRow {
  id: string;
  templateInvoiceId: string;
  templateNumber: string | null;
  customerName: string | null;
  total: number;
  currency: string;
  interval: string;
  intervalCount: number;
  startDate: IsoDay;
  endDate: IsoDay | null;
  nextDate: IsoDay | null;
  generatedCount: number;
  autoIssue: boolean;
  autoSend: boolean;
  active: boolean;
}

export async function listRecurring(sql: Sql, ctx: ModuleContext): Promise<RecurringRow[]> {
  const rows = await sql`select r.*, i.number, i.total, i.currency, p.name as customer_name from one_erp.recurring_invoices r
    left join one_erp.invoices i on i.id = r.template_invoice_id and i.workspace_id = r.workspace_id
    left join one_erp.parties p on p.id = i.party_id and p.workspace_id = r.workspace_id
    where r.workspace_id = ${ctx.workspace.id} order by r.active desc, r.next_date nulls last, r.created_at desc limit 500`;
  return rows.map((r) => ({
    id: String(r.id),
    templateInvoiceId: String(r.template_invoice_id),
    templateNumber: (r.number as string | null) ?? null,
    customerName: (r.customer_name as string | null) ?? null,
    total: n(r.total),
    currency: String(r.currency ?? ""),
    interval: String(r.interval),
    intervalCount: n(r.interval_count),
    startDate: day(r.start_date),
    endDate: dayOrNull(r.end_date),
    nextDate: dayOrNull(r.next_date),
    generatedCount: n(r.generated_count),
    autoIssue: Boolean(r.auto_issue),
    autoSend: Boolean(r.auto_send),
    active: Boolean(r.active),
  }));
}

/** Receivables in base currency (open invoices; credit notes not netted). */
export async function receivables(sql: Sql, ctx: ModuleContext, today: IsoDay) {
  const books = await getBooks(sql, ctx);
  const [r] = await sql`select coalesce(sum(base_due), 0) as owed,
      coalesce(sum(base_due) filter (where due_date < ${today}), 0) as overdue,
      count(*) filter (where due_date < ${today}) as overdue_count
    from one_erp.invoices where workspace_id = ${ctx.workspace.id} and kind = 'invoice' and status in ('issued','partially_paid')`;
  return { currency: books.baseCurrency, outstandingCents: n(r?.owed), overdueCents: n(r?.overdue), overdueCount: n(r?.overdue_count) };
}
