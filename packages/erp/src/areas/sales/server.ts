/**
 * Sales server logic: issue, void, credit notes, timesheet billing, recurring generation, reminders, sending,
 * PDF. Every function that writes runs inside the caller's ctx.db.tx (sql) unless its name says otherwise.
 */
import type { ModuleContext, Sql } from "@one/contract";
import { postSalesDocument, type CostLine } from "../../domain/posting.ts";
import { transition, INVOICE, isOverdue, invoiceStatusFor, TransitionError, type InvoiceStatus } from "../../domain/workflow.ts";
import { dueOccurrences, nextOccurrence, reminderToSend, dueDateFor, type Interval } from "../../domain/schedule.ts";
import { averageCost } from "../../domain/inventory.ts";
import { mulDivRound, MoneyError } from "../../domain/money.ts";
import { LedgerError } from "../../domain/ledger.ts";
import type { IsoDay } from "../../domain/dates.ts";
import { assertOpen, claimNumber, getBooks, resolveRate, systemAccounts, taxRatesById } from "../../server/books.ts";
import { postEntry, reverseEntry } from "../../server/ledger.ts";
import { assertIssuable, getInvoice, getParty, insertInvoiceDraft, loadLines, saveLines, toDomainLines, type InvoiceRow, type LineIn, type LineRow } from "../../server/documents.ts";
import { defaultLocationId, getItem, loadStock, moveStock } from "../../server/stock.ts";
import { renderPdf } from "../../server/pdf.ts";
import { PERM } from "../../server/permissions.ts";
import { day, firstDelivery, isUuid, n, NotFoundError, today, UserError } from "../../server/util.ts";
import { money, dateLabel, qty } from "../../ui/fmt.ts";
import { daysOverdue, invoiceEmail, payableOnline } from "./logic.ts";

export const TOKEN_SCOPE = "invoice";
const YEAR = 31_536_000;

/* ───────── links ───────── */

export function publicToken(ctx: ModuleContext, invoiceId: string): string {
  return ctx.tokens.sign({ i: invoiceId }, { scope: TOKEN_SCOPE, expiresInSeconds: YEAR });
}

/** Absolute customer-view and PDF links (no sign-in). */
export function publicLinks(ctx: ModuleContext, invoiceId: string): { view: string; pdf: string } {
  const token = publicToken(ctx, invoiceId);
  const view = ctx.publicHref("invoice", token);
  // ctx has no helper for public API URLs (core_request): derive from the public page URL shape.
  const marker = `/p/${ctx.workspace.slug}/${ctx.moduleId}/invoice/`;
  const pdf = view.includes(marker) ? view.replace(marker, `/api/public/${ctx.workspace.slug}/${ctx.moduleId}/invoice-pdf/`) : view;
  return { view, pdf };
}

/* ───────── small helpers ───────── */

export async function adminIds(ctx: ModuleContext, extra: (string | null | undefined)[] = []): Promise<string[]> {
  const ms = await ctx.members();
  const users = ms.filter((m) => m.principal.kind === "user");
  const to = new Set(users.filter((m) => ["owner", "admin"].includes(m.roleId)).map((m) => m.principal.id));
  for (const x of extra) if (x && users.some((m) => m.principal.id === x)) to.add(x);
  return [...to];
}

export function docLabel(inv: Pick<InvoiceRow, "kind" | "number">): string {
  const what = inv.kind === "credit_note" ? "Credit note" : "Invoice";
  return inv.number ? `${what} ${inv.number}` : `Draft ${what.toLowerCase()}`;
}

export async function indexInvoice(sql: Sql, ctx: ModuleContext, invoiceId: string): Promise<void> {
  const inv = await getInvoice(sql, ctx, invoiceId);
  if (!inv) return;
  const party = inv.partyId ? await getParty(sql, ctx, inv.partyId) : null;
  await ctx.search.index({
    type: "invoice",
    id: inv.id,
    title: `${docLabel(inv)}${party ? ` · ${party.name}` : ""}`,
    body: [inv.reference, money(inv.total, inv.currency), inv.status].filter(Boolean).join(" "),
    url: ctx.href("invoices", inv.id),
    permission: PERM.invoiceView,
  });
}

function wrapDomain<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof MoneyError || e instanceof LedgerError || e instanceof TransitionError) throw new UserError(e.message);
    throw e;
  }
}

/**
 * Replace a draft's lines and keep timesheet links in step: entries pointing at the old lines are released, then
 * entries listed on the new lines are claimed (only if still unbilled).
 */
