/**
 * Data layer for the plan area. Every function takes the module ctx, checks permission for mutations, and does
 * its writes inside one ctx.db.tx with the audit entry, search update and event in the same transaction.
 * API handlers, agent tools and server-rendered pages all go through these functions.
 */
import type { ModuleContext, Sql } from "@one/contract";
import { PERM, AI } from "../shared/types.ts";
import { badRequest, notFound, HttpError } from "../shared/http.ts";
import { metricValue, sumStats, type DailyStat, type MetricKey, type ScopeType, type Totals } from "../domain/analytics.ts";
import {
  campaignUtm, canMoveCampaign, canMoveHypothesis, decideHypothesis, progress, suggestOutcome, targetMet,
  type CampaignStatus, type HypothesisStatus,
} from "../domain/plan.ts";
import { moveToDay, type CalendarStatus, type Channel } from "../domain/calendar.ts";
import { slugify } from "../domain/text.ts";
import {
  addDaysYmd, formatMetric, IMAGE_TYPES, parseAsset, parseCalendarItem, parseCampaign, parseGoal, parseHypothesis, parseVariants,
  sampleSizeFor, isYmd, type AssetBody, type AssetKind, type Result,
} from "./validate.ts";

/* ───────────── helpers ───────────── */

export function must<T>(r: Result<T>): T {
  if (!r.ok) throw badRequest(r.error, r.field ? { field: r.field } : undefined);
  return r.value;
}

const iso = (v: unknown): string | null => (v == null ? null : v instanceof Date ? v.toISOString() : String(v));
const todayUtc = () => new Date().toISOString().slice(0, 10);

export async function timeZoneOf(ctx: ModuleContext): Promise<string> {
  try {
    const tz = (await ctx.business()).timezone || "UTC";
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return tz;
  } catch {
    return "UTC";
  }
}

/* ───────────── rows ───────────── */

export interface Goal {
  id: string; title: string; goal: string; periodStart: string | null; periodEnd: string | null; status: "active" | "archived";
  createdAt: string; hypothesisCount: number; runningCount: number; proposedCount: number; campaignCount: number;
}

export interface HypothesisView {
  id: string; strategyId: string; strategyTitle: string; statement: string; metricKey: MetricKey;
  scopeType: ScopeType; scopeIds: string[]; baseline: number | null; target: number; current: number | null; sampleSize: number;
  status: HypothesisStatus; startedAt: string | null; decidedAt: string | null; decisionNote: string | null; createdBy: string | null;
  createdAt: string;
  /** Derived (domain/plan). */
  progress: number | null; targetMet: boolean; suggestion: "validated" | "invalidated" | "keep_running";
  currentLabel: string; targetLabel: string; baselineLabel: string;
}

export interface Campaign {
  id: string; name: string; strategyId: string | null; strategyTitle: string | null; hypothesisId: string | null; hypothesisStatement: string | null;
  status: CampaignStatus; startsAt: string | null; endsAt: string | null; utmCampaign: string; channels: Channel[]; createdAt: string;
}

export interface Asset {
  id: string; campaignId: string | null; kind: AssetKind; title: string; body: AssetBody; fileId: string | null;
  source: "manual" | "ai"; aiFeature: string | null; status: "draft" | "approved"; createdAt: string; updatedAt: string;
}

export interface CalendarEntry {
  id: string; title: string; channel: Channel; scheduledAt: string; status: CalendarStatus; notes: string;
  campaignId: string | null; campaignName: string | null; assetId: string | null; assetTitle: string | null;
}

type HRow = {
  id: string; strategy_id: string; strategy_title: string; statement: string; metric_key: MetricKey; metric_scope: { scopeType?: ScopeType; scopeIds?: string[] } | null;
  baseline: number | null; target: number; current: number | null; sample_size: number; status: HypothesisStatus;
  started_at: unknown; decided_at: unknown; decision_note: string | null; created_by: string | null; created_at: unknown;
};

const H_SELECT = (sql: Sql) => sql`
  select h.id, h.strategy_id, s.title as strategy_title, h.statement, h.metric_key, h.metric_scope,
    h.baseline::float8 as baseline, h.target::float8 as target, h.current::float8 as current, h.sample_size, h.status,
    h.started_at, h.decided_at, h.decision_note, h.created_by, h.created_at
  from one_marketing.hypotheses h join one_marketing.strategies s on s.id = h.strategy_id`;

function hView(r: HRow, now = new Date()): HypothesisView {
  const startedAt = iso(r.started_at);
  const base = { status: r.status, metricKey: r.metric_key, baseline: r.baseline, target: r.target, current: r.current, startedAt };
  return {
    id: r.id, strategyId: r.strategy_id, strategyTitle: r.strategy_title, statement: r.statement, metricKey: r.metric_key,
    scopeType: r.metric_scope?.scopeType ?? "campaign", scopeIds: r.metric_scope?.scopeIds ?? [],
    baseline: r.baseline, target: r.target, current: r.current, sampleSize: r.sample_size, status: r.status,
    startedAt, decidedAt: iso(r.decided_at), decisionNote: r.decision_note, createdBy: r.created_by, createdAt: iso(r.created_at)!,
    progress: progress(base), targetMet: targetMet(base),
    suggestion: suggestOutcome(base, { now, sampleSize: r.metric_key === "custom" ? Number.MAX_SAFE_INTEGER : r.sample_size }),
    currentLabel: formatMetric(r.metric_key, r.current), targetLabel: formatMetric(r.metric_key, r.target),
    baselineLabel: r.baseline === null ? "Not set" : formatMetric(r.metric_key, r.baseline),
  };
}

type CRow = {
  id: string; name: string; strategy_id: string | null; strategy_title: string | null; hypothesis_id: string | null; hypothesis_statement: string | null;
  status: CampaignStatus; starts_at: unknown; ends_at: unknown; utm_campaign: string; channels: Channel[]; created_at: unknown;
};
const C_SELECT = (sql: Sql) => sql`
  select c.id, c.name, c.strategy_id, s.title as strategy_title, c.hypothesis_id, h.statement as hypothesis_statement,
    c.status, c.starts_at, c.ends_at, c.utm_campaign, c.channels, c.created_at
  from one_marketing.campaigns c
  left join one_marketing.strategies s on s.id = c.strategy_id
  left join one_marketing.hypotheses h on h.id = c.hypothesis_id`;
const cView = (r: CRow): Campaign => ({
  id: r.id, name: r.name, strategyId: r.strategy_id, strategyTitle: r.strategy_title, hypothesisId: r.hypothesis_id,
  hypothesisStatement: r.hypothesis_statement, status: r.status, startsAt: iso(r.starts_at), endsAt: iso(r.ends_at),
  utmCampaign: r.utm_campaign, channels: r.channels ?? [], createdAt: iso(r.created_at)!,
});

