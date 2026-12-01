/**
 * Items that arrived while Marketing was turned off (core redelivers them with replayed=true on re-enable).
 * Policy (W2 adjudication, maintainer review): facts are applied (new and changed contacts, opt-outs, bounces,
 * consent), automatic actions are not (no sequence starts late). Each replayed event is listed here; the
 * Email screens show "N items arrived while this app was off" until someone reviews them, and the review
 * can start a skipped sequence for one person on purpose.
 */
import type { ModuleContext, OneEvent, Sql } from "@one/contract";
import { badRequest, HttpError, notFound } from "../../shared/http.ts";
import { PERM } from "../../shared/types.ts";
import { iso, sequenceById } from "./db.ts";
import { enrollContact } from "./engine.ts";
import type { SequenceDb } from "./db.ts";

/** Core marks redelivered events with replayed=true (contract v1.1, additive). Older cores never set it. */
export function isReplayed(ev: OneEvent<any>): boolean {
  return (ev as unknown as { replayed?: unknown }).replayed === true;
}

interface OfflineDb {
  id: string; event_id: string; event_type: string; summary: string; contact_id: string | null; sequence_ids: string[];
  skipped_actions: boolean; arrived_at: Date | string; reviewed_at: Date | string | null; started_at: Date | string | null;
}

/** Sequences (on, or paused by turning the app off) whose trigger matches and that the person is not in yet. */
export async function wouldStart(sql: Sql, contactId: string, match: (s: SequenceDb) => boolean, pausedOnOff: string[] = []): Promise<string[]> {
  const seqs = await sql<SequenceDb>`select id, name, campaign_id, trigger, exit_on, status, created_at, updated_at from one_marketing.sequences
    where (status = 'active' or (status = 'paused' and id = any(${pausedOnOff}::uuid[]))) and not exists (select 1 from one_marketing.enrollments e where e.sequence_id = sequences.id and e.contact_id = ${contactId})`;
  return seqs.filter(match).map((s) => s.id);
}

/** List one replayed event (idempotent on the event id). */
export async function recordOffline(
  sql: Sql, ctx: ModuleContext, ev: OneEvent<any>,
  item: { summary: string; contactId?: string | null; sequenceIds?: string[] },
): Promise<void> {
  const seqIds = item.sequenceIds ?? [];
  await sql`insert into one_marketing.offline_items (workspace_id, event_id, event_type, summary, contact_id, sequence_ids, skipped_actions, arrived_at)
    values (${ctx.workspace.id}, ${ev.id}, ${String(ev.type)}, ${item.summary.slice(0, 300)}, ${item.contactId ?? null}, ${seqIds}::uuid[],
      ${seqIds.length > 0}, ${ev.occurredAt ?? new Date().toISOString()})
    on conflict (workspace_id, event_id) do nothing`;
}

const counts = new WeakMap<object, Promise<number>>();
/**
 * offlineCount, started once per request context: the email page starts it before its tab loads, so the notice's
 * read runs alongside the tab's data instead of after it (W3 speed). A failed read hides the notice.
 */
export function offlineCountOnce(ctx: ModuleContext): Promise<number> {
  let p = counts.get(ctx);
  if (!p) { p = offlineCount(ctx).catch(() => 0); counts.set(ctx, p); }
  return p;
}

export async function offlineCount(ctx: ModuleContext): Promise<number> {
  if (!ctx.can(PERM.view)) return 0;
  const [r] = await ctx.db.tx((sql) => sql<{ n: number }>`select count(*)::int n from one_marketing.offline_items where reviewed_at is null`);
  return r?.n ?? 0;
}

export async function listOffline(ctx: ModuleContext, opts: { all?: boolean } = {}) {
  ctx.requirePermission(PERM.view);
  return ctx.db.tx(async (sql) => {
    const rows = opts.all
      ? await sql<OfflineDb>`select * from one_marketing.offline_items order by arrived_at desc limit 500`
      : await sql<OfflineDb>`select * from one_marketing.offline_items where reviewed_at is null order by arrived_at desc limit 500`;
    const seqIds = [...new Set(rows.flatMap((r) => r.sequence_ids ?? []))];
    const seqs = seqIds.length ? await sql<{ id: string; name: string }>`select id, name from one_marketing.sequences where id = any(${seqIds}::uuid[])` : [];
    const names = new Map(seqs.map((s) => [s.id, s.name]));
    const contactIds = [...new Set(rows.map((r) => r.contact_id).filter((x): x is string => !!x))];
    const contacts = contactIds.length ? await sql<{ id: string; email: string }>`select id, email from one_marketing.contacts where id = any(${contactIds}::uuid[])` : [];
    const emails = new Map(contacts.map((c) => [c.id, c.email]));
    const [open] = await sql<{ n: number }>`select count(*)::int n from one_marketing.offline_items where reviewed_at is null`;
    return {
      open: open?.n ?? 0,
      items: rows.map((r) => ({
        id: r.id, type: r.event_type, summary: r.summary, contactId: r.contact_id, contactEmail: r.contact_id ? emails.get(r.contact_id) ?? null : null,
        skippedSequences: (r.sequence_ids ?? []).map((id) => ({ id, name: names.get(id) ?? "A deleted sequence" })).filter((s) => names.has(s.id)),
        arrivedAt: iso(r.arrived_at), reviewedAt: iso(r.reviewed_at), startedAt: iso(r.started_at),
      })),
    };
  });
}

/** "Mark as reviewed": the notice goes away; the list stays readable under "Show reviewed". */
export async function reviewOffline(ctx: ModuleContext) {
  ctx.requirePermission(PERM.audience);
  return ctx.db.tx(async (sql) => {
    const rows = await sql`update one_marketing.offline_items set reviewed_at = now() where reviewed_at is null returning id`;
    if (rows.length) await ctx.audit.log({ action: "marketing.offline_items.reviewed", data: { count: rows.length } });
    return { reviewed: rows.length };
  });
}

/**
 * Start the sequences an item skipped, for that one person, now. A deliberate choice by a person with the email
 * permission; normal send rules (consent, allow-list) still apply at each step. Only sequences that are on can
 * take people: when every skipped sequence is still off, nothing changes and the person is told to turn it on.
 */
export async function startOfflineItem(ctx: ModuleContext, id: string) {
  ctx.requirePermission(PERM.email);
  return ctx.db.tx(async (sql) => {
    const [r] = await sql<OfflineDb>`select * from one_marketing.offline_items where id = ${id} for update`;
    if (!r) throw notFound("That item is gone.");
    if (r.started_at) throw new HttpError(409, "Already started.");
    if (!r.contact_id) throw badRequest("This person is no longer in your audience.");
    let started = 0;
    for (const sid of r.sequence_ids ?? []) {
      const seq = await sequenceById(sql, sid).catch(() => null);
      if (seq && (await enrollContact(sql, ctx, seq, r.contact_id, "review"))) started++;
    }
    if (!started) {
      const on = await sql`select 1 from one_marketing.sequences where id = any(${r.sequence_ids ?? []}::uuid[]) and status = 'active'`;
      if (!on.length) throw badRequest("Turn the sequence on first, then start it for this person.");
    }
    await sql`update one_marketing.offline_items set started_at = now(), reviewed_at = coalesce(reviewed_at, now()) where id = ${id}`;
    await ctx.audit.log({ action: "marketing.offline_item.started", targetType: "contact", targetId: r.contact_id, data: { item: id, sequences: started } });
    return { started };
  });
}
