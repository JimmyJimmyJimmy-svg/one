/** Consumers of marketing events (seam adjudicated 2026-11-20): form leads in, opt-outs mirrored silently. */
import type { ModuleContext, OneEvent } from "@one/contract";
import { cleanLead, consentOnPersonYes, marketingConsentMeansOptOut, signUpDate } from "../domain/consent.ts";
import { contactName, createCompany, createContact, optOut, type Row } from "./records.ts";
import { consentOf } from "./events.ts";
import { logActivity } from "./deals.ts";

async function findContactId(sql: any, crmContactId: string | null, email: string | null): Promise<string | null> {
  if (crmContactId) {
    const [c] = await sql`select id from one_crm.contacts where id = ${crmContactId} and deleted_at is null`;
    if (c) return c.id;
  }
  const e = String(email ?? "").trim().toLowerCase();
  if (!e) return null;
  const [c] = await sql`select id from one_crm.contacts where email = ${e} and deleted_at is null`;
  return c?.id ?? null;
}

async function mirrorOptOut(p: { email: string; crmContactId: string | null }, reason: string, ctx: ModuleContext) {
  const sys = await ctx.elevate("marketing opt-out mirror");
  await sys.db.tx(async (sql) => {
    const id = await findContactId(sql, p.crmContactId, p.email);
    if (id) await optOut(sql, sys, id, "email", reason, "marketing");
  });
}

export async function onMarketingUnsubscribed(ev: OneEvent<"marketing.contact.unsubscribed">, ctx: ModuleContext) {
  await mirrorOptOut(ev.payload, `Unsubscribed from marketing email${ev.payload.reason ? `: ${ev.payload.reason}` : ""}`.slice(0, 500), ctx);
}

/**
 * The person said yes in Marketing while CRM holds a contact for them (adjudication 2026-11-28 + marketing M2 follow-up).
 * Nobody said no -> record their yes, so both apps say "Subscribed". Staff said "No permission" -> keep it and record
 * that they signed up again (the line + "Restore permission" on the contact). Opted out -> unchanged.
 */
const eventTime = (ev: { occurredAt?: string }) => (ev.occurredAt ? new Date(ev.occurredAt) : new Date());

async function applyPersonYes(ctx: ModuleContext, sys: ModuleContext, contactId: string, at: Date, source: string, opts: { againstNo: boolean }) {
  // Decide and write under one row lock, so a staff edit in between is never overwritten (checker M2, L4).
  const r = await sys.db.tx(async (sql) => {
    const [c] = await sql<Row>`select * from one_crm.contacts where id = ${contactId} and deleted_at is null for update`;
    if (!c) return null;
    const step = consentOnPersonYes({ consentBasis: c.consent_basis, emailOptedOut: !!c.email_opt_out_at, recordedAt: c.consent_recorded_at, at });
    if (step === "signed_up_again") {
      if (!opts.againstNo) return null;
      // Keep the latest sign-up date; a replayed older event never moves it back.
      const [u] = await sql<Row>`update one_crm.contacts set consent_resignup_at = ${at}, updated_at = now()
        where id = ${contactId} and (consent_resignup_at is null or consent_resignup_at < ${at}) returning id`;
      if (!u) return null;
      await sql`insert into one_crm.activities (workspace_id, type, subject, body, contact_id, occurred_at)
        values (one.current_workspace_id(), 'system', 'Signed up again after permission was removed', ${`Signed up on ${signUpDate(at)} (${source}). Their email permission stays "No permission" until someone restores it.`}, ${contactId}, ${at})`;
      await sys.realtime.publish("crm:records", { type: "contact", id: contactId });
      return step;
    }
    if (step === "express") {
      const [u] = await sql<Row>`update one_crm.contacts set consent_basis = 'express', consent_recorded_at = now(), updated_at = now()
        where id = ${contactId} returning *`;
      const changed = ["consent_basis", "consent_recorded_at"];
      await sys.audit.log({ action: "crm.contact.updated", targetType: "contact", targetId: contactId, data: { changed, reason: `said yes (${source})` } });
      await sys.realtime.publish("crm:records", { type: "contact", id: contactId });
      await sys.events.publish("crm.contact.updated", { contactId, email: u!.email, name: contactName(u!), companyName: await companyNameOf(sql, u!.company_id), optedOut: false, consent: consentOf(u!), changedFields: changed });
      return step;
    }
    return null;
  });
  return r;
}

