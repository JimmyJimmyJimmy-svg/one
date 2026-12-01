/**
 * Line-item documents (invoices, credit notes, expenses) + parties: the persistence every area shares.
 * Shared by every area: change it additively. Issue/post logic lives in the owning area; this file only
 * creates drafts, stores lines with computed totals, and loads documents.
 */
import type { ModuleContext, Sql } from "@one/contract";
import { computeTotals, validateDocument, type DocLineInput } from "../domain/documents.ts";
import { MoneyError, type Minor } from "../domain/money.ts";
import type { IsoDay } from "../domain/dates.ts";
import { dueDateFor } from "../domain/schedule.ts";
import { getBooks, systemAccount, taxRatesById } from "./books.ts";
import { day, dayOrNull, n, UserError } from "./util.ts";

/* ───────── lines ───────── */

/** Line input accepted by every document op (API JSON and the shared line editor). */
export interface LineIn {
  itemId?: string | null;
  description: string;
  quantity: number | string;
  /** minor units */
  unitPrice: Minor;
  discountBps?: number;
  taxRateId?: string | null;
  accountId?: string | null;
  timesheetEntryIds?: string[];
}

export interface LineRow extends Required<Omit<LineIn, "timesheetEntryIds">> {
  id: string;
  position: number;
  net: Minor;
  tax: Minor;
  gross: Minor;
  timesheetEntryIds: string[];
}

export interface DocTotalsRow {
  subtotal: Minor;
  taxTotal: Minor;
  total: Minor;
}

/** Normalise raw lines (from JSON) and fill default accounts. Throws UserError with per-line issues. */
export function normaliseLines(raw: unknown, defaultAccountId: string): LineIn[] {
  if (!Array.isArray(raw)) throw new UserError("lines must be a list");
  if (raw.length > 200) throw new UserError("A document can have at most 200 lines");
  return raw.map((l, i) => {
    const o = (l ?? {}) as Record<string, unknown>;
    const unitPrice = Number(o.unitPrice ?? 0);
    const quantity = o.quantity === undefined || o.quantity === "" ? 1 : (o.quantity as number | string);
    if (!Number.isSafeInteger(unitPrice)) throw new UserError(`Line ${i + 1}: price must be in cents (whole number)`, [{ path: `lines.${i}.unitPrice`, message: "Invalid" }]);
    if (!Number.isFinite(Number(quantity))) throw new UserError(`Line ${i + 1}: enter a quantity`, [{ path: `lines.${i}.quantity`, message: "Invalid" }]);
    return {
      itemId: (o.itemId as string) || null,
      description: String(o.description ?? "").slice(0, 2000),
      quantity,
      unitPrice,
      discountBps: o.discountBps === undefined || o.discountBps === "" ? 0 : Number(o.discountBps),
      taxRateId: (o.taxRateId as string) || null,
      accountId: (o.accountId as string) || defaultAccountId,
      timesheetEntryIds: Array.isArray(o.timesheetEntryIds) ? (o.timesheetEntryIds as string[]) : [],
    };
  });
}

export function toDomainLines(lines: readonly LineIn[]): DocLineInput[] {
  return lines.map((l) => ({
    description: l.description,
    quantity: l.quantity,
    unitPrice: l.unitPrice,
    discountBps: l.discountBps ?? 0,
    taxRateId: l.taxRateId ?? null,
    accountId: l.accountId ?? "",
    itemId: l.itemId ?? null,
  }));
}

type DocTable = "invoice" | "expense";

