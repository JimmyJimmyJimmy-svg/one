/** Audience services: contacts, import, segments, consent changes. Shared by the API, pages, tools and handlers. */
import type { ModuleContext, Sql } from "@one/contract";
import { validateRule, filterByRule, type Rule } from "../../domain/segments.ts";
import { exitIfMatched, triggerMatches } from "../../domain/sequences.ts";
import type { ConsentEvent } from "../../domain/consent.ts";
import { normalizeEmail } from "../../domain/text.ts";
import { upsertContact, recordEvent } from "../../shared/data.ts";
import { PERM } from "../../shared/types.ts";
import { badRequest, HttpError, notFound } from "../../shared/http.ts";
import { parseImport } from "../lib/csv.ts";
import { cleanTags, cleanText, consentEventFor, consentNotices, isConsentChoice, crmMarkSource, CRM_NO_PERMISSION, type ConsentChoice, type ConsentOrigin, type CrmConsentAction } from "../lib/util.ts";
import {
  allContacts, contactById, contactJson, segmentById, segmentMembers, seedSystemSegments, sequenceById, snapshot, stepsOf,
  toDomainEnrollment, toDomainSequence, saveEnrollment, iso, type ContactDb, type EnrollmentDb, type SegmentDb,
} from "./db.ts";
import { enrollByTrigger } from "./engine.ts";

/* ───────── contacts ───────── */

export async function listContacts(ctx: ModuleContext, opts: { q?: string | null; limit?: number } = {}) {
  const limit = Math.min(Math.max(opts.limit ?? 500, 1), 2000);
  const q = opts.q?.trim().toLowerCase() ?? "";
  return ctx.db.tx(async (sql) => {
    const [rows, [t]] = await Promise.all([
      q
        ? sql<ContactDb>`select * from one_marketing.contacts where archived_at is null and (email like ${"%" + q.replace(/[%_\\]/g, "\\$&") + "%"} or lower(coalesce(name, '')) like ${"%" + q.replace(/[%_\\]/g, "\\$&") + "%"})
          order by created_at desc limit ${limit}`
        : sql<ContactDb>`select * from one_marketing.contacts where archived_at is null order by created_at desc limit ${limit}`,
      sql<{ n: number }>`select count(*)::int n from one_marketing.contacts where archived_at is null`,
    ]);
    return { contacts: rows.map(contactJson), total: t?.n ?? 0 };
  });
}

/** Add (or update) one contact entered by a team member or agent. Consent choice is required. */
export async function addContact(ctx: ModuleContext, input: { email?: unknown; name?: unknown; tags?: unknown; consent?: unknown }) {
  ctx.requirePermission(PERM.audience);
  const email = normalizeEmail(input.email);
  if (!email) throw badRequest("Enter a valid email address.");
  if (!isConsentChoice(input.consent)) throw badRequest("Choose how this person agreed to get email.");
  const name = cleanText(input.name, 200);
  const tags = cleanTags(input.tags);
  const out = await ctx.db.tx(async (sql) => {
    const r = await saveStaffContact(sql, ctx, { email, name, tags, choice: input.consent as ConsentChoice, source: "manual" });
    await ctx.audit.log({ action: r.created ? "marketing.contact.created" : "marketing.contact.updated", targetType: "contact", targetId: r.contact.id, data: { consent: r.contact.consent } });
    return r;
  });
  return { contact: contactJson(out.contact), created: out.created };
}

