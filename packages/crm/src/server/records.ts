/** Contacts, companies, relationships, timeline, CSV import/export, merge. */
import type { ModuleContext, Sql } from "@one/contract";
import {
  companyDomainFromEmail, countPlan, errorCsv, guessMapping, isValidTimeZone, mapCompanyRows, mapContactRows,
  mergeRecords, normalizeDomain, normalizeEmail, normalizePhone, parseCsv, planImport, toCsv, TARGET_FIELDS, CsvError,
  type ImportEntity,
} from "../domain/index.ts";
import { badRequest, conflict, HttpError, iso, notFound, oneOf, optStr, optUuid, str, uuid } from "./http.ts";
import { canSee, ownerChangeAllowed, P, requireEditOf, seesUnowned, viewScope } from "./perm.ts";
import { optOutNotices, signUpDate, type OptOutOrigin } from "../domain/consent.ts";
import { consentOf } from "./events.ts";

export type Row = Record<string, any>;

export const LIFECYCLES = ["lead", "prospect", "customer", "partner", "other"] as const;

export function contactName(c: { first_name?: string | null; last_name?: string | null; email?: string | null; phone?: string | null }): string {
  const n = [c.first_name, c.last_name].filter(Boolean).join(" ").trim();
  return n || c.email || c.phone || "Unnamed contact";
}

async function indexContact(ctx: ModuleContext, c: Row, companyName: string | null) {
  await ctx.search.index({
    type: "contact", id: c.id, title: contactName(c),
    body: [c.email, c.phone, c.title, companyName].filter(Boolean).join(" · "),
    url: ctx.href("contacts", c.id), permission: P.viewAll, updatedAt: iso(c.updated_at) ?? undefined,
  });
}
async function indexCompany(ctx: ModuleContext, c: Row) {
  await ctx.search.index({
    type: "company", id: c.id, title: c.name, body: [c.domain, c.industry].filter(Boolean).join(" · "),
    url: ctx.href("companies", c.id), permission: P.viewAll, updatedAt: iso(c.updated_at) ?? undefined,
  });
}

// ── Contacts ────────────────────────────────────────────────────────────────────────────────────

export async function listContacts(ctx: ModuleContext, opts: { q?: string | null; companyId?: string | null; limit?: number } = {}) {
  const owner = viewScope(ctx);
  const q = opts.q?.trim() ? `%${opts.q.trim().toLowerCase()}%` : null;
  const limit = Math.min(Math.max(opts.limit ?? 500, 1), 2000);
  return ctx.db.tx((sql) => sql<Row>`
    select c.id, c.first_name, c.last_name, c.email, c.phone, c.title, c.lifecycle, c.owner_id, c.company_id,
           co.name as company_name, c.last_activity_at, c.created_at, c.email_opt_out_at
    from one_crm.contacts c left join one_crm.companies co on co.id = c.company_id
    where c.deleted_at is null
      ${owner ? sql`and (c.owner_id = ${owner}${seesUnowned(ctx) ? sql` or c.owner_id is null` : sql``})` : sql``}
      ${opts.companyId ? sql`and c.company_id = ${opts.companyId}` : sql``}
      ${q ? sql`and (lower(coalesce(c.first_name,'') || ' ' || coalesce(c.last_name,'')) like ${q} or c.email like ${q} or lower(coalesce(co.name,'')) like ${q})` : sql``}
    order by c.last_activity_at desc nulls last, c.created_at desc limit ${limit}` as unknown as Promise<Row[]>);
}

export async function getContactRow(sql: Sql, id: string): Promise<Row | null> {
  const [c] = await sql<Row>`select c.*, co.name as company_name from one_crm.contacts c left join one_crm.companies co on co.id = c.company_id where c.id = ${id} and c.deleted_at is null`;
  return c ?? null;
}

export async function getContact(ctx: ModuleContext, id: string) {
  uuid(id, "id");
  return ctx.db.tx(async (sql) => {
    const c = await getContactRow(sql, id);
    if (!c || !canSee(ctx, c.owner_id)) throw notFound("Contact not found.");
    const deals = (await sql<Row>`select d.id, d.title, d.status, d.amount_cents, d.currency, d.owner_id, d.invoice_status, d.invoice_number, s.name as stage_name from one_crm.deals d join one_crm.stages s on s.id = d.stage_id where d.primary_contact_id = ${id} and d.deleted_at is null order by d.created_at desc`).filter((d) => canSee(ctx, d.owner_id));
    const enrollments = await sql<Row>`select e.id, e.status, e.current_position, e.next_run_at, s.name as sequence_name, s.id as sequence_id from one_crm.enrollments e join one_crm.sequences s on s.id = e.sequence_id where e.contact_id = ${id} order by e.enrolled_at desc limit 20`;
    const relationships = (await sql<Row>`select r.*, fc.first_name, fc.last_name, fc.email, fc.owner_id as from_owner_id from one_crm.relationships r left join one_crm.contacts fc on r.from_kind = 'contact' and fc.id = r.from_id where r.to_contact_id = ${id} order by r.strength desc`)
      .filter((r) => r.from_kind !== "contact" || canSee(ctx, r.from_owner_id));
    const agreements = await sql<Row>`select id, title, status, sent_at from one_crm.agreements where contact_id = ${id} order by created_at desc`;
    return { contact: c, deals, enrollments, relationships, agreements };
  });
}

interface ContactInput {
  firstName: string | null; lastName: string | null; email: string | null; phone: string | null; title: string | null;
  companyId: string | null; timezone: string | null; lifecycle: (typeof LIFECYCLES)[number]; ownerId: string | null;
  telegramUsername: string | null; consentBasis: "express" | "implied" | "none" | null; source: string;
}

