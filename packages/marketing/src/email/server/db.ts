/** Row types, mappers and small queries for the email area. Every function takes the `sql` of an open ctx.db.tx. */
import type { ModuleContext, Sql } from "@one/contract";
import type { AudienceContact, Consent, Rule } from "../../domain/segments.ts";
import { filterByRule, matchesRule, withoutConsent } from "../../domain/segments.ts";
import type { ConsentBasis, Recipient } from "../../domain/consent.ts";
import type { EmailBlock } from "../../domain/blocks.ts";
import type { Sequence, Step, Trigger, Enrollment } from "../../domain/sequences.ts";
import { notFound } from "../../shared/http.ts";
import { crmMarkOf, permissionExcluded, type CrmPermissionMark } from "../lib/util.ts";

export const YEAR_SECONDS = 31_536_000;

export const iso = (v: unknown): string | null => (v == null ? null : v instanceof Date ? v.toISOString() : String(v));

/* ───────── contacts ───────── */

export interface ContactDb {
  id: string;
  email: string;
  name: string | null;
  crm_contact_id: string | null;
  consent: Consent;
  consent_basis: ConsentBasis | null;
  consent_at: Date | string | null;
  consent_source?: string | null;
  signed_up_after_no_at?: Date | string | null;
  /** Archived in CRM (removed from an import, can be brought back): hidden, never emailed. */
  archived_at?: Date | string | null;
  tags: string[];
  attrs: Record<string, unknown>;
  created_at: Date | string;
  last_engaged_at: Date | string | null;
}

export type Snapshot = AudienceContact & Recipient & { id: string; crmContactId: string | null; noPermission: boolean; crmMark: CrmPermissionMark; signedUpAfterNoAt: string | null };

/** Signed up on a form while CRM records "No permission" (only meaningful while subscribed). */
const signedUpAfterNoAt = (r: ContactDb): string | null => (r.consent === "subscribed" ? iso(r.signed_up_after_no_at ?? null) : null);

export function snapshot(r: ContactDb): Snapshot {
  return {
    id: r.id,
    email: r.email,
    name: r.name,
    crmContactId: r.crm_contact_id,
    noPermission: crmMarkOf(r) === "none",
    crmMark: crmMarkOf(r),
    signedUpAfterNoAt: signedUpAfterNoAt(r),
    consent: r.consent,
    consentBasis: r.consent_basis,
    consentAt: iso(r.consent_at),
    tags: r.tags ?? [],
    attrs: r.attrs && typeof r.attrs === "object" ? r.attrs : {},
    createdAt: iso(r.created_at)!,
    lastEngagedAt: iso(r.last_engaged_at),
  };
}

/** Public JSON shape of a contact (API + UI). */
export function contactJson(r: ContactDb) {
  return {
    id: r.id, email: r.email, name: r.name, consent: r.consent, consentBasis: r.consent_basis, consentAt: iso(r.consent_at),
    noPermission: crmMarkOf(r) === "none", crmMark: crmMarkOf(r), signedUpAfterNoAt: signedUpAfterNoAt(r),
    tags: r.tags ?? [], attrs: r.attrs ?? {}, crmContactId: r.crm_contact_id, createdAt: iso(r.created_at), lastEngagedAt: iso(r.last_engaged_at),
  };
}
export type ContactJson = ReturnType<typeof contactJson>;

export async function allContacts(sql: Sql): Promise<ContactDb[]> {
  return sql<ContactDb>`select * from one_marketing.contacts where archived_at is null order by id`;
}

export async function contactById(sql: Sql, id: string): Promise<ContactDb> {
  // Archived in CRM: not shown or edited here until CRM brings them back.
  const [r] = await sql<ContactDb>`select * from one_marketing.contacts where id = ${id} and archived_at is null`;
  if (!r) throw notFound("Contact not found.");
  return r;
}

/* ───────── segments ───────── */

export interface SegmentDb { id: string; name: string; kind: "static" | "rule"; rule: Rule | null; system_key: string | null; created_at: Date | string; updated_at: Date | string }

export async function segmentById(sql: Sql, id: string): Promise<SegmentDb> {
  const [s] = await sql<SegmentDb>`select id, name, kind, rule, system_key, created_at, updated_at from one_marketing.segments where id = ${id}`;
  if (!s) throw notFound("Segment not found.");
  return s;
}