export async function saveStaffContact(sql: Sql, ctx: ModuleContext, input: { email: string; name: string | null; tags: string[]; choice: ConsentChoice; source: string }) {
  let { event, basis } = consentEventFor(input.choice);
  // CRM records "No permission" for this person: Marketing does not override it (one write path: restore in CRM).
  // One contact: refused with the reason. Import: the row is kept without permission and counted as not subscribed.
  if (event.type === "import" && event.consent === "subscribed") {
    const [cur] = await sql<ContactDb>`select consent, consent_source from one_marketing.contacts where email = ${input.email} and archived_at is null`;
    if (cur && cur.consent === "pending" && cur.consent_source === CRM_NO_PERMISSION) {
      if (input.source === "manual") throw badRequest("CRM records No permission for this person. Restore permission in CRM first.");
      event = { type: "import", consent: "pending" }; basis = null;
    }
  }
  const r = await upsertContact(sql, ctx, { email: input.email, name: input.name, tags: input.tags, consentEvent: event, consentSource: input.source });
  let contact = r.contact as unknown as ContactDb;
  if (r.consentChanged && basis) {
    const [u] = await sql<ContactDb>`update one_marketing.contacts set consent_basis = ${basis} where id = ${contact.id} returning *`;
    contact = u!;
  }
  await publishConsent(ctx, contact, "staff", r.consentChanged, input.source);
  return { contact, created: r.created };
}

/** Paste-CSV import. The importer must choose the consent basis; opted-out contacts are never resubscribed. */
export async function importContacts(ctx: ModuleContext, input: { csv?: unknown; consent?: unknown; tags?: unknown }) {
  ctx.requirePermission(PERM.audience);
  if (typeof input.csv !== "string" || !input.csv.trim()) throw badRequest("Paste your contacts: one per line, as email, name, tags.");
  if (input.csv.length > 2_000_000) throw badRequest("That is too much at once. Import up to 5,000 rows at a time.");
  if (!isConsentChoice(input.consent)) throw badRequest("Choose how these people agreed to get email.");
  const parsed = parseImport(input.csv);
  const extraTags = cleanTags(input.tags);
  const choice = input.consent as ConsentChoice;
  const result = await ctx.db.tx(async (sql) => {
    let created = 0, updated = 0, kept = 0;
    for (const row of parsed.rows) {
      const r = await saveStaffContact(sql, ctx, { email: row.email, name: row.name, tags: [...row.tags, ...extraTags], choice, source: "import" });
      if (r.created) created++; else updated++;
      if (choice !== "none" && r.contact.consent !== "subscribed") kept++;
    }
    await ctx.audit.log({ action: "marketing.contact.imported", data: { created, updated, consent: choice, errors: parsed.errors.length } });
    return { created, updated, notResubscribed: kept };
  });
  return { ...result, errors: parsed.errors.slice(0, 50), errorCount: parsed.errors.length };
}

export async function getContact(ctx: ModuleContext, id: string) {
  return ctx.db.tx(async (sql) => {
    const c = await contactById(sql, id);
    const segments = await sql<{ id: string; name: string }>`select s.id, s.name from one_marketing.segment_members m join one_marketing.segments s on s.id = m.segment_id where m.contact_id = ${id} order by s.name`;
    const messages = await sql<{ id: string; subject: string; status: string; sent_at: Date | null; opened_at: Date | null; first_click_at: Date | null }>`
      select id, subject, status, sent_at, opened_at, first_click_at from one_marketing.messages where contact_id = ${id} order by created_at desc limit 20`;
    // A form sign-up (permission ticked) after they unsubscribed/bounced/complained: kept out, say why (crm L6).
    const [again] = ["unsubscribed", "bounced", "complained"].includes(c.consent) ? await sql<{ at: Date }>`
      select max(created_at) at from one_marketing.form_submissions
      where contact_id = ${id} and consent_given and created_at > ${c.consent_at ?? new Date(0)}` : [];
    return {
      contact: { ...contactJson(c), signedUpWhileOutAt: iso(again?.at ?? null) }, segments,
      messages: messages.map((m) => ({ id: m.id, subject: m.subject, status: m.status, sentAt: iso(m.sent_at), openedAt: iso(m.opened_at), clickedAt: iso(m.first_click_at) })),
    };
  });
}

export async function updateContact(ctx: ModuleContext, id: string, input: { name?: unknown; tags?: unknown }) {
  ctx.requirePermission(PERM.audience);
  return ctx.db.tx(async (sql) => {
    const c = await contactById(sql, id);
    const name = input.name === undefined ? c.name : cleanText(input.name, 200);
    const tags = input.tags === undefined ? c.tags : cleanTags(input.tags);
    const [u] = await sql<ContactDb>`update one_marketing.contacts set name = ${name}, tags = ${tags}, updated_at = now() where id = ${id} returning *`;
    await ctx.audit.log({ action: "marketing.contact.updated", targetType: "contact", targetId: id, data: { tags } });
    return { contact: contactJson(u!) };
  });
}

