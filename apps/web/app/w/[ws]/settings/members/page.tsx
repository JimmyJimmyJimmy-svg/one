import { requireActor, hasPermission, membersOf, workspaces } from "@/lib/one";
import { Card, Field, Input, PageHeader, Select, Button } from "@one/ui";
import { ActionForm } from "@/lib/ActionForm";
import { MemberRow } from "@/lib/MemberRow";
import { inviteAction, revokeInviteAction } from "@/app/actions";

export const metadata = { title: "Members" };

export default async function Members({ params }: { params: Promise<{ ws: string }> }) {
  const { ws } = await params;
  const actor = await requireActor(ws);
  const canManage = hasPermission(actor.permissions, "core.members.manage");
  const [members, roles, invites, systemId] = await Promise.all([membersOf(actor.workspace.id, { emails: hasPermission(actor.permissions, "core.members.contact") }), workspaces.rolesOf(actor.workspace.id), canManage ? workspaces.pendingInvites(actor.workspace.id) : Promise.resolve([]), workspaces.systemAgentId(actor.workspace.id)]);
  const ownerOnly = (roleId: string) => roleId === "owner" && actor.roleId !== "owner";
  const roleOpts = roles.filter((r) => r.id !== "owner" || actor.roleId === "owner").map((r) => ({ id: r.id, name: r.name }));
  return (
    <div className="max-w-3xl space-y-6">
      <PageHeader title="Members" description="People and AI agents in this workspace." />
      {canManage ? (
        <Card title="Invite someone">
          <ActionForm action={inviteAction.bind(null, ws)} submitLabel="Send invite" resetOnSuccess inlineSuccess className="grid gap-3 @sm/main:grid-cols-[1fr_160px_auto] @sm/main:items-end">
            <Field label="Email" htmlFor="invite-email"><Input id="invite-email" name="email" type="email" required placeholder="name@example.com" /></Field>
            <Field label="Role" htmlFor="invite-role"><Select id="invite-role" name="role" defaultValue="member" options={roleOpts.map((r) => ({ value: r.id, label: r.name }))} /></Field>
          </ActionForm>
        </Card>
      ) : null}
      <ul className="divide-y divide-border overflow-hidden rounded-lg bg-surface p-1.5 shadow-card" aria-label="Members">
        {members.map((m) => (
          <MemberRow key={m.principal.id} slug={ws} roles={roleOpts} canManage={canManage && m.principal.id !== actor.principal.id && m.principal.id !== systemId && !ownerOnly(m.roleId)} isSelf={m.principal.id === actor.principal.id}
            m={{ id: m.principal.id, name: m.principal.name, email: m.principal.email, kind: m.principal.kind, roleId: m.roleId, system: m.principal.id === systemId }} />
        ))}
      </ul>
      {invites.length ? (
        <Card title="Pending invites">
          <ul className="divide-y divide-border">
            {invites.map((i) => (
              <li key={i.id} className="flex items-center justify-between gap-3 py-2">
                <span className="truncate">{i.email} <span className="text-faint">· {i.role_id}</span></span>
                <form action={revokeInviteAction.bind(null, ws, i.id)}><Button variant="ghost" size="sm" type="submit">Revoke</Button></form>
              </li>
            ))}
          </ul>
        </Card>
      ) : null}
    </div>
  );
}