type ARow = { id: string; campaign_id: string | null; kind: AssetKind; title: string; body: Partial<AssetBody> | null; file_id: string | null; source: "manual" | "ai"; ai_feature: string | null; status: "draft" | "approved"; created_at: unknown; updated_at: unknown };
const aView = (r: ARow): Asset => ({
  id: r.id, campaignId: r.campaign_id, kind: r.kind, title: r.title,
  body: { headline: "", primary: "", cta: "", notes: "", ...(r.body ?? {}) }, fileId: r.file_id, source: r.source, aiFeature: r.ai_feature,
  status: r.status, createdAt: iso(r.created_at)!, updatedAt: iso(r.updated_at)!,
});

type KRow = { id: string; title: string; channel: Channel; scheduled_at: unknown; status: CalendarStatus; notes: string; campaign_id: string | null; campaign_name: string | null; asset_id: string | null; asset_title: string | null };
const K_SELECT = (sql: Sql) => sql`
  select k.id, k.title, k.channel, k.scheduled_at, k.status, k.notes, k.campaign_id, c.name as campaign_name, k.asset_id, a.title as asset_title
  from one_marketing.calendar_items k
  left join one_marketing.campaigns c on c.id = k.campaign_id
  left join one_marketing.assets a on a.id = k.asset_id`;
const kView = (r: KRow): CalendarEntry => ({
  id: r.id, title: r.title, channel: r.channel, scheduledAt: iso(r.scheduled_at)!, status: r.status, notes: r.notes,
  campaignId: r.campaign_id, campaignName: r.campaign_name, assetId: r.asset_id, assetTitle: r.asset_title,
});

/* ───────────── stats ───────────── */

type SRow = { day: string; scope_type: ScopeType; scope_id: string; visits: number; unique_visitors: number; submissions: number; opens: number; clicks: number; unsubscribes: number; delivered: number };

export async function loadStats(sql: Sql, f: { scopeType: ScopeType; scopeIds?: string[]; from: string; to: string }): Promise<DailyStat[]> {
  if (f.scopeIds && f.scopeIds.length === 0) return [];
  const rows = f.scopeIds
    ? await sql<SRow>`select day::text as day, scope_type, scope_id, visits, unique_visitors, submissions, opens, clicks, unsubscribes, delivered
        from one_marketing.daily_stats where scope_type = ${f.scopeType} and day >= ${f.from}::date and day <= ${f.to}::date and scope_id = any(${f.scopeIds}::uuid[])`
    : await sql<SRow>`select day::text as day, scope_type, scope_id, visits, unique_visitors, submissions, opens, clicks, unsubscribes, delivered
        from one_marketing.daily_stats where scope_type = ${f.scopeType} and day >= ${f.from}::date and day <= ${f.to}::date`;
  return rows.map(statOf);
}

const statOf = (r: SRow): DailyStat => ({
  day: r.day, scopeType: r.scope_type, scopeId: r.scope_id, visits: r.visits, uniqueVisitors: r.unique_visitors, submissions: r.submissions,
  opens: r.opens, clicks: r.clicks, unsubscribes: r.unsubscribes, delivered: r.delivered,
});

export interface Tiles {
  from: string; to: string; totals: { site: Totals; send: Totals };
  visits: number; submissions: number; conversion: number | null; openRate: number | null; clickRate: number | null;
}

export async function overviewTiles(sql: Sql, days = 30): Promise<Tiles> {
  const to = todayUtc();
  const from = addDaysYmd(to, -(days - 1));
  const [siteRows, sendRows] = await Promise.all([loadStats(sql, { scopeType: "site", from, to }), loadStats(sql, { scopeType: "send", from, to })]);
  return tilesFrom(siteRows, sendRows, from, to);
}

function tilesFrom(siteRows: DailyStat[], sendRows: DailyStat[], from: string, to: string): Tiles {
  const site = sumStats(siteRows, { scopeType: "site" });
  const send = sumStats(sendRows, { scopeType: "send" });
  return {
    from, to, totals: { site, send },
    visits: site.visits, submissions: site.submissions, conversion: metricValue("form_conversion_rate", site),
    openRate: metricValue("email_open_rate", send), clickRate: metricValue("email_click_rate", send),
  };
}

export interface ScopeStats { from: string; to: string; totals: Totals; metrics: Record<"visits" | "submissions" | "form_conversion_rate" | "email_open_rate" | "email_click_rate", number | null> }

export async function scopeStats(sql: Sql, scopeType: ScopeType, scopeIds: string[] | undefined, from: string, to: string): Promise<ScopeStats> {
  const totals = sumStats(await loadStats(sql, { scopeType, scopeIds, from, to }), { scopeType });
  return {
    from, to, totals,
    metrics: {
      visits: metricValue("visits", totals), submissions: metricValue("submissions", totals),
      form_conversion_rate: metricValue("form_conversion_rate", totals),
      email_open_rate: metricValue("email_open_rate", totals), email_click_rate: metricValue("email_click_rate", totals),
    },
  };
}

/**
 * Current value + sample size of a hypothesis from daily_stats. Scope: the picked items; for campaigns with
 * nothing picked, the campaigns linked to the hypothesis; for other types with nothing picked, all of that type.
 * Period: from the day it started (UTC) to today.
 */
export async function measure(sql: Sql, h: { id: string; metricKey: MetricKey; scopeType: ScopeType; scopeIds: string[]; startedAt: string | null; current: number | null }): Promise<{ current: number | null; sampleSize: number }> {
  if (h.metricKey === "custom") return { current: h.current, sampleSize: 0 };
  let ids: string[] | undefined = h.scopeIds.length ? h.scopeIds : undefined;
  if (!ids && h.scopeType === "campaign") {
    ids = (await sql<{ id: string }>`select id from one_marketing.campaigns where hypothesis_id = ${h.id}`).map((r) => r.id);
    if (!ids.length) return { current: null, sampleSize: 0 };
  }
  const to = todayUtc();
  const from = h.startedAt ? h.startedAt.slice(0, 10) : addDaysYmd(to, -29);
  const totals = sumStats(await loadStats(sql, { scopeType: h.scopeType, scopeIds: ids, from, to }), { scopeType: h.scopeType });
  return { current: metricValue(h.metricKey, totals), sampleSize: sampleSizeFor(h.metricKey, totals) };
}

async function refreshOne(sql: Sql, v: HypothesisView): Promise<void> {
  const m = await measure(sql, v);
  await sql`update one_marketing.hypotheses set current = ${m.current}, sample_size = ${m.sampleSize}, updated_at = now() where id = ${v.id}`;
}

