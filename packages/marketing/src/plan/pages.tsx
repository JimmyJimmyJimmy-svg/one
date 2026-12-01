/**
 * Server-rendered pages of the plan area: Overview (module home), Plan (goals + tests), Campaigns (list + detail
 * with Overview / Creative / Emails / Pages tabs) and Calendar. Data comes from ./service.ts; interactive pieces
 * are the client components in ./ui/client.tsx, which call the module API.
 */
import type { ModuleContext } from "@one/contract";
import { Badge, Button, Card, EmptyState, Icon, NotFoundState, PageHeader, Tabs, cn, type Tone } from "@one/ui";
import type { ReactNode } from "react";
import { AI, PERM, type PageRenderer } from "../shared/types.ts";
import { AiUnavailable, aiState } from "../shared/ai.tsx";
import { isUuid } from "../shared/http.ts";
import { localDate, monthGrid, weekGrid } from "../domain/calendar.ts";
import * as svc from "./service.ts";
import { OfflineNotice } from "../email/pages.tsx";
import { addDaysYmd, CHANNELS, isYmd, localTime, METRICS, SCOPES } from "./validate.ts";
import {
  ApproveAssetButton, ArchiveGoalButton, AssetButton, CalendarBoard, CampaignButton, CampaignStatusButtons, CopyValue, GenerateVariants,
  GoalButton, HypothesisActions, HypothesisButton, type CalItem,
} from "./ui/client.tsx";

type SP = Record<string, string | string[] | undefined>;
const one = (sp: SP, k: string) => (typeof sp[k] === "string" ? (sp[k] as string) : Array.isArray(sp[k]) ? sp[k]![0] : undefined);

/* ───────────── shared bits ───────────── */

const H_STATUS: Record<string, { label: string; tone: Tone }> = {
  proposed: { label: "Not started", tone: "neutral" },
  running: { label: "Running", tone: "accent" },
  paused: { label: "Paused", tone: "warning" },
  validated: { label: "Worked", tone: "success" },
  invalidated: { label: "Didn't work", tone: "danger" },
};
const C_STATUS: Record<string, { label: string; tone: Tone }> = {
  draft: { label: "Draft", tone: "neutral" },
  active: { label: "Running", tone: "accent" },
  completed: { label: "Finished", tone: "success" },
  archived: { label: "Archived", tone: "neutral" },
};
const E_STATUS: Record<string, { label: string; tone: Tone }> = {
  draft: { label: "Draft", tone: "neutral" }, scheduled: { label: "Scheduled", tone: "accent" }, sending: { label: "Sending", tone: "accent" },
  sent: { label: "Sent", tone: "success" }, cancelled: { label: "Stopped", tone: "warning" },
};
const KIND_LABEL: Record<string, string> = { copy: "Copy", ad: "Ad", image: "Image", email_snippet: "Email snippet" };
/** Channel glyph on campaign cards (the channel names stay in the text line beside them). */
const CHANNEL_ICON: Record<string, string> = { email: "mail", web: "globe", social: "message-square", ads: "megaphone", other: "layers" };
const DOT: Record<Tone, string> = { neutral: "bg-faint", accent: "bg-accent", success: "bg-success", warning: "bg-warning", danger: "bg-danger" };
/** Status badge with the tone's dot in front (Daylight list rows). */
function StatusBadge({ tone, label }: { tone: Tone; label: string }) {
  return <Badge tone={tone}><span aria-hidden="true" className={cn("h-1.5 w-1.5 rounded-full", DOT[tone])} />{label}</Badge>;
}
const channelLabel = (k: string) => CHANNELS.find((c) => c.key === k)?.label ?? k;
const metricLabel = (k: string) => (METRICS.find((m) => m.key === k)?.label ?? k).replace(/ \(%\)$/, "");

