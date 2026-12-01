/** Sales wiring to the rest of One: event consumers, jobs, module exports, agent tools, entity cards, agent reads. */
import { job, on, type AgentTool, type EntityCard, type ModuleContext, type ModuleExport } from "@one/contract";
import type { ReadFn } from "../../server/area.ts";
import { opTool } from "../../server/area.ts";
import { PERM } from "../../server/permissions.ts";
import { fxRateFor, getBooks, readBooksCurrency, systemAccount, systemAccounts } from "../../server/books.ts";
import { ensureParty, getInvoice, getParty, insertInvoiceDraft } from "../../server/documents.ts";
import { recordPayment } from "../../server/payments.ts";
import { day, dayOrNull, firstDelivery, isUuid, n, NotFoundError, today, tx, UserError } from "../../server/util.ts";
import { money, dateLabel } from "../../ui/fmt.ts";
import { diffDays } from "../../domain/dates.ts";
import { creditNoteLabel, displayStatus } from "./logic.ts";
import { invoiceDetail, listCustomers, listInvoices, listRecurring, receivables } from "./queries.ts";
import { adminIds, docLabel, indexInvoice, notifyDraft, runRecurringTick, runRemindersTick, saveInvoiceLines, sendInvoiceEmail } from "./server.ts";
import { ops } from "./ops.ts";
import { draftInvoiceFromDeal, holdDealWon, isReplayed, notifyHeld, type DealWonPayload } from "./held.ts";

/* ───────── consumers ───────── */

export const consumes = [
  on("deal-won-draft-invoice", "crm.deal.won", async (ev, ctx) => {
    // Arrived while Operations was off, or came from an import / sync (ev.source: a connected app catching up with
    // deals won elsewhere): never invoice on our own. Keep it for a person to review.
    if (isReplayed(ev) || ev.source) {
      const reason = ev.source ? "sync" : "off";
      const fresh = await ctx.db.tx(async (sql) => {
        if (!(await firstDelivery(sql, ctx, "deal-won-draft-invoice", ev.id))) return false;
        return holdDealWon(sql, ctx, ev.id, ev.payload as DealWonPayload, ev.occurredAt, reason);
      });
      if (fresh) await notifyHeld(ctx);
      return;
    }
    await draftInvoiceFromDeal(ctx, ev.id, ev.payload as DealWonPayload, [ev.payload.ownerId, ev.actorId]);
  }),
  on("online-payment-received", "core.payment.updated", async (ev, ctx) => {
    // A payment that arrived while Operations was off is still recorded (money received is data, not an action).
    const p = ev.payload;
    if (p.module !== "erp") return;
    const invoiceId = p.metadata?.invoiceId ?? p.reference;
    const ref = isUuid(invoiceId) ? invoiceId : null;
    if (p.status === "refunded") {
      // no automatic reversal: a person decides how to record the refund
      const fresh = await ctx.db.tx((sql) => firstDelivery(sql, ctx, "online-payment-received", ev.id));
      if (fresh) await alertAdmins(ctx, ref, `An online payment of ${money(p.amountCents, p.currency)} was refunded`, "Record the refund in the books (void the payment or add a bank line).");
      return;
    }
    if (p.status !== "succeeded" || !(p.amountCents > 0)) return;
    let alert: { title: string; body: string } | null = null;
    await ctx.db.tx(async (sql) => {
      if (!(await firstDelivery(sql, ctx, "online-payment-received", ev.id))) return;
      if (p.providerRef) {
        const [seen] = await sql`select id from one_erp.payments where workspace_id = ${ctx.workspace.id} and provider_ref = ${p.providerRef}`;
        if (seen) return;
      }
      const inv = ref ? await getInvoice(sql, ctx, ref, { lock: true }) : null;
      const amountText = money(p.amountCents, p.currency);
      if (!inv || inv.kind !== "invoice" || !inv.partyId) {
        await ctx.audit.log({ action: "erp.payment.unmatched", targetType: "invoice", targetId: ref ?? undefined, data: { providerRef: p.providerRef, amountCents: p.amountCents, currency: p.currency } });
        alert = { title: `Online payment of ${amountText} could not be matched`, body: "No matching invoice was found. Check your payment provider and record it by hand." };
        return;
      }
      const currency = (p.currency || inv.currency).toUpperCase();
      const open = ["issued", "partially_paid"].includes(inv.status) && currency === inv.currency;
      const allocated = open ? Math.min(p.amountCents, inv.amountDue) : 0;
      const sys = await systemAccounts(sql, ctx);
      try {
        await recordPayment(sql, ctx, {
          direction: "in", partyId: inv.partyId, day: await today(ctx), amount: p.amountCents, currency, accountId: sys.bank,
          method: "online", reference: `Paid online${inv.number ? ` for ${inv.number}` : ""}`, providerRef: p.providerRef || null,
          allocations: allocated > 0 ? [{ docId: inv.id, amount: allocated }] : [],
        });
      } catch (e) {
        if (!(e instanceof UserError)) throw e;
        await ctx.audit.log({ action: "erp.payment.unmatched", targetType: "invoice", targetId: inv.id, data: { providerRef: p.providerRef, reason: e.message } });
        alert = { title: `Online payment of ${amountText} for ${docLabel(inv)} needs attention`, body: `It could not be recorded automatically: ${e.message}` };
        return;
      }
      await indexInvoice(sql, ctx, inv.id);
      const extra = p.amountCents - allocated;
      if (extra > 0)
        alert = allocated > 0
          ? { title: `${docLabel(inv)} was overpaid online`, body: `${money(extra, currency)} more than was owed is kept as credit for the customer. Decide whether to refund it.` }
          : { title: `Online payment of ${amountText} received for ${docLabel(inv)}`, body: `The invoice was not open for payment (${inv.status === "paid" ? "already paid" : inv.status}), so it is kept as credit for the customer. Decide whether to refund it.` };
    });
    const a = alert as { title: string; body: string } | null;
    if (a) await alertAdmins(ctx, ref, a.title, a.body);
  }),
];