export async function saveInvoiceLines(sql: Sql, ctx: ModuleContext, invoiceId: string, rawLines: readonly LineIn[], pricesIncludeTax: boolean) {
  // only approved, billable entries of this invoice's customer that are unbilled (or already on this invoice) may be linked
  const asked = [...new Set(rawLines.flatMap((l) => (l.timesheetEntryIds ?? []).filter((x) => isUuid(x))))];
  const allowed = new Set<string>();
  if (asked.length) {
    const ok = await sql`select e.id from one_erp.timesheet_entries e
      join one_erp.timesheets t on t.id = e.timesheet_id and t.workspace_id = e.workspace_id
      join one_erp.invoices i on i.id = ${invoiceId} and i.workspace_id = e.workspace_id
      where e.workspace_id = ${ctx.workspace.id} and e.id = any(${asked}::uuid[]) and e.billable and t.status = 'approved' and e.party_id = i.party_id
        and (e.invoice_line_id is null or e.invoice_line_id in (select id from one_erp.invoice_lines where workspace_id = ${ctx.workspace.id} and invoice_id = ${invoiceId}))`;
    for (const r of ok) allowed.add(String(r.id));
  }
  const lines = rawLines.map((l) => ({ ...l, timesheetEntryIds: (l.timesheetEntryIds ?? []).filter((x) => allowed.has(x)) }));
  await sql`update one_erp.timesheet_entries set invoice_line_id = null where workspace_id = ${ctx.workspace.id}
    and invoice_line_id in (select id from one_erp.invoice_lines where workspace_id = ${ctx.workspace.id} and invoice_id = ${invoiceId})`;
  const totals = await saveLines(sql, ctx, "invoice", invoiceId, lines, pricesIncludeTax);
  const saved = await loadLines(sql, ctx, "invoice", invoiceId);
  for (const l of saved) {
    if (!l.timesheetEntryIds.length) continue;
    await sql`update one_erp.timesheet_entries set invoice_line_id = ${l.id} where workspace_id = ${ctx.workspace.id}
      and id = any(${l.timesheetEntryIds}::uuid[]) and invoice_line_id is null and billable`;
  }
  return totals;
}

async function releaseTimesheets(sql: Sql, ctx: ModuleContext, invoiceId: string) {
  await sql`update one_erp.timesheet_entries set invoice_line_id = null where workspace_id = ${ctx.workspace.id}
    and invoice_line_id in (select id from one_erp.invoice_lines where workspace_id = ${ctx.workspace.id} and invoice_id = ${invoiceId})`;
}

/* ───────── issue ───────── */

export interface IssueOptions {
  /** credit notes: put tracked items back in stock */
  returnToStock?: boolean;
  /** imports: keep the source's document number (must be free) */
  number?: string;
  /** imports: historic documents do not move today's stock (stock levels come from the stock count) */
  noStock?: boolean;
  /** imports: historic documents may use accounts archived since (inactive at the source) */
  allowArchived?: boolean;
}