function fmtDate(ymdOrIso: string | null, timeZone = "UTC"): string {
  if (!ymdOrIso) return "";
  const d = isYmd(ymdOrIso) ? new Date(`${ymdOrIso}T12:00:00Z`) : new Date(ymdOrIso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString("en-US", { timeZone: isYmd(ymdOrIso) ? "UTC" : timeZone, month: "short", day: "numeric", year: "numeric" });
}
function period(a: string | null, b: string | null, tz?: string): string {
  if (a && b) return `${fmtDate(a, tz)} – ${fmtDate(b, tz)}`;
  if (a) return `From ${fmtDate(a, tz)}`;
  if (b) return `Until ${fmtDate(b, tz)}`;
  return "";
}

/** One number tile. A missing value (no data to divide by yet) shows "No data yet" plus `empty`, never a bare dash. */
function Stat({ label, value, hint, empty, className }: { label: string; value: string | null; hint?: string; empty?: string; className?: string }) {
  return (
    <div className={cn("min-w-0 rounded-lg bg-surface p-5 shadow-card", className)}>
      <p className="text-[13px] text-muted">{label}</p>
      {value === null ? (
        <p className="mt-2 text-sm font-semibold text-muted">No data yet</p>
      ) : (
        <p className="mt-1.5 font-display text-[22px] leading-[26px] tracking-[-0.03em] tabular-nums text-fg @lg/main:text-[28px] @lg/main:leading-[30px]">{value}</p>
      )}
      {value === null ? (empty ? <p className="mt-1 text-[13px] text-faint">{empty}</p> : null) : hint ? <p className="mt-1 text-[13px] text-faint">{hint}</p> : null}
    </div>
  );
}
const pct = (v: number | null) => (v === null ? null : `${Math.round(v * 10) / 10}%`);
const num = (v: number) => v.toLocaleString("en-US");

/** The five result tiles (overview and campaign). 2 columns on a phone (first tile full width, so no lone tile),
 *  3 + 2 on tablets, one row of 5 on wide screens. Labels are short enough not to cut off at any of these widths. */
function StatGrid({ label, visits, submissions, conversion, openRate, clickRate, openHint }: {
  label: string; visits: number; submissions: number; conversion: number | null; openRate: number | null; clickRate: number | null; openHint?: string;
}) {
  return (
    <section aria-label={label} className="grid grid-cols-2 gap-3 @md/main:grid-cols-6 @lg/main:gap-4 @xl/main:grid-cols-5">
      <Stat className="col-span-2 @xl/main:col-span-1" label="Website visits" value={num(visits)} />
      <Stat className="@md/main:col-span-2 @xl/main:col-span-1" label="Forms filled" value={num(submissions)} />
      <Stat className="@md/main:col-span-2 @xl/main:col-span-1" label="Form fill rate" value={pct(conversion)} hint="Share of visitors who filled a form" empty="Shows once your pages get visits" />
      <Stat className="@md/main:col-span-3 @xl/main:col-span-1" label="Email open rate" value={pct(openRate)} hint={openHint} empty="Shows after your first email goes out" />
      <Stat className="@md/main:col-span-3 @xl/main:col-span-1" label="Email click rate" value={pct(clickRate)} empty="Shows after your first email goes out" />
    </section>
  );
}

/** Page header followed by the page body. Keeps one 24px step under the header (the header carries its own margin). */
/** Wrapper class that gives every button/link button in a row a 44px hit area at all widths (N6). */
const ROW44 = "[&_a]:min-h-11 [&_button]:min-h-11";
/** Header link of an overview card: plain text link, 44px tall, sits flush with the title when it wraps (N9). */
function CardLink({ href, children }: { href: string; children: ReactNode }) {
  return <a href={href} className="-my-2.5 inline-flex min-h-11 items-center text-sm font-medium text-accent hover:underline">{children}</a>;
}

function Screen({ header, children, gap = "gap-6" }: { header: ReactNode; children: ReactNode; gap?: string }) {
  return (
    <div>
      {header}
      <div className={cn("flex flex-col", gap)}>{children}</div>
    </div>
  );
}

function ProgressBar({ value, met }: { value: number | null; met: boolean }) {
  const w = value === null ? 0 : Math.max(0, Math.min(100, Math.round(value * 100)));
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-full bg-subtle" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={w} aria-label="Progress toward target">
      <div className={cn("h-full rounded-full", met ? "bg-success" : "bg-accent")} style={{ width: `${w}%` }} />
    </div>
  );
}

/** Numbers line of a test: starting value -> now -> target, plus progress. */
function TestNumbers({ h }: { h: svc.HypothesisView }) {
  return (
    <div className="flex flex-col gap-1.5">
      <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm text-muted">
        <span>{metricLabel(h.metricKey)}:</span>
        <span className="tabular-nums">{h.baselineLabel === "Not set" ? "" : `${h.baselineLabel} → `}</span>
        <span className="font-medium tabular-nums text-fg" data-testid="test-current">{h.status === "proposed" ? "Not started" : h.currentLabel}</span>
        <span className="tabular-nums">of {h.targetLabel} target</span>
      </p>
      {h.status !== "proposed" ? <ProgressBar value={h.progress} met={h.targetMet} /> : null}
    </div>
  );
}

async function hypothesisOptions(ctx: ModuleContext) {
  const o = await svc.pickerOptions(ctx);
  return {
    picker: o,
    options: { metrics: METRICS.map((m) => ({ key: m.key, label: m.label, rate: m.rate })), scopes: SCOPES.map((s) => ({ key: s.key, label: s.label })), scopeItems: o.scopes },
    campaignOptions: { goals: o.goals, hypotheses: o.hypotheses, channels: CHANNELS.map((c) => ({ value: c.key, label: c.label })) },
  };
}