export function parseContactInput(b: Record<string, unknown>, partial = false): Partial<ContactInput> {
  const out: Partial<ContactInput> = {};
  const has = (k: string) => Object.prototype.hasOwnProperty.call(b, k);
  if (!partial || has("firstName")) out.firstName = optStr(b.firstName, 100);
  if (!partial || has("lastName")) out.lastName = optStr(b.lastName, 100);
  if (!partial || has("email")) {
    const raw = optStr(b.email, 254);
    const e = normalizeEmail(raw);
    if (raw && !e) throw badRequest("That email address doesn't look right.");
    out.email = e;
  }
  if (!partial || has("phone")) {
    const raw = optStr(b.phone, 40);
    out.phone = raw ? normalizePhone(raw) ?? raw : null;
  }
  if (!partial || has("title")) out.title = optStr(b.title, 200);
  if (!partial || has("companyId")) out.companyId = optUuid(b.companyId, "companyId");
  if (!partial || has("timezone")) {
    const tz = optStr(b.timezone, 64);
    if (tz && !isValidTimeZone(tz)) throw badRequest("Unknown time zone.");
    out.timezone = tz;
  }
  if (!partial || has("lifecycle")) out.lifecycle = oneOf(b.lifecycle, LIFECYCLES, "lifecycle", "lead");
  if (!partial || has("ownerId")) out.ownerId = optUuid(b.ownerId, "ownerId");
  if (!partial || has("telegramUsername")) out.telegramUsername = optStr(b.telegramUsername, 64)?.replace(/^@/, "") ?? null;
  if (!partial || has("consentBasis")) out.consentBasis = b.consentBasis ? oneOf(b.consentBasis, ["express", "implied", "none"] as const, "consentBasis") : null;
  return out;
}

/** A deleted-then-recreated person keeps their opt-outs (checker M3): copy them from deleted rows with the same email/phone. */
export async function inheritOptOuts(sql: Sql, c: Row): Promise<Row> {
  if (!c.email && !c.phone) return c;
  const [r] = await sql<Row>`update one_crm.contacts n set
      email_opt_out_at = coalesce(n.email_opt_out_at, (select min(o.email_opt_out_at) from one_crm.contacts o where o.deleted_at is not null and n.email is not null and o.email = n.email)),
      sms_opt_out_at = coalesce(n.sms_opt_out_at, (select min(o.sms_opt_out_at) from one_crm.contacts o where o.deleted_at is not null and n.phone is not null and o.phone = n.phone)),
      telegram_opt_out_at = coalesce(n.telegram_opt_out_at, (select min(o.telegram_opt_out_at) from one_crm.contacts o where o.deleted_at is not null and n.email is not null and o.email = n.email))
    where n.id = ${c.id} returning *`;
  return r ?? c;
}

/** opts.unowned: records captured by the system (form leads) belong to nobody, so every teammate can pick them up. */
export async function createContact(ctx: ModuleContext, b: Record<string, unknown>, opts: { source?: string; unowned?: boolean } = {}) {
  ctx.requirePermission(P.edit);
  const i = parseContactInput(b) as ContactInput;
  if (!i.firstName && !i.lastName && !i.email && !i.phone) throw badRequest("Add a name, email or phone.");
  const owner = opts.unowned ? null : i.ownerId ?? ctx.principal.id;
  if (owner !== null && owner !== ctx.principal.id && !ctx.can(P.editAll)) throw new HttpError(403, "You can only create records you own.");
  const source = opts.source ?? (ctx.principal.kind === "agent" ? "agent" : "manual");
  return ctx.db.tx(async (sql) => {
    if (i.email) {
      const [dupe] = await sql<Row>`select id from one_crm.contacts where email = ${i.email} and deleted_at is null`;
      if (dupe) throw conflict("A contact with that email already exists.");
    }
    let companyName: string | null = null;
    if (i.companyId) {
      const [co] = await sql<Row>`select name from one_crm.companies where id = ${i.companyId} and deleted_at is null`;
      if (!co) throw badRequest("Company not found.");
      companyName = co.name;
    }
    const [c] = await sql<Row>`insert into one_crm.contacts (workspace_id, first_name, last_name, email, phone, title, company_id, timezone, lifecycle, owner_id, telegram_username, consent_basis, consent_recorded_at, source)
      values (one.current_workspace_id(), ${i.firstName}, ${i.lastName}, ${i.email}, ${i.phone}, ${i.title}, ${i.companyId}, ${i.timezone}, ${i.lifecycle}, ${owner}, ${i.telegramUsername}, ${i.consentBasis}, ${i.consentBasis ? new Date() : null}, ${source})
      returning *`.then(async ([r]) => [await inheritOptOuts(sql, r!)]);
    await ctx.audit.log({ action: "crm.contact.created", targetType: "contact", targetId: c!.id });
    await indexContact(ctx, c!, companyName);
    await ctx.realtime.publish("crm:records", { type: "contact", id: c!.id });
    await ctx.events.publish("crm.contact.created", { contactId: c!.id, email: c!.email, name: contactName(c!), companyId: c!.company_id, companyName, optedOut: !!c!.email_opt_out_at, consent: consentOf(c!) });
    return c!;
  });
}

const CONTACT_COLS: Record<keyof ContactInput, string> = {
  firstName: "first_name", lastName: "last_name", email: "email", phone: "phone", title: "title", companyId: "company_id",
  timezone: "timezone", lifecycle: "lifecycle", ownerId: "owner_id", telegramUsername: "telegram_username",
  consentBasis: "consent_basis", source: "source",
};