/** Issue a draft invoice or credit note: number, ledger entry (with COGS), stock, pay link, event. */
export async function issueInvoice(sql: Sql, ctx: ModuleContext, invoiceId: string, opts: IssueOptions = {}): Promise<InvoiceRow> {
  const inv = await getInvoice(sql, ctx, invoiceId, { lock: true });
  if (!inv) throw new NotFoundError("Invoice");
  const next = wrapDomain(() => transition(INVOICE, inv.status, "issue"));
  const books = await getBooks(sql, ctx);
  const lines = await loadLines(sql, ctx, "invoice", inv.id);
  const sys = await systemAccounts(sql, ctx);
  const lineIns: LineIn[] = lines.map((l) => ({ ...l, accountId: l.accountId ?? sys.sales }));
  assertIssuable(inv.kind, inv.currency, inv.issueDate, inv.dueDate, inv.partyId, lineIns);
  assertOpen(books, inv.issueDate);
  const party = await getParty(sql, ctx, inv.partyId!);
  if (!party) throw new UserError("Pick a customer first", [{ path: "partyId", message: "Required" }]);
  // a stored rate of exactly 1 on a foreign-currency draft means "not set": use the recorded rate
  const rate = await resolveRate(sql, ctx, inv.currency, inv.issueDate, inv.currency !== books.baseCurrency && Number(inv.fxRate) !== 1 ? inv.fxRate : null);
  if (opts.number) {
    const [taken] = await sql`select 1 from one_erp.invoices where workspace_id = ${ctx.workspace.id} and kind = ${inv.kind} and number = ${opts.number} and id <> ${inv.id}`;
    if (taken) throw new UserError(`Number ${opts.number} is already used by another ${inv.kind === "invoice" ? "invoice" : "credit note"} in One`);
  }
  const number = opts.number ?? (await claimNumber(sql, ctx, inv.kind));

  // stock: invoices take tracked items out; credit notes put them back only when asked
  const costs: CostLine[] = [];
  const stockLines = lines.filter((l) => l.itemId);
  if (stockLines.length && !opts.noStock && (inv.kind === "invoice" || opts.returnToStock)) {
    const loc = await defaultLocationId(sql, ctx);
    for (const l of stockLines) {
      const meta = { day: inv.issueDate, sourceType: inv.kind, sourceId: inv.id, note: number, allowNegative: books.allowNegativeStock };
      if (inv.kind === "invoice") {
        const r = await moveStock(sql, ctx, l.itemId!, { kind: "issue", locationId: loc, qty: l.quantity, reason: "sale" }, meta);
        if (r.cost) costs.push({ itemId: l.itemId!, cost: r.cost });
      } else {
        const item = await getItem(sql, ctx, l.itemId!);
        if (!item || item.kind !== "stock") continue;
        const unitCost = averageCost(await loadStock(sql, ctx, item));
        const r = await moveStock(sql, ctx, item.id, { kind: "receive", locationId: loc, qty: l.quantity, unitCost, reason: "return" }, meta);
        const value = r.value - r.cogsCorrection;
        if (value > 0) costs.push({ itemId: item.id, cost: value });
      }
    }
  }

  const rates = await taxRatesById(sql, ctx);
  const posted = wrapDomain(() =>
    postSalesDocument({
      kind: inv.kind,
      id: inv.id,
      date: inv.issueDate,
      partyId: party.id,
      fx: { currency: inv.currency, baseCurrency: books.baseCurrency, rate },
      lines: toDomainLines(lineIns),
      pricesIncludeTax: inv.pricesIncludeTax,
      taxRates: rates,
      accounts: { receivable: sys.receivable, cogs: sys.cogs, inventory: sys.inventory },
      costs,
    }),
  );
  if (posted.entry) posted.entry.memo = `${inv.kind === "invoice" ? "Invoice" : "Credit note"} ${number} · ${party.name}`;
  const entryId = posted.entry ? await postEntry(sql, ctx, posted.entry, { allowArchived: opts.allowArchived }) : null;
  if (entryId)
    await sql`update one_erp.stock_movements set entry_id = ${entryId} where workspace_id = ${ctx.workspace.id} and source_id = ${inv.id} and entry_id is null`;

  await sql`update one_erp.invoices set number = ${number}, status = ${next}, fx_rate = ${rate}, subtotal = ${posted.totals.subtotal},
      tax_total = ${posted.totals.taxTotal}, total = ${posted.totals.total}, amount_due = ${posted.totals.total}, base_total = ${posted.baseTotal},
      base_due = ${posted.baseTotal}, entry_id = ${entryId}, pay_url = null, pay_ref = null, updated_at = now()
    where workspace_id = ${ctx.workspace.id} and id = ${inv.id}`;

  // a zero invoice is settled the moment it is issued
  if (inv.kind === "invoice" && posted.totals.total === 0) await sql`update one_erp.invoices set status = 'paid' where workspace_id = ${ctx.workspace.id} and id = ${inv.id}`;
  if (inv.kind === "credit_note" && inv.creditForId) await applyCredit(sql, ctx, inv.id, inv.creditForId);

  await ctx.audit.log({ action: inv.kind === "invoice" ? "erp.invoice.issued" : "erp.credit_note.issued", targetType: "invoice", targetId: inv.id, data: { number, total: posted.totals.total, currency: inv.currency } });
  await indexInvoice(sql, ctx, inv.id);
  await ctx.realtime.publish(`erp:invoice:${inv.id}`, { changed: true });
  if (inv.kind === "invoice")
    await ctx.events.publish("erp.invoice.issued", {
      invoiceId: inv.id, number, partyId: party.id, crmCompanyId: party.crmCompanyId, crmDealId: inv.crmDealId,
      totalCents: posted.totals.total, currency: inv.currency, dueDate: inv.dueDate,
    });
  return (await getInvoice(sql, ctx, inv.id))!;
}

/**
 * Create the online payment link for an issued invoice. Call AFTER the issue transaction commits (a rolled-back
 * issue must not leave a live link). Never throws: when online payments are not set up (or the provider fails) the
 * invoice simply has no Pay button and the customer page shows manual payment instructions.
 */
export async function attachPaymentLink(ctx: ModuleContext, invoiceId: string): Promise<boolean> {
  try {
    const inv = await ctx.db.tx((sql) => getInvoice(sql, ctx, invoiceId));
    if (!inv || inv.kind !== "invoice" || !["issued", "partially_paid"].includes(inv.status) || inv.amountDue <= 0 || inv.payUrl) return false;
    const link = await ctx.integrations.payments.createPaymentLink({
      amountCents: inv.amountDue,
      currency: inv.currency,
      description: `Invoice ${inv.number} from ${(await ctx.business()).name}`,
      // shown to the payer: the invoice number, never an internal id (matching uses metadata.invoiceId)
      reference: inv.number ?? "Invoice",
      metadata: { invoiceId: inv.id },
    });
    await ctx.db.tx((sql) => sql`update one_erp.invoices set pay_url = ${link.url}, pay_ref = ${link.providerRef}, updated_at = now()
      where workspace_id = ${ctx.workspace.id} and id = ${inv.id} and pay_url is null`);
    return true;
  } catch (e) {
    console.warn(`[erp sales] no payment link for invoice ${invoiceId}: ${(e as Error).message}`);
    return false;
  }
}