/* ───────────── goals ───────────── */

export async function listGoals(ctx: ModuleContext, opts: { includeArchived?: boolean } = {}): Promise<Goal[]> {
  return ctx.db.tx((sql) => goalsQuery(sql, opts));
}

type GRow = { id: string; title: string; goal: string; period_start: string | null; period_end: string | null; status: "active" | "archived"; created_at: unknown; hc: number; rc: number; pc: number; cc: number };
const G_SELECT = (sql: Sql) => sql`
  select s.id, s.title, s.goal, s.period_start::text as period_start, s.period_end::text as period_end, s.status, s.created_at,
    (select count(*)::int from one_marketing.hypotheses h where h.strategy_id = s.id) as hc,
    (select count(*)::int from one_marketing.hypotheses h where h.strategy_id = s.id and h.status = 'running') as rc,
    (select count(*)::int from one_marketing.hypotheses h where h.strategy_id = s.id and h.status = 'proposed') as pc,
    (select count(*)::int from one_marketing.campaigns c where c.strategy_id = s.id) as cc
  from one_marketing.strategies s`;
const gView = (r: GRow): Goal => ({
  id: r.id, title: r.title, goal: r.goal, periodStart: r.period_start, periodEnd: r.period_end, status: r.status,
  createdAt: iso(r.created_at)!, hypothesisCount: r.hc, runningCount: r.rc, proposedCount: r.pc, campaignCount: r.cc,
});

async function goalsQuery(sql: Sql, opts: { includeArchived?: boolean } = {}): Promise<Goal[]> {
  const rows = await sql<GRow>`${G_SELECT(sql)} where ${opts.includeArchived ?? false} or s.status = 'active' order by s.status, s.created_at desc limit 200`;
  return rows.map(gView);
}

export async function getGoal(ctx: ModuleContext, id: string): Promise<{ goal: Goal; hypotheses: HypothesisView[]; campaigns: Campaign[] }> {
  const goals = await listGoals(ctx, { includeArchived: true });
  const goal = goals.find((g) => g.id === id);
  if (!goal) throw notFound("Goal not found.");
  return ctx.db.tx(async (sql) => {
    const hs = await sql<HRow>`${H_SELECT(sql)} where h.strategy_id = ${id} order by h.created_at`;
    const cs = await sql<CRow>`${C_SELECT(sql)} where c.strategy_id = ${id} order by c.created_at desc`;
    return { goal, hypotheses: hs.map((r) => hView(r)), campaigns: cs.map(cView) };
  });
}

export async function createGoal(ctx: ModuleContext, input: Record<string, unknown>): Promise<{ id: string }> {
  ctx.requirePermission(PERM.plan);
  const v = must(parseGoal(input));
  return ctx.db.tx(async (sql) => {
    const [row] = await sql<{ id: string }>`
      insert into one_marketing.strategies (workspace_id, title, goal, period_start, period_end, status, owner_id)
      values (${ctx.workspace.id}, ${v.title!}, ${v.goal ?? ""}, ${v.periodStart ?? null}, ${v.periodEnd ?? null}, ${v.status ?? "active"}, ${ctx.principal.id})
      returning id`;
    await ctx.audit.log({ action: "marketing.goal.created", targetType: "strategy", targetId: row!.id, data: { title: v.title } });
    return { id: row!.id };
  });
}

export async function updateGoal(ctx: ModuleContext, id: string, input: Record<string, unknown>): Promise<{ id: string }> {
  ctx.requirePermission(PERM.plan);
  const v = must(parseGoal(input, true));
  return ctx.db.tx(async (sql) => {
    const [cur] = await sql<{ period_start: string | null; period_end: string | null }>`select period_start::text, period_end::text from one_marketing.strategies where id = ${id} for update`;
    if (!cur) throw notFound("Goal not found.");
    const start = v.periodStart !== undefined ? v.periodStart : cur.period_start;
    const end = v.periodEnd !== undefined ? v.periodEnd : cur.period_end;
    if (start && end && end < start) throw badRequest("The end date is before the start date.", { field: "periodEnd" });
    await sql`update one_marketing.strategies set
      title = coalesce(${v.title ?? null}, title), goal = coalesce(${v.goal ?? null}, goal),
      period_start = ${start}, period_end = ${end}, status = coalesce(${v.status ?? null}, status), updated_at = now()
      where id = ${id}`;
    await ctx.audit.log({ action: "marketing.goal.updated", targetType: "strategy", targetId: id, data: { fields: Object.keys(v) } });
    return { id };
  });
}

/* ───────────── hypotheses ───────────── */

export async function getHypothesis(ctx: ModuleContext, id: string): Promise<HypothesisView> {
  return ctx.db.tx(async (sql) => {
    const [r] = await sql<HRow>`${H_SELECT(sql)} where h.id = ${id}`;
    if (!r) throw notFound("Test not found.");
    return hView(r);
  });
}

export async function listHypotheses(ctx: ModuleContext, opts: { status?: HypothesisStatus } = {}): Promise<HypothesisView[]> {
  return ctx.db.tx(async (sql) => {
    const rows = opts.status
      ? await sql<HRow>`${H_SELECT(sql)} where h.status = ${opts.status} order by h.started_at desc nulls last, h.created_at desc limit 200`
      : await sql<HRow>`${H_SELECT(sql)} order by h.created_at desc limit 200`;
    return rows.map((r) => hView(r));
  });
}

async function checkScope(sql: Sql, scopeType: ScopeType, ids: string[]): Promise<void> {
  if (!ids.length) return;
  const q = { n: 0 };
  const rows =
    scopeType === "campaign" ? await sql<{ n: number }>`select count(*)::int as n from one_marketing.campaigns where id = any(${ids}::uuid[])`
    : scopeType === "page" ? await sql<{ n: number }>`select count(*)::int as n from one_marketing.pages where id = any(${ids}::uuid[])`
    : scopeType === "site" ? await sql<{ n: number }>`select count(*)::int as n from one_marketing.sites where id = any(${ids}::uuid[])`
    : await sql<{ n: number }>`select count(*)::int as n from one_marketing.email_sends where id = any(${ids}::uuid[])`;
  const r = rows[0] ?? q;
  if ((r?.n ?? 0) !== ids.length) throw badRequest("Some of the items to measure no longer exist.", { field: "scopeIds" });
}

