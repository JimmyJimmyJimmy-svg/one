import { aiComingText, Badge, Button, Card, EmptyState, NotFoundState, PageHeader } from "@one/ui";
import Link from "next/link";
import { getAutomation, listAutomations } from "../../server/automations.ts";
import { listPipelines } from "../../server/deals.ts";
import { AUTOMATION_TRIGGERS } from "../../server/events.ts";
import { listSequences } from "../../server/outreach.ts";
import { aiState, P } from "../../server/perm.ts";
import { AI_DAILY_LIMIT_TEXT } from "../ai-note.tsx";
import type { Row } from "../../server/records.ts";
import { AutomationBuilder, AutomationToggle, ClampText, type AutomationInit } from "../client/b-automation.tsx";
import { dateTime, label, rel, STATUS_TONE } from "../format.ts";
import { ApiButton } from "../kit.tsx";
import type { PageProps } from "../types.ts";
import { loadOrNull } from "./outreach.tsx";

const TRIGGER_LABEL = Object.fromEntries(AUTOMATION_TRIGGERS.map((t) => [t.event, t.label])) as Record<string, string>;
const ACTION_LABEL: Record<string, string> = {
  create_task: "Created a task", enroll_sequence: "Added to a sequence", move_stage: "Moved the deal", add_note: "Added a note",
  send_notification: "Sent a notification", update_field: "Updated a field", assign_owner: "Changed the owner", ask_assistant: "Asked the assistant",
  message_agent: "Agent step",
};
const STALE_PENDING_MS = 10 * 60_000;
/** Links from Chat are app paths; anything else (other scheme, other host) is not rendered as a link. */
const appPath = (u: unknown): string | null => typeof u === "string" && /^\/(?!\/)/.test(u) && !/[\\\s]/.test(u) ? u : null;
type Tone = "neutral" | "success" | "danger" | "warning";

/** Short badge + the reason on its own wrapping line (badges never wrap). */
function sendLine(m: Row): { badge: string; tone: Tone; reason: string | null } {
  const why = String(m.status_message ?? "");
  switch (m.status) {
    case "sent": return { badge: "Sent", tone: "success", reason: null };
    case "pending": return Date.now() - Date.parse(m.created_at) > STALE_PENDING_MS
      ? { badge: "Not confirmed", tone: "warning", reason: "We couldn't confirm it reached the agent. It is sent again if this automation is triggered again by the same change." }
      : { badge: "Sending", tone: "neutral", reason: null };
    // Used-up daily allowance: messaging's own reason. Otherwise the workspace has no AI: the platform's one wording
    // (checker 9 MAJOR 5; also rows written before messaging sent a reason, which read "skipped: AI is off").
    case "ai_off": {
      const r = why.replace(/^skipped: /i, "").trim();
      const limit = /allowance|daily.?limit|00:00 UTC/i.test(r);
      return { badge: "Skipped", tone: "neutral", reason: limit ? cap(r) + (/[.!?]$/.test(r) ? "" : ".") : aiComingText("Messaging an agent") };
    }
    case "chat_off": return { badge: "Skipped", tone: "neutral", reason: "Chat is turned off for this workspace." };
    case "paused": return { badge: "Skipped", tone: "neutral", reason: `${m.agent_name} is paused.` };
    case "loop_refused": return { badge: "Skipped", tone: "neutral", reason: cap(why.replace(/^(skipped|not sent): /i, "")) || "Not sent, so agents don't set each other off in a loop." };
    default: return { badge: "Couldn't send", tone: "danger", reason: /unexpected answer/.test(why) ? "Chat gave an answer we didn't expect. Try again later." : cap(why.replace(/^failed: /, "")) || null };
  }
}
function replyLine(m: Row): { badge: string; tone: Tone } {
  switch (m.reply_status) {
    case "done": return { badge: "Replied", tone: "success" };
    case "failed": return { badge: "Couldn't finish", tone: "danger" };
    case "waiting_confirmation": return { badge: "Waiting for confirmation", tone: "warning" };
    default: return { badge: "Reply received", tone: "neutral" };
  }
}
/** "message_agent: skipped (why)" -> "Agent step skipped (why)"; other "<type>: ..." lines read as words. */
function actionText(x: string): string {
  const [type, rest] = x.split(/: (.*)/s) as [string, string | undefined];
  const name = type === "message_agent" ? "Agent step" : cap(type.replace(/_/g, " "));
  return rest ? `${name} ${rest}` : name;
}
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