/* ───────── credit notes ───────── */

/** Apply an issued credit note's open credit to an open invoice of the same customer and currency. Returns amount applied. */
export async function applyCredit(sql: Sql, ctx: ModuleContext, creditNoteId: string, invoiceId: string): Promise<number> {
  const cn = await getInvoice(sql, ctx, creditNoteId, { lock: true });
  const inv = await getInvoice(sql, ctx, invoiceId, { lock: true });
  if (!cn || cn.kind !== "credit_note") throw new NotFoundError("Credit note");
  if (!inv || inv.kind !== "invoice") throw new NotFoundError("Invoice");
  if (cn.creditForId && cn.creditForId !== inv.id) throw new UserError("This credit note is already linked to another invoice");
  if (!["issued", "partially_paid"].includes(cn.status)) throw new UserError("Only an issued credit note with credit left can be applied");
  if (!["issued", "partially_paid"].includes(inv.status)) {
    // nothing owed: the credit stays with the customer, but remember which invoice it was for
    if (!cn.creditForId) await sql`update one_erp.invoices set credit_for_id = ${inv.id} where workspace_id = ${ctx.workspace.id} and id = ${cn.id}`;
    return 0;
  }
  if (cn.partyId !== inv.partyId) throw new UserError("The credit note and the invoice belong to different customers");
  if (cn.currency !== inv.currency) throw new UserError(`The credit note is in ${cn.currency} and the invoice in ${inv.currency}`);
  if (Number(cn.fxRate) !== Number(inv.fxRate))
    throw new UserError(`The credit note and the invoice use different exchange rates (${cn.fxRate} and ${inv.fxRate}), so the credit can't be applied automatically. Record a refund or adjust it in the books instead.`);
  const amount = Math.min(cn.amountDue, inv.amountDue);
  if (amount <= 0) return 0;
  const invBase = amount === inv.amountDue ? inv.baseDue : mulDivRound(inv.baseDue, amount, inv.amountDue);
  const cnBase = amount === cn.amountDue ? cn.baseDue : mulDivRound(cn.baseDue, amount, cn.amountDue);
  const invDue = inv.amountDue - amount;
  const cnDue = cn.amountDue - amount;
  await sql`update one_erp.invoices set amount_due = ${invDue}, base_due = ${inv.baseDue - invBase}, status = ${invoiceStatusFor(inv.total, invDue, inv.status)}, updated_at = now()
    where workspace_id = ${ctx.workspace.id} and id = ${inv.id}`;
  await sql`update one_erp.invoices set amount_due = ${cnDue}, base_due = ${cn.baseDue - cnBase}, status = ${invoiceStatusFor(cn.total, cnDue, cn.status)},
    credit_for_id = ${inv.id}, updated_at = now() where workspace_id = ${ctx.workspace.id} and id = ${cn.id}`;
  await ctx.audit.log({ action: "erp.credit_note.applied", targetType: "invoice", targetId: inv.id, data: { creditNoteId: cn.id, amount } });
  await ctx.realtime.publish(`erp:invoice:${inv.id}`, { changed: true });
  return amount;
}

/** Credit note draft that mirrors an invoice's lines. */
export async function creditNoteFrom(sql: Sql, ctx: ModuleContext, invoiceId: string): Promise<string> {
  const inv = await getInvoice(sql, ctx, invoiceId);
  if (!inv || inv.kind !== "invoice") throw new NotFoundError("Invoice");
  if (inv.status === "draft" || inv.status === "void") throw new UserError("Only an issued invoice can get a credit note. Edit or void the draft instead.");
  const lines = await loadLines(sql, ctx, "invoice", inv.id);
  return insertInvoiceDraft(sql, ctx, {
    kind: "credit_note",
    partyId: inv.partyId,
    issueDate: await today(ctx),
    dueDate: null,
    currency: inv.currency,
    fxRate: inv.fxRate,
    reference: inv.number ? `Credit for ${inv.number}` : "",
    notes: "",
    lines: lines.map(stripLine),
    pricesIncludeTax: inv.pricesIncludeTax,
    creditForId: inv.id,
  });
}

export function stripLine(l: LineRow): LineIn {
  return { itemId: l.itemId, description: l.description, quantity: l.quantity, unitPrice: l.unitPrice, discountBps: l.discountBps, taxRateId: l.taxRateId, accountId: l.accountId };
}

/* ───────── void ───────── */

