/** Sales ops: one mutation each, same code for forms, the agent API and agent tools. */
import type { ModuleContext, Sql } from "@one/contract";
import type { Op, OpResult } from "../../server/area.ts";
import { PERM } from "../../server/permissions.ts";
import { getBooks, resolveRate, systemAccount, systemAccounts } from "../../server/books.ts";
import { ensureParty, getInvoice, getParty, insertInvoiceDraft, loadLines, normaliseLines, type LineIn } from "../../server/documents.ts";
import { recordPayment, voidPayment, type PaymentMethod } from "../../server/payments.ts";
import { validateDocument } from "../../domain/documents.ts";
import { bool, currencyField, dateField, day, id, idOrNull, int, json, moneyField, NotFoundError, str, strOrNull, today, tx, UserError, type Input } from "../../server/util.ts";
import { money } from "../../ui/fmt.ts";
import { parseAiDraft, groupTimesheetLines } from "./logic.ts";
import {
  applyCredit, attachPaymentLink, copyInvoice, creditNoteFrom, defaultDueDate, docLabel, indexInvoice, issueInvoice, nextDateFor, queueSend, saveInvoiceLines, stripLine,
  unbilledEntries, voidInvoice, type ScheduleInput,
} from "./server.ts";
import type { Interval } from "../../domain/schedule.ts";

const go = (invoiceId: string, extra = ""): string => `invoices/${invoiceId}${extra}`;

/** Lines from the editor (unitPrice in cents) or agents (unitPrice or unitPriceCents). */
function linesFrom(i: Input, defaultAccount: string): LineIn[] {
  const raw = json<unknown[]>(i, "lines", []);
  const mapped = Array.isArray(raw)
    ? raw.map((l) => {
        const o = (l ?? {}) as Record<string, unknown>;
        return o.unitPrice === undefined && o.unitPriceCents !== undefined ? { ...o, unitPrice: o.unitPriceCents } : o;
      })
    : raw;
  return normaliseLines(mapped, defaultAccount).filter((l) => l.description.trim() || l.itemId || l.unitPrice);
}

async function resolveCustomer(ctx: ModuleContext, sql: Sql, i: Input): Promise<string | null> {
  const pid = idOrNull(i, "partyId");
  if (pid) {
    const p = await getParty(sql, ctx, pid);
    if (!p) throw new UserError("Customer not found", [{ path: "partyId", message: "Not found" }]);
    return p.id;
  }
  const name = str(i, "customerName", { max: 200 });
  if (!name) return null;
  const email = strOrNull(i, "customerEmail", 320);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new UserError("Enter a valid email for the customer", [{ path: "customerEmail", message: "Invalid" }]);
  return (await ensureParty(sql, ctx, { name, kind: "customer", email })).id;
}