async function alertAdmins(ctx: ModuleContext, invoiceId: string | null, title: string, body: string) {
  const to = await adminIds(ctx);
  if (to.length) await ctx.notify({ to, kind: "erp.invoice_paid", groupKey: invoiceId ? `invoice:${invoiceId}` : undefined, title, body, link: invoiceId ? ctx.href("invoices", invoiceId) : ctx.href("invoices") });
}

/* ───────── jobs ───────── */

export const jobs = [
  job("erp.recurring.tick", async (_p, ctx) => runRecurringTick(ctx), "0 * * * *"),
  job("erp.reminders.tick", async (_p, ctx) => runRemindersTick(ctx), "0 8 * * *"),
  job("erp.invoice.send", async (p, ctx) => sendInvoiceEmail(ctx, p.invoiceId, p.reminderOffset)),
];

/* ───────── exports ───────── */

const invoicesForCompany: ModuleExport<"erp.invoicesForCompany"> = async (input, ctx) => {
  if (!ctx.can(PERM.invoiceView)) return [];
  const limit = Math.min(Math.max(Number(input.limit ?? 20) || 20, 1), 100);
  return tx(ctx, async (sql) => {
    const rows = await sql`select i.* from one_erp.invoices i join one_erp.parties p on p.id = i.party_id and p.workspace_id = i.workspace_id
      where i.workspace_id = ${ctx.workspace.id} and p.crm_company_id = ${input.crmCompanyId} and i.kind = 'invoice' and i.status <> 'void'
      order by i.issue_date desc, i.created_at desc limit ${limit}`;
    const d = await today(ctx);
    return rows.map((r) => ({
      id: String(r.id),
      number: (r.number as string | null) ?? null,
      status: displayStatus("invoice", String(r.status), dayOrNull(r.due_date), d),
      totalCents: n(r.total),
      amountDueCents: n(r.amount_due),
      currency: String(r.currency),
      issueDate: day(r.issue_date),
      dueDate: dayOrNull(r.due_date),
      url: ctx.href("invoices", String(r.id)),
    }));
  });
};

const createDraftInvoice: ModuleExport<"erp.createDraftInvoice"> = async (input, ctx) => {
  ctx.requirePermission(PERM.invoiceManage);
  return tx(ctx, async (sql) => {
    const books = await getBooks(sql, ctx);
    const party = await ensureParty(sql, ctx, { name: input.customerName, kind: "customer", email: input.customerEmail ?? null, crmCompanyId: input.crmCompanyId ?? null });
    const currency = input.currency && /^[A-Z]{3}$/.test(input.currency) ? input.currency : (party.currency ?? books.baseCurrency);
    const d = await today(ctx);
    const fx = currency === books.baseCurrency ? "1" : ((await fxRateFor(sql, ctx, currency, d)) ?? "1");
    const sales = await systemAccount(sql, ctx, "sales");
    const invId = await insertInvoiceDraft(sql, ctx, { partyId: party.id, issueDate: d, currency, fxRate: fx, crmDealId: input.crmDealId ?? null, lines: [] });
    const inv = (await getInvoice(sql, ctx, invId))!;
    await saveInvoiceLines(
      sql, ctx, invId,
      (input.lines ?? []).slice(0, 200).map((l) => ({ description: String(l.description ?? ""), quantity: l.quantity ?? 1, unitPrice: Math.round(Number(l.unitPriceCents) || 0), accountId: sales })),
      inv.pricesIncludeTax,
    );
    await ctx.audit.log({ action: "erp.invoice.created", targetType: "invoice", targetId: invId, data: { via: "module call" } });
    await indexInvoice(sql, ctx, invId);
    return { id: invId, url: ctx.href("invoices", invId) };
  });
};