/**
 * Undo a document's stock movements with their exact recorded quantities and values, so stock value stays equal to
 * the inventory account after the ledger entry is reversed (moveStock would re-cost them). Local helper:
 * core_request = a "reverse movement" StockOp in server/stock.ts.
 */
async function reverseStockFor(sql: Sql, ctx: ModuleContext, docId: string, onDay: IsoDay) {
  const moves = await sql`select item_id, location_id, qty::text as qty, value from one_erp.stock_movements
    where workspace_id = ${ctx.workspace.id} and source_id = ${docId} and source_type in ('invoice','credit_note') order by created_at`;
  for (const m of moves) {
    const q = String(m.qty);
    if (Number(q) === 0) continue;
    const value = n(m.value);
    await sql`select id from one_erp.items where workspace_id = ${ctx.workspace.id} and id = ${m.item_id} for update`;
    await sql`insert into one_erp.stock_levels (workspace_id, item_id, location_id, on_hand) values (${ctx.workspace.id}, ${m.item_id}, ${m.location_id}, -(${q}::numeric))
      on conflict (workspace_id, item_id, location_id) do update set on_hand = one_erp.stock_levels.on_hand - (${q}::numeric)`;
    await sql`update one_erp.items set stock_value = stock_value - ${value}, updated_at = now() where workspace_id = ${ctx.workspace.id} and id = ${m.item_id}`;
    await sql`insert into one_erp.stock_movements (workspace_id, item_id, location_id, day, qty, value, reason, source_type, source_id, note)
      values (${ctx.workspace.id}, ${m.item_id}, ${m.location_id}, ${onDay}, -(${q}::numeric), ${-value}, ${Number(q) < 0 ? "return" : "adjustment"}, 'void', ${docId}, 'Voided')`;
  }
}

/** Void a draft, or an issued invoice/credit note with nothing paid or applied (reverses ledger + stock). */
export async function voidInvoice(sql: Sql, ctx: ModuleContext, invoiceId: string): Promise<InvoiceRow> {
  const inv = await getInvoice(sql, ctx, invoiceId, { lock: true });
  if (!inv) throw new NotFoundError("Invoice");
  if (inv.status === "void") throw new UserError("This is already void");
  if (inv.status !== "draft") {
    if (inv.kind === "invoice") {
      const [paid] = await sql`select count(*)::int as c from one_erp.payment_allocations a join one_erp.payments p on p.id = a.payment_id
        where a.workspace_id = ${ctx.workspace.id} and a.invoice_id = ${inv.id} and p.voided_at is null`;
      if (n(paid?.c) > 0) throw new UserError("This invoice has payments. Void the payments first, or issue a credit note.");
      const [credited] = await sql`select count(*)::int as c from one_erp.invoices where workspace_id = ${ctx.workspace.id} and credit_for_id = ${inv.id}
        and kind = 'credit_note' and status <> 'void' and status <> 'draft' and amount_due < total`;
      if (n(credited?.c) > 0) throw new UserError("A credit note is applied to this invoice. Keep the invoice, or void the credit note first.");
    } else if (inv.amountDue < inv.total) {
      throw new UserError("Part of this credit has been used, so it can't be voided.");
    }
    wrapDomain(() => transition(INVOICE, inv.status, "void"));
    // reversal is dated today, so a period that is already closed stays untouched
    const onDay = await today(ctx);
    if (inv.entryId) await reverseEntry(sql, ctx, inv.entryId, onDay, `${docLabel(inv)} voided`);
    await reverseStockFor(sql, ctx, inv.id, onDay);
  }
  await releaseTimesheets(sql, ctx, inv.id);
  await sql`update one_erp.invoices set status = 'void', voided_at = now(), amount_due = 0, base_due = 0, updated_at = now()
    where workspace_id = ${ctx.workspace.id} and id = ${inv.id}`;
  await ctx.audit.log({ action: inv.status === "draft" ? "erp.invoice.discarded" : "erp.invoice.voided", targetType: "invoice", targetId: inv.id });
  await indexInvoice(sql, ctx, inv.id);
  await ctx.realtime.publish(`erp:invoice:${inv.id}`, { changed: true });
  if (inv.status !== "draft") await ctx.events.publish("erp.invoice.voided", { invoiceId: inv.id, number: inv.number });
  return (await getInvoice(sql, ctx, inv.id))!;
}

/* ───────── duplicate / recurring copy ───────── */

export async function copyInvoice(sql: Sql, ctx: ModuleContext, sourceId: string, opts: { issueDate?: IsoDay; recurringId?: string | null } = {}): Promise<string> {
  const src = await getInvoice(sql, ctx, sourceId);
  if (!src) throw new NotFoundError("Invoice");
  const lines = await loadLines(sql, ctx, "invoice", src.id);
  return insertInvoiceDraft(sql, ctx, {
    kind: src.kind,
    partyId: src.partyId,
    issueDate: opts.issueDate ?? (await today(ctx)),
    currency: src.currency,
    fxRate: src.currency === (await getBooks(sql, ctx)).baseCurrency ? "1" : src.fxRate,
    reference: src.reference,
    notes: src.notes,
    lines: lines.map(stripLine),
    pricesIncludeTax: src.pricesIncludeTax,
    recurringId: opts.recurringId ?? null,
    ...(src.kind === "credit_note" ? { dueDate: null } : {}),
  });
}