/** Create or update a draft invoice / credit note. */
async function saveInvoice(ctx: ModuleContext, i: Input): Promise<OpResult> {
  const invoiceId = idOrNull(i, "id");
  return tx(ctx, async (sql) => {
    const books = await getBooks(sql, ctx);
    const existing = invoiceId ? await getInvoice(sql, ctx, invoiceId, { lock: true }) : null;
    if (invoiceId && !existing) throw new NotFoundError("Invoice");
    if (existing && existing.status !== "draft") throw new UserError("Only drafts can be edited. Issue a credit note to change an issued invoice.");
    const kind = existing?.kind ?? (str(i, "kind") === "credit_note" ? "credit_note" : "invoice");
    const partyId = (await resolveCustomer(ctx, sql, i)) ?? (existing && !("partyId" in i) && !("customerName" in i) ? existing.partyId : null);
    const party = partyId ? await getParty(sql, ctx, partyId) : null;
    const issueDate = dateField(i, "issueDate", { label: "Invoice date" }) ?? existing?.issueDate ?? (await today(ctx));
    const currency = currencyField(i, "currency", existing?.currency ?? party?.currency ?? books.baseCurrency);
    const fxRaw = str(i, "fxRate");
    const fxRate = currency === books.baseCurrency ? "1" : fxRaw ? await resolveRate(sql, ctx, currency, issueDate, fxRaw) : (existing && existing.currency === currency ? existing.fxRate : await resolveRate(sql, ctx, currency, issueDate).catch(() => "1"));
    const salesAccount = await systemAccount(sql, ctx, "sales");
    const lines = "lines" in i || !existing ? linesFrom(i, salesAccount) : null;
    const pit = "pricesIncludeTax" in i ? bool(i, "pricesIncludeTax") : (existing?.pricesIncludeTax ?? books.pricesIncludeTax);
    let dueDate = dateField(i, "dueDate", { label: "Due date" });
    if (kind === "credit_note") dueDate = null;
    else if (!dueDate) dueDate = existing && !("issueDate" in i) && !("partyId" in i) ? existing.dueDate : await defaultDueDate(sql, ctx, partyId, issueDate);
    if (lines) {
      const issues = validateDocument({ kind, currency, issueDate, dueDate, partyId, lines: lines.map((l) => ({ ...l, accountId: l.accountId ?? "" })) }, false);
      if (issues.length) throw new UserError(issues[0]!.message, issues);
    }
    const reference = "reference" in i || !existing ? str(i, "reference", { max: 200 }) : existing.reference;
    const notes = "notes" in i ? str(i, "notes", { max: 5000 }) : existing?.notes;
    let docId: string;
    if (existing) {
      await sql`update one_erp.invoices set party_id = ${partyId}, issue_date = ${issueDate}, due_date = ${dueDate}, currency = ${currency}, fx_rate = ${fxRate},
        reference = ${reference}, notes = ${notes ?? existing.notes}, prices_include_tax = ${pit}, updated_at = now()
        where workspace_id = ${ctx.workspace.id} and id = ${existing.id}`;
      // no new lines: re-save the current ones so totals follow a changed tax setting
      const keep = lines ?? (await loadLines(sql, ctx, "invoice", existing.id)).map((l) => ({ ...stripLine(l), timesheetEntryIds: l.timesheetEntryIds }));
      await saveInvoiceLines(sql, ctx, existing.id, keep, pit);
      docId = existing.id;
    } else {
      const creditForId = kind === "credit_note" ? idOrNull(i, "creditForId") : null;
      docId = await insertInvoiceDraft(sql, ctx, {
        kind, partyId, issueDate, dueDate, currency, fxRate, reference, notes: notes ?? undefined, lines: [], pricesIncludeTax: pit, creditForId,
      });
      await saveInvoiceLines(sql, ctx, docId, lines ?? [], pit);
    }
    await ctx.audit.log({ action: existing ? "erp.invoice.updated" : "erp.invoice.created", targetType: "invoice", targetId: docId });
    await indexInvoice(sql, ctx, docId);
    await ctx.realtime.publish(`erp:invoice:${docId}`, { changed: true });
    const inv = (await getInvoice(sql, ctx, docId))!;
    return { id: docId, redirect: go(docId), message: existing ? "Draft saved" : `${kind === "credit_note" ? "Credit note" : "Invoice"} draft created`, data: inv };
  });
}