const linkCls = "text-xs font-medium text-accent underline-offset-2 hover:underline";
function AgentMessages({ items }: { items: Row[] }) {
  return (
    <ul className="mt-1 flex w-full min-w-0 flex-col gap-2">
      {items.map((m) => {
        const s = sendLine(m);
        const reply = m.reply_status ? replyLine(m) : null;
        const thread = appPath(m.url), replyUrl = appPath(m.reply_url);
        return (
          <li key={m.id} data-testid="agent-message" className="min-w-0 rounded-[16px] bg-subtle px-4 py-3 text-sm">
            <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="min-w-0 break-words font-medium text-fg">Message to {m.agent_name}</span>
              <Badge tone={s.tone}>{s.badge}</Badge>
              {thread ? <Link className={linkCls} href={thread}>Open thread</Link> : null}
            </p>
            {s.reason ? <p className="mt-0.5 break-words text-xs text-muted">{s.reason}</p> : null}
            <ClampText text={String(m.text ?? "")} className="mt-1 text-muted" />
            {reply ? (
              <div data-testid="agent-reply" className="mt-2 min-w-0 border-l-2 border-border pl-3">
                <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="min-w-0 break-words font-medium text-fg">{m.agent_name}</span>
                  <Badge tone={reply.tone}>{reply.badge}</Badge>
                  {replyUrl && replyUrl !== thread ? <Link className={linkCls} href={replyUrl}>Open reply</Link> : null}
                  <span className="text-xs tabular-nums text-muted">{dateTime(m.replied_at)}</span>
                </p>
                {m.reply_text ? <ClampText text={String(m.reply_text)} className="mt-1 text-fg" /> : null}
              </div>
            ) : m.status === "sent" ? <p className="mt-1 text-xs text-muted">Waiting for the reply.</p> : null}
          </li>
        );
      })}
    </ul>
  );
}

const lower = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);
function reasonText(r: string): string {
  const m = /^condition (\d+) not met/.exec(r);
  if (m) return `Condition ${m[1]} wasn't met`;
  if (r.startsWith("loop_guard")) return "Skipped so automations don't trigger each other in a loop";
  if (r.startsWith("permission denied")) return "Not allowed to do one of the actions";
  if (r.startsWith("ai_gate_closed")) return r.includes("daily_limit") ? AI_DAILY_LIMIT_TEXT.replace(/\.$/, "") : aiComingText("Writing help").replace(/\.$/, "");
  if (r.startsWith("no run_as")) return "No one to run it as";
  return r;
}