/* ───────── timesheets ───────── */

export interface UnbilledRow {
  id: string;
  personId: string;
  personName: string;
  rate: number;
  hours: number;
  day: IsoDay;
  description: string;
}

export async function unbilledEntries(sql: Sql, ctx: ModuleContext, partyId: string): Promise<UnbilledRow[]> {
  const rows = await sql`select e.id, e.day, e.hours::text as hours, e.description, p.id as person_id, p.name as person_name, p.hourly_bill_rate
    from one_erp.timesheet_entries e
    join one_erp.timesheets t on t.id = e.timesheet_id and t.workspace_id = e.workspace_id
    join one_erp.people p on p.id = t.person_id and p.workspace_id = e.workspace_id
    where e.workspace_id = ${ctx.workspace.id} and e.billable and e.invoice_line_id is null and e.party_id = ${partyId} and t.status = 'approved'
    order by e.day`;
  return rows.map((r) => ({ id: String(r.id), personId: String(r.person_id), personName: String(r.person_name), rate: n(r.hourly_bill_rate), hours: Number(r.hours), day: day(r.day), description: String(r.description ?? "") }));
}

/* ───────── recurring ───────── */

export interface ScheduleInput {
  interval: Interval;
  intervalCount: number;
  startDate: IsoDay;
  endDate: IsoDay | null;
}

export function nextDateFor(s: ScheduleInput, generated: number): IsoDay | null {
  return nextOccurrence({ interval: s.interval, intervalCount: s.intervalCount, startDate: s.startDate, endDate: s.endDate }, generated);
}

/** Hourly: create drafts for due occurrences; issue/send them when the schedule says so. Each schedule in its own tx. */
export async function runRecurringTick(ctx: ModuleContext): Promise<void> {
  const d = await today(ctx);
  const due = await ctx.db.tx((sql) => sql`select id from one_erp.recurring_invoices where workspace_id = ${ctx.workspace.id} and active and next_date is not null and next_date <= ${d}
    order by next_date limit 200`);
  for (const { id: scheduleId } of due) {
    const created = await ctx.db.tx(async (sql) => {
      const [s] = await sql`select * from one_erp.recurring_invoices where workspace_id = ${ctx.workspace.id} and id = ${scheduleId} and active for update skip locked`;
      if (!s) return { drafts: [] as string[], autoIssue: false, autoSend: false };
      const sched = { interval: s.interval as Interval, intervalCount: n(s.interval_count), startDate: day(s.start_date), endDate: s.end_date ? day(s.end_date) : null };
      const dates = dueOccurrences(sched, n(s.generated_count), d);
      const drafts: string[] = [];
      const template = await getInvoice(sql, ctx, String(s.template_invoice_id));
      if (!template) {
        await sql`update one_erp.recurring_invoices set active = false where workspace_id = ${ctx.workspace.id} and id = ${scheduleId}`;
        return { drafts, autoIssue: false, autoSend: false };
      }
      for (const occ of dates) drafts.push(await copyInvoice(sql, ctx, template.id, { issueDate: occ, recurringId: String(scheduleId) }));
      const generated = n(s.generated_count) + dates.length;
      const next = nextDateFor(sched, generated);
      await sql`update one_erp.recurring_invoices set generated_count = ${generated}, next_date = ${next}, active = ${next !== null}
        where workspace_id = ${ctx.workspace.id} and id = ${scheduleId}`;
      for (const id of drafts) await indexInvoice(sql, ctx, id);
      if (drafts.length) await ctx.audit.log({ action: "erp.recurring.generated", targetType: "recurring_invoice", targetId: String(scheduleId), data: { drafts } });
      return { drafts, autoIssue: Boolean(s.auto_issue), autoSend: Boolean(s.auto_send) };
    });
    for (const draftId of created.drafts) {
      if (!created.autoIssue) {
        await notifyDraft(ctx, draftId, "A repeating invoice is ready to review");
        continue;
      }
      try {
        await ctx.db.tx((sql) => issueInvoice(sql, ctx, draftId));
        await attachPaymentLink(ctx, draftId);
        if (created.autoSend)
          await ctx.db.tx(async (sql) => {
            const inv = await getInvoice(sql, ctx, draftId);
            if (inv?.partyId && (await getParty(sql, ctx, inv.partyId))?.email) await queueSend(sql, ctx, inv.id);
          });
      } catch (e) {
        if (!(e instanceof UserError || e instanceof NotFoundError)) throw e;
        await notifyDraft(ctx, draftId, `A repeating invoice could not be issued: ${e.message}`);
      }
    }
  }
}