export async function updateContact(ctx: ModuleContext, id: string, b: Record<string, unknown>) {
  uuid(id, "id");
  const i = parseContactInput(b, true);
  return ctx.db.tx(async (sql) => {
    const cur = await getContactRow(sql, id);
    if (!cur || !canSee(ctx, cur.owner_id)) throw notFound("Contact not found.");
    requireEditOf(ctx, cur.owner_id, { claim: ownerChangeAllowed(ctx, cur.owner_id, i.ownerId as string | null | undefined) });
    const set: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(i)) if (v !== undefined) set[CONTACT_COLS[k as keyof ContactInput]] = v;
    if (i.consentBasis !== undefined && i.consentBasis !== cur.consent_basis) {
      set.consent_recorded_at = i.consentBasis ? new Date() : null;
      if (cur.consent_resignup_at) set.consent_resignup_at = null; // the "signed up again" line only stands against the old No
    }
    const changed = Object.keys(set).filter((k) => String(set[k] ?? "") !== String(cur[k] ?? ""));
    if (changed.length === 0) return cur;
    if (set.email && set.email !== cur.email) {
      const [dupe] = await sql<Row>`select id from one_crm.contacts where email = ${set.email as string} and id <> ${id} and deleted_at is null`;
      if (dupe) throw conflict("A contact with that email already exists.");
    }
    set.updated_at = new Date();
    const [c] = await sql<Row>`update one_crm.contacts set ${sql(set as Record<string, unknown>, ...Object.keys(set)) as any} where id = ${id} returning *`;
    const [co] = c!.company_id ? await sql<Row>`select name from one_crm.companies where id = ${c!.company_id}` : [];
    await ctx.audit.log({ action: "crm.contact.updated", targetType: "contact", targetId: id, data: { changed } });
    await indexContact(ctx, c!, co?.name ?? null);
    await ctx.realtime.publish("crm:records", { type: "contact", id });
    await ctx.events.publish("crm.contact.updated", { contactId: id, email: c!.email, name: contactName(c!), companyName: co?.name ?? null, optedOut: !!c!.email_opt_out_at, consent: consentOf(c!), changedFields: changed });
    return c!;
  });
}

/**
 * "Restore permission" (adjudication 2026-11-28): staff restore email permission for a person who signed up again
 * after staff set "No permission". The only write path for it (Marketing links here). Audit-logged with who + when.
 */
export async function restoreConsent(ctx: ModuleContext, id: string) {
  uuid(id, "id");
  return ctx.db.tx(async (sql) => {
    const cur = await getContactRow(sql, id);
    if (!cur || !canSee(ctx, cur.owner_id)) throw notFound("Contact not found.");
    requireEditOf(ctx, cur.owner_id);
    if (cur.email_opt_out_at) throw conflict("They unsubscribed. Only they can sign up again.");
    if (cur.consent_basis !== "none" || !cur.consent_resignup_at) throw conflict("There is no sign-up to restore permission from.");
    const at = new Date();
    // Guarded update: of two concurrent clicks only one restores and audits (checker L5).
    const [c] = await sql<Row>`update one_crm.contacts set consent_basis = 'express', consent_recorded_at = ${at}, consent_resignup_at = null, updated_at = ${at}
      where id = ${id} and consent_basis = 'none' and consent_resignup_at is not null and email_opt_out_at is null returning *`;
    if (!c) throw conflict("Permission was already changed. Reload the page.");
    const changed = ["consent_basis", "consent_recorded_at", "consent_resignup_at"];
    await ctx.audit.log({ action: "crm.contact.consent_restored", targetType: "contact", targetId: id,
      data: { from: "none", to: "express", signedUpAgainAt: iso(cur.consent_resignup_at), restoredBy: ctx.principal.id, restoredAt: at.toISOString() } });
    await sql`insert into one_crm.activities (workspace_id, type, subject, body, contact_id, occurred_at)
      values (one.current_workspace_id(), 'system', 'Email permission restored', ${`They signed up again on ${signUpDate(cur.consent_resignup_at)}. Email permission is now Subscribed.`}, ${id}, ${at})`;
    await ctx.realtime.publish("crm:records", { type: "contact", id });
    await ctx.events.publish("crm.contact.updated", { contactId: id, email: c!.email, name: contactName(c!), companyName: cur.company_name ?? null, optedOut: false, consent: consentOf(c!), changedFields: changed });
    return c!;
  });
}

export async function deleteContact(ctx: ModuleContext, id: string) {
  uuid(id, "id");
  ctx.requirePermission(P.del);
  return ctx.db.tx(async (sql) => {
    const [c] = await sql<Row>`update one_crm.contacts set deleted_at = now(), updated_at = now() where id = ${id} and deleted_at is null returning id, email`;
    if (!c) throw notFound("Contact not found.");
    await sql`update one_crm.enrollments set status = 'stopped', ended_at = now(), end_reason = 'contact deleted', next_run_at = null where contact_id = ${id} and status in ('active','paused')`;
    await ctx.audit.log({ action: "crm.contact.deleted", targetType: "contact", targetId: id });
    await ctx.search.remove("contact", id);
    await ctx.realtime.publish("crm:records", { type: "contact", id });
    await ctx.events.publish("crm.contact.deleted", { contactId: id, email: c.email ?? null });
    return { ok: true };
  });
}