/** Replace a draft's lines and recompute its header totals (document currency). */
export async function saveLines(sql: Sql, ctx: ModuleContext, table: DocTable, docId: string, lines: readonly LineIn[], pricesIncludeTax: boolean): Promise<DocTotalsRow> {
  const rates = await taxRatesById(sql, ctx);
  let totals;
  try {
    totals = computeTotals(toDomainLines(lines), rates, pricesIncludeTax);
  } catch (e) {
    if (e instanceof MoneyError) throw new UserError(e.message);
    throw e;
  }
  if (table === "invoice") {
    await sql`delete from one_erp.invoice_lines where workspace_id = ${ctx.workspace.id} and invoice_id = ${docId}`;
    for (const [i, l] of lines.entries()) {
      const t = totals.lines[i]!;
      await sql`insert into one_erp.invoice_lines (workspace_id, invoice_id, position, item_id, description, quantity, unit_price, discount_bps, tax_rate_id, account_id, net, tax, gross, timesheet_entry_ids)
        values (${ctx.workspace.id}, ${docId}, ${i}, ${l.itemId ?? null}, ${l.description}, ${String(l.quantity)}, ${l.unitPrice}, ${l.discountBps ?? 0}, ${l.taxRateId ?? null},
          ${l.accountId ?? null}, ${t.net}, ${t.tax}, ${t.gross}, ${l.timesheetEntryIds ?? []})`;
    }
    await sql`update one_erp.invoices set subtotal = ${totals.subtotal}, tax_total = ${totals.taxTotal}, total = ${totals.total}, amount_due = ${totals.total},
      prices_include_tax = ${pricesIncludeTax}, updated_at = now() where workspace_id = ${ctx.workspace.id} and id = ${docId}`;
  } else {
    await sql`delete from one_erp.expense_lines where workspace_id = ${ctx.workspace.id} and expense_id = ${docId}`;
    for (const [i, l] of lines.entries()) {
      const t = totals.lines[i]!;
      await sql`insert into one_erp.expense_lines (workspace_id, expense_id, position, item_id, description, quantity, unit_price, tax_rate_id, account_id, net, tax, gross)
        values (${ctx.workspace.id}, ${docId}, ${i}, ${l.itemId ?? null}, ${l.description}, ${String(l.quantity)}, ${l.unitPrice}, ${l.taxRateId ?? null},
          ${l.accountId ?? null}, ${t.net}, ${t.tax}, ${t.gross})`;
    }
    await sql`update one_erp.expenses set subtotal = ${totals.subtotal}, tax_total = ${totals.taxTotal}, total = ${totals.total}, amount_due = ${totals.total},
      prices_include_tax = ${pricesIncludeTax}, updated_at = now() where workspace_id = ${ctx.workspace.id} and id = ${docId}`;
  }
  return { subtotal: totals.subtotal, taxTotal: totals.taxTotal, total: totals.total };
}

export async function loadLines(sql: Sql, ctx: ModuleContext, table: DocTable, docId: string): Promise<LineRow[]> {
  const rows = table === "invoice"
    ? await sql`select * from one_erp.invoice_lines where workspace_id = ${ctx.workspace.id} and invoice_id = ${docId} order by position`
    : await sql`select *, 0 as discount_bps, '{}'::uuid[] as timesheet_entry_ids from one_erp.expense_lines where workspace_id = ${ctx.workspace.id} and expense_id = ${docId} order by position`;
  return rows.map((r) => ({
    id: String(r.id),
    position: n(r.position),
    itemId: (r.item_id as string | null) ?? null,
    description: String(r.description ?? ""),
    quantity: Number(r.quantity),
    unitPrice: n(r.unit_price),
    discountBps: n(r.discount_bps),
    taxRateId: (r.tax_rate_id as string | null) ?? null,
    accountId: (r.account_id as string | null) ?? null,
    net: n(r.net),
    tax: n(r.tax),
    gross: n(r.gross),
    timesheetEntryIds: ((r.timesheet_entry_ids as string[] | null) ?? []).map(String),
  })) as LineRow[];
}

/** Validation issues for issuing/posting; throws UserError listing them. */
export function assertIssuable(kind: "invoice" | "credit_note" | "expense" | "purchase_order", currency: string, issueDate: IsoDay, dueDate: IsoDay | null, partyId: string | null, lines: readonly LineIn[]): void {
  const issues = validateDocument({ kind, currency, issueDate, dueDate, partyId, lines: toDomainLines(lines) }, true);
  if (issues.length) throw new UserError(issues[0]!.message, issues);
}

