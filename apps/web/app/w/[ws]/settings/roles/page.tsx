import { requireActor, hasPermission, allPermissions, workspaces, installedModules } from "@/lib/one";
import { Card, PageHeader, EmptyState, Field, Input, Badge } from "@one/ui";
import { ActionForm } from "@/lib/ActionForm";
import { saveRoleAction } from "@/app/actions";

export const metadata = { title: "Roles" };

export default async function Roles({ params }: { params: Promise<{ ws: string }> }) {
  const { ws } = await params;
  const actor = await requireActor(ws);
  if (!hasPermission(actor.permissions, "core.roles.manage")) return <EmptyState icon="lock" title="Only admins can edit roles" />;
  const roles = await workspaces.rolesOf(actor.workspace.id);
  const active = new Set(actor.workspace.activeModules);
  const names = Object.fromEntries(installedModules().map((m) => [m.id, m.name]));
  const perms = allPermissions().filter((p) => p.key.startsWith("core.") || active.has(p.key.split(".")[0]!));
  const groups = [...new Set(perms.map((p) => p.key.split(".")[0]!))];
  const Grid = ({ granted }: { granted: string[] }) => (
    <div className="space-y-4">
      {groups.map((g) => (
        <fieldset key={g}>
          <legend className="mb-1.5 text-2xs font-semibold text-faint">{g === "core" ? "Workspace" : names[g] ?? g}</legend>
          <div className="grid gap-1.5 @sm/main:grid-cols-2">
            {perms.filter((p) => p.key.startsWith(`${g}.`)).map((p) => (
              <label key={p.key} className="flex items-center gap-2">
                <input type="checkbox" name="perm" value={p.key} defaultChecked={granted.includes("*") || granted.includes(p.key) || granted.includes(`${g}.*`)} className="accent-[rgb(var(--one-accent))]" />
                {p.label}
              </label>
            ))}
          </div>
        </fieldset>
      ))}
    </div>
  );
  return (
    <div className="max-w-3xl space-y-6">
      <PageHeader title="Roles" description="What each role can see and do. Owners can always do everything." />
      {roles.map((r) => (
        <Card key={r.id} title={r.name} actions={r.builtIn ? <Badge>Built-in</Badge> : <Badge tone="accent">Custom</Badge>}>
          {r.id === "owner" ? <p className="text-muted">Full access to everything, including billing and deleting the workspace.</p> : (
            <ActionForm action={saveRoleAction.bind(null, ws)} submitLabel={`Save ${r.name}`} variant="secondary">
              <input type="hidden" name="id" value={r.id} />
              <input type="hidden" name="name" value={r.name} />
              <Grid granted={r.permissions} />
            </ActionForm>
          )}
        </Card>
      ))}
      <Card title="New role">
        <ActionForm action={saveRoleAction.bind(null, ws)} submitLabel="Create role" resetOnSuccess>
          <Field label="Role name" htmlFor="role-name"><Input id="role-name" name="name" required placeholder="e.g. Sales rep" /></Field>
          <Grid granted={[]} />
        </ActionForm>
      </Card>
    </div>
  );
}