export async function notifyDraft(ctx: ModuleContext, invoiceId: string, title: string, extra: (string | null)[] = []) {
  const to = await adminIds(ctx, extra);
  if (to.length) await ctx.notify({ to, kind: "erp.draft_invoice", groupKey: `invoice:${invoiceId}`, title, link: ctx.href("invoices", invoiceId) });
}

/* ───────── sending ───────── */

/** Mark as sent now and queue the email job (dedupes on a pending job for the same invoice). */
export async function queueSend(sql: Sql, ctx: ModuleContext, invoiceId: string): Promise<void> {
  const [r] = await sql`update one_erp.invoices set sent_at = now(), updated_at = now() where workspace_id = ${ctx.workspace.id} and id = ${invoiceId} returning sent_at`;
  if (!r) throw new NotFoundError("Invoice");
  await ctx.jobs.enqueue("erp.invoice.send", { invoiceId }, { key: `send:${invoiceId}` });
}

/** Job body: email one invoice (first send or a reminder). Integrations run outside the transaction. */
export async function sendInvoiceEmail(ctx: ModuleContext, invoiceId: string, reminderOffset?: number): Promise<void> {
  const data = await ctx.db.tx(async (sql) => {
    const inv = await getInvoice(sql, ctx, invoiceId);
    if (!inv || inv.status === "draft" || inv.status === "void") return null;
    if (reminderOffset !== undefined && !["issued", "partially_paid"].includes(inv.status)) return null;
    const party = inv.partyId ? await getParty(sql, ctx, inv.partyId) : null;
    return { inv, party };
  });
  if (!data) return;
  const { inv, party } = data;
  const markReminder = async (status: "sent" | "skipped" | "failed") => {
    if (reminderOffset === undefined) return;
    await ctx.db.tx((sql) => sql`update one_erp.invoice_reminders set status = ${status} where workspace_id = ${ctx.workspace.id} and invoice_id = ${inv.id} and offset_days = ${reminderOffset}`);
  };
  if (!party?.email) return markReminder("skipped");
  const biz = await ctx.business();
  const links = publicLinks(ctx, inv.id);
  const mail = invoiceEmail({
    businessName: biz.name,
    customerName: party.name,
    number: inv.number ?? "",
    kind: inv.kind,
    amountDue: money(inv.amountDue, inv.currency),
    total: money(inv.total, inv.currency),
    dueDate: inv.dueDate ? dateLabel(inv.dueDate) : null,
    reminderOffset,
    viewUrl: links.view,
    pdfUrl: links.pdf,
    payable: payableOnline(inv),
  });
  const res = await ctx.integrations.email.send({
    to: [party.email],
    subject: mail.subject,
    text: mail.text,
    fromName: biz.defaultFromName ?? biz.name,
    replyTo: biz.replyTo ?? undefined,
    idempotencyKey: reminderOffset === undefined ? `erp-invoice:${inv.id}:${inv.sentAt ?? "first"}` : `erp-invoice:${inv.id}:reminder:${reminderOffset}`,
    tags: { invoice: inv.id },
  });
  if (!res.ok && res.status === "failed") {
    await markReminder("failed");
    throw new Error(`invoice email failed: ${res.error ?? "unknown"}`);
  }
  await markReminder("sent");
}