/* ───────── invoices ───────── */

export interface InvoiceRow {
  id: string;
  kind: "invoice" | "credit_note";
  number: string | null;
  partyId: string | null;
  issueDate: IsoDay;
  dueDate: IsoDay | null;
  currency: string;
  fxRate: string;
  pricesIncludeTax: boolean;
  status: "draft" | "issued" | "partially_paid" | "paid" | "void";
  subtotal: Minor;
  taxTotal: Minor;
  total: Minor;
  amountDue: Minor;
  baseTotal: Minor;
  baseDue: Minor;
  reference: string;
  notes: string;
  creditForId: string | null;
  recurringId: string | null;
  crmDealId: string | null;
  payUrl: string | null;
  payRef: string | null;
  entryId: string | null;
  sentAt: string | null;
  createdAt: string;
}

export function toInvoice(r: Record<string, unknown>): InvoiceRow {
  return {
    id: String(r.id),
    kind: r.kind as InvoiceRow["kind"],
    number: (r.number as string | null) ?? null,
    partyId: (r.party_id as string | null) ?? null,
    issueDate: day(r.issue_date),
    dueDate: dayOrNull(r.due_date),
    currency: String(r.currency),
    fxRate: String(r.fx_rate),
    pricesIncludeTax: Boolean(r.prices_include_tax),
    status: r.status as InvoiceRow["status"],
    subtotal: n(r.subtotal),
    taxTotal: n(r.tax_total),
    total: n(r.total),
    amountDue: n(r.amount_due),
    baseTotal: n(r.base_total),
    baseDue: n(r.base_due),
    reference: String(r.reference ?? ""),
    notes: String(r.notes ?? ""),
    creditForId: (r.credit_for_id as string | null) ?? null,
    recurringId: (r.recurring_id as string | null) ?? null,
    crmDealId: (r.crm_deal_id as string | null) ?? null,
    payUrl: (r.pay_url as string | null) ?? null,
    payRef: (r.pay_ref as string | null) ?? null,
    entryId: (r.entry_id as string | null) ?? null,
    sentAt: r.sent_at ? new Date(r.sent_at as string).toISOString() : null,
    createdAt: new Date(r.created_at as string).toISOString(),
  };
}

export async function getInvoice(sql: Sql, ctx: ModuleContext, invoiceId: string, opts: { lock?: boolean } = {}): Promise<InvoiceRow | null> {
  const [r] = opts.lock
    ? await sql`select * from one_erp.invoices where workspace_id = ${ctx.workspace.id} and id = ${invoiceId} for update`
    : await sql`select * from one_erp.invoices where workspace_id = ${ctx.workspace.id} and id = ${invoiceId}`;
  return r ? toInvoice(r) : null;
}