/** Fold `loserId` into `survivorId`: fields, then every reference, then soft-delete the loser. */
export async function mergeContacts(ctx: ModuleContext, survivorId: string, loserId: string) {
  uuid(survivorId, "survivorId"); uuid(loserId, "loserId");
  if (survivorId === loserId) throw badRequest("Pick two different contacts.");
  ctx.requirePermission(P.del);
  ctx.requirePermission(P.editAll);
  return ctx.db.tx(async (sql) => {
    const [a] = await sql<Row>`select * from one_crm.contacts where id = ${survivorId} and deleted_at is null`;
    const [b] = await sql<Row>`select * from one_crm.contacts where id = ${loserId} and deleted_at is null`;
    if (!a || !b) throw notFound("Contact not found.");
    const strip = (r: Row) => { const { id, workspace_id, deleted_at, ...rest } = r; return { id, ...rest }; };
    const { merged, conflicts } = mergeRecords(strip(a), strip(b));
    const { id: _id, company_name: _cn, ...fields } = merged as Row;
    const loserEmail = b.email;
    // Soft-delete the loser first: frees the partial unique email index without nulling it (an email-only row would
    // break the name/email/phone CHECK; checker M1) and keeps its email for audit.
    await sql`update one_crm.contacts set deleted_at = now() where id = ${loserId}`;
    fields.updated_at = new Date();
    await sql`update one_crm.contacts set ${sql(fields, ...Object.keys(fields)) as any} where id = ${survivorId}`;
    await sql`update one_crm.deals set primary_contact_id = ${survivorId} where primary_contact_id = ${loserId}`;
    await sql`update one_crm.activities set contact_id = ${survivorId} where contact_id = ${loserId}`;
    await sql`update one_crm.messages set contact_id = ${survivorId} where contact_id = ${loserId}`;
    await sql`update one_crm.agreements set contact_id = ${survivorId} where contact_id = ${loserId}`;
    await sql`delete from one_crm.enrollments e where e.contact_id = ${loserId} and e.status in ('active','paused') and exists (select 1 from one_crm.enrollments x where x.contact_id = ${survivorId} and x.sequence_id = e.sequence_id and x.status in ('active','paused'))`;
    await sql`update one_crm.enrollments set contact_id = ${survivorId} where contact_id = ${loserId}`;
    await sql`delete from one_crm.relationships r where r.to_contact_id = ${loserId} and exists (select 1 from one_crm.relationships x where x.to_contact_id = ${survivorId} and x.from_kind = r.from_kind and x.from_id = r.from_id and x.kind = r.kind)`;
    await sql`update one_crm.relationships set to_contact_id = ${survivorId} where to_contact_id = ${loserId}`;
    await sql`update one_crm.contacts set deleted_at = now() where id = ${loserId}`;
    await sql`insert into one_crm.activities (workspace_id, type, subject, body, contact_id, meta) values (one.current_workspace_id(), 'system', 'Merged a duplicate', ${`Merged ${contactName(b)}${loserEmail ? ` (${loserEmail})` : ""} into this contact.`}, ${survivorId}, ${sql.json({ conflicts }) as any})`;
    await ctx.audit.log({ action: "crm.contact.merged", targetType: "contact", targetId: survivorId, data: { loserId, conflicts: conflicts.length } });
    await ctx.search.remove("contact", loserId);
    const c = await getContactRow(sql, survivorId);
    await indexContact(ctx, c!, c!.company_name ?? null);
    // A merge is not an erase: other apps re-link the merged-away record instead of deleting their copy.
    await ctx.events.publish("crm.contact.updated", { contactId: survivorId, email: c!.email, name: contactName(c!), companyName: c!.company_name ?? null, optedOut: !!c!.email_opt_out_at, consent: consentOf(c!), changedFields: ["merged"], mergedFrom: { contactId: loserId, email: loserEmail ?? null } });
    return { contact: c, conflicts };
  });
}

/** Opt-out from a verified public link, an inbound "unsubscribe", or a consumed event. Idempotent.
 *  origin "marketing" = mirrored from marketing's own record: recorded silently, never re-emitted (no echo loop). */
export async function optOut(sql: Sql, ctx: ModuleContext, contactId: string, channel: "email" | "sms" | "telegram", reason: string, origin: OptOutOrigin = "person") {
  const col = channel === "email" ? "email_opt_out_at" : channel === "sms" ? "sms_opt_out_at" : "telegram_opt_out_at";
  const [c] = await sql<Row>`update one_crm.contacts set ${sql(col)} = coalesce(${sql(col)}, now()), updated_at = now() where id = ${contactId} and ${sql(col)} is null returning id, email`;
  if (!c) return false;
  const ended = await sql<Row>`update one_crm.enrollments e set status = 'unsubscribed', ended_at = now(), end_reason = ${reason}, next_run_at = null
    where e.contact_id = ${contactId} and e.status in ('active','paused')
      and exists (select 1 from one_crm.sequence_steps s where s.sequence_id = e.sequence_id and s.channel = ${channel})
    returning id, sequence_id`;
  await sql`insert into one_crm.activities (workspace_id, type, subject, body, contact_id) values (one.current_workspace_id(), 'system', ${`Unsubscribed from ${channel}`}, ${reason}, ${contactId})`;
  await ctx.audit.log({ action: "crm.contact.opted_out", targetType: "contact", targetId: contactId, data: { channel, reason } });
  for (const e of ended) await ctx.events.publish("crm.enrollment.ended", { enrollmentId: e.id, sequenceId: e.sequence_id, contactId, status: "unsubscribed" });
  for (const type of optOutNotices(origin, true)) await ctx.events.publish(type, { contactId, email: c.email, channel });
  return true;
}

// ── Companies ───────────────────────────────────────────────────────────────────────────────────

export async function listCompanies(ctx: ModuleContext, opts: { q?: string | null; limit?: number } = {}) {
  const owner = viewScope(ctx);
  const q = opts.q?.trim() ? `%${opts.q.trim().toLowerCase()}%` : null;
  const limit = Math.min(Math.max(opts.limit ?? 500, 1), 2000);
  return ctx.db.tx((sql) => sql<Row>`
    select co.id, co.name, co.domain, co.industry, co.owner_id, co.created_at,
      (select count(*)::int from one_crm.contacts c where c.company_id = co.id and c.deleted_at is null) as contacts,
      (select count(*)::int from one_crm.deals d where d.company_id = co.id and d.deleted_at is null and d.status = 'open') as open_deals
    from one_crm.companies co where co.deleted_at is null
      ${owner ? sql`and (co.owner_id = ${owner}${seesUnowned(ctx) ? sql` or co.owner_id is null` : sql``})` : sql``}
      ${q ? sql`and (lower(co.name) like ${q} or co.domain like ${q})` : sql``}
    order by lower(co.name) limit ${limit}` as unknown as Promise<Row[]>);
}

export async function getCompany(ctx: ModuleContext, id: string) {
  uuid(id, "id");
  return ctx.db.tx(async (sql) => {
    const [co] = await sql<Row>`select * from one_crm.companies where id = ${id} and deleted_at is null`;
    if (!co || !canSee(ctx, co.owner_id)) throw notFound("Company not found.");
    const contacts = (await sql<Row>`select id, first_name, last_name, email, title, owner_id from one_crm.contacts where company_id = ${id} and deleted_at is null order by first_name nulls last`).filter((c) => canSee(ctx, c.owner_id));
    const deals = (await sql<Row>`select d.id, d.title, d.status, d.amount_cents, d.currency, d.owner_id, d.invoice_status, d.invoice_number, s.name as stage_name from one_crm.deals d join one_crm.stages s on s.id = d.stage_id where d.company_id = ${id} and d.deleted_at is null order by d.created_at desc`).filter((d) => canSee(ctx, d.owner_id));
    const research = await sql<Row>`select * from one_crm.research_jobs where target_kind = 'company' and target_id = ${id} order by created_at desc limit 1`;
    return { company: co, contacts, deals, research: research[0] ?? null };
  });
}