async function companyNameOf(sql: any, id: string | null): Promise<string | null> {
  if (!id) return null;
  const [co] = await sql`select name from one_crm.companies where id = ${id}`;
  return co?.name ?? null;
}

export async function onMarketingConsentChanged(ev: OneEvent<"marketing.contact.consent_changed">, ctx: ModuleContext) {
  if (String(ev.payload.consent).toLowerCase() === "subscribed") {
    const sys = await ctx.elevate("marketing subscription mirror");
    const id = await sys.db.tx((sql) => findContactId(sql, ev.payload.crmContactId, ev.payload.email));
    // No source on this event (could be staff in Marketing): it fills an empty permission but never counts as
    // "signed up again" against a No; the form path below does that.
    if (!id) return;
    await applyPersonYes(ctx, sys, id, eventTime(ev), "Marketing", { againstNo: false });
    return;
  }
  if (!marketingConsentMeansOptOut(ev.payload.consent)) return;
  await mirrorOptOut(ev.payload, `Marketing email status: ${ev.payload.consent}`, ctx);
}

/** A form submission becomes (or updates) a lead. Idempotent per event. */
export async function onMarketingFormSubmitted(ev: OneEvent<"marketing.form.submitted">, ctx: ModuleContext) {
  const p = ev.payload;
  const lead = cleanLead({ email: p.contact?.email, name: p.contact?.name, phone: p.contact?.phone, company: p.contact?.company });
  if (!lead) return; // no usable email: nothing to file (marketing keeps the submission)
  const email = lead.email;
  const sys = await ctx.elevate("form lead capture");
  const seen = await sys.db.tx(async (sql) => (await sql<Row>`select id from one_crm.activities where meta->>'eventId' = ${ev.id} limit 1`)[0]);
  if (seen) return;
  let contactId = await sys.db.tx((sql) => findContactId(sql, null, email));
  if (contactId && p.consentGiven) await applyPersonYes(ctx, sys, contactId, eventTime(ev), "form", { againstNo: true });
  if (!contactId) {
    let companyId: string | null = null;
    if (lead.company) {
      const [co] = await sys.db.tx((sql) => sql<Row>`select id from one_crm.companies where lower(name) = ${lead.company!.toLowerCase()} and deleted_at is null limit 1`);
      companyId = co?.id ?? (await createCompany(sys, { name: lead.company }, { unowned: true })).id;
    }
    const c = await createContact(sys, { email, firstName: lead.firstName, lastName: lead.lastName, phone: lead.phone, companyId, lifecycle: "lead", consentBasis: p.consentGiven ? "express" : null }, { source: "form", unowned: true });
    contactId = c.id;
  }
  const lines = Object.entries(p.fields ?? {}).filter(([k]) => !["email", "name", "phone", "company"].includes(k)).map(([k, v]) => `${k}: ${v}`);
  const utm = p.utm && typeof p.utm === "object" ? Object.entries(p.utm).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join(", ") : "";
  const body = [...lines, utm ? `Source: ${utm}` : ""].filter(Boolean).join("\n").slice(0, 5000);
  const a = await logActivity(sys, { type: "note", subject: "Filled in a form", body: body || "Submitted a form.", contactId });
  await sys.db.tx((sql) => sql`update one_crm.activities set meta = coalesce(meta, '{}'::jsonb) || ${sql.json({ eventId: ev.id, formId: p.formId }) as any} where id = ${(a as Row).id}`);
}
