/**
 * @one/integrations — connect a workspace's existing tools and files to One.
 * Registered by core behind ONE_INTEGRATIONS=1. Routes:
 *   ""                      catalogue (the one place for integrations, incl. the Telegram bot)
 *   connect/<provider>[/done/<flags>]   connect flow (key form or sign-in) and the return from sign-in
 *   connections/<id>        one connection: health, what syncs, history, disconnect
 *   review                  differences between One and a connected tool, to settle
 *   import[/<importId>]     CSV / Excel import and export
 *   developers              webhooks out, inbound addresses, Zapier / Make
 */
import { defineModule, type AttentionItem, type ModuleContext, type ModulePageProps } from "@one/contract";
import { PageHeader } from "@one/ui";
import { Catalogue } from "./ui/Catalogue.tsx";
import { pageJob, scheduleJob } from "./server/jobs.ts";
import { handleInboundHook } from "./webhooks/inbound.ts";
import { deliverJob, webhookSubscriptions } from "./webhooks/delivery.ts";
import { api } from "./server/api.ts";
import { mockPublicApi } from "./server/mockhost.ts";
import { listConnections, P, visibleConflictCount, type ConnectionView } from "./server/service.ts";
import type { IntPageProps } from "./ui/props.ts";
import { ConnectPage } from "./ui/connect/ConnectPage.tsx";
import { ConnectionPage } from "./ui/connect/ConnectionPage.tsx";
import { ReviewPage } from "./ui/connect/ReviewPage.tsx";
import { FilesPage } from "./ui/files/FilesPage.tsx";
import { ImportPage } from "./ui/files/ImportPage.tsx";
import { DevelopersPage } from "./ui/files/DevelopersPage.tsx";
import { cardStatus, telegramCard } from "./ui/connect/card.ts";


async function Page({ ctx, path, searchParams }: ModulePageProps) {
  const base = ctx.href();
  const ws = ctx.workspace.slug;
  const [first, ...rest] = path;
  const props: IntPageProps = { ctx, base, ws, rest, searchParams };
  if (first === "connect") return <ConnectPage {...props} />;
  if (first === "connections") return <ConnectionPage {...props} />;
  if (first === "review") return <ReviewPage {...props} />;
  if (first === "import") return rest[0] ? <ImportPage {...props} /> : <FilesPage {...props} />;
  if (first === "developers") return <DevelopersPage {...props} />;
  const [connections, tg] = await Promise.all([
    ctx.can(P.view) ? listConnections(ctx) : Promise.resolve([] as ConnectionView[]),
    // Contract 1.3.8: the workspace Telegram bot shows as a normal card (core keeps the token).
    ctx.integrations.telegram.status().catch(() => null),
  ]);
  // One card per provider: the first connection that needs attention wins, else the first one.
  const byProvider = new Map<string, ConnectionView>();
  for (const c of connections) { const cur = byProvider.get(c.provider); if (!cur || (c.status === "needs_attention" && cur.status !== "needs_attention")) byProvider.set(c.provider, c); }
  return (
    <div className="w-full">
      <PageHeader title="Integrations" description="Connect the tools you already use. Your data comes into One, and stays yours." />
      <Catalogue base={base} connections={[...[...byProvider.values()].map((c) => cardStatus(c, base)), ...(tg?.connected ? [telegramCard(tg.botUsername, base)] : [])]}
        canManage={ctx.can(P.manage)} canEditBot={tg?.canEdit ?? false} />
    </div>
  );
}

/** Open differences on kinds of record this person can see (same filter as the review list). */
async function openConflicts(ctx: ModuleContext): Promise<number> {
  const [rows, types] = await Promise.all([
    ctx.db.tx((sql) => sql<{ record_ref: string; n: number }>`select record_ref, count(*)::int as n from one_integrations.conflicts where workspace_id = one.current_workspace_id() and status = 'open' group by record_ref`),
    ctx.records.types(),
  ]);
  return visibleConflictCount(rows, types);
}

export default defineModule({
  id: "integrations",
  name: "Integrations",
  description: "Connect your existing tools and bring in data from files.",
  icon: "link",
  nav: [
    { label: "All integrations", path: "", icon: "layout-grid" },
    { label: "Needs review", path: "review", icon: "list-checks", permission: P.view },
    { label: "Import and export", path: "import", icon: "upload", permission: P.import },
    { label: "Developers", path: "developers", icon: "code", permission: P.manage },
  ],
  permissions: [
    // Connecting and disconnecting uses core's "core.integrations.manage" (contract 1.3.0).
    { key: "integrations.status.view", label: "See connected tools and their status", defaultRoles: ["admin", "member"] },
    { key: "integrations.files.import", label: "Import records from files", defaultRoles: ["admin", "member"] },
    { key: "integrations.files.export", label: "Download records as spreadsheets", defaultRoles: ["admin", "member"] },
  ],
  jobs: [scheduleJob, pageJob, deliverJob],
  events: { emits: ["integrations.sync.completed", "integrations.connection.needs_attention"], consumes: webhookSubscriptions },
  api,
  async publicApi(req, { ctx, path }) {
    if (path[0] === "hooks" && path[1] && path.length === 2) return handleInboundHook(req, ctx, path[1]);
    if (path[0] === "mock") return mockPublicApi(req, ctx, path.slice(1));
    return new Response(JSON.stringify({ ok: false, message: "Unknown address." }), { status: 404, headers: { "content-type": "application/json" } });
  },
  async navBadges(ctx) {
    if (!ctx.can(P.view)) return {} as Record<string, number>;
    return { review: await openConflicts(ctx) } as Record<string, number>;
  },
  /** Admins: connections that stopped, and differences waiting to be settled. */
  async attention(ctx): Promise<AttentionItem[]> {
    if (!ctx.can(P.manage)) return [];
    const base = ctx.href();
    const items: AttentionItem[] = [];
    for (const c of (await listConnections(ctx)).filter((x) => x.status === "needs_attention").slice(0, 5)) {
      items.push({ id: `connection:${c.id}`, kind: "approval", title: `${c.providerName} stopped syncing`, detail: c.statusReason, href: `${base}/connections/${c.id}`, action: { label: "Fix" } });
    }
    const n = await openConflicts(ctx);
    if (n > 0) items.push({ id: "conflicts", kind: "approval", title: `${n} difference${n === 1 ? "" : "s"} between One and your connected tools`, detail: "Choose which value to keep.", href: `${base}/review`, action: { label: "Review" } });
    return items;
  },
  page: Page,
});
