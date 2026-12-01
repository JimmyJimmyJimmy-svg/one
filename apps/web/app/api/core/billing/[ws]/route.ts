import { aiBilling, apiActor, dollars, dollarsNano, hasPermission, markupPercentText } from "@/lib/one";

export const dynamic = "force-dynamic";

/**
 * GET /api/core/billing/<workspace> — this month's AI cost, the spend limit, card status and recent invoices.
 * For people (session cookie) and AI teammates (Authorization: Bearer <agent token>); any member may read the totals;
 * card details and use per person only for admins (core.modules.manage).
 * Amounts: *_cents are integer cents; *_nano are integer nano-dollars (1e-9 USD), exact.
 */
export async function GET(req: Request, { params }: { params: Promise<{ ws: string }> }) {
  const { ws } = await params;
  const actor = await apiActor(req, ws);
  if (!actor) return Response.json({ error: "Not signed in or not a member" }, { status: 401 });
  const s = await aiBilling.summary(actor.workspace.id);
  const admin = hasPermission(actor.permissions, "core.modules.manage");
  return Response.json({
    paid_ai_available: s.available,
    mode: s.mode,
    price_rule: markupPercentText(s.markupBp) === "0%" ? "AI is billed at the AI provider's price."
      : `AI is billed at the AI provider's price plus ${markupPercentText(s.markupBp)}.`,
    card: admin && s.card ? { brand: s.card.brand, last4: s.card.last4 } : null,
    has_card: !!s.card,
    status: s.status,
    period: s.period,
    month_to_date: { billed_nano: s.monthBilledNano, text: dollarsNano(s.monthBilledNano) },
    spend_limit: { cents: s.limitCents, text: dollars(s.limitCents), set_cents: s.limitSetCents },
    by_app: s.byApp.map((a) => ({ app: a.app, name: a.name, billed_nano: a.billedNano, calls: a.calls })),
    by_person: !admin ? null : s.byPerson.map((p) => ({ principal_id: p.principalId, name: p.member ? p.name : null, kind: p.kind, billed_nano: p.billedNano })),
    invoices: s.invoices.map((i) => ({ period: i.period, status: i.status, amount_cents: i.amountCents })),
  });
}
