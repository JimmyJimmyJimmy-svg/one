import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { PermissionDeniedError, AIGateClosedError } from "@one/contract";
import { requireActor, getModule, buildContext, hasPermission, heldEventCount } from "@/lib/one";
import { TurnOnApp } from "@/lib/TurnOnApp";
import { EmptyState, Button, AI_COMING_TEXT, AI_ASK_LABEL } from "@one/ui";

type Params = { ws: string; module: string; path?: string[] };

export async function generateMetadata({ params }: { params: Promise<Params> }): Promise<Metadata> {
  const p = await params;
  return { title: getModule(p.module)?.name ?? "Not found" };
}

export default async function ModuleMount({ params, searchParams }: { params: Promise<Params>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const p = await params;
  const mod = getModule(p.module);
  if (!mod) notFound();
  const actor = await requireActor(p.ws);
  if (!actor.workspace.activeModules.includes(mod.id)) {
    // A link into a turned-off app (notification, bookmark, shared link): say so, and let an admin turn it on here.
    const canManage = hasPermission(actor.permissions, "core.modules.manage");
    const held = canManage ? await heldEventCount(actor.workspace.id, mod.id) : 0;
    const waiting = held ? ` ${held} ${held === 1 ? "item" : "items"} arrived while it was off; you can review them after turning it on.` : "";
    return (
      <EmptyState icon={mod.icon} title={`${mod.name} is turned off`}
        description={canManage ? `This page is part of ${mod.name}. Turn it on to open it. Its data was kept.${waiting}` : `This page is part of ${mod.name}, which is turned off in this workspace. Ask an admin to turn it on.`}
        action={canManage ? <TurnOnApp slug={p.ws} moduleId={mod.id} name={mod.name} /> : <Button href={`/w/${p.ws}`} variant="secondary">Go to Home</Button>} />
    );
  }
  const ctx = buildContext(actor, mod.id);
  try {
    let path: string[];
    try { path = (p.path ?? []).map(decodeURIComponent); } catch { notFound(); }
    return await mod.page({ ctx, path, searchParams: await searchParams });
  } catch (e) {
    if (e instanceof PermissionDeniedError) return <EmptyState icon="lock" title="You don't have access" description="Ask an admin to give your role access to this page." />;
    if (e instanceof AIGateClosedError && e.reason === "daily_limit") return <EmptyState icon="sparkles" title="Today's AI allowance is used up" description={e.message} />;
    // Matched by name, not instanceof (fails across bundles; messaging 14:42Z); used-up allowance keeps the gate's text.
    if (e instanceof AIGateClosedError || (e instanceof Error && e.name === "AIGateClosedError")) {
      const limit = (e as { reason?: string }).reason === "daily_limit";
      return <EmptyState icon="sparkles" title={limit ? "Today's AI allowance is used up" : AI_COMING_TEXT} description={limit ? e.message : "Everything else stays free."} action={<Button href={`/w/${p.ws}/settings/ai`} variant="secondary">{limit ? "See AI usage" : AI_ASK_LABEL}</Button>} />;
    }
    throw e;
  }
}