/** Erase a contact (GDPR): the row goes, sent-message rows keep counts but lose the address. */
export async function deleteContact(ctx: ModuleContext, id: string) {
  ctx.requirePermission(PERM.audience);
  return ctx.db.tx(async (sql) => {
    const c = await contactById(sql, id);
    await sql`update one_marketing.messages set to_email = null where contact_id = ${id}`;
    await sql`update one_marketing.analytics_events set contact_id = null where contact_id = ${id}`;
    await sql`delete from one_marketing.contacts where id = ${id}`;
    await ctx.audit.log({ action: "marketing.contact.deleted", targetType: "contact", targetId: id, data: { erased: true } });
    void c;
    return { ok: true };
  });
}

/* ───────── consent changes (unsubscribe, bounce, complaint) ───────── */

async function publishConsent(ctx: ModuleContext, c: ContactDb, origin: ConsentOrigin, changed: boolean, reason: string) {
  for (const n of consentNotices(origin, changed, c.consent)) {
    if (n === "marketing.contact.unsubscribed") {
      await ctx.events.publish(n, { contactId: c.id, email: c.email, crmContactId: c.crm_contact_id, reason });
    } else {
      await ctx.events.publish(n, { contactId: c.id, email: c.email, crmContactId: c.crm_contact_id, consent: c.consent });
    }
  }
}

/** Exit a contact's active enrollments (unsubscribe, bounce, complaint). Call inside a tx. */
export async function exitEnrollments(sql: Sql, contactId: string, reason: "unsubscribed" | "bounced" | "complained" | "contact_archived"): Promise<number> {
  const rows = await sql<EnrollmentDb>`select * from one_marketing.enrollments where contact_id = ${contactId} and status = 'active'`;
  let n = 0;
  for (const row of rows) {
    const seq = toDomainSequence(await sequenceById(sql, row.sequence_id), []);
    const next = exitIfMatched(seq, toDomainEnrollment(row), "unsubscribed");
    if (next.status === "exited") {
      // Bounces and complaints stop the drip like an unsubscribe; the stored reason says which.
      await saveEnrollment(sql, { ...next, exitReason: reason as never });
      n++;
    }
  }
  return n;
}

/**
 * Apply a consent event that came from the person or their mailbox (unsubscribe link, bounce, complaint).
 * Inside a tx. Publishes consent events when consent actually changed.
 */
export async function applyPersonConsent(
  sql: Sql, ctx: ModuleContext, contactId: string, event: ConsentEvent & { type: "unsubscribe" | "hard_bounce" | "complaint" },
  meta: { source: string; origin?: ConsentOrigin; messageId?: string | null; sendId?: string | null; campaignId?: string | null },
): Promise<{ changed: boolean; contact: ContactDb | null }> {
  const [c] = await sql<ContactDb>`select * from one_marketing.contacts where id = ${contactId}`;
  if (!c) return { changed: false, contact: null };
  const r = await upsertContact(sql, ctx, { email: c.email, consentEvent: event, consentSource: meta.source });
  const contact = r.contact as unknown as ContactDb;
  const reason = event.type === "unsubscribe" ? "unsubscribed" : event.type === "hard_bounce" ? "bounced" : "complained";
  const origin: ConsentOrigin = meta.origin ?? (event.type === "unsubscribe" ? "person" : "provider");
  await exitEnrollments(sql, contactId, reason);
  if (event.type === "unsubscribe" && r.consentChanged && origin === "person") {
    await recordEvent(sql, ctx, { kind: "unsubscribe", contactId, messageId: meta.messageId ?? null, sendId: meta.sendId ?? null, campaignId: meta.campaignId ?? null });
  }
  if (r.consentChanged) {
    await ctx.audit.log({ action: "marketing.contact.consent_changed", targetType: "contact", targetId: contactId, data: { consent: contact.consent, source: meta.source } });
  }
  await publishConsent(ctx, contact, origin, r.consentChanged, meta.source);
  return { changed: r.consentChanged, contact };
}

