import Link from "next/link";
import { notFound } from "next/navigation";
import { requireActor, hasPermission, workspaces, agentTeam, buildContext, installedModules, aiGateState, agentCapabilityGroups, describeAuditAction, auditTarget } from "@/lib/one";
import type { AgentActivityItem } from "@one/contract";
import { Avatar, Badge, Card, Checkbox, Field, Icon, Input, PageHeader, Select, Textarea, AiComingNote } from "@one/ui";
import { ActionForm } from "@/lib/ActionForm";
import { FilePick } from "@/lib/FilePick";
import { AllowanceNote } from "@/lib/AllowanceNote";
import { AppsChooser, DeleteNoteButton, PauseButton } from "@/lib/AgentControls";
import { saveAgentAllAction, saveAgentNoteAction } from "@/app/actions";

export const metadata = { title: "AI teammate" };

const when = (d: Date | string) => new Date(d).toLocaleString("en", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }) + " UTC";
const ACTIVITY_MAX = 50; // messaging returns at most 50
const AUDIT_MAX = 100;
const PAGE = 8; // first entries shown; the rest open with "Show more" (long pages on phone; checker 7 MAJOR 6)

export default async function Teammate({ params }: { params: Promise<{ ws: string; id: string }> }) {
  const { ws, id } = await params;
  const actor = await requireActor(ws);
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const ctx = buildContext(actor, "core");
  const agent = await ctx.agents.context(id);
  if (!agent) notFound();
  const canManage = hasPermission(actor.permissions, "core.agents.manage");
  const chatOn = ctx.modules.isActive("messaging");
  const safe = async <T,>(p: () => Promise<T>, fallback: T): Promise<T> => { try { return await p(); } catch { return fallback; } };
  const [roles, team, audit, channels, activity, gate, groups] = await Promise.all([
    workspaces.rolesOf(actor.workspace.id),
    agentTeam.teamOf(actor.workspace.id),
    agentTeam.agentAudit(actor.workspace.id, id, AUDIT_MAX),
    chatOn ? safe(() => ctx.modules.call("messaging.agent_channels", { agentId: id }), null) : Promise.resolve(null),
    chatOn ? safe(() => ctx.modules.call("messaging.agent_activity", { agentId: id, limit: ACTIVITY_MAX }), null as AgentActivityItem[] | null) : Promise.resolve(null),
    aiGateState(actor.workspace.id),
    agentCapabilityGroups(actor.workspace, id),
  ]);
  const aiOn = gate.open || gate.reason === "daily_limit";
  const usedUp = gate.reason === "daily_limit";
  const row = team.find((t) => t.id === id);
  const apps = installedModules().filter((m) => actor.workspace.activeModules.includes(m.id)).map((m) => ({ id: m.id, name: m.name, description: m.description }));
  const ro = !canManage;
  const activityRow = (a: AgentActivityItem, i: number) => (
    <li key={i} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-2.5 text-sm">
      <span className="w-full shrink-0 whitespace-nowrap text-muted @sm/main:w-52">{when(a.at)}</span>
      <span className="min-w-0 flex-1">{a.conversation}{a.tools.length ? <span className="text-muted"> · used {a.tools.map((t) => t.replace(/^[a-z]+\./, "").replace(/_/g, " ")).join(", ")}</span> : null}</span>
      <Badge tone={a.status === "done" ? "success" : a.status === "failed" ? "danger" : "warning"}>{a.status === "waiting_confirmation" ? "Waiting for OK" : a.status === "running" ? "Working" : a.status === "done" ? "Done" : "Failed"}</Badge>
      <Link href={a.url} className="inline-flex min-h-10 items-center px-1 font-medium text-accent hover:underline">Open</Link>
    </li>
  );
  // Names and links the record when this person may see it.
  const auditRow = (a: (typeof audit)[number], i: number) => {
    const t = auditTarget(a, actor.permissions, actor.principal.id);
    return (
      <li key={i} className="grid gap-x-4 gap-y-0.5 py-2 text-sm @sm/main:grid-cols-[13rem_1fr_auto]">
        <span className="whitespace-nowrap text-muted">{when(a.at)}</span>
        <span className="min-w-0">{describeAuditAction(a.action, a.target_id)}{t ? <> · {t.url ? <Link href={t.url} className="font-medium text-accent hover:underline">{t.title}</Link> : <span className="font-medium">{t.title}</span>}</> : null}</span>
        <span className="text-muted">{apps.find((m) => m.id === a.module_id)?.name ?? (a.module_id === "core" ? "Workspace" : a.module_id)}</span>
      </li>
    );
  };
  return (
    <div className="max-w-4xl space-y-6">
      <Link href={`/w/${ws}/agents`} className="inline-flex h-10 items-center gap-1 text-sm text-muted hover:text-fg"><Icon name="arrow-left" size={14} />AI team</Link>
      <div className="flex flex-wrap items-start gap-4">
        <span className="mt-0.5 shrink-0 sm:mt-[5px]"><Avatar name={agent.name} agent size="md" /></span>
        <div className="min-w-0 flex-1">
          <PageHeader title={agent.name} description={agent.description || "No job description yet"} />
          <p className="mt-1 flex flex-wrap items-center gap-2 text-sm text-muted">
            {agent.paused ? <Badge tone="warning">Paused</Badge> : usedUp ? <Badge tone="warning">Out of AI today</Badge> : aiOn ? <Badge tone="success">Active</Badge> : <Badge>Waiting for AI</Badge>}
            <span>{roles.find((r) => r.id === row?.role_id)?.name ?? row?.role_id} role</span>
            {row ? <span className="whitespace-nowrap">{row.tokens_30d.toLocaleString("en")} AI units in 30 days</span> : null}
          </p>
        </div>
        {canManage ? <PauseButton slug={ws} agentId={id} name={agent.name} paused={agent.paused} /> : null}
      </div>

      {usedUp ? <AllowanceNote ws={ws} /> : null}
      {!aiOn ? <AiComingNote workspaceSlug={ws} className="flex flex-wrap items-center gap-x-1.5 rounded-[16px] bg-accent-soft py-3 pl-4 pr-3 text-sm text-fg" /> : null}

      <Card title="What it can do" description="Worked out from its role and the apps it may use.">
        <div data-testid="agent-capability">
          {groups && groups.length ? (
            <div className="grid gap-x-8 gap-y-4 @sm/main:grid-cols-2">
              {groups.map((g) => (
                <section key={g.app}>
                  <h3 className="text-sm font-medium">{g.app}</h3>
                  {g.items.length ? (
                    <ul className="mt-1 space-y-0.5 text-sm text-muted">{g.items.map((t) => <li key={t} className="flex gap-2"><Icon name="check" size={14} className="mt-[3px] shrink-0 text-success" />{t}</li>)}</ul>
                  ) : <p className="mt-1 text-sm text-muted">Nothing: its role has no access here.</p>}
                </section>
              ))}
            </div>
          ) : <p className="text-muted">It can't use any app yet. Choose its apps below.</p>}
        </div>
        {agent.paused ? <p className="mt-2 text-sm text-warning">Paused: it won't answer, run automations or use its login key until you resume it.</p> : null}
      </Card>

      {ro ? (
        <Card title="Settings">
          <dl className="grid gap-4 text-sm @sm/main:grid-cols-2">
            <div><dt className="font-medium">Apps it may use</dt><dd className="mt-0.5 text-muted">{agent.allowedModules === null ? "Every app that is turned on" : apps.filter((a) => agent.allowedModules!.includes(a.id)).map((a) => a.name).join(", ") || "None"}</dd></div>
            <div><dt className="font-medium">Channels</dt><dd className="mt-0.5 text-muted">{channels?.filter((c) => c.member).map((c) => `#${c.name}`).join(", ") || "Not in any channel"}</dd></div>
            <div className="@sm/main:col-span-2"><dt className="font-medium">Instructions</dt><dd className="mt-0.5 whitespace-pre-wrap text-muted">{agent.instructions || "None yet."}</dd></div>
          </dl>
          <p className="mt-4 text-sm text-muted">Only people who manage AI agents can change these.</p>
        </Card>
      ) : (
        // One form, one Save.
        <Card title="Settings" description="Its profile, the apps it may use, how it should work and where it takes part in chat.">
          <ActionForm action={saveAgentAllAction.bind(null, ws, id)} submitLabel="Save changes">
            <div className="grid gap-4 @sm/main:grid-cols-2">
              <Field label="Name" htmlFor="ag-name"><Input id="ag-name" name="name" defaultValue={agent.name} required /></Field>
              <Field label="Role" htmlFor="ag-role" hint="Sets which records it may see and change."><Select id="ag-role" name="role" defaultValue={row?.role_id} options={roles.filter((r) => r.id !== "owner").map((r) => ({ value: r.id, label: r.name }))} /></Field>
            </div>
            <Field label="Its job" htmlFor="ag-desc"><Textarea id="ag-desc" name="description" rows={2} defaultValue={agent.description} /></Field>
            <div role="group" aria-labelledby="ag-apps-h" className="space-y-2 border-t border-border pt-4">
              <div><h3 id="ag-apps-h" className="text-sm font-medium">Apps it may use</h3>
              <p className="mt-0.5 text-sm text-muted">It can&apos;t open, read or change anything in the others.</p></div>
              <AppsChooser apps={apps} allowed={agent.allowedModules} />
            </div>
            <div className="border-t border-border pt-4">
              <Field label="Instructions" htmlFor="ag-ins" hint="How it should work; it reads these every time. Up to 8,000 characters. For example: answer in a friendly, short way; never promise discounts; ask before changing a deal's value.">
                <Textarea id="ag-ins" name="instructions" rows={6} maxLength={8000} defaultValue={agent.instructions} />
              </Field>
            </div>
            <div role="group" aria-labelledby="ag-ch-h" className="space-y-2 border-t border-border pt-4">
              <h3 id="ag-ch-h" className="text-sm font-medium">Channels</h3>
              {!chatOn ? <p className="text-sm text-muted">Turn on Chat to add it to channels.</p>
                : channels === null ? <p className="text-sm text-muted">Channel choices aren&apos;t available yet.</p>
                : channels.length === 0 ? <p className="text-sm text-muted">No channels yet. Create one in Chat.</p>
                : (
                  <>
                    <input type="hidden" name="has_channels" value="1" />
                    <p className="-mt-1 text-sm text-muted">Where it takes part in chat. People can also message it directly.</p>
                    <ul className="grid gap-2 @sm/main:grid-cols-2" data-testid="agent-channels">
                      {channels.map((c) => (
                        <li key={c.id}>
                          <Checkbox name="channel" value={c.id} defaultChecked={c.member} disabled={!c.canManage} label={<span className="inline-flex items-baseline gap-0.5">{c.kind === "private" ? <span className="inline-flex w-3.5 shrink-0 justify-center self-center"><span className="sr-only">🔒 </span><Icon name="lock" size={13} className="text-muted" /></span> : <span className="inline-block w-3.5 shrink-0 text-center">#</span>}<span>{c.name} <span className="text-faint">· {c.memberCount}</span></span></span>} />
                          {c.member && !c.canManage ? <input type="hidden" name="channel" value={c.id} /> : null}
                        </li>
                      ))}
                    </ul>
                  </>
                )}
            </div>
          </ActionForm>
        </Card>
      )}

      <Card title="Knowledge" description="Facts it should know: prices, policies, how you work. Up to 20 notes.">
        {agent.knowledge.notes.length ? (
          <ul className="mb-4 divide-y divide-border rounded-[16px] bg-subtle" data-testid="agent-notes">
            {agent.knowledge.notes.map((n) => (
              <li key={n.id} className="flex items-start gap-3 px-3 py-2.5">
                <Icon name="notebook-pen" size={16} className="mt-1 shrink-0 text-faint" />
                <details className="min-w-0 flex-1">
                  <summary className="cursor-pointer font-medium">{n.title}</summary>
                  <p className="mt-1 whitespace-pre-wrap text-sm text-muted">{n.body}</p>
                </details>
                {canManage ? <DeleteNoteButton slug={ws} agentId={id} noteId={n.id} title={n.title} /> : null}
              </li>
            ))}
          </ul>
        ) : <p className="mb-4 text-muted">No notes yet.</p>}
        {canManage ? (
          <ActionForm action={saveAgentNoteAction.bind(null, ws, id)} submitLabel="Add note" resetOnSuccess variant="secondary">
            <Field label="Title" htmlFor="note-title"><Input id="note-title" name="title" placeholder="Price list 2026" /></Field>
            <Field label="Note" htmlFor="note-body"><Textarea id="note-body" name="body" rows={4} maxLength={4000} /></Field>
            <Field label="Or upload a text file" htmlFor="note-file" hint=".txt, .md or .csv, up to 4,000 characters. It becomes a note."><FilePick id="note-file" name="file" accept=".txt,.md,.markdown,.csv,text/plain,text/markdown,text/csv" label="Choose a text file" /></Field>
          </ActionForm>
        ) : null}
      </Card>

      <Card title="Activity" description="What it did, newest first.">
        {activity && activity.length ? (
          <>
            <ul className="divide-y divide-border" data-testid="agent-activity">{activity.slice(0, PAGE).map(activityRow)}</ul>
            <MoreRows rows={activity.slice(PAGE).map(activityRow)} />
            {activity.length >= ACTIVITY_MAX ? <p className="mt-2 text-sm text-muted">Showing the latest {ACTIVITY_MAX} conversations it worked in.</p> : null}
          </>
        ) : null}
        {audit.length ? (
          <>
            {activity && activity.length ? <p className="mt-4 text-sm font-medium">Changes it made</p> : null}
            <ul className="divide-y divide-border" data-testid="agent-audit">{audit.slice(0, PAGE).map(auditRow)}</ul>
            <MoreRows rows={audit.slice(PAGE).map(auditRow)} />
            {audit.length >= AUDIT_MAX ? <p className="mt-2 text-sm text-muted">Showing the latest {AUDIT_MAX} changes.</p> : null}
          </>
        ) : !activity?.length ? <p className="text-muted">Nothing yet.</p> : null}
      </Card>
    </div>
  );
}

function MoreRows({ rows }: { rows: React.ReactNode[] }) {
  if (!rows.length) return null;
  return (
    <details className="group">
      <summary className="inline-flex min-h-10 cursor-pointer list-none items-center gap-1 text-sm font-medium text-accent hover:underline">
        <span className="group-open:hidden">Show {rows.length} more</span><span className="hidden group-open:inline">Show fewer</span>
      </summary>
      <ul className="divide-y divide-border border-t border-border">{rows}</ul>
    </details>
  );
}

