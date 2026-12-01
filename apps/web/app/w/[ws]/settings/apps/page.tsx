import { requireActor, installedModules, hasPermission, admin, HELD_EVENT_DAYS } from "@/lib/one";
import { Button, Icon, PageHeader, EmptyState } from "@one/ui";
import { ModuleToggle } from "@/lib/ModuleToggle";

export const metadata = { title: "Apps" };

export default async function Apps({ params }: { params: Promise<{ ws: string }> }) {
  const { ws } = await params;
  const actor = await requireActor(ws);
  if (!hasPermission(actor.permissions, "core.modules.manage")) return <EmptyState icon="lock" title="Only admins can change apps" />;
  const withSettings = new Set(admin.modulesWithSettings(actor).filter((m) => m.canEdit).map((m) => m.id));
  return (
    <div className="max-w-3xl">
      <PageHeader title="Apps" description={`Turn on what your business needs. Turning an app off hides it but keeps its data. New leads, contacts and opt-outs that arrive while an app is off are kept for ${HELD_EVENT_DAYS} days and handed to it when you turn it back on, for you to review; nothing is sent or billed automatically for them.`} />
      <ul className="divide-y divide-border overflow-hidden rounded-lg bg-surface p-1.5 shadow-card">
        {installedModules().map((m) => (
          <li key={m.id} className="flex items-center gap-3 px-4 py-4">
            <span className="grid h-9 w-9 shrink-0 place-items-center rounded-md bg-accent-soft text-accent"><Icon name={m.icon} size={18} /></span>
            <div className="min-w-0 flex-1">
              <p className="font-medium">{m.name}</p>
              <p className="text-muted">{m.description}</p>
              {withSettings.has(m.id) ? (
                <Button href={`/w/${ws}/settings/apps/${m.id}`} variant="ghost" size="sm" icon="sliders-horizontal" className="-ml-2 mt-1" aria-label={`${m.name} settings`}>Settings</Button>
              ) : null}
            </div>
            <ModuleToggle slug={ws} moduleId={m.id} name={m.name} active={actor.workspace.activeModules.includes(m.id)} />
          </li>
        ))}
      </ul>
    </div>
  );
}