/** Members of a segment, ordered by contact id (stable for chunked sends). */
export async function segmentMembers(sql: Sql, seg: SegmentDb, contacts?: ContactDb[]): Promise<Snapshot[]> {
  if (seg.kind === "static") {
    const rows = await sql<ContactDb>`
      select c.* from one_marketing.segment_members m
      join one_marketing.contacts c on c.id = m.contact_id where m.segment_id = ${seg.id} and c.archived_at is null order by c.id`;
    return rows.map(snapshot);
  }
  if (!seg.rule) return [];
  return filterByRule((contacts ?? (await allContacts(sql))).map(snapshot), seg.rule);
}

/**
 * Who a broadcast to this segment is about: its members plus, for a rule that filters on consent ("Everyone
 * subscribed"), the people it leaves out for lack of permission who otherwise match (J3b). The extra people can never
 * be emailed (consent is not "subscribed"); they exist so the send lists them as Skipped with the reason.
 * Ordered by contact id (stable for chunked sends).
 */
export async function sendAudience(sql: Sql, seg: SegmentDb): Promise<Snapshot[]> {
  if (seg.kind !== "rule" || !seg.rule) return segmentMembers(sql, seg);
  const all = (await allContacts(sql)).map(snapshot);
  const members = filterByRule(all, seg.rule);
  const loose = withoutConsent(seg.rule);
  if (loose === null) return members;
  const inSeg = new Set(members.map((m) => m.id));
  return all.filter((c) => inSeg.has(c.id) || (permissionExcluded(c) && (loose === "all" || matchesRule(c, loose))));
}

/** Idempotent seeding of the two built-in segments. */
/**
 * Built-in segments, created once per workspace (idempotent; on activation and before segment lists).
 * One parameter-free statement: the workspace comes from the transaction's own app.workspace_id setting
 * (set by ctx.db.tx), so the driver needs one round trip instead of two (no describe step), and no per-row loop.
 * Rows: all_subscribed "Everyone subscribed" (consent = subscribed); customers "Customers" (attrs.customer = true).
 */
export async function seedSystemSegments(sql: Sql, _ctx: ModuleContext): Promise<void> {
  await sql`insert into one_marketing.segments (workspace_id, name, kind, rule, system_key)
    select current_setting('app.workspace_id')::uuid, s.name, 'rule', s.rule, s.key
    from (values
      ('all_subscribed', 'Everyone subscribed', '{"all":[{"field":"consent","op":"eq","value":"subscribed"}]}'::jsonb),
      ('customers', 'Customers', '{"all":[{"field":"attrs.customer","op":"eq","value":true}]}'::jsonb)
    ) as s(key, name, rule)
    on conflict (workspace_id, system_key) where system_key is not null do nothing`;
}

/* ───────── templates ───────── */

export interface TemplateDb { id: string; name: string; subject: string; preheader: string; blocks: EmailBlock[]; from_name: string | null; created_at: Date | string; updated_at: Date | string }

export async function templateById(sql: Sql, id: string): Promise<TemplateDb> {
  const [t] = await sql<TemplateDb>`select id, name, subject, preheader, blocks, from_name, created_at, updated_at from one_marketing.email_templates where id = ${id}`;
  if (!t) throw notFound("Email template not found.");
  return t;
}

export const templateJson = (t: TemplateDb) => ({
  id: t.id, name: t.name, subject: t.subject, preheader: t.preheader, blocks: Array.isArray(t.blocks) ? t.blocks : [], fromName: t.from_name,
  createdAt: iso(t.created_at), updatedAt: iso(t.updated_at),
});
export type TemplateJson = ReturnType<typeof templateJson>;

/* ───────── sends ───────── */

export type SendStatus = "draft" | "scheduled" | "sending" | "sent" | "cancelled";
export interface SendDb {
  id: string; name: string; campaign_id: string | null; template_id: string | null; segment_id: string | null; subject_override: string | null;
  status: SendStatus; scheduled_at: Date | string | null; started_at: Date | string | null; finished_at: Date | string | null;
  counts: Record<string, number>; created_by: string | null; created_at: Date | string; updated_at: Date | string;
}

export async function sendById(sql: Sql, id: string, lock = false): Promise<SendDb> {
  const [s] = lock
    ? await sql<SendDb>`select * from one_marketing.email_sends where id = ${id} for update`
    : await sql<SendDb>`select * from one_marketing.email_sends where id = ${id}`;
  if (!s) throw notFound("Email not found.");
  return s;
}