function parseCompanyInput(b: Record<string, unknown>, partial = false) {
  const has = (k: string) => Object.prototype.hasOwnProperty.call(b, k);
  const out: Record<string, unknown> = {};
  if (!partial || has("name")) out.name = str(b.name, "Name", 200);
  if (!partial || has("domain")) {
    const raw = optStr(b.domain, 253);
    const d = normalizeDomain(raw);
    if (raw && !d) throw badRequest("That domain doesn't look right (example: acme.com).");
    out.domain = d;
  }
  for (const k of ["industry", "size_band", "website", "phone", "address", "description"] as const) {
    const key = k === "size_band" ? "sizeBand" : k;
    if (!partial || has(key)) out[k] = optStr(b[key], k === "description" ? 5000 : 300);
  }
  if (!partial || has("ownerId")) out.owner_id = optUuid(b.ownerId, "ownerId");
  return out;
}

export async function createCompany(ctx: ModuleContext, b: Record<string, unknown>, opts: { unowned?: boolean } = {}) {
  ctx.requirePermission(P.edit);
  const i = parseCompanyInput(b);
  i.owner_id = opts.unowned ? null : i.owner_id ?? ctx.principal.id;
  if (i.owner_id !== null && i.owner_id !== ctx.principal.id && !ctx.can(P.editAll)) throw new HttpError(403, "You can only create records you own.");
  return ctx.db.tx(async (sql) => {
    if (i.domain) {
      const [d] = await sql<Row>`select id from one_crm.companies where lower(domain) = ${i.domain as string} and deleted_at is null`;
      if (d) throw conflict("A company with that domain already exists.");
    }
    const [co] = await sql<Row>`insert into one_crm.companies ${sql({ workspace_id: ctx.workspace.id, ...i } as Record<string, unknown>) as any} returning *`;
    await ctx.audit.log({ action: "crm.company.created", targetType: "company", targetId: co!.id });
    await indexCompany(ctx, co!);
    await ctx.realtime.publish("crm:records", { type: "company", id: co!.id });
    await ctx.events.publish("crm.company.created", { companyId: co!.id, name: co!.name, domain: co!.domain });
    return co!;
  });
}

export async function updateCompany(ctx: ModuleContext, id: string, b: Record<string, unknown>) {
  uuid(id, "id");
  const i = parseCompanyInput(b, true);
  return ctx.db.tx(async (sql) => {
    const [cur] = await sql<Row>`select * from one_crm.companies where id = ${id} and deleted_at is null`;
    if (!cur || !canSee(ctx, cur.owner_id)) throw notFound("Company not found.");
    requireEditOf(ctx, cur.owner_id, { claim: ownerChangeAllowed(ctx, cur.owner_id, i.owner_id as string | null | undefined) });
    if (Object.keys(i).length === 0) return cur;
    if (i.domain && i.domain !== cur.domain) {
      const [d] = await sql<Row>`select id from one_crm.companies where lower(domain) = ${i.domain as string} and id <> ${id} and deleted_at is null`;
      if (d) throw conflict("A company with that domain already exists.");
    }
    const set = { ...i, updated_at: new Date() };
    const [co] = await sql<Row>`update one_crm.companies set ${sql(set, ...Object.keys(set)) as any} where id = ${id} returning *`;
    await ctx.audit.log({ action: "crm.company.updated", targetType: "company", targetId: id, data: { changed: Object.keys(i) } });
    await indexCompany(ctx, co!);
    await ctx.realtime.publish("crm:records", { type: "company", id });
    await ctx.events.publish("crm.company.updated", { companyId: id, name: co!.name, domain: co!.domain });
    return co!;
  });
}

export async function deleteCompany(ctx: ModuleContext, id: string) {
  uuid(id, "id");
  ctx.requirePermission(P.del);
  return ctx.db.tx(async (sql) => {
    const [co] = await sql<Row>`update one_crm.companies set deleted_at = now(), updated_at = now() where id = ${id} and deleted_at is null returning id`;
    if (!co) throw notFound("Company not found.");
    await sql`update one_crm.contacts set company_id = null where company_id = ${id}`;
    await ctx.audit.log({ action: "crm.company.deleted", targetType: "company", targetId: id });
    await ctx.search.remove("company", id);
    return { ok: true };
  });
}

// ── Relationships (warm paths) ──────────────────────────────────────────────────────────────────

export async function addRelationship(ctx: ModuleContext, b: Record<string, unknown>) {
  const toContactId = uuid(b.toContactId, "toContactId");
  const fromKind = oneOf(b.fromKind, ["member", "contact"] as const, "fromKind", "member");
  const fromId = fromKind === "member" ? (optUuid(b.fromId, "fromId") ?? ctx.principal.id) : uuid(b.fromId, "fromId");
  const kind = oneOf(b.kind, ["knows", "worked_with", "introduced", "family", "investor", "other"] as const, "kind", "knows");
  const strength = Math.min(3, Math.max(1, Number(b.strength ?? 2) || 2));
  ctx.requirePermission(P.edit);
  return ctx.db.tx(async (sql) => {
    const c = await getContactRow(sql, toContactId);
    if (!c || !canSee(ctx, c.owner_id)) throw notFound("Contact not found.");
    requireEditOf(ctx, c.owner_id);
    const [r] = await sql<Row>`insert into one_crm.relationships (workspace_id, from_kind, from_id, to_contact_id, kind, strength, note)
      values (one.current_workspace_id(), ${fromKind}, ${fromId}, ${toContactId}, ${kind}, ${strength}, ${optStr(b.note, 500)})
      on conflict (workspace_id, from_kind, from_id, to_contact_id, kind) do update set strength = excluded.strength, note = excluded.note returning *`;
    await ctx.audit.log({ action: "crm.relationship.saved", targetType: "contact", targetId: toContactId });
    return r!;
  });
}

// ── Timeline ────────────────────────────────────────────────────────────────────────────────────