/**
 * Mirror a CRM "Permission to message" change (see crmConsentAction). Recorded with source "crm" and emits nothing
 * back to CRM (it already holds the fact). Implied consent keeps CRM's recorded date so it expires on time.
 */
export async function applyCrmConsent(
  sql: Sql, ctx: ModuleContext, contactId: string,
  action: CrmConsentAction, recordedAt: string | null,
): Promise<ContactDb | null> {
  const [c] = await sql<ContactDb>`select * from one_marketing.contacts where id = ${contactId} for update`;
  if (!c) return null;
  let u: ContactDb | undefined;
  if (action.type === "clear_after_no") {
    // CRM's No is gone (restored or changed): the person's own sign-up stands. Note only, consent unchanged.
    const [m] = await sql<ContactDb>`update one_marketing.contacts set signed_up_after_no_at = null, updated_at = now()
      where id = ${contactId} returning *`;
    await ctx.audit.log({ action: "marketing.contact.updated", targetType: "contact", targetId: contactId, data: { cleared: "signed_up_after_no", source: "crm" } });
    return m ?? c;
  }
  if (action.type === "subscribe") {
    if (c.consent !== "pending") return c;
    [u] = await sql<ContactDb>`update one_marketing.contacts set consent = 'subscribed', consent_basis = ${action.basis}, consent_source = 'crm',
      consent_at = ${recordedAt ?? (action.basis === "express" ? new Date().toISOString() : null)}, updated_at = now() where id = ${contactId} returning *`;
  } else if (action.type === "mark") {
    // Label only: consent stays "pending" (no email either way), so no audit entry.
    if (c.consent !== "pending") return c;
    const [m] = await sql<ContactDb>`update one_marketing.contacts set consent_source = ${crmMarkSource(action.mark)},
      updated_at = now() where id = ${contactId} returning *`;
    return m ?? c;
  } else {
    if (c.consent !== "subscribed" || (c.consent_source !== "crm" && !action.anySource)) return c;
    [u] = await sql<ContactDb>`update one_marketing.contacts set consent = 'pending', consent_basis = null,
      consent_source = ${crmMarkSource(action.mark)}, consent_at = now(), signed_up_after_no_at = null, updated_at = now() where id = ${contactId} returning *`;
    // Like an opt-out: leave running sequences, so a later yes does not resume an old one mid-way.
    await exitEnrollments(sql, contactId, "unsubscribed");
  }
  await ctx.audit.log({ action: "marketing.contact.consent_changed", targetType: "contact", targetId: contactId, data: { consent: u!.consent, basis: u!.consent_basis, source: "crm", ...(action.type === "withdraw" && action.anySource ? { overrode: c.consent_source } : {}) } });
  return u!;
}

/* ───────── segments ───────── */

const segJson = (s: SegmentDb, count: number) => ({
  id: s.id, name: s.name, kind: s.kind, rule: s.rule, systemKey: s.system_key, count, createdAt: iso(s.created_at), updatedAt: iso(s.updated_at),
});
export type SegmentJson = ReturnType<typeof segJson>;

export async function listSegments(ctx: ModuleContext) {
  return ctx.db.tx(async (sql) => {
    // W3 speed: segments, list counts and contacts are read together; the rare first-time seed re-reads segments.
    let [segs, statics, all] = await Promise.all([
      sql<SegmentDb>`select id, name, kind, rule, system_key, created_at, updated_at from one_marketing.segments order by system_key nulls last, name`,
      sql<{ segment_id: string; n: number }>`select segment_id, count(*)::int n from one_marketing.segment_members group by segment_id`,
      allContacts(sql),
    ]);
    if (!segs.some((s) => s.system_key)) {
      await seedSystemSegments(sql, ctx);
      segs = await sql<SegmentDb>`select id, name, kind, rule, system_key, created_at, updated_at from one_marketing.segments order by system_key nulls last, name`;
    }
    const contacts = segs.some((s) => s.kind === "rule") ? all.map(snapshot) : [];
    return {
      segments: segs.map((s) => segJson(s, s.kind === "static" ? statics.find((x) => x.segment_id === s.id)?.n ?? 0 : s.rule ? filterByRule(contacts, s.rule).length : 0)),
    };
  });
}