export const sendJson = (s: SendDb) => ({
  id: s.id, name: s.name, campaignId: s.campaign_id, templateId: s.template_id, segmentId: s.segment_id, subjectOverride: s.subject_override,
  status: s.status, scheduledAt: iso(s.scheduled_at), startedAt: iso(s.started_at), finishedAt: iso(s.finished_at), counts: s.counts ?? {},
  createdBy: s.created_by, createdAt: iso(s.created_at), updatedAt: iso(s.updated_at),
});
export type SendJson = ReturnType<typeof sendJson>;

/** Message counts by status for a broadcast. */
export async function sendCounts(sql: Sql, sendId: string): Promise<Record<string, number>> {
  const rows = await sql<{ status: string; n: number; opened: number; clicked: number }>`
    select status, count(*)::int n, count(opened_at)::int opened, count(first_click_at)::int clicked
    from one_marketing.messages where send_id = ${sendId} group by status`;
  const out: Record<string, number> = { total: 0, queued: 0, sent: 0, delivered: 0, suppressed: 0, failed: 0, bounced: 0, opened: 0, clicked: 0 };
  for (const r of rows) {
    out[r.status] = (out[r.status] ?? 0) + r.n;
    out.total! += r.n;
    out.opened! += r.opened;
    out.clicked! += r.clicked;
  }
  return out;
}

/* ───────── sequences ───────── */

export interface SequenceDb { id: string; name: string; campaign_id: string | null; trigger: Trigger; exit_on: string[]; status: Sequence["status"]; created_at: Date | string; updated_at: Date | string }
export interface StepDb { id: string; sequence_id: string; position: number; delay_minutes: number; template_id: string }

export async function sequenceById(sql: Sql, id: string): Promise<SequenceDb> {
  const [s] = await sql<SequenceDb>`select id, name, campaign_id, trigger, exit_on, status, created_at, updated_at from one_marketing.sequences where id = ${id}`;
  if (!s) throw notFound("Sequence not found.");
  return s;
}

export async function stepsOf(sql: Sql, sequenceIds: string[]): Promise<StepDb[]> {
  if (!sequenceIds.length) return [];
  return sql<StepDb>`select id, sequence_id, position, delay_minutes, template_id from one_marketing.sequence_steps
    where sequence_id = any(${sequenceIds}::uuid[]) order by sequence_id, position`;
}

export function toDomainSequence(s: SequenceDb, steps: StepDb[]): Sequence {
  return {
    id: s.id,
    status: s.status,
    trigger: s.trigger ?? { type: "manual" },
    exitOn: (s.exit_on ?? []).filter((x): x is Sequence["exitOn"][number] => x === "unsubscribed" || x === "deal_won" || x === "replied"),
    steps: steps.filter((p) => p.sequence_id === s.id).map((p): Step => ({ id: p.id, position: p.position, delayMinutes: p.delay_minutes, templateId: p.template_id })),
  };
}

export interface EnrollmentDb { id: string; sequence_id: string; contact_id: string; sent_step_ids: string[]; next_run_at: Date | string | null; status: Enrollment["status"]; exit_reason: string | null; created_at: Date | string; updated_at: Date | string }

export function toDomainEnrollment(e: EnrollmentDb): Enrollment {
  return {
    id: e.id, sequenceId: e.sequence_id, contactId: e.contact_id, sentStepIds: e.sent_step_ids ?? [], nextRunAt: iso(e.next_run_at),
    status: e.status, exitReason: (e.exit_reason as Enrollment["exitReason"]) ?? null,
  };
}

/** Write a domain enrollment back. */
export async function saveEnrollment(sql: Sql, e: Enrollment): Promise<void> {
  await sql`update one_marketing.enrollments set sent_step_ids = ${e.sentStepIds}::uuid[], next_run_at = ${e.nextRunAt},
    status = ${e.status}, exit_reason = ${e.exitReason ?? null}, updated_at = now() where id = ${e.id} and status = 'active'`;
  // ^ an unsubscribe or exit recorded mid-run wins: a running tick never reactivates an exited enrollment.
}

/* ───────── pickers ───────── */

export async function campaignOptions(sql: Sql): Promise<Array<{ id: string; name: string }>> {
  return sql<{ id: string; name: string }>`select id, name from one_marketing.campaigns where status <> 'archived' order by created_at desc limit 200`;
}
export async function formOptions(sql: Sql): Promise<Array<{ id: string; name: string }>> {
  return sql<{ id: string; name: string }>`select id, name from one_marketing.forms order by created_at desc limit 200`;
}
