import Link from "next/link";
import { requireActor, hasPermission, workspaces, agentTeam, aiGateState, billing } from "@/lib/one";
import { Avatar, Badge, EmptyState, Field, Icon, Input, PageHeader, Select, Textarea, AI_COMING_TEXT, AI_ASK_LABEL } from "@one/ui";
import { ActionForm } from "@/lib/ActionForm";
import { Disclosure } from "@/lib/Disclosure";
import { AllowanceNote } from "@/lib/AllowanceNote";
import { createAgentAction } from "@/app/actions";

export const metadata = { title: "AI team" };

const ago = (d: Date | null) => {
  if (!d) return "No activity yet";
  const m = Math.round((Date.now() - d.getTime()) / 60000);
  return m < 1 ? "Active just now" : m < 60 ? `Active ${m} min ago` : m < 1440 ? `Active ${Math.round(m / 60)} h ago` : `Active ${Math.round(m / 1440)} d ago`;
};

export default async function AITeam({ params }: { params: Promise<{ ws: string }> }) {
  const { ws } = await params;
  const actor = await requireActor(ws);
  const canManage = hasPermission(actor.permissions, "core.agents.manage");
  const [team, roles, gate, asked] = await Promise.all([agentTeam.teamOf(actor.workspace.id), workspaces.rolesOf(actor.workspace.id), aiGateState(actor.workspace.id), billing.aiRequest(actor.workspace.id)]);
  const aiOn = gate.open || gate.reason === "daily_limit";
  const roleName = (id: string) => roles.find((r) => r.id === id)?.name ?? id;
  return (
    <div className="max-w-4xl space-y-6">
      <PageHeader title="AI team" description="Your AI teammates. Give each one a job, tell it what it should know, choose which apps it may use, and see everything it did." />
      {gate.reason === "daily_limit" ? <AllowanceNote ws={ws} /> : null}
      {!aiOn ? (
        <div role="note" data-testid="ai-team-upgrade" className="flex items-start gap-3 rounded-[16px] bg-accent-soft py-3 pl-4 pr-3">
          <Icon name="sparkles" size={18} className="mt-0.5 shrink-0 text-accent" />
          <div className="text-sm">
            <p className="font-medium text-fg">{AI_COMING_TEXT}</p>
            <p className="mt-0.5 text-muted">
              Every app stays free. You can set up AI teammates now; they start working once AI is on for this workspace.{" "}
              {asked
                ? <span className="font-medium text-fg">You asked on {asked.at.toLocaleDateString("en", { dateStyle: "medium", timeZone: "UTC" })}; we&apos;ll tell you here.</span>
                : <Link className="font-medium text-accent underline-offset-2 hover:underline" href={`/w/${ws}/settings/ai`}>{AI_ASK_LABEL}</Link>}
            </p>
          </div>
        </div>
      ) : null}
      {team.length ? (
        <ul className="divide-y divide-border overflow-hidden rounded-lg bg-surface p-1.5 shadow-card" data-testid="ai-team-list">
          {team.map((a) => (
            <li key={a.id}>
              <Link href={`/w/${ws}/agents/${a.id}`} className="flex min-h-[64px] items-center gap-3 rounded-md px-4 py-3 hover:bg-subtle focus-visible:outline-offset-[-2px]">
                <Avatar name={a.name} agent />
                <div className="min-w-0 flex-1">
                  <p className="flex flex-wrap items-center gap-2 font-medium">{a.name}{a.paused ? <Badge tone="warning">Paused</Badge> : gate.reason === "daily_limit" ? <Badge tone="warning">Out of AI today</Badge> : aiOn ? <Badge tone="success">Active</Badge> : <Badge>Waiting for AI</Badge>}</p>
                  <p className="break-words text-sm text-muted @sm/main:truncate">{a.description || "No job description yet"}</p>
                </div>
                <div className="hidden shrink-0 text-right text-sm @sm/main:block">
                  <p>{roleName(a.role_id)}</p>
                  <p className="text-muted">{ago(a.last_at)} · {a.tokens_30d ? `${a.tokens_30d.toLocaleString("en")} AI units (30 d)` : "No AI use (30 d)"}</p>
                </div>
                <Icon name="chevron-right" size={16} className="shrink-0 text-faint" />
              </Link>
            </li>
          ))}
        </ul>
      ) : (
        <EmptyState icon="bot" title="No AI teammates yet" description={canManage ? "Create one below: a sales assistant, a bookkeeper, a support helper." : "Ask an admin to add one."} />
      )}
      {canManage ? (
        // Folded behind one button once a team exists, so the form never outweighs the team list.
        <Disclosure initialOpen={team.length === 0} className="group rounded-lg bg-surface shadow-card" testId="ai-team-new" summary={
          <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 px-4 py-2.5 text-sm font-medium text-accent rounded-lg hover:bg-subtle [&::-webkit-details-marker]:hidden">
            <Icon name="plus" size={16} />New AI teammate
            <Icon name="chevron-down" size={16} className="ml-auto text-faint transition-transform group-open:rotate-180" />
          </summary>}>
          <div className="border-t border-border px-4 pb-4 pt-3">
          <p className="mb-3 text-sm text-muted">You can change everything later. It gets its own login key for this workspace&apos;s apps.</p>
          <ActionForm action={createAgentAction.bind(null, ws)} submitLabel="Create agent" inlineSuccess resetOnSuccess>
            <div className="grid gap-4 @sm/main:grid-cols-2">
              <Field label="Name" htmlFor="agent-name"><Input id="agent-name" name="name" required placeholder="Sales assistant" /></Field>
              <Field label="Role" htmlFor="agent-role" hint="Sets what it may see and change."><Select id="agent-role" name="role" defaultValue="member" options={roles.filter((r) => r.id !== "owner").map((r) => ({ value: r.id, label: r.name }))} /></Field>
            </div>
            <Field label="What it does" htmlFor="agent-desc"><Textarea id="agent-desc" name="description" rows={2} placeholder="Follows up on new deals and keeps contact details up to date." /></Field>
          </ActionForm>
          </div>
        </Disclosure>
      ) : (
        <p className="text-sm text-muted">Only people who manage AI agents can add or change them.</p>
      )}
    </div>
  );
}