function checkRule(rule: unknown): Rule {
  const errors = validateRule(rule);
  if (errors.length) throw badRequest("This rule isn't complete yet.", errors);
  return rule as Rule;
}

export async function previewRule(ctx: ModuleContext, rule: unknown) {
  const r = checkRule(rule);
  return ctx.db.tx(async (sql) => {
    const matches = filterByRule((await allContacts(sql)).map(snapshot), r);
    return { count: matches.length, subscribed: matches.filter((m) => m.consent === "subscribed").length, sample: matches.slice(0, 5).map((m) => m.email) };
  });
}

export async function createSegment(ctx: ModuleContext, input: { name?: unknown; kind?: unknown; rule?: unknown }) {
  ctx.requirePermission(PERM.audience);
  const name = cleanText(input.name, 120);
  if (!name) throw badRequest("Give the segment a name.");
  if (input.kind !== "static" && input.kind !== "rule") throw badRequest("Choose a list you fill by hand or a rule.");
  const rule = input.kind === "rule" ? checkRule(input.rule ?? { all: [{ field: "consent", op: "eq", value: "subscribed" }] }) : null;
  return ctx.db.tx(async (sql) => {
    const [s] = await sql<SegmentDb>`insert into one_marketing.segments (workspace_id, name, kind, rule)
      values (${ctx.workspace.id}, ${name}, ${input.kind as string}, ${rule ? sql.json(rule) : null}) returning id, name, kind, rule, system_key, created_at, updated_at`;
    await ctx.audit.log({ action: "marketing.segment.created", targetType: "segment", targetId: s!.id, data: { kind: s!.kind } });
    return { segment: segJson(s!, 0) };
  });
}

export async function getSegment(ctx: ModuleContext, id: string) {
  return ctx.db.tx(async (sql) => {
    const s = await segmentById(sql, id);
    const members = await segmentMembers(sql, s);
    return {
      segment: segJson(s, members.length),
      members: members.slice(0, 500).map((m) => ({ id: m.id, email: m.email, name: m.name ?? null, consent: m.consent, noPermission: m.noPermission, crmMark: m.crmMark, tags: m.tags })),
    };
  });
}

export async function updateSegment(ctx: ModuleContext, id: string, input: { name?: unknown; rule?: unknown }) {
  ctx.requirePermission(PERM.audience);
  return ctx.db.tx(async (sql) => {
    const s = await segmentById(sql, id);
    const name = input.name === undefined ? s.name : cleanText(input.name, 120);
    if (!name) throw badRequest("Give the segment a name.");
    let rule = s.rule;
    if (input.rule !== undefined) {
      if (s.kind !== "rule") throw badRequest("This segment is a list you fill by hand; it has no rule.");
      if (s.system_key) throw badRequest("Built-in segments can't change their rule.");
      rule = checkRule(input.rule);
    }
    const [u] = await sql<SegmentDb>`update one_marketing.segments set name = ${name}, rule = ${rule ? sql.json(rule) : null}, updated_at = now()
      where id = ${id} returning id, name, kind, rule, system_key, created_at, updated_at`;
    await ctx.audit.log({ action: "marketing.segment.updated", targetType: "segment", targetId: id });
    const count = (await segmentMembers(sql, u!)).length;
    await sql`update one_marketing.segments set member_count_cache = ${count} where id = ${id}`;
    return { segment: segJson(u!, count) };
  });
}

