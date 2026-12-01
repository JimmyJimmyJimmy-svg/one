/**
 * Job "marketing.stats.rollup" (hourly, and soon after a test starts). Rebuilds daily_stats for the last 3 UTC days
 * from analytics_events (domain rollup) plus delivered counts from messages, then refreshes the current value of
 * every running test and notifies its creator once when the suggestion first says it can be decided.
 * Safe to re-run: the window is replaced in one transaction, and the notice is guarded by processed_events.
 */
import type { ModuleContext } from "@one/contract";
import { rollup, type AnalyticsEvent, type DailyStat, type EventKind } from "../domain/analytics.ts";
import { suggestOutcome, type HypothesisStatus } from "../domain/plan.ts";
import type { MetricKey, ScopeType } from "../domain/analytics.ts";
import { firstDelivery } from "../shared/data.ts";
import { measure } from "./service.ts";
import { addDaysYmd } from "./validate.ts";

export const ROLLUP_DAYS = 3;
const NOTICE_SUBSCRIPTION = "plan.hypothesis_ready";

/** Add delivered counts of messages that have a campaign but no broadcast (sequence emails) to campaign rows. */
export function addCampaignOnlyDelivered(stats: DailyStat[], rows: Array<{ day: string; campaignId: string; count: number }>): DailyStat[] {
  const byKey = new Map(stats.map((s) => [`${s.day}|${s.scopeType}|${s.scopeId}`, s]));
  for (const r of rows) {
    const key = `${r.day}|campaign|${r.campaignId}`;
    let s = byKey.get(key);
    if (!s) {
      s = { day: r.day, scopeType: "campaign", scopeId: r.campaignId, visits: 0, uniqueVisitors: 0, submissions: 0, opens: 0, clicks: 0, unsubscribes: 0, delivered: 0 };
      byKey.set(key, s);
      stats.push(s);
    }
    s.delivered += r.count;
  }
  return stats;
}

export async function runStatsRollup(ctx: ModuleContext, now = new Date()): Promise<{ rows: number; hypotheses: number; notified: number }> {
  const today = now.toISOString().slice(0, 10);
  const since = addDaysYmd(today, -(ROLLUP_DAYS - 1));
  const sinceTs = `${since}T00:00:00.000Z`;

  const rowsWritten = await ctx.db.tx(async (sql) => {
    const events = await sql<{ kind: EventKind; occurred_at: Date | string; visitor_hash: string | null; site_id: string | null; page_id: string | null; campaign_id: string | null; send_id: string | null; message_id: string | null }>`
      select kind, occurred_at, visitor_hash, site_id, page_id, campaign_id, send_id, message_id
      from one_marketing.analytics_events where occurred_at >= ${sinceTs}::timestamptz`;
    const delivered = await sql<{ day: string; send_id: string | null; campaign_id: string | null; n: number }>`
      select (coalesce(sent_at, created_at) at time zone 'UTC')::date::text as day, send_id, campaign_id, count(*)::int as n
      from one_marketing.messages
      where status in ('sent','delivered') and coalesce(sent_at, created_at) >= ${sinceTs}::timestamptz and (send_id is not null or campaign_id is not null)
      group by 1, 2, 3`;
    const evs: AnalyticsEvent[] = events.map((e) => ({
      kind: e.kind, occurredAt: e.occurred_at instanceof Date ? e.occurred_at.toISOString() : String(e.occurred_at),
      visitorHash: e.visitor_hash, siteId: e.site_id, pageId: e.page_id, campaignId: e.campaign_id, sendId: e.send_id, messageId: e.message_id,
    }));
    const stats = addCampaignOnlyDelivered(
      rollup(evs, delivered.filter((d) => d.send_id).map((d) => ({ day: d.day, sendId: d.send_id!, campaignId: d.campaign_id, count: d.n }))),
      delivered.filter((d) => !d.send_id && d.campaign_id).map((d) => ({ day: d.day, campaignId: d.campaign_id!, count: d.n })),
    ).filter((s) => s.day >= since);

    await sql`delete from one_marketing.daily_stats where day >= ${since}::date`;
    for (let i = 0; i < stats.length; i += 500) {
      const chunk = stats.slice(i, i + 500).map((s) => ({
        workspace_id: ctx.workspace.id, day: s.day, scope_type: s.scopeType, scope_id: s.scopeId, visits: s.visits, unique_visitors: s.uniqueVisitors,
        submissions: s.submissions, opens: s.opens, clicks: s.clicks, unsubscribes: s.unsubscribes, delivered: s.delivered,
      }));
      await sql`insert into one_marketing.daily_stats ${sql(chunk, "workspace_id", "day", "scope_type", "scope_id", "visits", "unique_visitors", "submissions", "opens", "clicks", "unsubscribes", "delivered")}
        on conflict (workspace_id, day, scope_type, scope_id) do update set visits = excluded.visits, unique_visitors = excluded.unique_visitors,
          submissions = excluded.submissions, opens = excluded.opens, clicks = excluded.clicks, unsubscribes = excluded.unsubscribes, delivered = excluded.delivered`;
    }
    return stats.length;
  });

  const { count, notified } = await ctx.db.tx(async (sql) => {
    const running = await sql<{ id: string; strategy_id: string; statement: string; metric_key: MetricKey; metric_scope: { scopeType?: ScopeType; scopeIds?: string[] } | null; baseline: number | null; target: number; current: number | null; status: HypothesisStatus; started_at: Date | string | null; created_by: string | null }>`
      select id, strategy_id, statement, metric_key, metric_scope, baseline::float8 as baseline, target::float8 as target, current::float8 as current, status, started_at, created_by
      from one_marketing.hypotheses where status = 'running' order by started_at limit 500`;
    let notified = 0;
    for (const h of running) {
      const startedAt = h.started_at instanceof Date ? h.started_at.toISOString() : h.started_at;
      const m = await measure(sql, { id: h.id, metricKey: h.metric_key, scopeType: h.metric_scope?.scopeType ?? "campaign", scopeIds: h.metric_scope?.scopeIds ?? [], startedAt, current: h.current });
      await sql`update one_marketing.hypotheses set current = ${m.current}, sample_size = ${m.sampleSize}, updated_at = now() where id = ${h.id}`;
      const suggestion = suggestOutcome(
        { status: h.status, metricKey: h.metric_key, baseline: h.baseline, target: h.target, current: m.current, startedAt },
        { now, sampleSize: h.metric_key === "custom" ? Number.MAX_SAFE_INTEGER : m.sampleSize },
      );
      if (suggestion !== "keep_running" && h.created_by && (await firstDelivery(sql, ctx, NOTICE_SUBSCRIPTION, h.id))) {
        await ctx.notify({
          to: [h.created_by],
          kind: "marketing.hypothesis_ready",
          groupKey: `hypothesis:${h.id}`,
          title: suggestion === "validated" ? "A test hit its target" : "A test has enough data to decide",
          body: h.statement,
          link: ctx.href("plan", h.strategy_id),
        });
        notified++;
      }
    }
    return { count: running.length, notified };
  });

  return { rows: rowsWritten, hypotheses: count, notified };
}