export async function createHypothesis(ctx: ModuleContext, input: Record<string, unknown>): Promise<{ id: string }> {
  ctx.requirePermission(PERM.plan);
  const v = must(parseHypothesis(input));
  return ctx.db.tx(async (sql) => {
    const [g] = await sql`select id from one_marketing.strategies where id = ${v.strategyId!}`;
    if (!g) throw badRequest("That goal does not exist.", { field: "strategyId" });
    await checkScope(sql, v.scopeType!, v.scopeIds!);
    const [row] = await sql<{ id: string }>`
      insert into one_marketing.hypotheses (workspace_id, strategy_id, statement, metric_key, metric_scope, baseline, target, status)
      values (${ctx.workspace.id}, ${v.strategyId!}, ${v.statement!}, ${v.metricKey!}, ${sql.json({ scopeType: v.scopeType, scopeIds: v.scopeIds })},
        ${v.baseline ?? null}, ${v.target!}, 'proposed')
      returning id`;
    await ctx.audit.log({ action: "marketing.hypothesis.created", targetType: "hypothesis", targetId: row!.id, data: { statement: v.statement, metric: v.metricKey } });
    return { id: row!.id };
  });
}

export async function updateHypothesis(ctx: ModuleContext, id: string, input: Record<string, unknown>): Promise<HypothesisView> {
  ctx.requirePermission(PERM.plan);
  const { current: rawCurrent, ...rest } = input;
  const v = must(parseHypothesis(rest, true));
  if (v.strategyId !== undefined) throw badRequest("A test can't be moved to another goal.", { field: "strategyId" });
  return ctx.db.tx(async (sql) => {
    const [r] = await sql<HRow>`${H_SELECT(sql)} where h.id = ${id} for update of h`;
    if (!r) throw notFound("Test not found.");
    const before = hView(r);
    const metricKey = v.metricKey ?? before.metricKey;
    const merged = must(parseHypothesis({
      strategyId: before.strategyId, statement: v.statement ?? before.statement, metricKey,
      scopeType: v.scopeType ?? before.scopeType, scopeIds: v.scopeIds ?? (v.scopeType && v.scopeType !== before.scopeType ? [] : before.scopeIds),
      baseline: v.baseline !== undefined ? v.baseline : before.baseline, target: v.target ?? before.target,
    }));
    await checkScope(sql, merged.scopeType!, merged.scopeIds!);
    let current = before.current;
    if (rawCurrent !== undefined) {
      if (metricKey !== "custom") throw badRequest("This number is measured for you.", { field: "current" });
      const n = rawCurrent === null || rawCurrent === "" ? null : Number(rawCurrent);
      if (n !== null && !Number.isFinite(n)) throw badRequest("Current value must be a number.", { field: "current" });
      current = n;
    } else if (metricKey !== before.metricKey) current = null;
    await sql`update one_marketing.hypotheses set statement = ${merged.statement!}, metric_key = ${metricKey},
      metric_scope = ${sql.json({ scopeType: merged.scopeType, scopeIds: merged.scopeIds })}, baseline = ${merged.baseline ?? null},
      target = ${merged.target!}, current = ${current}, updated_at = now() where id = ${id}`;
    const [after] = await sql<HRow>`${H_SELECT(sql)} where h.id = ${id}`;
    const view = hView(after!);
    if (view.status === "running" && metricKey !== "custom") await refreshOne(sql, view);
    await ctx.audit.log({ action: "marketing.hypothesis.updated", targetType: "hypothesis", targetId: id, data: { fields: Object.keys(input) } });
    const [fresh] = await sql<HRow>`${H_SELECT(sql)} where h.id = ${id}`;
    return hView(fresh!);
  });
}

export async function moveHypothesis(ctx: ModuleContext, id: string, to: "running" | "paused"): Promise<HypothesisView> {
  ctx.requirePermission(PERM.plan);
  const view = await ctx.db.tx(async (sql) => {
    const [r] = await sql<HRow>`${H_SELECT(sql)} where h.id = ${id} for update of h`;
    if (!r) throw notFound("Test not found.");
    if (!canMoveHypothesis(r.status, to)) throw new HttpError(409, to === "running" ? `This test is already ${r.status}.` : `A ${r.status} test can't be paused.`);
    // (Re)starting begins a new measuring period; resuming from pause keeps the original start.
    const restart = to === "running" && r.status !== "paused";
    await sql`update one_marketing.hypotheses set status = ${to},
      started_at = case when ${restart} then now() else started_at end,
      decided_at = case when ${restart} then null else decided_at end,
      decision_note = case when ${restart} then null else decision_note end,
      updated_at = now() where id = ${id}`;
    const [after] = await sql<HRow>`${H_SELECT(sql)} where h.id = ${id}`;
    if (to === "running") await refreshOne(sql, hView(after!));
    await ctx.audit.log({ action: to === "running" ? "marketing.hypothesis.started" : "marketing.hypothesis.paused", targetType: "hypothesis", targetId: id, data: { from: r.status } });
    if (to === "running") await ctx.jobs.enqueue("marketing.stats.rollup", {}, { key: "soon" });
    const [fresh] = await sql<HRow>`${H_SELECT(sql)} where h.id = ${id}`;
    return hView(fresh!);
  });
  return view;
}

export async function decide(ctx: ModuleContext, id: string, input: Record<string, unknown>): Promise<HypothesisView> {
  ctx.requirePermission(PERM.plan);
  const outcome = input.outcome;
  if (outcome !== "validated" && outcome !== "invalidated") throw badRequest("Choose whether it worked.", { field: "outcome" });
  const note = typeof input.note === "string" ? input.note.trim().slice(0, 2000) : "";
  return ctx.db.tx(async (sql) => {
    const [r] = await sql<HRow>`${H_SELECT(sql)} where h.id = ${id} for update of h`;
    if (!r) throw notFound("Test not found.");
    const d = decideHypothesis({ status: r.status }, outcome, note);
    if (!d.ok) throw badRequest(d.error, { field: note.length < 3 ? "note" : "outcome" });
    await sql`update one_marketing.hypotheses set status = ${d.status}, decided_at = now(), decision_note = ${note}, updated_at = now() where id = ${id}`;
    await ctx.audit.log({ action: "marketing.hypothesis.decided", targetType: "hypothesis", targetId: id, data: { outcome, note } });
    await ctx.events.publish("marketing.hypothesis.decided", { hypothesisId: id, statement: r.statement, outcome, metricKey: r.metric_key, value: r.current });
    const [after] = await sql<HRow>`${H_SELECT(sql)} where h.id = ${id}`;
    return hView(after!);
  });
}

/* ───────────── campaigns ───────────── */

export async function listCampaigns(ctx: ModuleContext, opts: { status?: CampaignStatus } = {}): Promise<Campaign[]> {
  return ctx.db.tx((sql) => campaignsQuery(sql, opts));
}

