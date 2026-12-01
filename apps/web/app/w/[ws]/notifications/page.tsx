import Link from "next/link";
import { revalidatePath } from "next/cache";
import { getModule, requireActor, privilegedSql } from "@/lib/one";
import { Button, EmptyState, PageHeader } from "@one/ui";
import { InlineText } from "@/lib/InlineText";

export const metadata = { title: "Notifications" };

/** U14 N-K3: same meta as the notifications pane: "Nov 29, 2:28 PM · CRM" (year only for other years). */
function metaLine(d: Date, moduleId: string | null): string {
  const sameYear = d.getFullYear() === new Date().getFullYear();
  const when = d.toLocaleString("en", { month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }), hour: "numeric", minute: "2-digit" });
  const app = moduleId ? getModule(moduleId)?.name : null;
  return app ? `${when} · ${app}` : when;
}

export default async function Notifications({ params }: { params: Promise<{ ws: string }> }) {
  const { ws } = await params;
  const actor = await requireActor(ws);
  const rows = await privilegedSql()<{ id: string; title: string; body: string | null; link: string | null; read_at: Date | null; created_at: Date; module_id: string | null }[]>`
    select id, title, body, link, read_at, created_at, module_id from one.notifications
    where workspace_id = ${actor.workspace.id} and recipient_id = ${actor.principal.id} order by created_at desc limit 100`;
  async function markAll() {
    "use server";
    const a = await requireActor(ws);
    await privilegedSql()`update one.notifications set read_at = now() where workspace_id = ${a.workspace.id} and recipient_id = ${a.principal.id} and read_at is null`;
    revalidatePath(`/w/${ws}`, "layout");
  }
  return (
    <div className="max-w-3xl">
      <PageHeader title="Notifications" actions={rows.some((r) => !r.read_at) ? <form action={markAll}><Button variant="secondary" type="submit">Mark all read</Button></form> : undefined} />
      {rows.length === 0 ? (
        <EmptyState icon="bell" title="You're all caught up" description="Mentions, assignments and alerts from your apps show up here." />
      ) : (
        <ul className="rounded-lg bg-surface p-1.5 shadow-card">
          {rows.map((n) => (
            <li key={n.id} className="flex gap-3 rounded-md px-3.5 py-3 [&+&]:mt-0.5">
              <span className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${n.read_at ? "bg-transparent" : "bg-accent"}`} aria-label={n.read_at ? undefined : "Unread"} />
              <div className="min-w-0 flex-1">
                {n.link ? <Link href={n.link} className="font-medium hover:text-accent"><InlineText text={n.title} /></Link> : <p className="font-medium"><InlineText text={n.title} /></p>}
                {n.body ? <p className="text-muted"><InlineText text={n.body} /></p> : null}
                <p className="mt-0.5 text-2xs text-faint">{metaLine(n.created_at, n.module_id)}</p>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