/** Create a draft invoice (or credit note) with lines. Due date defaults from party/book terms. */
export async function insertInvoiceDraft(
  sql: Sql,
  ctx: ModuleContext,
  input: {
    kind?: "invoice" | "credit_note";
    partyId: string | null;
    issueDate: IsoDay;
    dueDate?: IsoDay | null;
    currency?: string;
    fxRate?: string | null;
    reference?: string;
    notes?: string;
    lines: readonly LineIn[];
    pricesIncludeTax?: boolean;
    creditForId?: string | null;
    recurringId?: string | null;
    crmDealId?: string | null;
    sourceEventId?: string | null;
  },
): Promise<string> {
  const books = await getBooks(sql, ctx);
  let terms = books.paymentTermsDays;
  if (input.partyId) {
    const [p] = await sql`select payment_terms_days from one_erp.parties where workspace_id = ${ctx.workspace.id} and id = ${input.partyId}`;
    if (!p) throw new UserError("Customer not found", [{ path: "partyId", message: "Not found" }]);
    if (p.payment_terms_days != null) terms = n(p.payment_terms_days);
  }
  const kind = input.kind ?? "invoice";
  const due = input.dueDate !== undefined ? input.dueDate : kind === "invoice" ? dueDateFor(input.issueDate, { days: terms }) : null;
  const pit = input.pricesIncludeTax ?? books.pricesIncludeTax;
  const [r] = await sql`insert into one_erp.invoices (workspace_id, kind, party_id, issue_date, due_date, currency, fx_rate, prices_include_tax, reference, notes,
      credit_for_id, recurring_id, crm_deal_id, source_event_id)
    values (${ctx.workspace.id}, ${kind}, ${input.partyId}, ${input.issueDate}, ${due}, ${input.currency ?? books.baseCurrency}, ${input.fxRate ?? "1"}, ${pit},
      ${input.reference ?? ""}, ${input.notes ?? books.invoiceNote}, ${input.creditForId ?? null}, ${input.recurringId ?? null}, ${input.crmDealId ?? null}, ${input.sourceEventId ?? null})
    returning id`;
  const id = String(r!.id);
  await saveLines(sql, ctx, "invoice", id, input.lines, pit);
  return id;
}

/* ───────── expenses ───────── */

export async function insertExpenseDraft(
  sql: Sql,
  ctx: ModuleContext,
  input: {
    partyId: string | null;
    day: IsoDay;
    dueDate?: IsoDay | null;
    currency?: string;
    fxRate?: string | null;
    description?: string;
    reference?: string;
    lines: readonly LineIn[];
    pricesIncludeTax?: boolean;
    paidFromAccountId?: string | null;
    poId?: string | null;
    receiptFileIds?: string[];
  },
): Promise<string> {
  const books = await getBooks(sql, ctx);
  const pit = input.pricesIncludeTax ?? true;
  const [r] = await sql`insert into one_erp.expenses (workspace_id, party_id, day, due_date, currency, fx_rate, prices_include_tax, description, reference,
      paid_from_account_id, po_id, receipt_file_ids, submitted_by)
    values (${ctx.workspace.id}, ${input.partyId}, ${input.day}, ${input.dueDate ?? null}, ${input.currency ?? books.baseCurrency}, ${input.fxRate ?? "1"}, ${pit},
      ${input.description ?? ""}, ${input.reference ?? ""}, ${input.paidFromAccountId ?? null}, ${input.poId ?? null}, ${input.receiptFileIds ?? []}, ${ctx.principal.id})
    returning id`;
  const id = String(r!.id);
  await saveLines(sql, ctx, "expense", id, input.lines, pit);
  return id;
}

/* ───────── parties ───────── */

export interface PartyRow {
  id: string;
  kind: "customer" | "supplier" | "both";
  name: string;
  email: string | null;
  phone: string | null;
  taxNumber: string | null;
  address: string;
  currency: string | null;
  paymentTermsDays: number | null;
  crmCompanyId: string | null;
  crmContactId: string | null;
  notes: string;
  archived: boolean;
}

export function toParty(r: Record<string, unknown>): PartyRow {
  return {
    id: String(r.id),
    kind: r.kind as PartyRow["kind"],
    name: String(r.name),
    email: (r.email as string | null) ?? null,
    phone: (r.phone as string | null) ?? null,
    taxNumber: (r.tax_number as string | null) ?? null,
    address: String(r.address ?? ""),
    currency: (r.currency as string | null) ?? null,
    paymentTermsDays: r.payment_terms_days == null ? null : n(r.payment_terms_days),
    crmCompanyId: (r.crm_company_id as string | null) ?? null,
    crmContactId: (r.crm_contact_id as string | null) ?? null,
    notes: String(r.notes ?? ""),
    archived: r.archived_at != null,
  };
}

