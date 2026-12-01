/**
 * Work that arrived while CRM was switched off (adjudicated 2026-11-26, maintainer review pending).
 * Core retains events for an off app and delivers them on re-enable flagged `replayed`. CRM applies data capture
 * (form leads, contact sync, consent and opt-outs, replies, invoice status) and never runs automatic actions for it
 * (automations, sequence sends). Everything applied or held back is listed for one-click review.
 */
import type { EventType, ModuleContext, OneEvent, Sql } from "@one/contract";
import { P } from "./perm.ts";
import type { Row } from "./records.ts";

/** Core sets `replayed: true` (CONTRACT v1.1, additive). Read defensively until the flag is in the contract type. */
export function isReplayed(ev: OneEvent | { replayed?: unknown }): boolean {
  return (ev as { replayed?: unknown }).replayed === true;
}

/** Events published while applying a replayed event carry fromReplay, so automations skip them too. */
export function isFromReplay(payload: unknown): boolean {
  return !!payload && typeof payload === "object" && (payload as Record<string, unknown>).fromReplay === true;
}

/** Context whose published events are marked fromReplay, including contexts it elevates to. */
export function replayContext(ctx: ModuleContext): ModuleContext {
  const c = Object.create(ctx) as ModuleContext;
  Object.defineProperty(c, "events", { value: { publish: (type: EventType, payload: any) => ctx.events.publish(type, { ...payload, fromReplay: true }) } });
  Object.defineProperty(c, "elevate", { value: async (reason: string) => replayContext(await ctx.elevate(reason)) });
  Object.defineProperty(c, "as", { value: async (id: string) => replayContext(await ctx.as(id)) });
  return c;
}

export async function recordOfflineItem(ctx: ModuleContext, ev: OneEvent, item: { summary: string; contactId?: string | null; dealId?: string | null; skippedActions?: boolean }) {
  const sys = await ctx.elevate("offline item");
  await sys.db.tx((sql) => sql`insert into one_crm.offline_items (workspace_id, event_id, event_type, summary, contact_id, deal_id, skipped_actions, arrived_at)
    values (one.current_workspace_id(), ${ev.id}, ${ev.type}, ${item.summary.slice(0, 300)}, ${item.contactId ?? null}, ${item.dealId ?? null}, ${!!item.skippedActions}, ${new Date(ev.occurredAt)})
    on conflict (workspace_id, event_id) do update set skipped_actions = one_crm.offline_items.skipped_actions or excluded.skipped_actions`);
}

/** Wrap a consumer: replayed deliveries run with a fromReplay context, then get listed for review. */
export function replayAware<E>(
  handler: (ev: E, ctx: ModuleContext) => Promise<void>,
  describe?: (ev: E) => { summary: string; contactId?: string | null; dealId?: string | null } | null,
) {
  return async (ev: E, ctx: ModuleContext) => {
    if (!isReplayed(ev as unknown as OneEvent)) return handler(ev, ctx);
    await handler(ev, replayContext(ctx));
    const d = describe?.(ev);
    if (d) await recordOfflineItem(ctx, ev as unknown as OneEvent, d);
  };
}

export async function offlineSummary(ctx: ModuleContext): Promise<{ open: number }> {
  if (!ctx.can(P.viewAll)) return { open: 0 };
  const [r] = await ctx.db.tx((sql) => sql<Row>`select count(*)::int as n from one_crm.offline_items where reviewed_at is null`);
  return { open: Number(r?.n ?? 0) };
}

export async function listOfflineItems(ctx: ModuleContext) {
  ctx.requirePermission(P.viewAll);
  return ctx.db.tx((sql) => sql<Row>`select i.*, c.first_name, c.last_name, c.email, d.title as deal_title
    from one_crm.offline_items i left join one_crm.contacts c on c.id = i.contact_id and c.deleted_at is null left join one_crm.deals d on d.id = i.deal_id and d.deleted_at is null
    order by i.reviewed_at nulls first, i.arrived_at desc limit 500` as unknown as Promise<Row[]>);
}

export async function markOfflineReviewed(ctx: ModuleContext) {
  ctx.requirePermission(P.viewAll);
  return ctx.db.tx(async (sql) => {
    const r = await sql<Row>`update one_crm.offline_items set reviewed_at = now() where reviewed_at is null returning id`;
    await ctx.audit.log({ action: "crm.offline_items.reviewed", targetType: "crm", targetId: ctx.workspace.id, data: { count: r.length } });
    return { reviewed: r.length };
  });
}

/**
 * On re-enable: sequence steps that came due while CRM was off are not sent late. Their enrollments pause and are
 * listed; a person resumes them from the sequence page. One statement (pause + list); returns how many were held.
 */
export async function holdOverdueSteps(sql: Sql): Promise<number> {
  const [r] = await sql<Row>`
    with held as (
      update one_crm.enrollments e set status = 'paused'
      where e.status = 'active' and e.next_run_at < now() returning e.id, e.contact_id, e.sequence_id),
    ins as (
      insert into one_crm.offline_items (workspace_id, event_id, event_type, summary, contact_id, skipped_actions, arrived_at)
      select one.current_workspace_id(), 'hold:' || h.id || ':' || ${String(Date.now())}, 'crm.sequence.step_held',
        'Sequence step not sent while CRM was off: ' || coalesce(s.name, 'sequence') || ' (paused)', h.contact_id, true, now()
      from held h left join one_crm.sequences s on s.id = h.sequence_id
      on conflict do nothing returning 1)
    select (select count(*) from held)::int as held, (select count(*) from ins)::int as listed`;
  return r?.held ?? 0;
}
