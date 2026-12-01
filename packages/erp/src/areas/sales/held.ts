/**
 * Won deals -> draft invoices, and work that arrived while Operations was switched off.
 *
 * Policy (2026-11-26, owner review pending): core keeps events addressed to a module that is off and delivers them
 * when it is turned back on, flagged `replayed`. Data (a payment received) is applied. Automatic actions (a draft
 * invoice for a won deal) are never run late: the deal is kept in one_erp.held_items and a person reviews it.
 */
import type { ModuleContext, OneEvent, OneEvents, Sql } from "@one/contract";
import type { Op } from "../../server/area.ts";
import { PERM } from "../../server/permissions.ts";
import { fxRateFor, getBooks, systemAccount } from "../../server/books.ts";
import { ensureParty, insertInvoiceDraft } from "../../server/documents.ts";
import { firstDelivery, id, isUuid, n, NotFoundError, today, tx, UserError } from "../../server/util.ts";
import { adminIds, indexInvoice, notifyDraft } from "./server.ts";

export type DealWonPayload = OneEvents["crm.deal.won"];

/** Core sets `replayed: true` (contract v1.1, additive); CRM marks events it publishes while applying one `fromReplay`. */
export function isReplayed(ev: OneEvent<any>): boolean {
  const p = ev.payload as Record<string, unknown> | null;
  return (ev as { replayed?: unknown }).replayed === true || (!!p && typeof p === "object" && p.fromReplay === true);
}

interface Customer {
  name: string;
  email: string | null;
  address: string | null;
  phone: string | null;
  crmCompanyId: string | null;
  crmContactId: string | null;
}

/**
 * The invoice goes to the deal's company if it has one, otherwise to its primary contact; the contact's email is
 * where it can be sent. Details come from the event (CRM sends them) and are topped up from CRM, read as the
 * Automations agent so the result doesn't depend on who reviews it. The deal title is only a last resort.
 */
export async function customerForDeal(ctx: ModuleContext, p: DealWonPayload): Promise<Customer> {
  const pc = p.primaryContact ?? null;
  const contactId = pc?.id ?? p.primaryContactId ?? null;
  let contactName = (pc?.name ?? "").trim();
  let email = (pc?.email ?? "").trim() || null;
  const phone = pc?.phone ?? null;
  let companyName = (p.companyName ?? "").trim();
  let address: string | null = null;
  let companyPhone: string | null = null;
  if (ctx.modules.isActive("crm") && ((contactId && (!contactName || !email)) || p.companyId)) {
    try {
      const sys = await ctx.elevate("draft invoice for a won deal");
      if (contactId && (!contactName || !email)) {
        const c = await sys.modules.call("crm.getContact", { id: contactId });
        if (c) { contactName ||= c.name; email ||= c.email; }
      }
      if (p.companyId) {
        const c = await sys.modules.call("crm.getCompany", { id: p.companyId });
        if (c?.name) { companyName ||= c.name; address = c.address; companyPhone = c.phone; }
      }
    } catch {
      /* CRM unavailable: use what the event carried */
    }
  }
  const company = !!(p.companyId && companyName);
  return {
    name: (company ? companyName : contactName) || (p.title ?? "").trim() || "New customer",
    email,
    address: company ? address : null,
    phone: company ? (companyPhone ?? phone) : phone,
    crmCompanyId: company ? p.companyId : null,
    crmContactId: contactId,
  };
}

async function insertDealInvoice(sql: Sql, ctx: ModuleContext, sourceEventId: string, p: DealWonPayload, cust: Customer): Promise<string | null> {
  const [dup] = await sql`select id from one_erp.invoices where workspace_id = ${ctx.workspace.id} and source_event_id = ${sourceEventId}`;
  if (dup) return null;
  const books = await getBooks(sql, ctx);
  const party = await ensureParty(sql, ctx, { name: cust.name, kind: "customer", email: cust.email, crmCompanyId: cust.crmCompanyId, crmContactId: cust.crmContactId, address: cust.address, phone: cust.phone });
  const currency = /^[A-Z]{3}$/.test(p.currency ?? "") ? p.currency : books.baseCurrency;
  const d = await today(ctx);
  const fx = currency === books.baseCurrency ? "1" : ((await fxRateFor(sql, ctx, currency, d)) ?? "1");
  const sales = await systemAccount(sql, ctx, "sales");
  const invId = await insertInvoiceDraft(sql, ctx, {
    partyId: party.id, issueDate: d, currency, fxRate: fx, reference: (p.title ?? "").slice(0, 200), crmDealId: p.dealId, sourceEventId,
    lines: [{ description: p.title || "Services", quantity: 1, unitPrice: p.amountCents ?? 0, accountId: sales }],
  });
  await ctx.audit.log({ action: "erp.invoice.created", targetType: "invoice", targetId: invId, data: { fromDeal: p.dealId } });
  await indexInvoice(sql, ctx, invId);
  return invId;
}

