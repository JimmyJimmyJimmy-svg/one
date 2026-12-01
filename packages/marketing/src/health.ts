/**
 * Contract 1.3.0 (W4): Home "Needs your attention" + admin "Business health" for @one/marketing.
 * Moves come from one_marketing.state_moves (migration 0005, written by row triggers). Parent-owned.
 *
 * attention: content on the calendar that is due today or overdue and is mine (assignee, else creator), plus emails
 *   held while Marketing was off that still wait for review (for people who may review them). Two indexed queries.
 * flows: subscribers (marketing.contact), calendar items (marketing.calendar_item), broadcasts (marketing.send). Labels are plain words.
 */
import type { AttentionItem, FlowDefinition, FlowOpenRecord, FlowTransition, ModuleContext, ModuleFlows } from "@one/contract";
import { PERM } from "./shared/types.ts";
import { timeZoneOf } from "./plan/service.ts";
import { addDaysYmd, zonedToUtc } from "./plan/validate.ts";

export const SUBSCRIBER = "marketing.contact";
export const CONTENT = "marketing.calendar_item";
export const EMAIL = "marketing.send";

export const FLOW_DEFINITIONS: FlowDefinition[] = [
  {
    recordType: SUBSCRIBER, label: "Subscriber", pluralLabel: "Subscribers",
    states: [
      // No stall threshold: CRM contacts without email permission sit here by design (staff said No), not because work stalled.
      { key: "pending", label: "Not yet subscribed", kind: "open" },
      { key: "subscribed", label: "Subscribed", kind: "done" },
      { key: "unsubscribed", label: "Unsubscribed", kind: "lost" },
      { key: "bounced", label: "Email bounced", kind: "lost" },
      { key: "complained", label: "Marked as spam", kind: "lost" },
    ],
  },
  {
    // Planned items wait for their date, so they never count as stalled; an item marked ready but not done is.
    recordType: CONTENT, label: "Calendar item", pluralLabel: "Calendar items",
    states: [
      { key: "planned", label: "Planned", kind: "open" },
      { key: "ready", label: "Ready", kind: "open", staleAfterDays: 7 },
      { key: "done", label: "Done", kind: "done" },
      { key: "skipped", label: "Skipped", kind: "lost" },
    ],
  },
  {
    recordType: EMAIL, label: "Email", pluralLabel: "Emails",
    states: [
      { key: "draft", label: "Draft", kind: "open", staleAfterDays: 14 },
      { key: "scheduled", label: "Scheduled", kind: "open" },
      { key: "sending", label: "Sending", kind: "open", staleAfterDays: 1 },
      { key: "sent", label: "Sent", kind: "done" },
      { key: "cancelled", label: "Cancelled", kind: "lost" },
    ],
  },
];

const OPEN: Record<string, string[]> = Object.fromEntries(
  FLOW_DEFINITIONS.map((d) => [d.recordType, d.states.filter((s) => s.kind === "open").map((s) => s.key)]),
);

const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString());

/** YYYY-MM-DD of an instant in a time zone (calendar links open the week of the item). */
export function ymdIn(at: Date, tz: string): string {
  const p = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(at);
  const g = (t: string) => p.find((x) => x.type === t)?.value ?? "";
  return `${g("year")}-${g("month")}-${g("day")}`;
}

const CHANNEL: Record<string, string> = { email: "Email", web: "Website", social: "Social", ads: "Ads", other: "Other" };

export async function attention(ctx: ModuleContext): Promise<AttentionItem[]> {
  if (!ctx.can(PERM.view)) return [];
  const me = ctx.principal.id;
  const canReview = ctx.can(PERM.audience);
  const tz = await timeZoneOf(ctx);
  // Due today or overdue (last 30 days): end of today in the business time zone.
  const tomorrow = addDaysYmd(ymdIn(new Date(), tz), 1);
  const endOfToday = zonedToUtc(tomorrow, "00:00", tz) ?? new Date(Date.now() + 86_400_000).toISOString();
  const [items, held] = await Promise.all([
    ctx.db.tx((sql) => sql<{ id: string; title: string; channel: string; status: string; scheduled_at: unknown; campaign: string | null }>`
      select k.id, k.title, k.channel, k.status, k.scheduled_at, c.name as campaign
        from one_marketing.calendar_items k left join one_marketing.campaigns c on c.id = k.campaign_id
       where k.status in ('planned', 'ready') and coalesce(k.assignee_id, k.created_by) = ${me}
         and k.scheduled_at < ${endOfToday}::timestamptz and k.scheduled_at >= now() - interval '30 days'
       order by k.scheduled_at limit 9`),
    canReview
      ? ctx.db.tx((sql) => sql<{ n: number; oldest: unknown }>`
          select count(*)::int as n, min(created_at) as oldest from one_marketing.offline_items where reviewed_at is null`)
      : Promise.resolve([] as { n: number; oldest: unknown }[]),
  ]);
  const out: AttentionItem[] = items.map((k) => {
    const at = new Date(iso(k.scheduled_at));
    return {
      id: `content:${k.id}`,
      kind: "task",
      title: k.status === "ready" ? `Publish "${k.title}"` : `Prepare "${k.title}"`,
      detail: [CHANNEL[k.channel] ?? "Other", k.campaign].filter(Boolean).join(" · "),
      href: `${ctx.href("calendar")}?view=week&d=${ymdIn(at, tz)}`,
      action: { label: "Open calendar" },
      dueAt: at.toISOString(),
    };
  });
  const h = held[0];
  if (h && h.n > 0) {
    out.push({
      id: "held:offline",
      kind: "approval",
      title: h.n === 1 ? "Review 1 item that arrived while Marketing was off" : `Review ${h.n} items that arrived while Marketing was off`,
      detail: "Sign-ups, opt-outs and bounces received while the app was off",
      href: ctx.href("email", "offline"),
      action: { label: "Review" },
      waitingSince: iso(h.oldest),
    });
  }
  return out.slice(0, 10);
}