function List({ children }: { children: ReactNode }) {
  return <ul className="flex flex-col divide-y divide-border rounded-lg bg-surface p-1.5 shadow-card">{children}</ul>;
}
function RowLink({ href, children }: { href: string; children: ReactNode }) {
  return <li><a href={href} className="flex min-h-14 flex-col gap-1.5 rounded-md px-4 py-3 hover:bg-subtle focus-visible:bg-subtle focus-visible:outline-offset-[-2px] @lg/main:flex-row @lg/main:items-center @lg/main:gap-6">{children}</a></li>;
}
/** Right-hand facts of a list row: wraps on a phone, right-aligned on wider screens so rows line up. */
function RowMeta({ children }: { children: ReactNode }) {
  return <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted @lg/main:max-w-[45%] @lg/main:shrink-0 @lg/main:justify-end">{children}</span>;
}

/* ───────────── Overview ───────────── */

/** Empty "Tests running" text that agrees with the Goals card (C9 minor: "No tests running" beside "1 test"). */
export function waitingTests(goals: Array<{ hypothesisCount: number; proposedCount: number }>): string {
  const n = goals.reduce((a, g) => a + g.proposedCount, 0);
  if (n === 0) return goals.some((g) => g.hypothesisCount) ? "No tests running right now. Open a goal to start a new one." : "No tests yet. Open a goal and add one.";
  return n === 1 ? "1 test is written but not started. Open its goal to start it." : `${n} tests are written but not started. Open a goal to start one.`;
}