async function campaignsQuery(sql: Sql, opts: { status?: CampaignStatus } = {}): Promise<Campaign[]> {
  const rows = opts.status
    ? await sql<CRow>`${C_SELECT(sql)} where c.status = ${opts.status} order by c.created_at desc limit 500`
    : await sql<CRow>`${C_SELECT(sql)} order by case c.status when 'active' then 0 when 'draft' then 1 when 'completed' then 2 else 3 end, c.created_at desc limit 500`;
  return rows.map(cView);
}

export async function getCampaign(ctx: ModuleContext, id: string): Promise<Campaign> {
  return ctx.db.tx(async (sql) => {
    const [r] = await sql<CRow>`${C_SELECT(sql)} where c.id = ${id}`;
    if (!r) throw notFound("Campaign not found.");
    return cView(r);
  });
}

export async function campaignDetail(ctx: ModuleContext, id: string) {
  const campaign = await getCampaign(ctx, id);
  return ctx.db.tx(async (sql) => {
    const hypothesis = campaign.hypothesisId ? (await sql<HRow>`${H_SELECT(sql)} where h.id = ${campaign.hypothesisId}`).map((r) => hView(r))[0] ?? null : null;
    const to = todayUtc();
    const from = campaign.startsAt && campaign.startsAt.slice(0, 10) <= to ? campaign.startsAt.slice(0, 10) : addDaysYmd(to, -29);
    const stats = await scopeStats(sql, "campaign", [id], from, to);
    return { campaign, hypothesis, stats };
  });
}

async function resolveLinks(sql: Sql, strategyId: string | null | undefined, hypothesisId: string | null | undefined): Promise<{ strategyId: string | null; hypothesisId: string | null }> {
  let s = strategyId ?? null;
  const h = hypothesisId ?? null;
  if (h) {
    const [row] = await sql<{ strategy_id: string }>`select strategy_id from one_marketing.hypotheses where id = ${h}`;
    if (!row) throw badRequest("That test does not exist.", { field: "hypothesisId" });
    if (s && s !== row.strategy_id) throw badRequest("That test belongs to another goal.", { field: "hypothesisId" });
    s = row.strategy_id;
  }
  if (s) {
    const [row] = await sql`select id from one_marketing.strategies where id = ${s}`;
    if (!row) throw badRequest("That goal does not exist.", { field: "strategyId" });
  }
  return { strategyId: s, hypothesisId: h };
}

const indexCampaign = (ctx: ModuleContext, c: { id: string; name: string; utmCampaign: string; status: string }) =>
  ctx.search.index({ type: "campaign", id: c.id, title: c.name, body: `Campaign · ${c.status} · ${c.utmCampaign}`, url: ctx.href("campaigns", c.id), permission: PERM.view, updatedAt: new Date().toISOString() });

export async function createCampaign(ctx: ModuleContext, input: Record<string, unknown>): Promise<Campaign> {
  ctx.requirePermission(PERM.campaign);
  const v = must(parseCampaign(input));
  if (v.status && v.status !== "draft" && v.status !== "active") throw badRequest("New campaigns start as a draft or active.", { field: "status" });
  return ctx.db.tx(async (sql) => {
    const links = await resolveLinks(sql, v.strategyId, v.hypothesisId);
    const base = slugify(v.name!, 48) || "campaign";
    const taken = (await sql<{ utm_campaign: string }>`select utm_campaign from one_marketing.campaigns where utm_campaign = ${base} or utm_campaign like ${`${base}-%`}`).map((r) => r.utm_campaign);
    const utm = campaignUtm(v.name!, taken);
    const [row] = await sql<{ id: string }>`
      insert into one_marketing.campaigns (workspace_id, name, strategy_id, hypothesis_id, status, starts_at, ends_at, utm_campaign, channels)
      values (${ctx.workspace.id}, ${v.name!}, ${links.strategyId}, ${links.hypothesisId}, ${v.status ?? "draft"}, ${v.startsAt ?? null}, ${v.endsAt ?? null}, ${utm}, ${v.channels ?? []}::text[])
      returning id`;
    const [r] = await sql<CRow>`${C_SELECT(sql)} where c.id = ${row!.id}`;
    const c = cView(r!);
    await ctx.audit.log({ action: "marketing.campaign.created", targetType: "campaign", targetId: c.id, data: { name: c.name, utm } });
    await indexCampaign(ctx, c);
    if (c.status === "active") await ctx.events.publish("marketing.campaign.status_changed", { campaignId: c.id, name: c.name, from: "draft", to: "active" });
    return c;
  });
}

export async function updateCampaign(ctx: ModuleContext, id: string, input: Record<string, unknown>): Promise<Campaign> {
  ctx.requirePermission(PERM.campaign);
  const v = must(parseCampaign(input, true));
  return ctx.db.tx(async (sql) => {
    const [r] = await sql<CRow>`${C_SELECT(sql)} where c.id = ${id} for update of c`;
    if (!r) throw notFound("Campaign not found.");
    const before = cView(r);
    if (v.status && v.status !== before.status && !canMoveCampaign(before.status, v.status)) throw new HttpError(409, `A ${before.status} campaign can't be moved to ${v.status}.`);
    const links = v.strategyId !== undefined || v.hypothesisId !== undefined
      ? await resolveLinks(sql, v.strategyId !== undefined ? v.strategyId : v.hypothesisId ? null : before.strategyId, v.hypothesisId !== undefined ? v.hypothesisId : before.hypothesisId)
      : { strategyId: before.strategyId, hypothesisId: before.hypothesisId };
    const startsAt = v.startsAt !== undefined ? v.startsAt : before.startsAt;
    const endsAt = v.endsAt !== undefined ? v.endsAt : before.endsAt;
    if (startsAt && endsAt && endsAt < startsAt) throw badRequest("The end date is before the start date.", { field: "endsAt" });
    await sql`update one_marketing.campaigns set name = ${v.name ?? before.name}, strategy_id = ${links.strategyId}, hypothesis_id = ${links.hypothesisId},
      status = ${v.status ?? before.status}, starts_at = ${startsAt}, ends_at = ${endsAt}, channels = ${v.channels ?? before.channels}::text[], updated_at = now()
      where id = ${id}`;
    const [a] = await sql<CRow>`${C_SELECT(sql)} where c.id = ${id}`;
    const after = cView(a!);
    await ctx.audit.log({ action: "marketing.campaign.updated", targetType: "campaign", targetId: id, data: { fields: Object.keys(v), from: before.status, to: after.status } });
    await indexCampaign(ctx, after);
    if (after.status !== before.status) await ctx.events.publish("marketing.campaign.status_changed", { campaignId: id, name: after.name, from: before.status, to: after.status });
    return after;
  });
}