type MoveRow = { record_type: string; record_id: string; from_state: string | null; to_state: string; owner_from: string | null; owner_to: string | null; at: unknown };

export const toTransition = (r: MoveRow): FlowTransition => ({
  recordType: r.record_type, recordId: r.record_id, from: r.from_state, to: r.to_state, at: iso(r.at),
  ...(r.record_type === SUBSCRIBER ? {} : { ownerFrom: r.owner_from, ownerTo: r.owner_to }),
});

type OpenRow = { record_type: string; record_id: string; state: string; since: unknown; owner_id: string | null; title: string };

export const flows: ModuleFlows = {
  definitions: FLOW_DEFINITIONS,
  async transitions(range, ctx) {
    // Newest moves per record type (a contact import must not push calendar and email moves out); 3 x 1,666 <= 5,000.
    const rows = await ctx.db.tx((sql) => sql<MoveRow>`
      select * from ((select record_type, record_id, from_state, to_state, owner_from, owner_to, at, id from one_marketing.state_moves
        where record_type = ${SUBSCRIBER} and at >= ${range.from} and at < ${range.to} order by at desc, id desc limit 1666)
      union all (select record_type, record_id, from_state, to_state, owner_from, owner_to, at, id from one_marketing.state_moves
        where record_type = ${CONTENT} and at >= ${range.from} and at < ${range.to} order by at desc, id desc limit 1666)
      union all (select record_type, record_id, from_state, to_state, owner_from, owner_to, at, id from one_marketing.state_moves
        where record_type = ${EMAIL} and at >= ${range.from} and at < ${range.to} order by at desc, id desc limit 1666)) t
      order by at desc, id desc`);
    return rows.map(toTransition);
  },
  async openRecords(ctx) {
    // One statement. "since" = when the record entered its current state (owner-only moves do not reset it; else last
    // update); each type capped by oldest since (700 each). Contacts not yet subscribed are left out: they wait on the
    // person or on staff permission, not on work, and would otherwise always be the biggest open pile.
    const rows = await ctx.db.tx((sql) => {
      const since = (type: string) => sql`coalesce((select x.at from one_marketing.state_moves x
          where x.workspace_id = ${ctx.workspace.id} and x.record_type = ${type} and x.record_id = r.id and x.to_state = r.state
            and x.from_state is distinct from x.to_state order by x.at desc, x.id desc limit 1), r.updated_at)`;
      return sql<OpenRow>`
      (select ${CONTENT}::text as record_type, r.id as record_id, r.state, r.owner_id, r.title, ${since(CONTENT)} as since
         from (select id, status as state, updated_at, coalesce(assignee_id, created_by) as owner_id, title from one_marketing.calendar_items
                where status = any(${OPEN[CONTENT]!}::text[])) r order by since limit 700)
      union all
      (select ${EMAIL}::text, r.id, r.state, r.owner_id, r.title, ${since(EMAIL)} as since
         from (select id, status as state, updated_at, created_by as owner_id, name as title from one_marketing.email_sends
                where status = any(${OPEN[EMAIL]!}::text[])) r order by since limit 700)
      order by since`;
    });
    return rows.map((r): FlowOpenRecord => ({ recordType: r.record_type, recordId: r.record_id, state: r.state, since: iso(r.since), ownerId: r.owner_id, title: r.title }));
  },
  href(recordType, recordId, ctx) {
    if (recordType === SUBSCRIBER) return ctx.href("email", "audience", "contacts", recordId);
    if (recordType === EMAIL) return ctx.href("email", "broadcasts", recordId);
    return ctx.href("calendar");
  },
};