export async function AutomationsPage(p: PageProps) {
  const { ctx } = p;
  const rows = await listAutomations(ctx);
  const canManage = ctx.can(P.automations);
  return (
    <>
      <PageHeader title="Automations" breadcrumbs={[{ label: "CRM", href: ctx.href() }, { label: "Automations" }]} description="Repetitive steps the CRM does for you."
        actions={canManage ? <Button variant="primary" size="md" icon="plus" href={ctx.href("automations", "new")}>New automation</Button> : null} />
      {rows.length === 0 ? (
        <EmptyState icon="zap" title="No automations yet" description="For example: when a deal is won, create a task to send the invoice." />
      ) : (
        <ul className="divide-y divide-border overflow-hidden rounded-lg bg-surface p-1.5 shadow-card">
          {rows.map((a: Row) => (
            <li key={a.id} className="flex min-h-14 flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
              <Link href={ctx.href("automations", a.id)} className="min-w-0 flex-1 basis-56 hover:underline-offset-2">
                <span className="block truncate text-sm font-semibold text-fg hover:underline">{a.name}</span>
                <span className="block truncate text-xs text-muted">When {lower(TRIGGER_LABEL[a.trigger?.event] ?? "Something happens")}</span>
              </Link>
              <span className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs tabular-nums text-muted">
                <span>{a.last_run_at ? `Last run ${rel(a.last_run_at)}` : "Not run yet"}</span>
                <span><span className="font-medium text-fg">{a.succeeded}</span> done</span>
                {a.failed ? <span className="text-danger"><span className="font-medium">{a.failed}</span> failed</span> : null}
              </span>
              <AutomationToggle ws={ctx.workspace.slug} id={a.id} enabled={!!a.enabled} disabled={!canManage} />
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

export async function AutomationPage(p: PageProps) {
  const { ctx } = p;
  const id = p.path[1]!;
  const isNew = id === "new";
  const canManage = ctx.can(P.automations);
  // One wave: the automation (+ history) and the builder's pickers load together.
  const [data, pipelines, sequences, members, aiOn] = await Promise.all([
    isNew ? null : loadOrNull(id, () => getAutomation(ctx, id)), listPipelines(ctx), listSequences(ctx), ctx.members(),
    aiState(ctx, "crm.automation_ai_action"), // the workspace's AI gate: on, closed by plan, or today's allowance used up
  ]);
  if ((!isNew && !data) || (isNew && !canManage)) {
    return <NotFoundState as="h3" icon="circle-help" title="Automation not found" description="It may have been deleted, or you don't have access."
      action={<Button href={ctx.href("automations")} icon="arrow-left">Back</Button>} />;
  }
  const agents = members.filter((m) => m.principal.kind === "agent" && !m.principal.system)
    .map((m) => ({ value: m.principal.id, label: m.principal.name, paused: !!m.principal.paused }));
  const multi = pipelines.length > 1;
  const stages = pipelines.flatMap((pl: Row) => (pl.stages as Row[]).map((s) => ({ value: s.id as string, label: multi ? `${pl.name} · ${s.name}` : (s.name as string) })));
  const a = data?.automation;
  const init: AutomationInit = a
    ? { id: a.id, name: a.name, enabled: !!a.enabled, trigger: a.trigger ?? {}, conditions: a.conditions ?? [], actions: a.actions ?? [] }
    : { id: null, name: "", enabled: true, trigger: { event: "crm.deal.stage_changed" }, conditions: [], actions: [] };
  const runs = data?.runs ?? [];
  const ws = ctx.workspace.slug;

  return (
    <>
      <PageHeader title={a ? a.name : "New automation"} breadcrumbs={[{ label: "CRM", href: ctx.href() }, { label: "Automations", href: ctx.href("automations") }, { label: a ? a.name : "New" }]}
        actions={a && canManage ? (
          <ApiButton ws={ws} path={`automations/${a.id}`} method="DELETE" variant="secondary" size="md" icon="trash-2" then={ctx.href("automations")} success="Automation deleted"
            confirm={{ title: "Delete this automation?", description: "It stops running right away. Its history is deleted too.", confirmLabel: "Delete", danger: true }}>Delete</ApiButton>
        ) : null} />
      <div className="flex flex-col gap-4">
        <AutomationBuilder ws={ws} base={ctx.href()} init={init} readOnly={!canManage}
          triggers={AUTOMATION_TRIGGERS.map((t) => ({ value: t.event, label: t.label }))} stages={stages}
          sequences={sequences.map((s: Row) => ({ value: s.id, label: s.name }))} agents={agents} ai={aiOn} />
        {a ? (
          <Card title="History" description="The last 50 times this automation was checked.">
            {runs.length === 0 ? <p className="text-sm text-muted">It hasn't run yet.</p> : (
              <ul className="divide-y divide-border">
                {runs.map((r: Row) => {
                  const d = (r.detail ?? {}) as { reason?: string | null; actions?: string[] };
                  const what = d.actions?.length ? d.actions.map((x) => ACTION_LABEL[x] ?? actionText(x)).join(", ") : reasonText(d.reason ?? "");
                  return (
                    <li key={r.id} className="flex min-h-12 flex-wrap items-center gap-x-3 gap-y-1 py-3 text-sm first:pt-0 last:pb-0">
                      <Badge tone={STATUS_TONE[r.status] ?? "neutral"}>{label(r.status)}</Badge>
                      <span className="min-w-0 flex-1 basis-40 break-words text-fg">{what}</span>
                      <span className="text-xs tabular-nums text-muted">{dateTime(r.ran_at)}</span>
                      {Array.isArray(r.agent_messages) && r.agent_messages.length ? <AgentMessages items={r.agent_messages as Row[]} /> : null}
                    </li>
                  );
                })}
              </ul>
            )}
          </Card>
        ) : null}
      </div>
    </>
  );
}
