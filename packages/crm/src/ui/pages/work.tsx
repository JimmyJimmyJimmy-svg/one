/** Work: tasks, reports, and the small home-dashboard widget. */
import { Badge, Button, Card, EmptyState, Icon, PageHeader, Select } from "@one/ui";
import Link from "next/link";
import type { ReactNode } from "react";
import { board, listPipelines as listPipelinesRaw, listTasks } from "../../server/deals.ts";
import { reports } from "../../server/insights.ts";
import { listInbox } from "../../server/outreach.ts";
import { P } from "../../server/perm.ts";
import { Composer, TaskCheck } from "../client/a-record.tsx";
import { dateTime, money, personName } from "../format.ts";
import { LiveRefresh } from "../kit.tsx";
import { sp, type PageProps } from "../types.ts";
import type { ModuleContext } from "@one/contract";

const listPipelines = async (ctx: ModuleContext) => (await listPipelinesRaw(ctx)) as unknown as { id: string; name: string; stages: Record<string, any>[] }[];
import { isId } from "./people.tsx";

// ── Tasks ───────────────────────────────────────────────────────────────────────────────────────

export async function TasksPage({ ctx, searchParams }: PageProps) {
  const focus = typeof searchParams?.task === "string" ? searchParams.task : null;
  const ws = ctx.workspace.slug;
  const tasks = await listTasks(ctx, { mine: true, includeDone: true });
  const now = new Date();
  const endOfToday = new Date(now); endOfToday.setHours(23, 59, 59, 999);
  const startOfToday = new Date(now); startOfToday.setHours(0, 0, 0, 0);
  const groups: { key: string; title: string; tone: "danger" | "accent" | "neutral"; rows: typeof tasks }[] = [
    { key: "overdue", title: "Overdue", tone: "danger", rows: [] },
    { key: "today", title: "Today", tone: "accent", rows: [] },
    { key: "upcoming", title: "Upcoming", tone: "neutral", rows: [] },
    { key: "done", title: "Done", tone: "neutral", rows: [] },
  ];
  for (const t of tasks) {
    const due = t.due_at ? new Date(t.due_at) : null;
    const g = t.completed_at ? 3 : due && due < startOfToday ? 0 : due && due <= endOfToday ? 1 : 2;
    groups[g]!.rows.push(t);
  }
  groups[3]!.rows = groups[3]!.rows.sort((a, b) => new Date(b.completed_at).getTime() - new Date(a.completed_at).getTime()).slice(0, 20);
  const canAll = ctx.can(P.editAll);
  return (
    <>
      <LiveRefresh ws={ws} channels={["crm:records"]} />
      <PageHeader title="Tasks" breadcrumbs={[{ label: "CRM", href: ctx.href() }, { label: "Tasks" }]} description="Your follow-ups, by when they're due." />
      <div className="flex max-w-3xl flex-col gap-4">
        {ctx.can(P.edit) ? <Card title="New task"><Composer ws={ws} kinds={["task"]} /></Card> : null}
        {tasks.length === 0 ? <EmptyState icon="check-square" title="No tasks" description="Tasks you add here or on a deal or contact show up in this list." /> : null}
        {groups.filter((g) => g.rows.length).map((g) => (
          <Card key={g.key} title={g.title} actions={<Badge tone={g.tone}>{g.rows.length}</Badge>}>
            <ul className="flex flex-col">
              {g.rows.map((t) => {
                const who = t.contact_id ? personName({ first_name: t.first_name, last_name: t.last_name, email: t.contact_email }) : null;
                return (
                  <li key={t.id} id={`task-${t.id}`} aria-current={focus === t.id ? "true" : undefined}
                    className={`flex min-h-14 scroll-mt-24 items-start gap-3 border-b border-border py-3 first:pt-1 last:border-0 last:pb-1 ${focus === t.id ? "-mx-3 rounded-[16px] border-transparent bg-accent-soft px-3 !py-3" : ""}`}>
                    <span className="pt-0.5"><TaskCheck ws={ws} id={t.id} done={!!t.completed_at} label={t.subject ?? "Task"} disabled={t.assignee_id !== ctx.principal.id && !canAll} /></span>
                    <div className="min-w-0 flex-1">
                      <p className={`break-words text-sm ${t.completed_at ? "text-muted line-through decoration-faint" : "font-medium text-fg"}`}>{t.subject ?? "Task"}</p>
                      <div className="mt-0.5 flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted">
                        {t.due_at ? <span className={g.key === "overdue" ? "text-danger" : undefined}>{dateTime(t.due_at)}</span> : <span>No due date</span>}
                        {t.deal_id ? <Link className="hover:text-fg hover:underline" href={ctx.href("deals", t.deal_id)}>{t.deal_title}</Link> : null}
                        {who ? <Link className="hover:text-fg hover:underline" href={ctx.href("contacts", t.contact_id)}>{who}</Link> : null}
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          </Card>
        ))}
      </div>
    </>
  );
}

// ── Reports ─────────────────────────────────────────────────────────────────────────────────────

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-lg bg-surface p-5 shadow-card">
      <p className="text-xs text-muted">{label}</p>
      <p className="mt-1.5 font-display text-[22px] font-medium leading-[26px] tracking-[-0.03em] tabular-nums text-fg @lg/main:text-[28px] @lg/main:leading-[30px]">{value}</p>
      {hint ? <p className="mt-0.5 text-xs text-faint">{hint}</p> : null}
    </div>
  );
}

function Bars({ rows, empty }: { rows: { label: string; value: number; text: string; sub?: string }[]; empty: string }) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  if (!rows.length || rows.every((r) => r.value === 0)) return <p className="text-sm text-muted">{empty}</p>;
  return (
    <ul className="flex flex-col gap-3">
      {rows.map((r) => (
        <li key={r.label} className="flex flex-col gap-1">
          <div className="flex items-baseline justify-between gap-3 text-sm">
            <span className="min-w-0 truncate text-fg">{r.label}</span>
            <span className="shrink-0 tabular-nums text-muted">{r.text}{r.sub ? <span className="text-faint"> · {r.sub}</span> : null}</span>
          </div>
          <div className="h-2 overflow-hidden rounded-full bg-subtle" aria-hidden="true">
            <div className="h-full rounded-full bg-accent" style={{ width: `${(r.value / max) * 100}%` }} />
          </div>
        </li>
      ))}
    </ul>
  );
}

function Table({ head, rows, empty }: { head: string[]; rows: ReactNode[][]; empty: string }) {
  if (!rows.length) return <p className="text-sm text-muted">{empty}</p>;
  return (
    <div className="-mx-4 overflow-x-auto px-4">
      <table className="w-full min-w-max text-sm">
        <thead><tr className="text-left text-2xs text-faint">{head.map((h, i) => <th key={h} className={`pb-2 font-semibold ${i ? "pl-4 text-right" : ""}`}>{h}</th>)}</tr></thead>
        <tbody>{rows.map((r, i) => <tr key={i} className="border-t border-border">{r.map((c, j) => <td key={j} className={`py-3 ${j ? "pl-4 text-right tabular-nums text-muted" : "text-fg"}`}>{c}</td>)}</tr>)}</tbody>
      </table>
    </div>
  );
}

const pct = (v: number | null) => (v == null ? "—" : `${Math.round(v * 100)}%`);
const ACT_TYPES = [["call", "Calls"], ["meeting", "Meetings"], ["email", "Emails"], ["sms", "Texts"], ["note", "Notes"], ["task", "Tasks"]] as const;

export async function ReportsPage(props: PageProps) {
  const { ctx } = props;
  if (!ctx.can(P.reports)) return <EmptyState icon="lock" title="You can't see reports" description="Ask an admin for access." />;
  const daysRaw = Number(sp(props, "days") ?? 90);
  const days = [30, 90, 365].includes(daysRaw) ? daysRaw : 90;
  const want = sp(props, "pipeline");
  const pipelines = await listPipelines(ctx);
  const pipelineId = isId(want) && pipelines.some((p) => p.id === want) ? want : null;
  const r = await reports(ctx, { pipelineId, days });
  const stageById = new Map(r.stages.map((s) => [s.id, s]));
  const openValue = r.pipelineValue.filter((t) => stageById.get(t.stageId)?.kind === "open");
  const totalOpen = openValue.reduce((n, t) => n + t.totalMinor, 0);
  const weighted = openValue.reduce((n, t) => n + t.weightedMinor, 0);
  const cycle = r.cycleDays == null ? "—" : `${Math.round(r.cycleDays)} days`;
  const activityRows = r.activities.map((a) => [a.name, ...ACT_TYPES.map(([k]) => String((a as Record<string, any>)[k] ?? 0))]);
  return (
    <>
      <PageHeader title="Reports" breadcrumbs={[{ label: "CRM", href: ctx.href() }, { label: "Reports" }]} description={`Last ${days} days`}
        actions={
          <form method="get" className="flex flex-wrap items-center gap-2">
            {pipelines.length > 1 ? <Select name="pipeline" aria-label="Pipeline" defaultValue={r.pipelineId} options={pipelines.map((p) => ({ value: p.id, label: p.name }))} className="w-40" /> : null}
            <Select name="days" aria-label="Period" defaultValue={String(days)} options={[{ value: "30", label: "Last 30 days" }, { value: "90", label: "Last 90 days" }, { value: "365", label: "Last 12 months" }]} className="w-40" />
            <Button type="submit" variant="secondary" size="md">Show</Button>
          </form>
        } />
      <div className="flex flex-col gap-4">
        <div className="grid grid-cols-2 gap-3 @lg/main:grid-cols-4 @lg/main:gap-4">
          <Stat label="Open pipeline" value={money(totalOpen, r.currency, { compact: true })} hint={`${money(weighted, r.currency, { compact: true })} likely`} />
          <Stat label="Win rate" value={pct(r.winRate)} hint="Of deals closed in this period" />
          <Stat label="Deals won" value={String(r.wonCount)} />
          <Stat label="Average time to win" value={cycle} />
        </div>
        <div className="grid gap-4 @lg/main:grid-cols-2">
          <Card title="Open pipeline by stage">
            <Bars empty="No open deals." rows={openValue.map((t) => ({ label: stageById.get(t.stageId)?.name ?? "", value: t.totalMinor, text: money(t.totalMinor, r.currency, { compact: true }), sub: `${t.count} ${t.count === 1 ? "deal" : "deals"}` }))} />
            {r.skippedCurrency ? <p className="mt-3 text-xs text-muted">{r.skippedCurrency} deal(s) in another currency aren't counted.</p> : null}
          </Card>
          <Card title="Stage conversion" description="Of the deals that reached a stage, how many moved further.">
            <Bars empty="No stage changes in this period." rows={r.conversion.filter((c) => stageById.get(c.stageId)?.kind === "open").map((c) => ({ label: stageById.get(c.stageId)?.name ?? "", value: c.rate ?? 0, text: pct(c.rate), sub: `${c.advanced} of ${c.reached}` }))} />
          </Card>
        </div>
        <Card title="Activity by person">
          <Table head={["Person", ...ACT_TYPES.map(([, l]) => l)]} rows={activityRows} empty="No activity logged in this period." />
        </Card>
        <Card title="Sequences">
          <Table head={["Sequence", "Added", "Sent", "Replied", "Bounced", "Unsubscribed"]} empty="No sequences yet."
            rows={r.sequences.map((s) => [<Link key="n" href={ctx.href("sequences", s.id)} className="hover:text-accent">{s.name}</Link>, s.enrolled, s.sent, `${s.replied}${s.enrolled ? ` (${Math.round((s.replied / s.enrolled) * 100)}%)` : ""}`, s.bounced, s.unsubscribed])} />
        </Card>
      </div>
    </>
  );
}

// ── Home widget ─────────────────────────────────────────────────────────────────────────────────

export async function HomeWidget({ ctx }: PageProps) {
  if (!ctx.can(P.view)) return null;
  const [b, tasks, inbox] = await Promise.all([board(ctx, null), listTasks(ctx, { mine: true }), listInbox(ctx, "open")]);
  const open = b.totals.stages.filter((t) => b.stages.find((s) => s.id === t.stageId)?.kind === "open");
  const value = open.reduce((n, t) => n + t.totalMinor, 0);
  const count = open.reduce((n, t) => n + t.count, 0);
  const end = new Date(); end.setHours(23, 59, 59, 999);
  const due = tasks.filter((t) => t.due_at && new Date(t.due_at) <= end).length;
  const items = [
    { href: ctx.href(), icon: "kanban-square", label: "Open deals", value: money(value, b.currency, { compact: true }), sub: `${count} ${count === 1 ? "deal" : "deals"}` },
    { href: ctx.href("tasks"), icon: "check-square", label: "Due today", value: String(due), sub: due ? "Incl. overdue" : "All clear" },
    { href: ctx.href("inbox"), icon: "inbox", label: "Replies", value: String(inbox.length), sub: inbox.length ? "Waiting for you" : "All caught up" },
  ];
  return (
    <ul className="grid grid-cols-2 gap-x-4 gap-y-5">
      {items.map((i, n) => (
        <li key={i.label} className={n === 0 ? "col-span-2" : undefined}>
          {/* Icon sits on the label line (not its own column) so labels fit one line in a half-width Home card at 1440
              (checker 9). Labels and subs wrap rather than cut (W4-2 M1: cut at 1280); short words keep them to one line. */}
          <Link href={i.href} title={`${i.label}: ${i.value}`} className="-m-2 flex min-w-0 flex-col gap-1 rounded-[16px] p-2 transition-colors hover:bg-subtle">
            <span className="flex min-w-0 items-start gap-1.5 text-xs leading-snug text-muted"><Icon name={i.icon} size={14} className="mt-0.5 shrink-0" /><span className="min-w-0 break-words">{i.label}</span></span>
            <span className={`block truncate font-display font-medium tabular-nums tracking-[-0.03em] text-fg ${n === 0 ? "text-[34px] leading-[38px]" : "text-[22px] leading-[26px]"}`}>{i.value}</span>
            <span className="block min-w-0 break-words text-xs leading-snug text-faint">{i.sub}</span>
          </Link>
        </li>
      ))}
    </ul>
  );
}