const overviewPage: PageRenderer = async (ctx, params) => {
  if (params.length) return notFoundView(ctx);
  const slug = ctx.workspace.slug;
  const o = await svc.overview(ctx);
  const canPlan = ctx.can(PERM.plan);
  if (o.firstRun) {
    return (
      <Screen header={<PageHeader title="Marketing" description="Plan what you want to achieve, run campaigns and see what works." />}>
        <OfflineNotice ctx={ctx} count={o.offline} />
        <EmptyState icon="target" title="Start with a goal"
          description="Say what you want more of, like quote requests or newsletter sign-ups. Then add a test and a campaign to reach it."
          action={canPlan ? <GoalButton slug={slug} planHref={ctx.href("plan")} label="Start with a goal" /> : <Button href={ctx.href("campaigns")} icon="send">See campaigns</Button>} />
      </Screen>
    );
  }
  const t = o.tiles;
  const { goals, campaigns } = o;
  const live = campaigns.filter((c) => c.status === "active" || c.status === "draft");
  return (
    <Screen header={<PageHeader title="Marketing" description="The last 30 days at a glance."
      actions={<Button variant="secondary" icon="calendar" href={ctx.href("calendar")}>Calendar</Button>} />}>
      <OfflineNotice ctx={ctx} count={o.offline} />
      <StatGrid label="Last 30 days" visits={t.visits} submissions={t.submissions} conversion={t.conversion} openRate={t.openRate} clickRate={t.clickRate}
        openHint={t.totals.send.delivered ? `Of ${num(t.totals.send.delivered)} delivered` : undefined} />
      <div className="grid grid-cols-1 gap-3 @lg/main:grid-cols-2 @lg/main:gap-4">
        <Card title="Tests running" description="How each one is doing against its target." actions={<CardLink href={ctx.href("plan")}>All goals</CardLink>}>
          {o.running.length === 0 ? (
            <p className="text-sm text-muted">{waitingTests(goals)}</p>
          ) : (
            <ul className="flex flex-col gap-4">
              {o.running.map((h) => (
                <li key={h.id} className="flex flex-col gap-1.5">
                  <a href={ctx.href("plan", h.strategyId)} className="text-sm font-medium text-fg hover:underline">{h.statement}</a>
                  <TestNumbers h={h} />
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Card title="Next 7 days" description="Planned on the calendar." actions={<CardLink href={ctx.href("calendar")}>Open calendar</CardLink>}>
          {o.upcoming.length === 0 ? (
            <p className="text-sm text-muted">Nothing planned for the next week.</p>
          ) : (
            <ul className="flex flex-col gap-2">
              {o.upcoming.map((k) => (
                <li key={k.id} className="flex min-w-0 items-start gap-3 text-sm">
                  <span className="w-24 shrink-0 tabular-nums text-muted">{new Date(k.scheduledAt).toLocaleDateString("en-US", { timeZone: o.timeZone, weekday: "short", month: "short", day: "numeric" })}</span>
                  <span className="min-w-0 flex-1 break-words text-fg">{k.title}</span>
                  <Badge>{channelLabel(k.channel)}</Badge>
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Card title="Campaigns" description="Running now and still in draft." actions={<CardLink href={ctx.href("campaigns")}>All campaigns</CardLink>}>
          {live.length === 0 ? (
            <p className="text-sm text-muted">No campaigns running or in draft.</p>
          ) : (
            <ul className="flex flex-col gap-2">
              {live.slice(0, 5).map((c) => (
                <li key={c.id} className="flex min-w-0 items-start gap-3 text-sm">
                  <span className="min-w-0 flex-1">
                    <a href={ctx.href("campaigns", c.id)} className="block break-words font-medium text-fg hover:underline">{c.name}</a>
                    {period(c.startsAt, c.endsAt) ? <span className="block text-xs text-muted">{period(c.startsAt, c.endsAt)}</span> : null}
                  </span>
                  <Badge tone={C_STATUS[c.status]?.tone ?? "neutral"}>{C_STATUS[c.status]?.label ?? c.status}</Badge>
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Card title="Goals" description="What you are working toward." actions={<CardLink href={ctx.href("plan")}>Open plan</CardLink>}>
          {goals.length === 0 ? (
            <p className="text-sm text-muted">No goals yet. Open the plan to set one.</p>
          ) : (
            <ul className="flex flex-col gap-2">
              {goals.slice(0, 5).map((g) => (
                <li key={g.id} className="flex min-w-0 flex-col text-sm">
                  <a href={ctx.href("plan", g.id)} className="break-words font-medium text-fg hover:underline">{g.title}</a>
                  <span className="text-xs text-muted">
                    {g.hypothesisCount} {g.hypothesisCount === 1 ? "test" : "tests"}{[g.runningCount ? `${g.runningCount} running` : "", g.proposedCount ? `${g.proposedCount} not started` : ""].filter(Boolean).join(", ").replace(/^(.+)$/, " ($1)")} · {g.campaignCount} {g.campaignCount === 1 ? "campaign" : "campaigns"}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
    </Screen>
  );
};

/* ───────────── Plan ───────────── */

const planPage: PageRenderer = async (ctx, params, sp) => {
  const [id, ...rest] = params;
  if (id) return rest.length || !isUuid(id) ? notFoundView(ctx) : goalPage(ctx, id);
  const slug = ctx.workspace.slug;
  const archived = one(sp, "archived") === "1";
  const goals = await svc.listGoals(ctx, { includeArchived: archived });
  const canPlan = ctx.can(PERM.plan);
  return (
    <Screen header={<PageHeader title="Plan" description="Your goals and the tests that tell you what works."
        actions={canPlan ? <GoalButton slug={slug} planHref={ctx.href("plan")} label="New goal" /> : undefined} />}>
      {goals.length === 0 ? (
        <EmptyState icon="target" title="No goals yet" description="A goal is what you want more of this season, like quote requests. Tests under it say what you'll try."
          action={canPlan ? <GoalButton slug={slug} planHref={ctx.href("plan")} label="Set a goal" variant="secondary" /> : undefined} />
      ) : (
        <List>
          {goals.map((g) => (
            <RowLink key={g.id} href={ctx.href("plan", g.id)}>
              <span className="min-w-0 flex-1">
                <span className="block break-words font-medium text-fg">{g.title}</span>
                {g.goal ? <span className="mt-0.5 block break-words text-sm text-muted">{g.goal}</span> : null}
              </span>
              <RowMeta>
                {period(g.periodStart, g.periodEnd) ? <span>{period(g.periodStart, g.periodEnd)}</span> : null}
                <span>{g.hypothesisCount} {g.hypothesisCount === 1 ? "test" : "tests"}</span>
                {g.runningCount ? <Badge tone="accent">{g.runningCount} running</Badge> : null}
                <span>{g.campaignCount} {g.campaignCount === 1 ? "campaign" : "campaigns"}</span>
                {g.status === "archived" ? <Badge>Archived</Badge> : null}
              </RowMeta>
            </RowLink>
          ))}
        </List>
      )}
      <p className="text-sm">
        <a className="text-muted underline-offset-2 hover:text-fg hover:underline" href={archived ? ctx.href("plan") : `${ctx.href("plan")}?archived=1`}>
          {archived ? "Hide archived goals" : "Show archived goals"}
        </a>
      </p>
    </Screen>
  );
};

async function goalPage(ctx: ModuleContext, id: string) {
  const slug = ctx.workspace.slug;
  let data: Awaited<ReturnType<typeof svc.getGoal>>;
  try {
    data = await svc.getGoal(ctx, id);
  } catch {
    return notFoundView(ctx, "This goal does not exist.");
  }
  const { goal, hypotheses, campaigns } = data;
  const { options, campaignOptions } = await hypothesisOptions(ctx);
  const canPlan = ctx.can(PERM.plan);
  const canCampaign = ctx.can(PERM.campaign);
  const suggestAi = canPlan ? await aiState(ctx, AI.hypotheses) : "off";
  const suggestOn = canPlan && suggestAi === false;
  return (
    <Screen header={<PageHeader title={goal.title} description={[goal.goal, period(goal.periodStart, goal.periodEnd)].filter(Boolean).join(" · ") || undefined}
        breadcrumbs={[{ label: "Plan", href: ctx.href("plan") }, { label: goal.title }]}
        actions={canPlan ? (
          <div className={cn("flex flex-wrap items-center gap-2", ROW44)}>
            <GoalButton slug={slug} planHref={ctx.href("plan")} goal={goal} variant="secondary" />
            <ArchiveGoalButton slug={slug} goalId={goal.id} archived={goal.status === "archived"} />
            <HypothesisButton slug={slug} goalId={goal.id} options={options} primary />
          </div>
        ) : undefined} />}>

      <Card title="Tests" description="What you expect to happen, and the number that will tell you.">
        {hypotheses.length === 0 ? (
          <div className="flex flex-col items-start gap-3">
            <p className="text-sm text-muted">No tests yet. Write down what you expect, for example "A landing page with a quote form converts at least 5% of visitors".</p>
            {!suggestOn && canPlan && suggestAi ? <AiUnavailable state={suggestAi} what="Suggesting tests" slug={slug} /> : null}
          </div>
        ) : (
          <ul className="flex flex-col divide-y divide-border">
            {hypotheses.map((h) => (
              <li key={h.id} className="flex flex-col gap-2 py-4 first:pt-0 last:pb-0" data-testid="test-row">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <p className="min-w-0 flex-1 basis-64 font-medium text-fg">{h.statement}</p>
                  <Badge tone={H_STATUS[h.status]?.tone ?? "neutral"}>{H_STATUS[h.status]?.label ?? h.status}</Badge>
                </div>
                <TestNumbers h={h} />
                {h.decisionNote ? <p className="text-sm text-muted">Learned: {h.decisionNote}</p> : null}
                <div className={cn("flex flex-wrap items-center gap-2", ROW44)}>
                  {canPlan ? <HypothesisActions slug={slug} h={{ id: h.id, status: h.status, metricKey: h.metricKey, suggestion: h.suggestion, current: h.current }} /> : null}
                  {canPlan ? <HypothesisButton slug={slug} goalId={goal.id} options={options} existing={{ id: h.id, statement: h.statement, metricKey: h.metricKey, scopeType: h.scopeType, scopeIds: h.scopeIds, baseline: h.baseline, target: h.target }} /> : null}
                  {canCampaign ? <CampaignButton slug={slug} campaignsHref={ctx.href("campaigns")} options={campaignOptions} defaults={{ strategyId: goal.id, hypothesisId: h.id }} variant="secondary" label="Add campaign" /> : null}
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card title="Campaigns for this goal">
        {campaigns.length === 0 ? (
          <p className="text-sm text-muted">No campaigns yet. Add one from a test above so its results count toward it.</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {campaigns.map((c) => (
              <li key={c.id} className="flex min-w-0 items-center gap-3">
                <a href={ctx.href("campaigns", c.id)} className="min-w-0 flex-1 break-words py-2 text-sm font-medium text-fg hover:underline max-lg:min-h-11 lg:py-0">{c.name}</a>
                <Badge tone={C_STATUS[c.status]?.tone ?? "neutral"}>{C_STATUS[c.status]?.label ?? c.status}</Badge>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </Screen>
  );
}

function notFoundView(ctx: ModuleContext, text = "This page does not exist.") {
  return <NotFoundState icon="search" title="Not found" description={text} action={<Button href={ctx.href()}>Back to marketing</Button>} />;
}

/* ───────────── Campaigns ───────────── */

const STATUS_FILTERS = [
  { key: "", label: "All" }, { key: "active", label: "Running" }, { key: "draft", label: "Drafts" }, { key: "completed", label: "Finished" }, { key: "archived", label: "Archived" },
] as const;

const campaignsPage: PageRenderer = async (ctx, params, sp) => {
  const [id, tab, ...rest] = params;
  if (id) return rest.length || !isUuid(id) ? notFoundView(ctx) : campaignPage(ctx, id, tab ?? "");
  const slug = ctx.workspace.slug;
  const status = STATUS_FILTERS.find((f) => f.key && f.key === one(sp, "status"))?.key;
  const all = await svc.listCampaigns(ctx);
  const rows = status ? all.filter((c) => c.status === status) : all.filter((c) => c.status !== "archived");
  const canCampaign = ctx.can(PERM.campaign);
  const { campaignOptions } = await hypothesisOptions(ctx);
  return (
    <Screen header={<PageHeader title="Campaigns" breadcrumbs={[{ label: "Marketing", href: ctx.href() }, { label: "Campaigns" }]} description="Group the emails, pages and creative for one push, and see how it did."
        actions={canCampaign ? <CampaignButton slug={slug} campaignsHref={ctx.href("campaigns")} options={campaignOptions} /> : undefined} />}>
      {all.length === 0 ? (
        <EmptyState icon="send" title="No campaigns yet" description="A campaign holds everything for one push, like a spring offer: emails, pages, ads and posts." />
      ) : (
        <div>
          <Tabs tabs={STATUS_FILTERS.map((f) => ({
            label: f.label, href: f.key ? `${ctx.href("campaigns")}?status=${f.key}` : ctx.href("campaigns"), active: (status ?? "") === f.key,
            count: f.key ? all.filter((c) => c.status === f.key).length : all.filter((c) => c.status !== "archived").length,
          }))} />
          {rows.length === 0 ? (
            <p className="rounded-lg bg-subtle px-6 py-14 text-center text-sm text-muted">No campaigns here.</p>
          ) : (
            <ul className="flex flex-col gap-3">
              {rows.map((c) => (
                <li key={c.id}>
                  <a href={ctx.href("campaigns", c.id)}
                    className="grid min-h-14 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-3 rounded-lg bg-surface px-5 py-4 shadow-card transition-shadow hover:shadow-pop focus-visible:outline-offset-2 @lg/main:grid-cols-[minmax(0,2fr)_minmax(0,1.4fr)_auto_auto_auto] @lg/main:gap-6 @lg/main:px-6 @lg/main:py-5">
                    <span className="col-span-2 flex min-w-0 flex-col gap-1 @lg/main:col-span-1">
                      <span className="break-words font-display text-[19px] font-medium leading-6 text-fg">{c.name}</span>
                      <span className="break-words text-[13px] text-muted">{[c.strategyTitle, c.channels.map(channelLabel).join(", ")].filter(Boolean).join(" · ") || "No goal"}</span>
                    </span>
                    <span className="col-span-2 min-w-0 text-sm tabular-nums text-fg empty:hidden @lg/main:col-span-1 @lg/main:block">{period(c.startsAt, c.endsAt)}</span>
                    <span className="inline-flex flex-wrap gap-1.5" aria-hidden="true">
                      {c.channels.map((k) => (
                        <span key={k} title={channelLabel(k)} className="grid h-7 w-7 place-items-center rounded-full bg-subtle text-muted"><Icon name={CHANNEL_ICON[k] ?? "layers"} size={14} /></span>
                      ))}
                    </span>
                    <span className="justify-self-end"><StatusBadge tone={C_STATUS[c.status]?.tone ?? "neutral"} label={C_STATUS[c.status]?.label ?? c.status} /></span>
                    <Icon name="chevron-right" size={16} className="hidden text-faint @lg/main:block" />
                  </a>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </Screen>
  );
};

const CAMPAIGN_TABS = [
  { key: "", label: "Overview" }, { key: "creative", label: "Creative" }, { key: "emails", label: "Emails" }, { key: "pages", label: "Pages" },
] as const;

async function campaignPage(ctx: ModuleContext, id: string, tab: string) {
  if (!CAMPAIGN_TABS.some((t) => t.key === tab)) return notFoundView(ctx);
  const slug = ctx.workspace.slug;
  let detail: Awaited<ReturnType<typeof svc.campaignDetail>>;
  try {
    detail = await svc.campaignDetail(ctx, id);
  } catch {
    return notFoundView(ctx, "This campaign does not exist.");
  }
  const { campaign: c, hypothesis: h, stats } = detail;
  const canCampaign = ctx.can(PERM.campaign);
  const { campaignOptions } = await hypothesisOptions(ctx);
  const base = ctx.href("campaigns", c.id);

  let body: ReactNode;
  if (tab === "") {
    const m = stats.metrics;
    body = (
      <div className="flex flex-col gap-6">
        <StatGrid label="Results" visits={stats.totals.visits} submissions={stats.totals.submissions} conversion={m.form_conversion_rate}
          openRate={m.email_open_rate} clickRate={m.email_click_rate} />
        <p className="-mt-3 text-xs text-faint">Since {fmtDate(stats.from)}. Numbers update every hour.</p>
        <Card title="Test" description={h ? undefined : "Link this campaign to a test so its results count toward it."}>
          {h ? (
            <div className="flex flex-col gap-2">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <a href={ctx.href("plan", h.strategyId)} className="min-w-0 flex-1 basis-64 font-medium text-fg hover:underline">{h.statement}</a>
                <Badge tone={H_STATUS[h.status]?.tone ?? "neutral"}>{H_STATUS[h.status]?.label ?? h.status}</Badge>
              </div>
              <TestNumbers h={h} />
            </div>
          ) : (
            <p className="text-sm text-muted">No test linked. Use Edit to pick one.</p>
          )}
        </Card>
        <Card title="Details">
          <dl className="grid grid-cols-1 gap-x-6 gap-y-4 text-sm @sm/main:grid-cols-2">
            <div><dt className="text-muted">Goal</dt><dd className="text-fg">{c.strategyId ? <a className="inline-flex items-center hover:underline max-lg:min-h-11" href={ctx.href("plan", c.strategyId)}>{c.strategyTitle}</a> : "None"}</dd></div>
            <div><dt className="text-muted">Dates</dt><dd className="text-fg">{period(c.startsAt, c.endsAt) || "Not set"}</dd></div>
            <div><dt className="text-muted">Channels</dt><dd className="text-fg">{c.channels.map(channelLabel).join(", ") || "None picked"}</dd></div>
            <div className="min-w-0 @sm/main:col-span-2">
              <dt className="text-muted">Tracking link</dt>
              <dd className="mt-1"><CopyValue value={`?utm_campaign=${c.utmCampaign}`} label="Copy tracking link" testId="utm" /></dd>
              <dd className="mt-2 text-xs text-muted">Paste this at the end of any link to your website that you share in ads or posts, so those visits count for this campaign. Emails and pages in this campaign are tracked for you.</dd>
            </div>
          </dl>
        </Card>
      </div>
    );
  } else if (tab === "creative") {
    const assets = await svc.listAssets(ctx, c.id);
    const [copyOn, adsOn] = await Promise.all([ctx.ai.isEnabled(AI.copy), ctx.ai.isEnabled(AI.adVariants)]);
    const aiOff = copyOn || adsOn ? false : await aiState(ctx, AI.copy);
    body = (
      <div className="flex flex-col gap-4">
        {canCampaign ? (
          <div className={cn("flex flex-col gap-3 @sm/main:flex-row @sm/main:items-start", ROW44)}>
            <AssetButton slug={slug} campaignId={c.id} />
            <div className="min-w-0 flex-1"><GenerateVariants slug={slug} campaignId={c.id} copyOn={copyOn} adsOn={adsOn} aiOff={aiOff || "off"} /></div>
          </div>
        ) : null}
        {assets.length === 0 ? (
          <p className="rounded-lg bg-subtle px-6 py-14 text-center text-sm text-muted">No creative yet. Add headlines, ad text or images you plan to use.</p>
        ) : (
          <ul className="grid grid-cols-1 gap-3 @md/main:grid-cols-2 @lg/main:gap-4">
            {assets.map((a) => (
              <li key={a.id} className="flex min-w-0 flex-col gap-2 rounded-lg bg-surface p-5 shadow-card" data-testid="asset-card">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="min-w-0 flex-1 truncate text-base font-semibold text-fg">{a.title}</p>
                  <Badge>{KIND_LABEL[a.kind] ?? a.kind}</Badge>
                  {a.source === "ai" ? <Badge tone="accent">AI draft</Badge> : null}
                  <Badge tone={a.status === "approved" ? "success" : "neutral"}>{a.status === "approved" ? "Approved" : "Draft"}</Badge>
                </div>
                {a.kind === "image" && a.body.imageUrl ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={a.body.imageUrl} alt={a.body.alt ?? ""} className="max-h-56 w-full rounded-[16px] bg-subtle object-contain" />
                ) : null}
                {a.body.headline ? <p className="text-sm font-semibold text-fg">{a.body.headline}</p> : null}
                {a.body.primary ? <p className="whitespace-pre-line text-sm text-fg">{a.body.primary}</p> : null}
                {a.body.cta ? <p className="text-sm text-muted">Button: {a.body.cta}</p> : null}
                {a.body.notes ? <p className="text-xs text-muted">{a.body.notes}</p> : null}
                {canCampaign ? (
                  <div className={cn("mt-auto flex flex-wrap gap-2 pt-1", ROW44)}>
                    <ApproveAssetButton slug={slug} campaignId={c.id} assetId={a.id} status={a.status} />
                    <AssetButton slug={slug} campaignId={c.id} existing={{ id: a.id, kind: a.kind, title: a.title, status: a.status, source: a.source, body: a.body }} />
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </div>
    );
  } else if (tab === "emails") {
    const emails = await svc.campaignEmails(ctx, c.id);
    body = emails.length === 0 ? (
      <EmptyState icon="mail" title="No emails in this campaign" description="When you create an email, pick this campaign so its opens and clicks count here."
        action={<Button variant="secondary" href={ctx.href("email")}>Go to Email</Button>} />
    ) : (
      <List>
        {emails.map((e) => (
          <RowLink key={e.id} href={e.url}>
            <span className="min-w-0 flex-1 break-words font-medium text-fg">{e.name}</span>
            <RowMeta>
              {e.finishedAt ? <span>Sent {fmtDate(e.finishedAt)}</span> : e.scheduledAt ? <span>Scheduled {fmtDate(e.scheduledAt)}</span> : null}
              <Badge tone={E_STATUS[e.status]?.tone ?? "neutral"}>{E_STATUS[e.status]?.label ?? "Email"}</Badge>
            </RowMeta>
          </RowLink>
        ))}
      </List>
    );
  } else {
    const pages = await svc.campaignPages(ctx, c.id);
    body = pages.length === 0 ? (
      <EmptyState icon="globe" title="No pages in this campaign" description="When you build a page, pick this campaign so its visits and form fills count here."
        action={<Button variant="secondary" href={ctx.href("sites")}>Go to Website</Button>} />
    ) : (
      <List>
        {pages.map((p) => (
          <RowLink key={p.id} href={p.url}>
            <span className="min-w-0 flex-1">
              <span className="block truncate font-medium text-fg">{p.title}</span>
              <span className="block truncate text-sm text-muted">{p.siteName} · {p.path}</span>
            </span>
            <Badge tone={p.status === "published" ? "success" : "neutral"}>{p.status === "published" ? "Live" : "Draft"}</Badge>
          </RowLink>
        ))}
      </List>
    );
  }

  return (
    <Screen gap="gap-3.5 @lg/main:gap-6" header={<PageHeader title={c.name} description={`${C_STATUS[c.status]?.label ?? c.status}${c.strategyTitle ? ` · ${c.strategyTitle}` : ""}`}
        breadcrumbs={[{ label: "Campaigns", href: ctx.href("campaigns") }, { label: c.name }]}
        actions={canCampaign ? (
          <div className={cn("flex flex-wrap items-center gap-2 @sm/main:gap-3", ROW44)}>
            <CampaignButton slug={slug} campaignsHref={ctx.href("campaigns")} options={campaignOptions} variant={c.status === "active" ? "primary" : "secondary"}
              existing={{ id: c.id, name: c.name, strategyId: c.strategyId, hypothesisId: c.hypothesisId, startsAt: c.startsAt, endsAt: c.endsAt, channels: c.channels }} />
            <CampaignStatusButtons slug={slug} campaignId={c.id} status={c.status} />
          </div>
        ) : undefined} />}>
      <Tabs tabs={CAMPAIGN_TABS.map((t) => ({ label: t.label, href: t.key ? `${base}/${t.key}` : base, active: t.key === tab }))} />
      {body}
    </Screen>
  );
}

/* ───────────── Calendar ───────────── */

const calendarPage: PageRenderer = async (ctx, params, sp) => {
  if (params.length) return notFoundView(ctx);
  const slug = ctx.workspace.slug;
  const tz = await svc.timeZoneOf(ctx);
  const today = localDate(new Date().toISOString(), tz) ?? new Date().toISOString().slice(0, 10);
  const view: "month" | "week" = one(sp, "view") === "week" ? "week" : "month";
  const anchorRaw = one(sp, "d");
  const anchor = anchorRaw && isYmd(anchorRaw) ? anchorRaw : today;
  const [y, m] = anchor.split("-").map(Number) as [number, number];
  const days = view === "week" ? weekGrid(anchor) : monthGrid(y, m);
  const monthKey = view === "month" ? anchor.slice(0, 7) : null;
  const from = `${addDaysYmd(days[0]!, -1)}T00:00:00.000Z`;
  const to = `${addDaysYmd(days[days.length - 1]!, 2)}T00:00:00.000Z`;
  const canEdit = ctx.can(PERM.campaign);
  const [entries, campaigns, assets] = await Promise.all([svc.listCalendar(ctx, from, to), svc.listCampaigns(ctx), svc.assetOptions(ctx)]);
  const items: CalItem[] = entries.flatMap((e) => {
    const day = localDate(e.scheduledAt, tz);
    return day && days.includes(day)
      ? [{ id: e.id, title: e.title, channel: e.channel, status: e.status, notes: e.notes, day, time: localTime(e.scheduledAt, tz), campaignId: e.campaignId, campaignName: e.campaignName, assetId: e.assetId, assetTitle: e.assetTitle }]
      : [];
  });

  const step = (n: number) => {
    if (view === "week") return addDaysYmd(anchor, 7 * n);
    const d = new Date(Date.UTC(y, m - 1 + n, 1));
    return d.toISOString().slice(0, 10);
  };
  const link = (d: string, v = view) => `${ctx.href("calendar")}?view=${v}&d=${d}`;
  const title = view === "month"
    ? new Date(Date.UTC(y, m - 1, 15)).toLocaleDateString("en-US", { timeZone: "UTC", month: "long", year: "numeric" })
    : `Week of ${new Date(`${days[0]}T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" })}`;

  return (
    <Screen gap="gap-4" header={<PageHeader title="Calendar" description={`Everything you plan to send, post or publish. Times in ${tz}.`} />}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1">
          <Button variant="ghost" icon="chevron-left" href={link(step(-1))} aria-label={view === "month" ? "Previous month" : "Previous week"} className="min-h-11 min-w-11" />
          <Button variant="ghost" icon="chevron-right" href={link(step(1))} aria-label={view === "month" ? "Next month" : "Next week"} className="min-h-11 min-w-11" />
          <h2 className="ml-1 font-display text-xl font-medium text-fg" data-testid="calendar-title">{title}</h2>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="secondary" href={link(today)} className="min-h-11">Today</Button>
          <div className="flex gap-1 rounded-full bg-surface p-1 shadow-card" role="group" aria-label="View">
            {(["month", "week"] as const).map((v) => (
              <a key={v} href={link(anchor, v)} aria-current={v === view ? "page" : undefined}
                className={cn("flex h-9 items-center rounded-full px-3.5 text-sm font-semibold max-lg:h-11", v === view ? "bg-ink text-ink-fg" : "text-muted hover:bg-subtle hover:text-fg")}>
                {v === "month" ? "Month" : "Week"}
              </a>
            ))}
          </div>
        </div>
      </div>
      <CalendarBoard slug={slug} view={view} days={days} monthKey={monthKey} today={today} items={items}
        campaigns={campaigns.filter((c) => c.status !== "archived").map((c) => ({ value: c.id, label: c.name }))} assets={assets} canEdit={canEdit} />
    </Screen>
  );
};

export const planPages: Record<string, PageRenderer> = {
  "": overviewPage,
  plan: planPage,
  campaigns: campaignsPage,
  calendar: calendarPage,
};