/** Live delivery: create the draft invoice for a won deal (idempotent on the event). */
export async function draftInvoiceFromDeal(ctx: ModuleContext, sourceEventId: string, p: DealWonPayload, notifyIds: (string | null)[]): Promise<string | null> {
  const cust = await customerForDeal(ctx, p);
  const created = await ctx.db.tx(async (sql) => {
    if (!(await firstDelivery(sql, ctx, "deal-won-draft-invoice", sourceEventId))) return null;
    return insertDealInvoice(sql, ctx, sourceEventId, p, cust);
  });
  if (created) await notifyDraft(ctx, created, `Draft invoice ready for won deal “${p.title}”`, notifyIds);
  return created;
}

/* ───────── held items ───────── */

/** Why a won deal waits for a person: "off" = arrived while Operations was off; "sync" = came in from a connected app. */
export type HeldReason = "off" | "sync";

export async function holdDealWon(sql: Sql, ctx: ModuleContext, eventId: string, p: DealWonPayload, occurredAt: string, reason: HeldReason = "off"): Promise<boolean> {
  const rows = await sql`insert into one_erp.held_items (workspace_id, kind, source_event_id, payload, arrived_at)
    values (${ctx.workspace.id}, 'deal_won', ${eventId}, ${sql.json({ ...p, heldReason: reason } as never)}, ${occurredAt}) on conflict do nothing returning id`;
  return rows.length > 0;
}

export interface HeldDeal {
  id: string;
  eventId: string;
  title: string;
  amountCents: number | null;
  currency: string;
  arrivedAt: string;
  payload: DealWonPayload;
}

export async function openHeldCount(sql: Sql, ctx: ModuleContext): Promise<number> {
  const [r] = await sql`select count(*)::int as c from one_erp.held_items where workspace_id = ${ctx.workspace.id} and resolved_at is null`;
  return n(r?.c);
}

export async function listHeld(sql: Sql, ctx: ModuleContext): Promise<HeldDeal[]> {
  const rows = await sql`select * from one_erp.held_items where workspace_id = ${ctx.workspace.id} and resolved_at is null order by arrived_at limit 500`;
  return rows.map((r) => {
    const p = (r.payload ?? {}) as DealWonPayload;
    return {
      id: String(r.id), eventId: String(r.source_event_id), title: p.title || "Untitled deal",
      amountCents: p.amountCents == null ? null : Number(p.amountCents), currency: p.currency || "", arrivedAt: new Date(r.arrived_at as string).toISOString(), payload: p,
    };
  });
}

/** Open held items and how many of them came from a connected app (one statement). */
export async function heldCounts(sql: Sql, ctx: ModuleContext): Promise<{ count: number; synced: number }> {
  const [r] = await sql`select count(*)::int as c, (count(*) filter (where payload->>'heldReason' = 'sync'))::int as s
    from one_erp.held_items where workspace_id = ${ctx.workspace.id} and resolved_at is null`;
  return { count: n(r?.c), synced: n(r?.s) };
}

/** Headline for the held won deals, by why they wait. */
export function heldHeadline(count: number, synced: number): string {
  const deals = `${count} won ${count === 1 ? "deal" : "deals"}`;
  if (!synced) return `${deals} arrived while Operations was off`;
  if (synced === count) return `${deals} came in from a connected app`;
  return `${deals} to review before invoicing`;
}

export async function notifyHeld(ctx: ModuleContext): Promise<void> {
  const { count, synced } = await ctx.db.tx((sql) => heldCounts(sql, ctx));
  if (!count) return;
  const to = await adminIds(ctx);
  if (to.length)
    await ctx.notify({
      to, kind: "erp.draft_invoice", groupKey: "erp:held-deals",
      title: heldHeadline(count, synced),
      body: "No invoices were created for them. Review them to create draft invoices or dismiss them.",
      link: ctx.href("invoices", "held"),
    });
}