const receivablesSummary: ModuleExport<"erp.receivablesSummary"> = async (_input, ctx) => {
  ctx.requirePermission(PERM.invoiceView);
  return tx(ctx, async (sql) => {
    const r = await receivables(sql, ctx, await today(ctx));
    return { currency: r.currency, outstandingCents: r.outstandingCents, overdueCents: r.overdueCents, overdueCount: r.overdueCount, asOf: new Date().toISOString() };
  });
};

/** Books currency only. No permission beyond workspace membership (a currency code, no amounts); never sets books up. */
const booksCurrency: ModuleExport<"erp.booksCurrency"> = async (_input, ctx) => ({ currency: await tx(ctx, (sql) => readBooksCurrency(sql, ctx)) });

/** Rate presence only (no amounts), so the connection page can tell before a sync whether foreign rows will wait. */
const hasExchangeRate: ModuleExport<"erp.hasExchangeRate"> = async (input, ctx) => {
  const currency = String(input?.currency ?? "").trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new UserError("Give a three-letter currency code, for example EUR");
  return tx(ctx, async (sql) => {
    if (currency === (await readBooksCurrency(sql, ctx))) return { has: true, from: null };
    const [r] = await sql`select min(day)::text as first from one_erp.fx_rates where workspace_id = ${ctx.workspace.id} and currency = ${currency}`;
    return r?.first ? { has: true, from: String(r.first).slice(0, 10) } : { has: false, from: null };
  });
};

export const exportsTable: Record<string, ModuleExport<any>> = { invoicesForCompany, createDraftInvoice, receivablesSummary, booksCurrency, hasExchangeRate };

/* ───────── entity card ───────── */

const LABELS: Record<string, string> = { draft: "Draft", issued: "Awaiting payment", overdue: "Overdue", partially_paid: "Partly paid", paid: "Paid", void: "Void" };
const TONES: Record<string, NonNullable<EntityCard["status"]>["tone"]> = { draft: "neutral", issued: "accent", overdue: "danger", partially_paid: "warning", paid: "success", void: "neutral" };

export const entities = {
  invoice: async (invoiceId: string, ctx: ModuleContext): Promise<EntityCard | null> => {
    ctx.requirePermission(PERM.invoiceView);
    if (!isUuid(invoiceId)) return null;
    return tx(ctx, async (sql) => {
      const inv = await getInvoice(sql, ctx, invoiceId);
      if (!inv) return null;
      const party = inv.partyId ? await getParty(sql, ctx, inv.partyId) : null;
      const st = displayStatus(inv.kind, inv.status, inv.dueDate, await today(ctx));
      const label = (inv.kind === "credit_note" ? creditNoteLabel(st) : undefined) ?? LABELS[st] ?? st;
      return {
        title: docLabel(inv),
        subtitle: party?.name,
        status: { label, tone: TONES[st] ?? "neutral" },
        fields: [
          { label: "Total", value: money(inv.total, inv.currency) },
          ...(inv.kind === "invoice" ? [{ label: "Amount due", value: money(inv.status === "draft" ? inv.total : inv.amountDue, inv.currency) }] : []),
          ...(inv.kind === "invoice" && inv.dueDate && inv.status !== "paid" && inv.status !== "void" ? [{ label: "Due", value: dateLabel(inv.dueDate) }] : []),
        ],
        url: ctx.href("invoices", inv.id),
        icon: "receipt",
      };
    });
  },
};

/* ───────── agent tools ───────── */

const LINES_SCHEMA = {
  type: "array",
  items: {
    type: "object",
    properties: {
      description: { type: "string" },
      quantity: { type: "number" },
      unitPrice: { type: "integer", description: "Price per unit in cents (minor units)" },
      taxRateId: { type: "string" },
      itemId: { type: "string" },
    },
    required: ["description", "unitPrice"],
  },
};

