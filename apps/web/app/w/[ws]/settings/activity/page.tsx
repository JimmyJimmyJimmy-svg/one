import Link from "next/link";
import { requireActor, hasPermission, workspaces, installedModules, describeAuditAction, auditTarget } from "@/lib/one";
import { PageHeader, EmptyState, Badge } from "@one/ui";

export const metadata = { title: "Activity" };

const when = (d: Date) => d.toLocaleString("en", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }) + " UTC";

export default async function Activity({ params }: { params: Promise<{ ws: string }> }) {
  const { ws } = await params;
  const actor = await requireActor(ws);
  if (!hasPermission(actor.permissions, "core.audit.view")) return <EmptyState icon="lock" title="Only admins can see the activity log" />;
  const rows = await workspaces.auditTrail(actor.workspace.id, 200);
  const appName = (id: string) => (id === "core" ? "Workspace" : installedModules().find((m) => m.id === id)?.name ?? id);
  return (
    <div className="max-w-4xl">
      <PageHeader title="Activity" description="Everything people and agents did in this workspace, newest first." />
      {rows.length === 0 ? <EmptyState icon="clock" title="Nothing yet" description="Changes people and agents make show up here." /> : (
        <ul className="divide-y divide-border overflow-hidden rounded-lg bg-surface p-1.5 shadow-card">
          {rows.map((r) => {
            const t = auditTarget(r, actor.permissions, actor.principal.id);
            return (
              <li key={r.id} className="grid gap-x-4 gap-y-0.5 px-4 py-2.5 text-sm @sm/main:grid-cols-[1fr_auto]">
                <p className="min-w-0">
                  <span className="font-medium">{r.actor ?? "System"}</span>
                  {r.actor_kind === "agent" ? <> <Badge tone="accent">Agent</Badge></> : null}
                  <span className="text-muted"> · {describeAuditAction(r.action, r.target_id)}</span>
                  {t ? <> · {t.url ? <Link href={t.url} className="font-medium text-accent hover:underline">{t.title}</Link> : <span className="font-medium">{t.title}</span>}</> : null}
                </p>
                <p className="text-xs text-muted @sm/main:text-right"><span className="whitespace-nowrap">{when(r.at)}</span> · {appName(r.module_id)}</p>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
