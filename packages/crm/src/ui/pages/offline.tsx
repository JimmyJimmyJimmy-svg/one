/** "N items arrived while this app was off": what was applied and what was held back, with one-click review. */
import type { ModuleContext } from "@one/contract";
import { Badge, Card, EmptyState, PageHeader } from "@one/ui";
import Link from "next/link";
import { listOfflineItems, offlineSummary } from "../../server/offline.ts";
import { P } from "../../server/perm.ts";
import { dateTime, personName } from "../format.ts";
import { ApiButton } from "../kit.tsx";
import type { PageProps } from "../types.ts";

export async function OfflineBanner({ ctx }: { ctx: ModuleContext }) {
  const { open } = await offlineSummary(ctx);
  if (!open) return null;
  return (
    <div role="status" className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-[16px] bg-surface py-2.5 pl-4 pr-3 text-sm shadow-card">
      <span>{open} {open === 1 ? "item" : "items"} arrived while this app was off.</span>
      <Link href={ctx.href("offline")} className="font-medium text-accent underline-offset-2 hover:underline">Review</Link>
    </div>
  );
}

export async function OfflinePage({ ctx }: PageProps) {
  if (!ctx.can(P.viewAll)) return <EmptyState icon="circle-alert" title="Admins and teammates only" description="Ask an admin to review what arrived while the CRM was off." />;
  const items = await listOfflineItems(ctx);
  const open = items.filter((i) => !i.reviewed_at);
  return (
    <>
      <PageHeader title="While the CRM was off"
        description="New leads, contact changes, replies and unsubscribes were saved. Automations and scheduled sends did not run for them, so nothing went out late."
        breadcrumbs={[{ label: "CRM", href: ctx.href() }, { label: "Pipeline", href: ctx.href() }, { label: "While off" }]}
        actions={open.length ? <ApiButton ws={ctx.workspace.slug} path="offline" icon="list-checks" success="Marked as reviewed">Mark all reviewed</ApiButton> : undefined} />
      {items.length === 0 ? <EmptyState icon="circle-check" title="Nothing arrived while the CRM was off" /> : (
        <Card>
          <ul className="divide-y divide-border">
            {items.map((i) => (
              <li key={i.id} className="flex min-h-14 flex-wrap items-center justify-between gap-2 py-3 text-sm">
                <span className="min-w-0">
                  <span className="block">{i.summary}</span>
                  <span className="block text-xs text-muted">
                    {dateTime(i.arrived_at)}
                    {i.contact_id && (i.email || i.first_name || i.last_name) ? <> · <Link className="underline-offset-2 hover:underline" href={ctx.href("contacts", i.contact_id)}>{personName(i)}</Link></> : null}
                    {i.deal_id && i.deal_title ? <> · <Link className="underline-offset-2 hover:underline" href={ctx.href("deals", i.deal_id)}>{i.deal_title}</Link></> : null}
                  </span>
                </span>
                <span className="flex gap-1">
                  {i.skipped_actions ? <Badge tone="warning">Not run</Badge> : <Badge tone="success">Saved</Badge>}
                  {i.reviewed_at ? <Badge tone="neutral">Reviewed</Badge> : null}
                </span>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </>
  );
}