export async function getParty(sql: Sql, ctx: ModuleContext, partyId: string): Promise<PartyRow | null> {
  const [r] = await sql`select * from one_erp.parties where workspace_id = ${ctx.workspace.id} and id = ${partyId}`;
  return r ? toParty(r) : null;
}

/** Find by CRM company id, else by exact name (case-insensitive), else create. Widens kind to "both" when needed. */
export async function ensureParty(
  sql: Sql,
  ctx: ModuleContext,
  input: { name: string; kind: "customer" | "supplier"; email?: string | null; crmCompanyId?: string | null; crmContactId?: string | null; address?: string | null; phone?: string | null },
): Promise<PartyRow> {
  const name = input.name.trim();
  if (!name) throw new UserError("A customer or supplier needs a name");
  let [r] = input.crmCompanyId
    ? await sql`select * from one_erp.parties where workspace_id = ${ctx.workspace.id} and crm_company_id = ${input.crmCompanyId}`
    : input.crmContactId
      ? await sql`select * from one_erp.parties where workspace_id = ${ctx.workspace.id} and crm_contact_id = ${input.crmContactId} and crm_company_id is null order by created_at limit 1`
      : [];
  if (!r) {
    // Same name is only the same customer when nothing says otherwise: a record coming from CRM never merges into
    // a party linked to a different CRM record, nor into one with a different email.
    const linked = !!(input.crmCompanyId || input.crmContactId);
    const email = input.email?.trim().toLowerCase() || null;
    [r] = await sql`select * from one_erp.parties where workspace_id = ${ctx.workspace.id} and lower(name) = lower(${name}) and archived_at is null
      ${linked ? sql`and crm_company_id is null and crm_contact_id is null` : sql``}
      ${email ? sql`and (email is null or lower(email) = ${email})` : sql``}
      order by created_at limit 1`;
  }
  if (r) {
    const p = toParty(r);
    const kind = p.kind === input.kind || p.kind === "both" ? p.kind : "both";
    if (p.kind !== input.kind) {
      // Other side's (or shared) record: only widen the kind; never fill its contact fields (a supplier-side
      // caller must not set the email a customer's invoices go to).
      const [u] = await sql`update one_erp.parties set kind = ${kind}, updated_at = now() where workspace_id = ${ctx.workspace.id} and id = ${p.id} returning *`;
      return toParty(u!);
    }
    const [u] = await sql`update one_erp.parties set kind = ${kind}, email = coalesce(email, ${input.email ?? null}),
      crm_company_id = coalesce(crm_company_id, ${input.crmCompanyId ?? null}), crm_contact_id = coalesce(crm_contact_id, ${input.crmContactId ?? null}),
      phone = coalesce(phone, ${input.phone ?? null}), address = case when address = '' then ${input.address ?? ""} else address end, updated_at = now()
      where workspace_id = ${ctx.workspace.id} and id = ${p.id} returning *`;
    return toParty(u!);
  }
  const [c] = await sql`insert into one_erp.parties (workspace_id, kind, name, email, crm_company_id, crm_contact_id, address, phone)
    values (${ctx.workspace.id}, ${input.kind}, ${name}, ${input.email ?? null}, ${input.crmCompanyId ?? null}, ${input.crmContactId ?? null}, ${input.address ?? ""}, ${input.phone ?? null})
    returning *`;
  const party = toParty(c!);
  await ctx.search.index({ type: "party", id: party.id, title: party.name, body: [party.email, party.address].filter(Boolean).join(" "), url: input.kind === "supplier" ? ctx.href("expenses", "suppliers", party.id) : ctx.href("invoices", "customers", party.id), permission: input.kind === "supplier" ? "erp.expense.manage" : "erp.invoice.view" });
  return party;
}

/** Default income account for invoice lines without one. */
export async function defaultSalesAccount(sql: Sql, ctx: ModuleContext): Promise<string> {
  return systemAccount(sql, ctx, "sales");
}

export type { DocLineInput };