/** Review: lock the item, create its invoice and resolve it in one transaction (double clicks and a parallel dismiss are serialised). */
async function invoiceHeld(ctx: ModuleContext, heldId: string): Promise<string | null> {
  const [peek] = await tx(ctx, (sql) => sql`select payload from one_erp.held_items where workspace_id = ${ctx.workspace.id} and id = ${heldId}`);
  if (!peek) throw new NotFoundError("Item");
  const payload = (peek.payload ?? {}) as DealWonPayload;
  const cust = await customerForDeal(ctx, payload); // CRM reads outside the lock
  const invId = await tx(ctx, async (sql) => {
    const [r] = await sql`select * from one_erp.held_items where workspace_id = ${ctx.workspace.id} and id = ${heldId} for update`;
    if (!r) throw new NotFoundError("Item");
    if (r.resolved_at) throw new UserError("This item was already reviewed");
    const eventId = String(r.source_event_id);
    const made = await insertDealInvoice(sql, ctx, eventId, payload, cust);
    const [inv] = made ? [{ id: made }] : await sql`select id from one_erp.invoices where workspace_id = ${ctx.workspace.id} and source_event_id = ${eventId}`;
    await sql`update one_erp.held_items set resolved_at = now(), resolved_by = ${ctx.principal.id}, resolution = 'invoiced', invoice_id = ${inv?.id ?? null}
      where workspace_id = ${ctx.workspace.id} and id = ${heldId}`;
    return made;
  });
  if (invId) await ctx.audit.log({ action: "erp.held.invoiced", targetType: "invoice", targetId: invId, data: { heldId, dealId: payload.dealId } });
  return invId;
}

async function dismissHeld(ctx: ModuleContext, heldIds: string[] | "all"): Promise<number> {
  const n = await tx(ctx, async (sql) => {
    const rows = heldIds === "all"
      ? await sql`update one_erp.held_items set resolved_at = now(), resolved_by = ${ctx.principal.id}, resolution = 'dismissed'
          where workspace_id = ${ctx.workspace.id} and resolved_at is null returning id`
      : await sql`update one_erp.held_items set resolved_at = now(), resolved_by = ${ctx.principal.id}, resolution = 'dismissed'
          where workspace_id = ${ctx.workspace.id} and id = any(${heldIds}::uuid[]) and resolved_at is null returning id`;
    return rows.length;
  });
  if (n) await ctx.audit.log({ action: "erp.held.dismissed", targetType: "held_item", data: { count: n } });
  return n;
}

export const heldOps: Record<string, Op> = {
  "held.invoice": {
    permission: PERM.invoiceManage,
    description: "Create the draft invoice for a won deal that arrived while Operations was off. Fields: id (held item).",
    run: async (ctx, i) => {
      const heldId = id(i, "id");
      const invId = await invoiceHeld(ctx, heldId);
      return invId ? { id: invId, message: "Draft invoice created", redirect: `invoices/${invId}` } : { message: "The invoice already exists" };
    },
  },
  "held.invoiceAll": {
    permission: PERM.invoiceManage,
    description: "Create draft invoices for every won deal that arrived while Operations was off.",
    run: async (ctx) => {
      const items = (await tx(ctx, (sql) => listHeld(sql, ctx))).slice(0, 50); // bounded per click
      let made = 0;
      for (const h of items) {
        try {
          if (await invoiceHeld(ctx, h.id)) made++;
        } catch (e) {
          if (!(e instanceof UserError)) throw e; // reviewed in parallel: skip
        }
      }
      const left = await tx(ctx, (sql) => openHeldCount(sql, ctx));
      const msg = made ? `${made} draft ${made === 1 ? "invoice" : "invoices"} created` : "Nothing left to invoice";
      return { message: left ? `${msg}. ${left} still to review.` : msg, redirect: left ? "invoices/held" : made ? "invoices?status=draft" : "invoices" };
    },
  },
  "held.dismiss": {
    permission: PERM.invoiceManage,
    description: "Dismiss a won deal that arrived while Operations was off (no invoice). Fields: id, or all=true.",
    run: async (ctx, i) => {
      const all = String(i.all ?? "") === "true";
      const heldId = all ? null : id(i, "id");
      if (heldId && !isUuid(heldId)) throw new NotFoundError("Item");
      const count = await dismissHeld(ctx, all ? "all" : [heldId!]);
      return { message: count ? (count === 1 ? "Dismissed" : `${count} dismissed`) : "Nothing to dismiss", redirect: all ? "invoices" : undefined };
    },
  },
};