export async function timeline(ctx: ModuleContext, ref: { contactId?: string; companyId?: string; dealId?: string }, limit = 100) {
  // Company history pulls in its people's history: only people this viewer may see (W2 guest scope).
  const me = viewScope(ctx);
  return ctx.db.tx(async (sql) => {
    // Anchor visibility first (checker H1): the timeline carries notes and message bodies.
    if (ref.contactId) {
      uuid(ref.contactId, "id");
      const [r] = await sql<Row>`select owner_id from one_crm.contacts where id = ${ref.contactId} and deleted_at is null`;
      if (!r || !canSee(ctx, r.owner_id)) throw notFound("Contact not found.");
    }
    if (ref.companyId) {
      uuid(ref.companyId, "id");
      const [r] = await sql<Row>`select owner_id from one_crm.companies where id = ${ref.companyId} and deleted_at is null`;
      if (!r || !canSee(ctx, r.owner_id)) throw notFound("Company not found.");
    }
    if (ref.dealId) {
      uuid(ref.dealId, "id");
      const [r] = await sql<Row>`select owner_id from one_crm.deals where id = ${ref.dealId} and deleted_at is null`;
      if (!r || !canSee(ctx, r.owner_id)) throw notFound("Deal not found.");
    }
    const acts = await sql<Row>`select a.id, a.type, a.subject, a.body, a.occurred_at, a.due_at, a.completed_at, a.assignee_id, a.created_by, a.meta, a.deal_id, a.contact_id
      from one_crm.activities a where a.deleted_at is null and (
        ${ref.contactId ? sql`a.contact_id = ${ref.contactId}` : sql`false`} or
        ${ref.companyId ? sql`a.company_id = ${ref.companyId} or a.contact_id in (select id from one_crm.contacts where company_id = ${ref.companyId} ${me ? sql`and (owner_id = ${me}${seesUnowned(ctx) ? sql` or owner_id is null` : sql``})` : sql``})` : sql`false`} or
        ${ref.dealId ? sql`a.deal_id = ${ref.dealId}` : sql`false`})
      order by a.occurred_at desc limit ${limit}`;
    // Meetings and emails brought in from a calendar or mailbox list the people in them; name the ones this viewer can
    // see so the row reads "With Ada Lovelace, bob@x.example" and each name opens that person (W5 B3 N1).
    const partEmails = [...new Set(acts.flatMap((a) => a.meta?.record === "crm.activity" && Array.isArray(a.meta.participants) ? a.meta.participants.map((e: unknown) => String(e).toLowerCase()) : []))].slice(0, 500);
    const partRows = partEmails.length ? await sql<Row>`select id, first_name, last_name, email, owner_id from one_crm.contacts where deleted_at is null and lower(email) = any(${partEmails})` : [];
    const partBy = new Map(partRows.filter((c) => canSee(ctx, c.owner_id)).map((c) => [String(c.email).toLowerCase(), { id: c.id as string, name: contactName(c) }]));
    // The account it came from (meta.my_email, else the viewer's sign-in address) is a member, not a contact: "you" to
    // that member, the member's name to teammates (B4 n21). Never listed by email.
    const myEmail = ctx.principal.email ? String(ctx.principal.email).toLowerCase() : null;
    for (const a of acts) if (a.meta?.record === "crm.activity" && Array.isArray(a.meta.participants)) {
      const acct = typeof a.meta.my_email === "string" ? a.meta.my_email.toLowerCase() : null;
      a.people = a.meta.participants.slice(0, 50).map((e: unknown) => {
        const em = String(e).toLowerCase();
        if (em === myEmail || (em === acct && a.created_by === ctx.principal.id)) return { email: em, id: null, name: null, you: true };
        if (em === acct && a.created_by) return { email: em, id: null, name: null, memberId: a.created_by as string };
        const c = partBy.get(em); return { email: em, id: c?.id ?? null, name: c?.name ?? null };
      });
    }
    const msgs = await sql<Row>`select m.id, m.channel, m.direction, m.subject, m.body_text, m.status, m.sent_at, m.received_at, m.created_at, m.from_addr, m.to_addr, m.error
      from one_crm.messages m where (
        ${ref.contactId ? sql`m.contact_id = ${ref.contactId}` : sql`false`} or
        ${ref.dealId ? sql`m.deal_id = ${ref.dealId}` : sql`false`} or
        ${ref.companyId ? sql`m.contact_id in (select id from one_crm.contacts where company_id = ${ref.companyId} ${me ? sql`and (owner_id = ${me}${seesUnowned(ctx) ? sql` or owner_id is null` : sql``})` : sql``})` : sql`false`})
      order by m.created_at desc limit ${limit}`;
    // Deal History shows its stage moves (W4-2 M4): back-steps, Lost/Won and reopen, with who and when. Stage moves
    // come from stage_history (every path writes it, with changed_by); owner handoffs from the record_moves log.
    const moves = ref.dealId ? await sql<Row>`
      select h.id::text as id, h.changed_at as at, h.changed_by, null::uuid as owner_from, null::uuid as owner_to,
             case when h.from_stage_id is null then null else coalesce(fs.name, 'a removed stage') end as from_name, fs.kind as from_kind, fs.position as from_pos, ts.name as to_name, ts.kind as to_kind, ts.position as to_pos
        from one_crm.stage_history h left join one_crm.stages fs on fs.id = h.from_stage_id left join one_crm.stages ts on ts.id = h.to_stage_id
       where h.deal_id = ${ref.dealId} and h.from_stage_id is distinct from h.to_stage_id
      union all
      select 'm' || m.id::text, m.at, null, m.owner_from, m.owner_to, null, null, null, null, null, null
        from one_crm.record_moves m
       where m.record_type = 'crm.deal' and m.record_id = ${ref.dealId} and m.from_state = m.to_state
         and m.owner_from is not null and m.owner_to is not null and m.owner_from <> m.owner_to
      order by at desc limit ${limit}` : [];
    const items = [
      // On a deal the move rows replace the older "Moved to X" activity rows (same move, less detail; no doubles).
      // A meeting or email with several of the company's people is stored once per person: show it once (meta.group).
      ...acts.filter((a, i) => !(a.meta?.group && acts.findIndex((x) => x.meta?.group === a.meta.group) !== i))
        .filter((a) => !(ref.dealId && a.type === "stage_change" && a.deal_id === ref.dealId)).map((a) => ({ kind: "activity" as const, at: a.occurred_at as Date, ...a })),
      ...msgs.map((m) => ({ kind: "message" as const, at: (m.received_at ?? m.sent_at ?? m.created_at) as Date, ...m })),
      ...moves.map((m) => ({ kind: "move" as const, ...m, at: m.at as Date })),
    ];
    items.sort((x, y) => new Date(y.at).getTime() - new Date(x.at).getTime());
    return items.slice(0, limit);
  });
}

