import { apiActor, canSeeHealth, healthSummaryText, workspaceHealth } from "@/lib/one";

/**
 * Business health as data (agent surface): session or agent bearer token, needs core.health.view.
 * ?fresh=1 recomputes. Same words as the page; AI teammates also get it as the core.business_health tool.
 */
export async function GET(req: Request, { params }: { params: Promise<{ ws: string }> }) {
  const { ws } = await params;
  const actor = await apiActor(req, ws);
  if (!actor) return Response.json({ error: "Unauthorized" }, { status: 401 });
  if (!canSeeHealth(actor)) return Response.json({ error: "Only people allowed to see business health can read this." }, { status: 403 });
  const h = await workspaceHealth(actor.workspace, { fresh: new URL(req.url).searchParams.get("fresh") === "1" });
  return Response.json({
    summary: healthSummaryText(h),
    period: h.period,
    bottleneck: h.bottleneck ? { area: h.bottleneck.key, sentence: h.bottleneck.sentence } : null,
    scores: h.cards.map((c) => ({ area: c.key, label: c.label, value: c.value, text: c.valueText, usualWeek: c.usual, change: c.trend, status: c.status, meaning: c.explain })),
    causing: h.drill.map((d) => ({ type: d.typeLabel, title: d.title, state: d.state, owner: d.owner, since: d.since, link: d.href })),
    byRecordType: h.byType,
    enoughData: h.enoughData,
    computedAt: h.computedAt,
  }, { headers: { "cache-control": "no-store" } });
}