export async function campaignEmails(ctx: ModuleContext, id: string) {
  return ctx.db.tx(async (sql) => {
    const rows = await sql<{ id: string; name: string; status: string; scheduled_at: unknown; finished_at: unknown; counts: Record<string, number> | null }>`
      select id, name, status, scheduled_at, finished_at, counts from one_marketing.email_sends where campaign_id = ${id} order by created_at desc limit 200`;
    return rows.map((r) => ({ id: r.id, name: r.name, status: r.status, scheduledAt: iso(r.scheduled_at), finishedAt: iso(r.finished_at), counts: r.counts ?? {}, url: ctx.href("email", "broadcasts", r.id) }));
  });
}

export async function campaignPages(ctx: ModuleContext, id: string) {
  return ctx.db.tx(async (sql) => {
    const rows = await sql<{ id: string; site_id: string; title: string; path: string; status: string; kind: string; site_name: string }>`
      select p.id, p.site_id, p.title, p.path, p.status, p.kind, s.name as site_name
      from one_marketing.pages p join one_marketing.sites s on s.id = p.site_id where p.campaign_id = ${id} order by p.created_at desc limit 200`;
    return rows.map((r) => ({ id: r.id, title: r.title, path: r.path, status: r.status, kind: r.kind, siteName: r.site_name, url: ctx.href("sites", r.site_id, "pages", r.id) }));
  });
}

/** Options for pickers: goals, tests, campaigns, pages, sites, broadcasts. */
export async function pickerOptions(ctx: ModuleContext) {
  return ctx.db.tx(async (sql) => {
    const goals = await sql<{ id: string; title: string }>`select id, title from one_marketing.strategies where status = 'active' order by created_at desc limit 200`;
    const hypotheses = await sql<{ id: string; statement: string; strategy_id: string }>`select id, statement, strategy_id from one_marketing.hypotheses where status in ('proposed','running','paused') order by created_at desc limit 300`;
    const campaigns = await sql<{ id: string; name: string }>`select id, name from one_marketing.campaigns where status <> 'archived' order by created_at desc limit 300`;
    const pages = await sql<{ id: string; title: string; path: string }>`select id, title, path from one_marketing.pages order by updated_at desc limit 300`;
    const sites = await sql<{ id: string; name: string }>`select id, name from one_marketing.sites order by name limit 100`;
    const sends = await sql<{ id: string; name: string }>`select id, name from one_marketing.email_sends order by created_at desc limit 300`;
    return {
      goals: goals.map((g) => ({ value: g.id, label: g.title })),
      hypotheses: hypotheses.map((h) => ({ value: h.id, label: h.statement, goalId: h.strategy_id })),
      scopes: {
        campaign: campaigns.map((c) => ({ value: c.id, label: c.name })),
        page: pages.map((p) => ({ value: p.id, label: `${p.title} (${p.path})` })),
        site: sites.map((s) => ({ value: s.id, label: s.name })),
        send: sends.map((s) => ({ value: s.id, label: s.name })),
      },
    };
  });
}

/* ───────────── creative ───────────── */

export async function listAssets(ctx: ModuleContext, campaignId: string): Promise<Asset[]> {
  return ctx.db.tx(async (sql) => {
    const rows = await sql<ARow>`select id, campaign_id, kind, title, body, file_id, source, ai_feature, status, created_at, updated_at
      from one_marketing.assets where campaign_id = ${campaignId} order by created_at desc limit 500`;
    return rows.map(aView);
  });
}

async function ensureCampaign(sql: Sql, id: string) {
  const [c] = await sql`select id from one_marketing.campaigns where id = ${id}`;
  if (!c) throw notFound("Campaign not found.");
}

export async function createAsset(ctx: ModuleContext, campaignId: string, input: Record<string, unknown>, extra: { fileId?: string; source?: "manual" | "ai"; aiFeature?: string } = {}): Promise<Asset> {
  ctx.requirePermission(PERM.campaign);
  const v = must(parseAsset(input));
  if (v.kind === "image" && !extra.fileId) throw badRequest("Upload the image file.", { field: "file" });
  return ctx.db.tx(async (sql) => {
    await ensureCampaign(sql, campaignId);
    const body: AssetBody = { ...v.body!, ...(typeof input.imageUrl === "string" && extra.fileId ? { imageUrl: input.imageUrl } : {}) };
    const [row] = await sql<ARow>`
      insert into one_marketing.assets (workspace_id, campaign_id, kind, title, body, file_id, source, ai_feature, status)
      values (${ctx.workspace.id}, ${campaignId}, ${v.kind!}, ${v.title!}, ${sql.json(body)}, ${extra.fileId ?? null}, ${extra.source ?? "manual"}, ${extra.aiFeature ?? null}, ${v.status ?? "draft"})
      returning id, campaign_id, kind, title, body, file_id, source, ai_feature, status, created_at, updated_at`;
    await ctx.audit.log({ action: "marketing.asset.created", targetType: "asset", targetId: row!.id, data: { kind: v.kind, title: v.title, source: extra.source ?? "manual" } });
    await ctx.realtime.publish(`marketing:campaign:${campaignId}`, { assetId: row!.id });
    return aView(row!);
  });
}

export async function updateAsset(ctx: ModuleContext, campaignId: string, assetId: string, input: Record<string, unknown>): Promise<Asset> {
  ctx.requirePermission(PERM.campaign);
  const v = must(parseAsset(input, true));
  if (v.kind !== undefined) throw badRequest("The type of a piece of creative can't change.", { field: "kind" });
  return ctx.db.tx(async (sql) => {
    const [cur] = await sql<ARow>`select id, campaign_id, kind, title, body, file_id, source, ai_feature, status, created_at, updated_at
      from one_marketing.assets where id = ${assetId} and campaign_id = ${campaignId} for update`;
    if (!cur) throw notFound("Creative not found.");
    const before = aView(cur);
    const body: AssetBody = v.body ? { ...v.body, imageUrl: before.body.imageUrl } : before.body;
    if (!body.imageUrl) delete body.imageUrl;
    const [row] = await sql<ARow>`update one_marketing.assets set title = ${v.title ?? before.title}, body = ${sql.json(body)}, status = ${v.status ?? before.status}, updated_at = now()
      where id = ${assetId} returning id, campaign_id, kind, title, body, file_id, source, ai_feature, status, created_at, updated_at`;
    await ctx.audit.log({ action: v.status === "approved" && before.status !== "approved" ? "marketing.asset.approved" : "marketing.asset.updated", targetType: "asset", targetId: assetId, data: { fields: Object.keys(v) } });
    await ctx.realtime.publish(`marketing:campaign:${campaignId}`, { assetId });
    return aView(row!);
  });
}

export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