export const tools: AgentTool[] = [
  opTool(
    "create_draft_invoice",
    ops["invoice.save"]!,
    {
      type: "object",
      properties: {
        partyId: { type: "string", description: "Existing customer id" },
        customerName: { type: "string", description: "Customer name (found or created) when partyId is absent" },
        customerEmail: { type: "string" },
        issueDate: { type: "string", description: "YYYY-MM-DD" },
        dueDate: { type: "string", description: "YYYY-MM-DD; default from payment terms" },
        currency: { type: "string" },
        reference: { type: "string" },
        notes: { type: "string" },
        lines: LINES_SCHEMA,
      },
      required: ["lines"],
    },
    async (ctx, input) => {
      ctx.requirePermission(PERM.invoiceManage);
      const { id: _id, kind: _kind, ...rest } = input;
      return ops["invoice.save"]!.run(ctx, rest);
    },
  ),
  {
    id: "erp.list_overdue_invoices",
    description: "List unpaid invoices past their due date (oldest first) with customer, amount due and days overdue.",
    inputSchema: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 200 } } },
    permission: PERM.invoiceView,
    destructive: false,
    run: async (input, ctx) => {
      ctx.requirePermission(PERM.invoiceView);
      const limit = Math.min(Math.max(Number((input as { limit?: number } | null)?.limit ?? 50) || 50, 1), 200);
      return tx(ctx, async (sql) => {
        const d = await today(ctx);
        const { rows } = await listInvoices(sql, ctx, d, { tab: "overdue", limit: 2000 });
        const out = rows
          .sort((a, b) => ((a.dueDate ?? "") < (b.dueDate ?? "") ? -1 : 1))
          .slice(0, limit)
          .map((r) => ({ id: r.id, number: r.number, customer: r.customerName, amountDueCents: r.amountDue, currency: r.currency, dueDate: r.dueDate, daysOverdue: r.dueDate ? diffDays(d, r.dueDate) : 0, url: ctx.href("invoices", r.id) }));
        return { asOf: d, count: out.length, invoices: out };
      });
    },
  },
  opTool(
    "record_invoice_payment",
    ops["invoice.recordPayment"]!,
    {
      type: "object",
      properties: {
        id: { type: "string", description: "Invoice id" },
        amountCents: { type: "integer", description: "Amount received in cents; default the full amount due" },
        date: { type: "string", description: "YYYY-MM-DD; default today" },
        method: { type: "string", enum: ["bank", "cash", "card", "online", "other"] },
        reference: { type: "string" },
        accountId: { type: "string", description: "Bank or cash account id; default the main bank account" },
      },
      required: ["id"],
    },
    async (ctx, input) => {
      ctx.requirePermission(PERM.invoiceManage);
      return ops["invoice.recordPayment"]!.run(ctx, input);
    },
  ),
];

/* ───────── agent reads ───────── */

export const reads: Record<string, ReadFn> = {
  /** GET invoices?status=&q=&partyId=  |  invoices/<id>  |  invoices/summary (receivables) */
  invoices: async ({ ctx, rest, query }) => {
    ctx.requirePermission(PERM.invoiceView);
    return tx(ctx, async (sql) => {
      const d = await today(ctx);
      if (rest[0] === "summary") return receivables(sql, ctx, d);
      if (rest[0]) {
        if (!isUuid(rest[0])) throw new NotFoundError("Invoice");
        const det = await invoiceDetail(sql, ctx, rest[0], d);
        if (!det) throw new NotFoundError("Invoice");
        return { ...det, url: ctx.href("invoices", det.invoice.id) };
      }
      const partyId = query.get("partyId");
      const { rows, counts } = await listInvoices(sql, ctx, d, { tab: query.get("status"), q: query.get("q"), partyId: isUuid(partyId) ? partyId : null, limit: Number(query.get("limit")) || 200 });
      return { asOf: d, counts, invoices: rows };
    });
  },
  /** GET customers?q=  |  customers/<id> */
  customers: async ({ ctx, rest, query }) => {
    ctx.requirePermission(PERM.invoiceView);
    return tx(ctx, async (sql) => {
      const d = await today(ctx);
      if (rest[0]) {
        if (!isUuid(rest[0])) throw new NotFoundError("Customer");
        const { baseCurrency, rows } = await listCustomers(sql, ctx, d, { includeArchived: true });
        const c = rows.find((r) => r.id === rest[0]);
        if (!c) throw new NotFoundError("Customer");
        const invoices = await listInvoices(sql, ctx, d, { partyId: c.id });
        return { baseCurrency, customer: c, invoices: invoices.rows };
      }
      return listCustomers(sql, ctx, d, { q: query.get("q") });
    });
  },
  /** GET recurring-invoices */
  "recurring-invoices": async ({ ctx }) => {
    ctx.requirePermission(PERM.invoiceView);
    return tx(ctx, async (sql) => ({ schedules: await listRecurring(sql, ctx) }));
  },
};