// ── CSV import / export ─────────────────────────────────────────────────────────────────────────

const MAX_IMPORT_ROWS = 5000;

export async function importCsv(ctx: ModuleContext, b: Record<string, unknown>) {
  ctx.requirePermission(P.import);
  const entity = oneOf(b.entity, ["contact", "company"] as const, "entity") as ImportEntity;
  const text = str(b.csv, "CSV", 4_000_000);
  const dryRun = b.dryRun === true;
  const mode = oneOf(b.dedupe, ["skip", "update"] as const, "dedupe", "update");
  let rows: string[][];
  try { rows = parseCsv(text); } catch (e) { if (e instanceof CsvError) throw badRequest(`The file can't be read: ${e.message}.`); throw e; }
  const [header, ...data] = rows;
  if (!header || data.length === 0) throw badRequest("The file needs a header row and at least one data row.");
  if (data.length > MAX_IMPORT_ROWS) throw badRequest(`Import up to ${MAX_IMPORT_ROWS} rows at a time.`);
  let mapping: (string | null)[] = guessMapping(header, entity);
  if (Array.isArray(b.mapping)) {
    const allowed = new Set(TARGET_FIELDS[entity]);
    mapping = header.map((_, i) => { const m = (b.mapping as unknown[])[i]; return typeof m === "string" && allowed.has(m) ? m : null; });
  }
  const mapped = entity === "contact" ? mapContactRows(data, mapping) : mapCompanyRows(data, mapping);
  return ctx.db.tx(async (sql) => {
    const existing = new Map<string, string>();
    const owners = new Map<string, string | null>();
    if (entity === "contact") {
      for (const r of await sql<Row>`select id, email, owner_id from one_crm.contacts where email is not null and deleted_at is null`) { existing.set(r.email, r.id); owners.set(r.id, r.owner_id); }
    } else {
      for (const r of await sql<Row>`select id, lower(domain) as domain, owner_id from one_crm.companies where domain is not null and deleted_at is null`) { existing.set(r.domain, r.id); owners.set(r.id, r.owner_id); }
    }
    const plan = entity === "contact"
      ? planImport(mapped.ok as ReturnType<typeof mapContactRows>["ok"], (c) => c.email, existing, mode).plan
      : planImport(mapped.ok as ReturnType<typeof mapCompanyRows>["ok"], (c) => c.domain, existing, mode).plan;
    const counts = countPlan(plan as any, mapped.errors);
    const preview = { header, mapping, counts, sample: plan.slice(0, 10), errors: mapped.errors.slice(0, 50) };
    if (dryRun) return { ...preview, dryRun: true };

    const owner = ctx.principal.id;
    const companyCache = new Map<string, string>();
    // An explicit company name wins over the email-domain guess; a domain already used by another company is not reused.
    const companyFor = async (name: string | null, domain: string | null): Promise<string | null> => {
      if (!name && !domain) return null;
      const key = name ? `name:${name.toLowerCase()}` : `domain:${domain}`;
      if (companyCache.has(key)) return companyCache.get(key)!;
      const [byName] = name ? await sql<Row>`select id from one_crm.companies where lower(name) = ${name.toLowerCase()} and deleted_at is null limit 1` : [];
      const [byDomain] = domain ? await sql<Row>`select id from one_crm.companies where lower(domain) = ${domain} and deleted_at is null` : [];
      let id = (name ? byName?.id : byDomain?.id) as string | undefined;
      if (!id) {
        const [co] = await sql<Row>`insert into one_crm.companies (workspace_id, name, domain, owner_id) values (one.current_workspace_id(), ${name ?? domain!}, ${byDomain ? null : domain}, ${owner}) returning *`;
        id = co!.id; await indexCompany(ctx, co!);
      }
      companyCache.set(key, id!);
      return id!;
    };
    let notYours = 0;
    for (const p of plan as { op: string; existingId: string | null; data: Row }[]) {
      if (p.op === "skip") continue;
      // Updating someone else's record needs the same right as editing it by hand.
      if (p.op === "update" && p.existingId && !ctx.can(P.editAll)) {
        const o = owners.get(p.existingId);
        if (o !== ctx.principal.id) { notYours++; continue; } // someone else's, or unowned and not claimed (W2 checker M5)
      }
      const d = p.data;
      if (entity === "contact") {
        const companyId = await companyFor(d.companyName, d.companyDomain);
        const tz = d.timezone && isValidTimeZone(d.timezone) ? d.timezone : null;
        if (p.op === "update" && p.existingId) {
          const [c] = await sql<Row>`update one_crm.contacts set first_name = coalesce(${d.firstName}, first_name), last_name = coalesce(${d.lastName}, last_name),
            phone = coalesce(${d.phone}, phone), title = coalesce(${d.title}, title), company_id = coalesce(${companyId}, company_id),
            timezone = coalesce(${tz}, timezone), lifecycle = coalesce(${d.lifecycle}, lifecycle), telegram_username = coalesce(${d.telegramUsername}, telegram_username), updated_at = now()
            where id = ${p.existingId} returning *`;
          if (c) {
            await indexContact(ctx, c, null);
            await ctx.events.publish("crm.contact.updated", { contactId: c.id, email: c.email, name: contactName(c), companyName: d.companyName ?? null, optedOut: !!c.email_opt_out_at, consent: consentOf(c), changedFields: ["import"] });
          }
        } else {
          const [c] = await sql<Row>`insert into one_crm.contacts (workspace_id, first_name, last_name, email, phone, title, company_id, timezone, lifecycle, telegram_username, owner_id, source)
            values (one.current_workspace_id(), ${d.firstName}, ${d.lastName}, ${d.email}, ${d.phone}, ${d.title}, ${companyId}, ${tz}, ${d.lifecycle ?? "lead"}, ${d.telegramUsername}, ${owner}, 'import') returning *`.then(async ([r]) => [await inheritOptOuts(sql, r!)]);
          await indexContact(ctx, c!, null);
          await ctx.events.publish("crm.contact.created", { contactId: c!.id, email: c!.email, name: contactName(c!), companyId: c!.company_id, companyName: d.companyName ?? null, optedOut: !!c!.email_opt_out_at, consent: consentOf(c!) });
          if (d.notes) await sql`insert into one_crm.activities (workspace_id, type, body, contact_id) values (one.current_workspace_id(), 'note', ${d.notes}, ${c!.id})`;
        }
      } else {
        const set = { name: d.name, domain: d.domain, industry: d.industry, size_band: d.sizeBand, website: d.website, phone: d.phone, description: d.description };
        if (p.op === "update" && p.existingId) {
          const [co] = await sql<Row>`update one_crm.companies set name = ${set.name}, industry = coalesce(${set.industry}, industry), size_band = coalesce(${set.size_band}, size_band),
            website = coalesce(${set.website}, website), phone = coalesce(${set.phone}, phone), description = coalesce(${set.description}, description), updated_at = now() where id = ${p.existingId} returning *`;
          if (co) { await indexCompany(ctx, co); await ctx.events.publish("crm.company.updated", { companyId: co.id, name: co.name, domain: co.domain }); }
        } else {
          const [co] = await sql<Row>`insert into one_crm.companies ${sql({ workspace_id: ctx.workspace.id, owner_id: owner, ...set }) as any} returning *`;
          await indexCompany(ctx, co!);
          await ctx.events.publish("crm.company.created", { companyId: co!.id, name: co!.name, domain: co!.domain });
        }
      }
    }
    await ctx.audit.log({ action: "crm.import.completed", targetType: entity, data: { ...counts, skippedNotYours: notYours } });
    await ctx.realtime.publish("crm:records", { type: entity, id: "import" });
    return { ...preview, dryRun: false, skippedNotYours: notYours, errorCsv: mapped.errors.length ? errorCsv(header, data, mapped.errors) : null };
  });
}