/** Daily: reminders on the books schedule + one overdue event/notification per invoice. */
export async function runRemindersTick(ctx: ModuleContext): Promise<void> {
  await ctx.db.tx(async (sql) => {
    const books = await getBooks(sql, ctx);
    const d = await today(ctx);
    const open = await sql`select i.id, i.number, i.issue_date, i.due_date, i.amount_due, i.currency, i.status, i.created_by,
        coalesce(array_agg(r.offset_days) filter (where r.offset_days is not null), '{}') as sent
      from one_erp.invoices i left join one_erp.invoice_reminders r on r.invoice_id = i.id and r.workspace_id = i.workspace_id
      where i.workspace_id = ${ctx.workspace.id} and i.kind = 'invoice' and i.status in ('issued','partially_paid') and i.due_date is not null
        and not exists (select 1 from one_erp.record_imports m where m.workspace_id = i.workspace_id and m.record_type = 'erp.invoice' and m.record_id = i.id and m.created_by_import)
      group by i.id limit 2000`;
    const admins = await adminIds(ctx);
    for (const r of open) {
      const due = day(r.due_date);
      const id = String(r.id);
      if (books.reminderOffsets.length) {
        const pick = reminderToSend(due, books.reminderOffsets, (r.sent as number[]).map(Number), d, day(r.issue_date));
        for (const s of pick.skip)
          await sql`insert into one_erp.invoice_reminders (workspace_id, invoice_id, offset_days, status) values (${ctx.workspace.id}, ${id}, ${s}, 'skipped') on conflict do nothing`;
        if (pick.send !== null) {
          const [ins] = await sql`insert into one_erp.invoice_reminders (workspace_id, invoice_id, offset_days, status) values (${ctx.workspace.id}, ${id}, ${pick.send}, 'sent')
            on conflict do nothing returning id`;
          if (ins) await ctx.jobs.enqueue("erp.invoice.send", { invoiceId: id, reminderOffset: pick.send }, { key: `reminder:${id}:${pick.send}` });
        }
      }
      if (isOverdue(r.status as InvoiceStatus, due, d) && (await firstDelivery(sql, ctx, "invoice-overdue", id))) {
        const days = daysOverdue(due, d);
        await ctx.events.publish("erp.invoice.overdue", { invoiceId: id, number: String(r.number ?? ""), daysOverdue: days, amountDueCents: n(r.amount_due), currency: String(r.currency) });
        const to = [...new Set([...admins, ...(await adminIds(ctx, [r.created_by as string | null]))])];
        if (to.length)
          await ctx.notify({ to, kind: "erp.invoice_overdue", groupKey: `invoice:${id}`, title: `Invoice ${r.number} is overdue`, body: `${money(n(r.amount_due), String(r.currency))} was due ${dateLabel(due)}.`, link: ctx.href("invoices", id) });
      }
    }
  });
}

/* ───────── PDF ───────── */

export async function invoicePdf(sql: Sql, ctx: ModuleContext, inv: InvoiceRow): Promise<Uint8Array> {
  const [lines, party, biz, rates] = [await loadLines(sql, ctx, "invoice", inv.id), inv.partyId ? await getParty(sql, ctx, inv.partyId) : null, await ctx.business(), await taxRatesById(sql, ctx)];
  const title = inv.kind === "credit_note" ? "Credit note" : inv.status === "draft" ? "Draft invoice" : "Invoice";
  const meta = [
    ...(inv.number ? [{ label: "Number", value: inv.number }] : []),
    { label: "Date", value: dateLabel(inv.issueDate) },
    ...(inv.kind === "invoice" && inv.dueDate ? [{ label: "Due", value: dateLabel(inv.dueDate) }] : []),
    ...(inv.reference ? [{ label: "Reference", value: inv.reference }] : []),
  ];
  const paid = inv.total - inv.amountDue;
  return renderPdf({
    title,
    meta,
    from: [biz.legalName || biz.name, ...(biz.postalAddress ?? "").split("\n").filter(Boolean)],
    to: { heading: inv.kind === "credit_note" ? "CREDIT TO" : "BILL TO", lines: party ? [party.name, ...party.address.split("\n").filter(Boolean), ...(party.email ? [party.email] : []), ...(party.taxNumber ? [`Tax no. ${party.taxNumber}`] : [])] : ["—"] },
    table: {
      columns: [
        { header: "Description", width: 46 },
        { header: "Qty", width: 9, align: "right" },
        { header: "Price", width: 15, align: "right" },
        { header: "Tax", width: 13, align: "right" },
        { header: "Amount", width: 17, align: "right" },
      ],
      rows: lines.map((l) => [l.description || "—", qty(Number(l.quantity)), money(l.unitPrice, inv.currency), l.taxRateId ? (rates.get(l.taxRateId)?.name ?? "") : "", money(inv.pricesIncludeTax ? l.gross : l.net, inv.currency)]),
    },
    totals: [
      { label: "Subtotal", value: money(inv.subtotal, inv.currency) },
      { label: "Tax", value: money(inv.taxTotal, inv.currency) },
      { label: "Total", value: money(inv.total, inv.currency), bold: inv.kind === "credit_note" || inv.status === "draft" },
      ...(inv.kind === "invoice" && inv.status !== "draft" && inv.status !== "void" ? [...(paid > 0 ? [{ label: "Paid", value: money(-paid, inv.currency) }] : []), { label: "Amount due", value: money(inv.amountDue, inv.currency), bold: true }] : []),
    ],
    notes: [inv.status === "void" ? "This document has been voided." : "", inv.notes].filter(Boolean),
    footer: [biz.legalName || biz.name, inv.number].filter(Boolean).join(" · "),
  });
}

/* ───────── due date for an edited draft ───────── */

export async function defaultDueDate(sql: Sql, ctx: ModuleContext, partyId: string | null, issueDate: IsoDay): Promise<IsoDay> {
  const books = await getBooks(sql, ctx);
  let terms = books.paymentTermsDays;
  if (partyId) {
    const p = await getParty(sql, ctx, partyId);
    if (p?.paymentTermsDays != null) terms = p.paymentTermsDays;
  }
  return dueDateFor(issueDate, { days: terms });
}