/** Store an image (outside the transaction, as core requires) and create the image asset. */
export async function uploadImage(ctx: ModuleContext, campaignId: string, file: { name: string; contentType: string; data: Uint8Array }, fields: Record<string, unknown>): Promise<Asset> {
  ctx.requirePermission(PERM.campaign);
  if (!IMAGE_TYPES.includes(file.contentType)) throw badRequest("Use a PNG, JPG, WebP or GIF image.", { field: "file" });
  if (file.data.byteLength === 0) throw badRequest("The file is empty.", { field: "file" });
  if (file.data.byteLength > MAX_IMAGE_BYTES) throw badRequest("Images can be at most 4 MB.", { field: "file" });
  must(parseAsset({ kind: "image", title: fields.title || file.name || "Image", body: fields.body }));
  await ctx.db.tx((sql) => ensureCampaign(sql, campaignId));
  const name = (file.name || "image").replace(/[^\w.\- ]+/g, "_").slice(0, 120);
  const stored = await ctx.files.put({ name, contentType: file.contentType, data: file.data, public: true });
  try {
    return await createAsset(ctx, campaignId, { kind: "image", title: fields.title || name, body: fields.body, status: fields.status, imageUrl: stored.publicUrl ?? ctx.files.url(stored.id) }, { fileId: stored.id });
  } catch (e) {
    await ctx.files.remove(stored.id).catch(() => {});
    throw e;
  }
}

/** AI variants (gate checked first; the free path is creating creative by hand). */
export async function generateVariants(ctx: ModuleContext, campaignId: string, input: Record<string, unknown>): Promise<Asset[]> {
  ctx.requirePermission(PERM.campaign);
  const feature = input.feature === AI.adVariants ? AI.adVariants : AI.copy;
  await ctx.ai.require(feature);
  const brief = typeof input.brief === "string" ? input.brief.trim().slice(0, 2000) : "";
  if (brief.length < 3) throw badRequest("Describe what the creative is for.", { field: "brief" });
  const count = Math.min(5, Math.max(1, Number(input.count) || 3));
  const campaign = await getCampaign(ctx, campaignId);
  const biz = await ctx.business();
  const ads = feature === AI.adVariants;
  const reply = await ctx.ai.complete({
    feature,
    system: `You write marketing ${ads ? "ads" : "copy"} for ${biz.name}.${biz.brandVoice ? ` Brand voice: ${biz.brandVoice}.` : ""} Reply with only a JSON array of ${count} objects with keys "headline", "primary", "cta".${ads ? " Headline at most 40 characters, primary text at most 125, call to action at most 20." : ""}`,
    messages: [{ role: "user", content: `Campaign: ${campaign.name}\nBrief: ${brief}` }],
    maxTokens: 1200,
  });
  const variants = parseVariants(reply.text, count);
  if (!variants.length) throw new HttpError(502, "No suggestions came back. Try again or write it yourself.");
  const out: Asset[] = [];
  for (const [i, v] of variants.entries()) {
    out.push(await createAsset(ctx, campaignId, { kind: ads ? "ad" : "copy", title: `${v.headline || campaign.name} (idea ${i + 1})`.slice(0, 120), body: { ...v, notes: `From brief: ${brief}`.slice(0, 2000) } }, { source: "ai", aiFeature: feature }));
  }
  return out;
}

/* ───────────── calendar ───────────── */

export async function listCalendar(ctx: ModuleContext, from: string, to: string): Promise<CalendarEntry[]> {
  return ctx.db.tx(async (sql) => {
    const rows = await sql<KRow>`${K_SELECT(sql)} where k.scheduled_at >= ${from}::timestamptz and k.scheduled_at < ${to}::timestamptz order by k.scheduled_at limit 2000`;
    return rows.map(kView);
  });
}

export async function getCalendarItem(ctx: ModuleContext, id: string): Promise<CalendarEntry> {
  return ctx.db.tx(async (sql) => {
    const [r] = await sql<KRow>`${K_SELECT(sql)} where k.id = ${id}`;
    if (!r) throw notFound("Calendar item not found.");
    return kView(r);
  });
}

async function checkCalendarLinks(sql: Sql, campaignId: string | null | undefined, assetId: string | null | undefined) {
  if (campaignId) await ensureCampaign(sql, campaignId).catch(() => { throw badRequest("That campaign does not exist.", { field: "campaignId" }); });
  if (assetId) {
    const [a] = await sql`select id from one_marketing.assets where id = ${assetId}`;
    if (!a) throw badRequest("That creative does not exist.", { field: "assetId" });
  }
}

export async function createCalendarItem(ctx: ModuleContext, input: Record<string, unknown>): Promise<CalendarEntry> {
  ctx.requirePermission(PERM.campaign);
  const v = must(parseCalendarItem(input, await timeZoneOf(ctx)));
  return ctx.db.tx(async (sql) => {
    await checkCalendarLinks(sql, v.campaignId, v.assetId);
    const [row] = await sql<{ id: string }>`
      insert into one_marketing.calendar_items (workspace_id, campaign_id, asset_id, channel, title, notes, scheduled_at, status)
      values (${ctx.workspace.id}, ${v.campaignId ?? null}, ${v.assetId ?? null}, ${v.channel!}, ${v.title!}, ${v.notes ?? ""}, ${v.scheduledAt!}, ${v.status ?? "planned"})
      returning id`;
    await ctx.audit.log({ action: "marketing.calendar_item.created", targetType: "calendar_item", targetId: row!.id, data: { title: v.title, at: v.scheduledAt } });
    await ctx.realtime.publish("marketing:calendar", { id: row!.id });
    const [r] = await sql<KRow>`${K_SELECT(sql)} where k.id = ${row!.id}`;
    return kView(r!);
  });
}

export async function updateCalendarItem(ctx: ModuleContext, id: string, input: Record<string, unknown>): Promise<CalendarEntry> {
  ctx.requirePermission(PERM.campaign);
  const v = must(parseCalendarItem(input, await timeZoneOf(ctx), true));
  return ctx.db.tx(async (sql) => {
    const [cur] = await sql<KRow>`${K_SELECT(sql)} where k.id = ${id} for update of k`;
    if (!cur) throw notFound("Calendar item not found.");
    const b = kView(cur);
    await checkCalendarLinks(sql, v.campaignId, v.assetId);
    await sql`update one_marketing.calendar_items set title = ${v.title ?? b.title}, channel = ${v.channel ?? b.channel}, notes = ${v.notes ?? b.notes},
      scheduled_at = ${v.scheduledAt ?? b.scheduledAt}, status = ${v.status ?? b.status},
      campaign_id = ${v.campaignId !== undefined ? v.campaignId : b.campaignId}, asset_id = ${v.assetId !== undefined ? v.assetId : b.assetId}, updated_at = now()
      where id = ${id}`;
    await ctx.audit.log({ action: "marketing.calendar_item.updated", targetType: "calendar_item", targetId: id, data: { fields: Object.keys(v), status: v.status } });
    await ctx.realtime.publish("marketing:calendar", { id });
    const [r] = await sql<KRow>`${K_SELECT(sql)} where k.id = ${id}`;
    return kView(r!);
  });
}