export async function exportCsv(ctx: ModuleContext, entity: "contact" | "company" | "deal"): Promise<string> {
  ctx.requirePermission(P.export);
  const owner = viewScope(ctx);
  return ctx.db.tx(async (sql) => {
    await ctx.audit.log({ action: "crm.export.created", targetType: entity });
    if (entity === "contact") {
      const rows = await sql<Row>`select c.first_name, c.last_name, c.email, c.phone, c.title, co.name as company, co.domain as company_domain, c.timezone, c.lifecycle, c.telegram_username
        from one_crm.contacts c left join one_crm.companies co on co.id = c.company_id where c.deleted_at is null ${owner ? sql`and (c.owner_id = ${owner}${seesUnowned(ctx) ? sql` or c.owner_id is null` : sql``})` : sql``} order by c.created_at`;
      return toCsv(["First name", "Last name", "Email", "Phone", "Title", "Company", "Company domain", "Timezone", "Lifecycle", "Telegram"],
        rows.map((r) => [r.first_name, r.last_name, r.email, r.phone, r.title, r.company, r.company_domain, r.timezone, r.lifecycle, r.telegram_username]));
    }
    if (entity === "company") {
      const rows = await sql<Row>`select name, domain, industry, size_band, website, phone, description from one_crm.companies where deleted_at is null ${owner ? sql`and (owner_id = ${owner}${seesUnowned(ctx) ? sql` or owner_id is null` : sql``})` : sql``} order by created_at`;
      return toCsv(["Name", "Domain", "Industry", "Size", "Website", "Phone", "Description"], rows.map((r) => [r.name, r.domain, r.industry, r.size_band, r.website, r.phone, r.description]));
    }
    const rows = await sql<Row>`select d.title, p.name as pipeline, s.name as stage, d.status, d.amount_cents, d.currency, d.expected_close_on, co.name as company, d.created_at, d.closed_at
      from one_crm.deals d join one_crm.pipelines p on p.id = d.pipeline_id join one_crm.stages s on s.id = d.stage_id left join one_crm.companies co on co.id = d.company_id
      where d.deleted_at is null ${owner ? sql`and (d.owner_id = ${owner}${seesUnowned(ctx) ? sql` or d.owner_id is null` : sql``})` : sql``} order by d.created_at`;
    return toCsv(["Title", "Pipeline", "Stage", "Status", "Amount", "Currency", "Expected close", "Company", "Created", "Closed"],
      rows.map((r) => [r.title, r.pipeline, r.stage, r.status, r.amount_cents == null ? "" : (Number(r.amount_cents) / 100).toFixed(2), r.currency, r.expected_close_on ? iso(r.expected_close_on)!.slice(0, 10) : "", r.company, iso(r.created_at), iso(r.closed_at)]));
  });
}

/** Background job: (re)index CRM records for workspace search (after imports of demo data). Capped per run. */
export async function reindexAll(ctx: ModuleContext, cap = 500) {
  const sys = await ctx.elevate("search reindex");
  const { companies, contacts, deals } = await sys.db.tx(async (sql) => ({
    companies: await sql<Row>`select * from one_crm.companies where deleted_at is null order by updated_at desc limit ${cap}`,
    contacts: await sql<Row>`select c.*, co.name as company_name from one_crm.contacts c left join one_crm.companies co on co.id = c.company_id where c.deleted_at is null order by c.updated_at desc limit ${cap}`,
    deals: await sql<Row>`select * from one_crm.deals where deleted_at is null order by updated_at desc limit ${cap}`,
  }));
  for (const c of companies) await indexCompany(sys, c);
  for (const c of contacts) await indexContact(sys, c, c.company_name ?? null);
  for (const d of deals) await sys.search.index({ type: "deal", id: d.id, title: d.title, body: d.status, url: sys.href("deals", d.id), permission: P.viewAll });
  return { indexed: companies.length + contacts.length + deals.length };
}

export { companyDomainFromEmail };
