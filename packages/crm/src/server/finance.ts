/** Invoice status from Operations shown back on the deal and its contact's timeline (W2 checker). */
import type { ModuleContext, OneEvent } from "@one/contract";
import { lifecycleAfterPaid } from "../domain/consent.ts";
import { consentOf } from "./events.ts";
import { contactName, type Row } from "./records.ts";

type InvoiceStatus = "issued" | "paid" | "overdue" | "voided";
// Deliveries are at-least-once and may arrive out of order: never step back (paid stays paid unless voided).
const RANK: Record<string, number> = { draft: 0, issued: 1, overdue: 2, paid: 3, voided: 4 };
const WORD: Record<InvoiceStatus, string> = { issued: "sent", paid: "paid", overdue: "overdue", voided: "voided" };

export async function applyInvoiceStatus(ctx: ModuleContext, ev: OneEvent, status: InvoiceStatus, p: { invoiceId: string; number: string | null; crmDealId?: string | null }) {
  const sys = await ctx.elevate("invoice status from Operations");
  await sys.db.tx(async (sql) => {
    let dealId = p.crmDealId ?? null;
    if (!dealId) {
      const [d] = await sql<Row>`select id from one_crm.deals where invoice_id = ${p.invoiceId} and deleted_at is null limit 1`;
      dealId = d?.id ?? null;
    }
    if (!dealId) return; // overdue/voided carry no deal id: ERP is asked to include crmDealId (W2 wall)
    const [d] = await sql<Row>`select id, invoice_id, invoice_status, invoice_number, primary_contact_id, company_id, pipeline_id from one_crm.deals where id = ${dealId} and deleted_at is null for update`;
    if (!d) return;
    // Dedupe after the row lock, so two concurrent deliveries of one event can't both log.
    const [seen] = await sql<Row>`select id from one_crm.activities where meta->>'eventId' = ${ev.id} limit 1`;
    if (seen) return;
    const sameInvoice = !d.invoice_id || d.invoice_id === p.invoiceId;
    // A different invoice replaces a voided one (re-issue after a void); otherwise statuses only move forward.
    const replaces = !sameInvoice && d.invoice_status === "voided" && status !== "voided";
    const applies = replaces || (sameInvoice && (RANK[d.invoice_status ?? "draft"] ?? 0) <= RANK[status]!);
    if (applies) {
      await sql`update one_crm.deals set invoice_id = ${p.invoiceId}, invoice_number = ${p.number ?? (replaces ? null : d.invoice_number)}, invoice_status = ${status}, invoice_updated_at = now() where id = ${dealId}`;
    }
    // A paid invoice makes the deal's contact a customer (W2 checker 3, m3). Leads/prospects only; never steps back.
    if (applies && status === "paid" && d.primary_contact_id) {
      const [cur] = await sql<Row>`select id, lifecycle from one_crm.contacts where id = ${d.primary_contact_id} and deleted_at is null for update`;
      const next = cur ? lifecycleAfterPaid(cur.lifecycle) : null;
      if (cur && next) {
        const [c] = await sql<Row>`update one_crm.contacts set lifecycle = ${next}, updated_at = now() where id = ${cur.id} returning *`;
        const [co] = c!.company_id ? await sql<Row>`select name from one_crm.companies where id = ${c!.company_id}` : [];
        await sys.audit.log({ action: "crm.contact.updated", targetType: "contact", targetId: cur.id, data: { changed: ["lifecycle"], reason: "invoice paid" } });
        await sys.realtime.publish("crm:records", { type: "contact", id: cur.id });
        await sys.events.publish("crm.contact.updated", { contactId: cur.id, email: c!.email, name: contactName(c!), companyName: co?.name ?? null, optedOut: !!c!.email_opt_out_at, consent: consentOf(c!), changedFields: ["lifecycle"] });
      }
    }
    const label = `Invoice ${p.number ?? ""} ${WORD[status]}`.replace(/\s+/g, " ");
    await sql`insert into one_crm.activities (workspace_id, type, subject, deal_id, contact_id, company_id, meta)
      values (one.current_workspace_id(), 'system', ${label}, ${dealId}, ${d.primary_contact_id}, ${d.company_id}, ${sql.json({ eventId: ev.id, invoiceId: p.invoiceId, invoiceStatus: status }) as any})`;
    await sys.realtime.publish(`crm:pipeline:${d.pipeline_id}`, { dealId });
    await sys.realtime.publish("crm:records", { type: "deal", id: dealId });
  });
}