/** Move to another day in the business time zone, keeping the time of day (domain/calendar moveToDay). */
export async function moveCalendarItem(ctx: ModuleContext, id: string, input: Record<string, unknown>): Promise<CalendarEntry> {
  ctx.requirePermission(PERM.campaign);
  const date = input.date;
  if (!isYmd(date)) throw badRequest("Pick a date.", { field: "date" });
  const tz = await timeZoneOf(ctx);
  return ctx.db.tx(async (sql) => {
    const [cur] = await sql<KRow>`${K_SELECT(sql)} where k.id = ${id} for update of k`;
    if (!cur) throw notFound("Calendar item not found.");
    const b = kView(cur);
    if (b.status === "done" || b.status === "skipped") throw new HttpError(409, `This item is ${b.status === "done" ? "done" : "skipped"}. Reopen it to move it.`);
    const moved = moveToDay({ id, title: b.title, channel: b.channel, scheduledAt: b.scheduledAt, status: b.status }, date, tz);
    if (moved.scheduledAt !== b.scheduledAt) {
      await sql`update one_marketing.calendar_items set scheduled_at = ${moved.scheduledAt}, updated_at = now() where id = ${id}`;
      await ctx.audit.log({ action: "marketing.calendar_item.moved", targetType: "calendar_item", targetId: id, data: { from: b.scheduledAt, to: moved.scheduledAt } });
      await ctx.realtime.publish("marketing:calendar", { id });
    }
    const [r] = await sql<KRow>`${K_SELECT(sql)} where k.id = ${id}`;
    return kView(r!);
  });
}

export async function deleteCalendarItem(ctx: ModuleContext, id: string): Promise<void> {
  ctx.requirePermission(PERM.campaign);
  await ctx.db.tx(async (sql) => {
    const rows = await sql`delete from one_marketing.calendar_items where id = ${id} returning id`;
    if (!rows.length) throw notFound("Calendar item not found.");
    await ctx.audit.log({ action: "marketing.calendar_item.deleted", targetType: "calendar_item", targetId: id });
    await ctx.realtime.publish("marketing:calendar", { id });
  });
}

/* ───────────── overview ───────────── */

/** json_agg gives timestamps as strings in Postgres' own format: normalise to ISO like the row path does. */
const ts = (v: unknown): string | null => (v == null ? null : new Date(String(v)).toISOString());
const tsRows = <T extends Record<string, unknown>>(rows: T[] | null, keys: string[]): T[] =>
  (rows ?? []).map((r) => { const o: Record<string, unknown> = { ...r }; for (const k of keys) o[k] = ts(o[k]); return o as T; });

export async function overview(ctx: ModuleContext) {
  const now = new Date();
  const week = new Date(now.getTime() + 7 * 86_400_000);
  const to = todayUtc();
  const from = addDaysYmd(to, -29);
  // W3 speed (<= 6 sequential DB round trips per page). Statements in one transaction run one after another (no
  // pipelining with this driver setup; measured: 5 statements = 5x one), and each costs ~2 round trips on top of the
  // transaction's ~4. So the whole Overview is ONE statement (lists as json), next to the business profile.
  const [tz, [r]] = await Promise.all([
    timeZoneOf(ctx),
    ctx.db.tx((sql) => sql<{ stats: SRow[] | null; running: HRow[] | null; upcoming: KRow[] | null; goals: GRow[] | null; campaigns: CRow[] | null;
      goals_n: number; campaigns_n: number; items_n: number; offline_n: number }>`select
      (select json_agg(x) from (select day::text as day, scope_type, scope_id, visits, unique_visitors, submissions, opens, clicks, unsubscribes, delivered
        from one_marketing.daily_stats where scope_type in ('site', 'send') and day >= ${from}::date and day <= ${to}::date) x) as stats,
      (select json_agg(x order by x.started_at desc nulls last) from (${H_SELECT(sql)} where h.status = 'running' order by h.started_at desc nulls last limit 20) x) as running,
      (select json_agg(x order by x.scheduled_at) from (${K_SELECT(sql)} where k.scheduled_at >= ${now.toISOString()}::timestamptz and k.scheduled_at < ${week.toISOString()}::timestamptz
        and k.status in ('planned','ready') order by k.scheduled_at limit 50) x) as upcoming,
      (select json_agg(x order by x.created_at desc) from (${G_SELECT(sql)} where s.status = 'active' order by s.status, s.created_at desc limit 200) x) as goals,
      (select json_agg(x order by case x.status when 'active' then 0 when 'draft' then 1 when 'completed' then 2 else 3 end, x.created_at desc) from (${C_SELECT(sql)} order by case c.status when 'active' then 0 when 'draft' then 1 when 'completed' then 2 else 3 end, c.created_at desc limit 500) x) as campaigns,
      (select count(*)::int from one_marketing.strategies) as goals_n,
      (select count(*)::int from one_marketing.campaigns) as campaigns_n,
      (select count(*)::int from one_marketing.calendar_items) as items_n,
      (select count(*)::int from one_marketing.offline_items where reviewed_at is null) as offline_n`),
  ]);
  const stats = (r?.stats ?? []).map(statOf);
  return {
    timeZone: tz,
    tiles: tilesFrom(stats.filter((x) => x.scopeType === "site"), stats.filter((x) => x.scopeType === "send"), from, to),
    running: tsRows(r?.running ?? null, ["started_at", "decided_at", "created_at"]).map((x) => hView(x, now)),
    upcoming: tsRows(r?.upcoming ?? null, ["scheduled_at"]).map(kView),
    goals: tsRows(r?.goals ?? null, ["created_at"]).map(gView),
    campaigns: tsRows(r?.campaigns ?? null, ["starts_at", "ends_at", "created_at"]).map(cView),
    offline: r?.offline_n ?? 0,
    firstRun: !r || r.goals_n + r.campaigns_n + r.items_n === 0,
  };
}

/** Light list of creative for pickers (calendar). */
export async function assetOptions(ctx: ModuleContext) {
  return ctx.db.tx(async (sql) => {
    const rows = await sql<{ id: string; title: string; campaign_id: string | null }>`select id, title, campaign_id from one_marketing.assets order by created_at desc limit 300`;
    return rows.map((r) => ({ value: r.id, label: r.title, campaignId: r.campaign_id }));
  });
}