export const ops: Record<string, Op> = {
  "invoice.save": {
    permission: PERM.invoiceManage,
    description:
      "Create or update a draft invoice/credit note. Fields: id? (draft to update), kind? (invoice|credit_note), partyId OR customerName (+customerEmail) for a new customer, issueDate, dueDate?, currency?, fxRate?, reference?, notes?, pricesIncludeTax?, creditForId?, lines: [{description, quantity, unitPrice (cents), taxRateId?, itemId?, accountId?}].",
    run: saveInvoice,
  },
  "invoice.issue": {
    permission: PERM.invoiceManage,
    description: "Issue a draft: gives it a number, records it in the books (and stock), creates the payment link. Fields: id, returnToStock? (credit notes).",
    run: async (ctx, i) => {
      const invoiceId = id(i, "id");
      const issued = await tx(ctx, (sql) => issueInvoice(sql, ctx, invoiceId, { returnToStock: bool(i, "returnToStock") }));
      // after commit; never fails the issue (no link = manual payment instructions for the customer)
      await attachPaymentLink(ctx, issued.id);
      const inv = (await tx(ctx, (sql) => getInvoice(sql, ctx, issued.id))) ?? issued;
      return { id: inv.id, redirect: go(inv.id), message: `${docLabel(inv)} issued`, data: inv };
    },
  },
  "invoice.send": {
    permission: PERM.invoiceSend,
    description: "Email an issued invoice or credit note to the customer (with the online view + PDF links). Fields: id.",
    run: async (ctx, i) => {
      const invoiceId = id(i, "id");
      return tx(ctx, async (sql) => {
        const inv = await getInvoice(sql, ctx, invoiceId);
        if (!inv) throw new NotFoundError("Invoice");
        if (inv.status === "draft") throw new UserError("Issue the invoice before sending it");
        if (inv.status === "void") throw new UserError("A void invoice can't be sent");
        const party = inv.partyId ? await getParty(sql, ctx, inv.partyId) : null;
        if (!party?.email) throw new UserError(`Add an email address for ${party?.name ?? "the customer"} first`);
        if (!(await ctx.rateLimit(`invoice-send:${inv.id}`, 10, 3600))) throw new UserError("This invoice was sent many times in the last hour. Try again later.");
        await queueSend(sql, ctx, inv.id);
        await ctx.audit.log({ action: "erp.invoice.sent", targetType: "invoice", targetId: inv.id, data: { to: party.email } });
        return { id: inv.id, message: `Sending to ${party.email}` };
      });
    },
  },
  "invoice.void": {
    permission: PERM.invoiceManage,
    destructive: true,
    description: "Discard a draft, or void an issued invoice/credit note that has no payments or applied credit (reverses the books and stock). Fields: id.",
    run: async (ctx, i) => {
      const invoiceId = id(i, "id");
      const inv = await tx(ctx, (sql) => voidInvoice(sql, ctx, invoiceId));
      return { id: inv.id, redirect: go(inv.id), message: inv.number ? `${docLabel(inv)} voided` : "Draft discarded", data: inv };
    },
  },
  "invoice.duplicate": {
    permission: PERM.invoiceManage,
    description: "Copy an invoice into a new draft dated today. Fields: id.",
    run: async (ctx, i) => {
      const src = id(i, "id");
      const newId = await tx(ctx, async (sql) => {
        const nid = await copyInvoice(sql, ctx, src);
        await ctx.audit.log({ action: "erp.invoice.created", targetType: "invoice", targetId: nid, data: { copiedFrom: src } });
        await indexInvoice(sql, ctx, nid);
        return nid;
      });
      return { id: newId, redirect: go(newId, "/edit"), message: "Copy created" };
    },
  },
  "invoice.recordPayment": {
    permission: PERM.invoiceManage,
    description: "Record money received for an invoice. Fields: id (invoice), amount (e.g. \"120.50\") or amountCents (default: all that is owed), date?, accountId? (bank/cash account; default main bank), method? (bank|cash|card|online|other), reference?, fxRate?.",
    run: async (ctx, i) => {
      const invoiceId = id(i, "id");
      return tx(ctx, async (sql) => {
        const inv = await getInvoice(sql, ctx, invoiceId);
        if (!inv || inv.kind !== "invoice") throw new NotFoundError("Invoice");
        if (!["issued", "partially_paid"].includes(inv.status)) throw new UserError(inv.status === "draft" ? "Issue the invoice before recording a payment" : "This invoice has nothing left to pay");
        const amount = moneyField(i, "amount", inv.currency, { label: "Amount" }) ?? inv.amountDue;
        if (amount <= 0) throw new UserError("Enter an amount more than zero", [{ path: "amount", message: "Invalid" }]);
        if (amount > inv.amountDue) throw new UserError(`That is more than is owed (${money(inv.amountDue, inv.currency)})`, [{ path: "amount", message: "Too much" }]);
        const method = (str(i, "method") || "bank") as PaymentMethod;
        if (!["bank", "cash", "card", "online", "other"].includes(method)) throw new UserError("Pick how it was paid", [{ path: "method", message: "Invalid" }]);
        const accountId = idOrNull(i, "accountId") ?? (await systemAccounts(sql, ctx)).bank;
        const r = await recordPayment(sql, ctx, {
          direction: "in",
          partyId: inv.partyId!,
          day: dateField(i, "date", { label: "Payment date" }) ?? (await today(ctx)),
          amount,
          currency: inv.currency,
          fxRate: strOrNull(i, "fxRate", 40),
          accountId,
          method,
          reference: str(i, "reference", { max: 200 }),
          allocations: [{ docId: inv.id, amount }],
        });
        await indexInvoice(sql, ctx, inv.id);
        const after = (await getInvoice(sql, ctx, inv.id))!;
        return { id: r.paymentId, redirect: go(inv.id), message: after.status === "paid" ? "Payment recorded. The invoice is paid." : `Payment recorded. ${money(after.amountDue, after.currency)} left to pay.`, data: { paymentId: r.paymentId, invoice: after } };
      });
    },
  },
  "payment.void": {
    permission: null,
    destructive: true,
    description: "Void a recorded payment: reverses it in the books and reopens what it paid. Fields: id (payment), date? (default today).",
    run: async (ctx, i) => {
      const paymentId = id(i, "id");
      return tx(ctx, async (sql) => {
        const [p] = await sql`select direction from one_erp.payments where workspace_id = ${ctx.workspace.id} and id = ${paymentId}`;
        if (!p) throw new NotFoundError("Payment");
        ctx.requirePermission(p.direction === "in" ? PERM.invoiceManage : PERM.expenseManage);
        const [alloc] = await sql`select invoice_id from one_erp.payment_allocations where workspace_id = ${ctx.workspace.id} and payment_id = ${paymentId} and invoice_id is not null limit 1`;
        await voidPayment(sql, ctx, paymentId, dateField(i, "date") ?? (await today(ctx)));
        if (alloc?.invoice_id) await indexInvoice(sql, ctx, String(alloc.invoice_id));
        return { id: paymentId, redirect: alloc?.invoice_id ? go(String(alloc.invoice_id)) : undefined, message: "Payment voided" };
      });
    },
  },
  "creditNote.create": {
    permission: PERM.invoiceManage,
    description: "Start a draft credit note from an issued invoice (copies its lines; edit before issuing). Fields: invoiceId.",
    run: async (ctx, i) => {
      const invoiceId = id(i, "invoiceId");
      const cnId = await tx(ctx, async (sql) => {
        const cid = await creditNoteFrom(sql, ctx, invoiceId);
        await ctx.audit.log({ action: "erp.credit_note.created", targetType: "invoice", targetId: cid, data: { invoiceId } });
        await indexInvoice(sql, ctx, cid);
        return cid;
      });
      return { id: cnId, redirect: go(cnId, "/edit"), message: "Credit note draft created. Adjust the lines, then issue it." };
    },
  },
  "creditNote.apply": {
    permission: PERM.invoiceManage,
    description: "Use an issued credit note's open credit against an unpaid invoice of the same customer. Fields: id (credit note), invoiceId.",
    run: async (ctx, i) => {
      const cnId = id(i, "id");
      const invoiceId = id(i, "invoiceId", { label: "Invoice" });
      const amount = await tx(ctx, (sql) => applyCredit(sql, ctx, cnId, invoiceId));
      return { id: cnId, redirect: go(invoiceId), message: amount > 0 ? "Credit applied" : "Nothing was owed on that invoice", data: { applied: amount } };
    },
  },
  "recurring.save": {
    permission: PERM.invoiceManage,
    description: "Repeat an invoice on a schedule. Fields: id? (schedule to edit), invoiceId (the invoice to copy; new schedules), interval (week|month|quarter|year), intervalCount?, startDate (first new invoice), endDate?, autoIssue?, autoSend?.",
    run: async (ctx, i) => {
      const sid = idOrNull(i, "id");
      const interval = (str(i, "interval") || "month") as Interval;
      if (!["week", "month", "quarter", "year"].includes(interval)) throw new UserError("Pick how often", [{ path: "interval", message: "Invalid" }]);
      const intervalCount = int(i, "intervalCount", { dflt: 1, min: 1, max: 36, label: "Repeat every" });
      const endDate = dateField(i, "endDate", { label: "End date" });
      const autoIssue = bool(i, "autoIssue");
      const autoSend = autoIssue && bool(i, "autoSend");
      return tx(ctx, async (sql) => {
        if (sid) {
          const [s] = await sql`select * from one_erp.recurring_invoices where workspace_id = ${ctx.workspace.id} and id = ${sid} for update`;
          if (!s) throw new NotFoundError("Schedule");
          const generated = Number(s.generated_count);
          const startDate = (generated === 0 ? dateField(i, "startDate", { label: "First invoice" }) : null) ?? day(s.start_date);
          if (endDate && endDate < startDate) throw new UserError("The end date is before the first invoice", [{ path: "endDate", message: "Invalid" }]);
          const sched: ScheduleInput = { interval, intervalCount, startDate, endDate };
          const next = nextDateFor(sched, generated);
          await sql`update one_erp.recurring_invoices set interval = ${interval}, interval_count = ${intervalCount}, start_date = ${startDate}, end_date = ${endDate},
            auto_issue = ${autoIssue}, auto_send = ${autoSend}, next_date = ${next}, active = ${next !== null && Boolean(s.active)} where workspace_id = ${ctx.workspace.id} and id = ${sid}`;
          await ctx.audit.log({ action: "erp.recurring.updated", targetType: "recurring_invoice", targetId: sid });
          return { id: sid, redirect: "invoices/recurring", message: "Schedule saved" };
        }
        const invoiceId = id(i, "invoiceId", { label: "Invoice" });
        const inv = await getInvoice(sql, ctx, invoiceId);
        if (!inv || inv.kind !== "invoice") throw new NotFoundError("Invoice");
        if (inv.status === "void") throw new UserError("Pick an invoice that isn't void");
        if (!inv.partyId) throw new UserError("Pick a customer on the invoice first");
        const startDate = dateField(i, "startDate", { required: true, label: "First invoice" })!;
        if (endDate && endDate < startDate) throw new UserError("The end date is before the first invoice", [{ path: "endDate", message: "Invalid" }]);
        const next = nextDateFor({ interval, intervalCount, startDate, endDate }, 0);
        const [r] = await sql`insert into one_erp.recurring_invoices (workspace_id, template_invoice_id, interval, interval_count, start_date, end_date, next_date, auto_issue, auto_send, active)
          values (${ctx.workspace.id}, ${inv.id}, ${interval}, ${intervalCount}, ${startDate}, ${endDate}, ${next}, ${autoIssue}, ${autoSend}, ${next !== null}) returning id`;
        const newId = String(r!.id);
        await ctx.audit.log({ action: "erp.recurring.created", targetType: "recurring_invoice", targetId: newId, data: { invoiceId: inv.id } });
        return { id: newId, redirect: "invoices/recurring", message: "This invoice will repeat" };
      });
    },
  },
  "recurring.pause": {
    permission: PERM.invoiceManage,
    description: "Pause a repeating invoice (or resume it with resume=true). Fields: id, resume?.",
    run: async (ctx, i) => {
      const sid = id(i, "id");
      const resume = bool(i, "resume");
      return tx(ctx, async (sql) => {
        const [s] = await sql`select * from one_erp.recurring_invoices where workspace_id = ${ctx.workspace.id} and id = ${sid} for update`;
        if (!s) throw new NotFoundError("Schedule");
        if (resume && !s.next_date) throw new UserError("This schedule has ended. Change its end date to resume it.");
        await sql`update one_erp.recurring_invoices set active = ${resume} where workspace_id = ${ctx.workspace.id} and id = ${sid}`;
        await ctx.audit.log({ action: resume ? "erp.recurring.resumed" : "erp.recurring.paused", targetType: "recurring_invoice", targetId: sid });
        return { id: sid, message: resume ? "Resumed" : "Paused" };
      });
    },
  },
  "invoice.fromTimesheets": {
    permission: PERM.invoiceManage,
    description: "Bill approved, unbilled billable hours for a customer: adds lines (hours x bill rate) to a draft. Fields: partyId, invoiceId? (draft to add to; default a new draft).",
    run: async (ctx, i) => {
      const partyId = id(i, "partyId", { label: "Customer" });
      const target = idOrNull(i, "invoiceId");
      return tx(ctx, async (sql) => {
        const party = await getParty(sql, ctx, partyId);
        if (!party) throw new NotFoundError("Customer");
        const entries = await unbilledEntries(sql, ctx, partyId);
        if (!entries.length) throw new UserError(`No approved billable hours waiting for ${party.name}`);
        const grouped = groupTimesheetLines(entries);
        const sales = await systemAccount(sql, ctx, "sales");
        const newLines: LineIn[] = grouped.map((g) => ({ description: g.description, quantity: g.quantity, unitPrice: g.unitPrice, accountId: sales, timesheetEntryIds: g.timesheetEntryIds }));
        let invId: string;
        if (target) {
          const inv = await getInvoice(sql, ctx, target, { lock: true });
          if (!inv || inv.kind !== "invoice") throw new NotFoundError("Invoice");
          if (inv.status !== "draft") throw new UserError("Hours can only be added to a draft");
          if (inv.partyId && inv.partyId !== partyId) throw new UserError("That draft is for another customer");
          const current = (await loadLines(sql, ctx, "invoice", inv.id)).map((l) => ({ ...stripLine(l), timesheetEntryIds: l.timesheetEntryIds }));
          await saveInvoiceLines(sql, ctx, inv.id, [...current.filter((l) => l.description.trim() || l.unitPrice), ...newLines], inv.pricesIncludeTax);
          invId = inv.id;
        } else {
          invId = await insertInvoiceDraft(sql, ctx, { partyId, issueDate: await today(ctx), lines: [] });
          const inv = (await getInvoice(sql, ctx, invId))!;
          await saveInvoiceLines(sql, ctx, invId, newLines, inv.pricesIncludeTax);
        }
        const hours = entries.reduce((a, e) => a + e.hours, 0);
        await ctx.audit.log({ action: "erp.invoice.timesheets_billed", targetType: "invoice", targetId: invId, data: { entries: entries.length, hours } });
        await indexInvoice(sql, ctx, invId);
        return { id: invId, redirect: go(invId, "/edit"), message: `Added ${Math.round(hours * 100) / 100} hours`, data: { entries: entries.length, hours } };
      });
    },
  },
  "invoice.aiDraft": {
    permission: PERM.invoiceManage,
    description: "Draft an invoice from a plain description (AI feature). Fields: prompt, partyId? OR customerName?, currency?.",
    run: async (ctx, i) => {
      await ctx.ai.require("erp.draft_invoice");
      const prompt = str(i, "prompt", { required: true, max: 4000, label: "Description" });
      const { currency, itemsText } = await tx(ctx, async (sql) => {
        const books = await getBooks(sql, ctx);
        const items = await sql`select name, sale_price from one_erp.items where workspace_id = ${ctx.workspace.id} and archived_at is null order by name limit 60`;
        return { currency: currencyField(i, "currency", books.baseCurrency), itemsText: items.map((r) => `${r.name}: ${money(Number(r.sale_price), books.baseCurrency)}`).join("\n") };
      });
      // ai.complete must run outside the transaction
      const res = await ctx.ai.complete({
        feature: "erp.draft_invoice",
        system:
          `You turn a short description into invoice lines. Reply with JSON only: {"lines":[{"description":string,"quantity":number,"unitPrice":string}],"notes":string}. ` +
          `unitPrice is per unit in ${currency}, major units (e.g. "120.00"), before tax. Use only amounts the user states or the price list below; never invent prices (use "0" if unknown).` +
          (itemsText ? `\nPrice list:\n${itemsText}` : ""),
        messages: [{ role: "user", content: prompt }],
        maxTokens: 800,
      });
      const draft = parseAiDraft(res.text, currency);
      if (!draft.lines.length) throw new UserError("Couldn't turn that into invoice lines. Try listing what you sold and the prices.");
      return saveInvoice(ctx, {
        partyId: i.partyId,
        customerName: i.customerName,
        currency,
        notes: draft.notes || undefined,
        lines: draft.lines.map((l) => ({ description: l.description, quantity: l.quantity, unitPrice: l.unitPrice })),
      }).then((r) => ({ ...r, redirect: r.id ? go(r.id, "/edit") : r.redirect, message: "Draft ready. Check the lines before you issue it." }));
    },
  },
};