export async function deleteSegment(ctx: ModuleContext, id: string) {
  ctx.requirePermission(PERM.audience);
  return ctx.db.tx(async (sql) => {
    const s = await segmentById(sql, id);
    if (s.system_key) throw badRequest("Built-in segments can't be deleted.");
    const [used] = await sql<{ n: number }>`select count(*)::int n from one_marketing.email_sends where segment_id = ${id}`;
    if (used && used.n > 0) throw new HttpError(409, "This segment is used by an email. Delete that email first.");
    await sql`delete from one_marketing.segments where id = ${id}`;
    await ctx.audit.log({ action: "marketing.segment.deleted", targetType: "segment", targetId: id });
    return { ok: true };
  });
}

/**
 * Add contacts to a static segment (by id or email). A newly added member counts as a segment join for
 * sequence triggers. Call inside a tx (shared with the form handler).
 */
export async function addMembers(sql: Sql, ctx: ModuleContext, seg: SegmentDb, contactIds: string[]): Promise<number> {
  if (seg.kind !== "static") throw badRequest("Rule segments update on their own; add people to a list segment instead.");
  let added = 0;
  for (const cid of contactIds) {
    const rows = await sql`insert into one_marketing.segment_members (workspace_id, segment_id, contact_id)
      values (${ctx.workspace.id}, ${seg.id}, ${cid}) on conflict do nothing returning contact_id`;
    if (!rows.length) continue;
    added++;
    await enrollByTrigger(sql, ctx, cid, (s) => triggerMatches(s.trigger, { type: "segment_joined", segmentId: seg.id }));
  }
  return added;
}

export async function addSegmentMembers(ctx: ModuleContext, id: string, input: { contactIds?: unknown; emails?: unknown }) {
  ctx.requirePermission(PERM.audience);
  return ctx.db.tx(async (sql) => {
    const seg = await segmentById(sql, id);
    const ids = new Set<string>(Array.isArray(input.contactIds) ? input.contactIds.filter((x): x is string => typeof x === "string") : []);
    const emails = (Array.isArray(input.emails) ? input.emails : typeof input.emails === "string" ? input.emails.split(/[\s,;]+/) : [])
      .map(normalizeEmail).filter((e): e is string => !!e);
    const missing: string[] = [];
    if (emails.length) {
      const found = await sql<{ id: string; email: string }>`select id, email from one_marketing.contacts where email = any(${emails}::text[]) and archived_at is null`;
      for (const f of found) ids.add(f.id);
      for (const e of emails) if (!found.some((f) => f.email === e)) missing.push(e);
    }
    const valid = ids.size ? await sql<{ id: string }>`select id from one_marketing.contacts where id = any(${[...ids]}::uuid[]) and archived_at is null` : [];
    if (!valid.length && !missing.length) throw badRequest("Choose at least one contact.");
    const added = await addMembers(sql, ctx, seg, valid.map((v) => v.id));
    await ctx.audit.log({ action: "marketing.segment.members_added", targetType: "segment", targetId: id, data: { added } });
    return { added, notFound: missing };
  });
}

export async function removeSegmentMember(ctx: ModuleContext, id: string, contactId: string) {
  ctx.requirePermission(PERM.audience);
  return ctx.db.tx(async (sql) => {
    const seg = await segmentById(sql, id);
    if (seg.kind !== "static") throw badRequest("Rule segments update on their own.");
    const rows = await sql`delete from one_marketing.segment_members where segment_id = ${id} and contact_id = ${contactId} returning contact_id`;
    if (!rows.length) throw notFound("That contact isn't in this segment.");
    await ctx.audit.log({ action: "marketing.segment.member_removed", targetType: "segment", targetId: id, data: { contactId } });
    return { ok: true };
  });
}

export { stepsOf };

/** A team member or agent records that this person no longer wants email (they asked by phone, reply...). */
export async function unsubscribeContact(ctx: ModuleContext, id: string) {
  ctx.requirePermission(PERM.audience);
  return ctx.db.tx(async (sql) => {
    await contactById(sql, id);
    const r = await applyPersonConsent(sql, ctx, id, { type: "unsubscribe" }, { source: "staff", origin: "staff" });
    return { contact: contactJson(r.contact!), changed: r.changed };
  });
}
