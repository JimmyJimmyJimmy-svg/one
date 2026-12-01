import { requireActor, installedModules, aiGateState, aiUsageToday, aiBilling, billing, hasPermission, CORE_AI_FEATURES, dollars, dollarsNano, markupPercentText } from "@/lib/one";
import { Badge, Card, PageHeader, Icon, Field, Input } from "@one/ui";
import { ActionForm } from "@/lib/ActionForm";
import { requestAiAction } from "@/app/actions";
import { addCardAction, removeCardAction, setLimitAction } from "./actions";

export const metadata = { title: "AI" };

const fmt = (n: number) => n.toLocaleString("en");
const day = (d: Date) => d.toLocaleDateString("en", { dateStyle: "medium", timeZone: "UTC" });

/** Time until the next 00:00 UTC, e.g. "9 h 12 min". */
function untilReset(now = new Date()): string {
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  const m = Math.max(1, Math.round((next - now.getTime()) / 60000));
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

const CARD_BRAND: Record<string, string> = { visa: "Visa", mastercard: "Mastercard", amex: "American Express", discover: "Discover", jcb: "JCB", diners: "Diners Club", unionpay: "UnionPay" };
const INVOICE_STATUS: Record<string, { label: string; tone?: "success" | "warning" | "danger" }> = {
  paid: { label: "Paid", tone: "success" }, open: { label: "Being charged" }, pending: { label: "Being prepared" },
  failed: { label: "Not paid", tone: "danger" }, carried: { label: "Added to next month" },
};
/** Who used AI, in plain words (same rules as today's list below). */
const who = (r: { principalId: string | null; system: boolean; member: boolean; kind: "user" | "agent" | null; name: string | null }) =>
  !r.principalId || r.system ? "Automations" : !r.member ? (r.kind === "agent" ? "Removed AI teammate" : "Former member") : r.name ?? "Someone";

export default async function AI({ params, searchParams }: { params: Promise<{ ws: string }>; searchParams: Promise<{ card?: string; session_id?: string }> }) {
  const { ws } = await params;
  const sp = await searchParams;
  const actor = await requireActor(ws);
  const isAdmin = hasPermission(actor.permissions, "core.modules.manage");
  // Back from Stripe's card page: confirm with Stripe right away (the webhook does the same if this is too early).
  const returned = sp.card === "added" && sp.session_id ? await aiBilling.confirmCheckout(actor.workspace.id, sp.session_id).catch(() => "pending" as const) : null;
  const [gate, asked, askedPlan, usage, paid] = await Promise.all([aiGateState(actor.workspace.id), billing.aiRequest(actor.workspace.id), billing.aiRequest(actor.workspace.id, "plan"), aiUsageToday(actor.workspace.id), aiBilling.summary(actor.workspace.id)]);
  const people = usage.rows.filter((r) => r.source === "people");
  const on = gate.open || gate.reason === "daily_limit" || gate.reason === "spend_limit";
  const plus = markupPercentText(paid.markupBp); // "0%" = no markup (the default)
  const rule = plus === "0%" ? "AI is billed at the AI provider's price." : `AI is billed at the AI provider's price plus ${plus}.`;
  const showBilling = paid.available && (paid.mode === "card" || paid.status === "payment_failed" || paid.invoices.length > 0 || paid.monthBilledNano > 0);
  const spentPct = paid.limitCents ? Math.min(100, Math.floor((paid.monthBilledNano / (paid.limitCents * 10_000_000)) * 100)) : 0;
  const pct = gate.dailyCap ? Math.min(100, Math.round((gate.usedToday / gate.dailyCap) * 100)) : 100;
  // What AI adds, per app (the same idea can appear in two apps; grouping shows where each one lives).
  const groups = [
    { name: "Across the workspace", items: CORE_AI_FEATURES },
    ...installedModules().filter((m) => actor.workspace.activeModules.includes(m.id) && (m.ai?.length ?? 0) > 0).map((m) => ({ name: m.name, items: m.ai! })),
  ].filter((g) => g.items.length);
  return (
    <div className="max-w-3xl space-y-6">
      <PageHeader title="AI" description="Every app is free. AI assistants, AI teammates and AI automations are the one paid extra." />
      <Card>
        <div className="flex items-start gap-3">
          <span className="grid h-9 w-9 shrink-0 place-items-center rounded-md bg-accent-soft text-accent"><Icon name="sparkles" size={18} /></span>
          <div className="min-w-0 flex-1">
            <p className="flex flex-wrap items-center gap-2 font-medium">AI for {actor.workspace.name} {gate.reason === "daily_limit" ? <Badge tone="warning">Used up today</Badge> : gate.reason === "spend_limit" ? <Badge tone="warning">Monthly limit reached</Badge> : gate.reason === "payment_failed" ? <Badge tone="danger">Paused</Badge> : on ? <Badge tone="success">On</Badge> : <Badge>Off</Badge>}</p>
            {returned === "active" ? <p role="status" className="mt-2 rounded-md bg-success-soft px-3 py-2 text-sm text-success" data-testid="ai-card-added">Card added. AI is on for your team.</p> : null}
            {returned === "card_in_use" ? <p role="status" className="mt-2 rounded-md bg-warning-soft px-3 py-2 text-sm" data-testid="ai-card-in-use">This card already pays for AI on another workspace. Add a different card here.</p> : null}
            {returned === "not_card" ? <p role="status" className="mt-2 rounded-md bg-warning-soft px-3 py-2 text-sm" data-testid="ai-card-not-card">AI can only be paid by card for now, not through Link. Add a card by typing its number.</p> : null}
            {returned === "pending" ? <p role="status" className="mt-2 text-sm text-muted" data-testid="ai-card-pending">We&apos;re confirming your card with the card company. This page shows AI as on within a minute.</p> : null}
            {sp.card === "cancelled" ? <p className="mt-2 text-sm text-muted">No card was added.</p> : null}
            {on ? (
              <>
                <p className="mt-1 text-muted">{gate.reason === "spend_limit" ? "This month's spending limit is reached, so AI is paused until the 1st. An admin can raise the limit below." : "Your team can use AI drafting, research and AI teammates."}</p>
                <div className="mt-4" data-testid="ai-allowance">
                  <div className="flex flex-wrap justify-between gap-x-4 text-sm"><span className="font-medium">Today&apos;s allowance</span><span className="text-muted">{pct}% used</span></div>
                  <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-subtle" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} aria-label="AI allowance used today">
                    <div className={pct >= 100 ? "h-full bg-danger" : pct >= 80 ? "h-full bg-warning" : "h-full bg-accent"} style={{ width: `${pct}%` }} />
                  </div>
                  <p className="mt-2 text-sm text-muted" data-testid="ai-reset">
                    {gate.reason === "daily_limit" ? "Used up for today. " : ""}Resets every day at 00:00 UTC (in {untilReset()}).
                  </p>
                </div>
                <div className="mt-4 border-t border-border pt-3 text-sm" data-testid="ai-usage-today">
                  <p className="font-medium">Used today</p>
                  <p className="mt-0.5 text-muted">{fmt(gate.usedToday)} of {fmt(gate.dailyCap)} AI units.</p>
                  {people.length ? (
                    <ul className="mt-2 divide-y divide-border" aria-label="AI use today by person">
                      {people.slice(0, 8).map((r) => (
                        <li key={r.principalId ?? "none"} className="flex items-start justify-between gap-4 py-1.5">
                          {/* Names wrap instead of being cut off on a phone. */}
                          <span className="min-w-0 break-words">
                            {!r.principalId || r.system ? "Automations" : !r.member ? (r.kind === "agent" ? "Removed AI teammate" : "Former member") : r.name}
                            <span className="block text-xs text-muted">{!r.principalId || r.system ? "Runs your automations" : r.kind === "agent" ? "AI teammate" : "Person"}</span>
                          </span>
                          <span className="shrink-0 tabular-nums text-muted">{fmt(r.tokens)}</span>
                        </li>
                      ))}
                    </ul>
                  ) : <p className="mt-1 text-muted">{usage.testUsed > 0 ? "Nobody on your team has used AI yet today." : "Nobody has used AI yet today."}</p>}
                  {usage.testUsed > 0 ? (
                    <p className="mt-2 text-muted" data-testid="ai-usage-tests">
                      Automatic checks used {fmt(usage.testUsed)} of the {fmt(usage.testShare)} they may use each day; the rest is kept for your team.
                    </p>
                  ) : null}
                </div>
                <div className="mt-4 border-t border-border pt-3 text-sm" data-testid="ai-usage-30d">
                  <p className="font-medium">Last 30 days</p>
                  <p className="mt-0.5 text-muted">Your team: {fmt(usage.last30.people)} AI units.</p>
                  {usage.last30.test > 0 ? (
                    <p className="mt-0.5 text-muted" data-testid="ai-usage-30d-tests">Testing and automatic checks: {fmt(usage.last30.test)} AI units, shown apart from your team&apos;s use.</p>
                  ) : null}
                </div>
                {paid.mode === "card" ? null : <div className="mt-4 border-t border-border pt-3 text-sm" data-testid="ai-plan">
                  <p className="text-muted">{paid.mode === "included" ? "AI is included for this workspace at no charge, with a daily allowance." : "This workspace has AI with a daily allowance."} Plans can&apos;t be changed in the app yet; ask us and we&apos;ll get back to you.</p>
                  {askedPlan ? (
                    <p className="mt-2 flex items-center gap-2 font-medium text-fg"><Icon name="check" size={16} className="text-success" />You asked on {day(askedPlan.at)}. We&apos;ll be in touch about the plan.</p>
                  ) : isAdmin ? (
                    <div className="mt-2"><ActionForm action={requestAiAction.bind(null, ws, "plan")} submitLabel="Ask about the plan" inlineSuccess /></div>
                  ) : (
                    <p className="mt-2 text-muted">An admin of this workspace can ask about the plan.</p>
                  )}
                </div>}
              </>
            ) : paid.available ? (
              <div data-testid="ai-paid-off">
                {gate.reason === "payment_failed" ? (
                  <p className="mt-1 text-muted">AI is paused because the last AI bill could not be charged. Your apps keep working. Add a new card to pay the bill and turn AI back on.</p>
                ) : (
                  <p className="mt-1 text-muted">Turn on AI by adding a card. {rule} You pay once a month for what your team used, and you set a monthly limit. Every app stays free.</p>
                )}
                {isAdmin ? (
                  <div className="mt-3"><ActionForm action={addCardAction.bind(null, ws)} submitLabel={gate.reason === "payment_failed" ? "Add a new card" : "Add a card"} /></div>
                ) : (
                  <p className="mt-3 text-sm text-muted">Ask an admin of this workspace to add a card.</p>
                )}
              </div>
            ) : (
              <div data-testid="ai-request">
                <p className="mt-1 text-muted">AI is not turned on for this workspace. Every app stays free.</p>
                {asked ? (
                  <p className="mt-3 flex items-center gap-2 text-sm font-medium text-fg"><Icon name="check" size={16} className="text-success" />You asked on {day(asked.at)}. We&apos;ll tell you here when AI is available.</p>
                ) : isAdmin ? (
                  <div className="mt-3"><ActionForm action={requestAiAction.bind(null, ws, "ai")} submitLabel="Ask to be notified" inlineSuccess /></div>
                ) : (
                  <p className="mt-3 text-sm text-muted">Ask an admin of this workspace to request it.</p>
                )}
              </div>
            )}
          </div>
        </div>
      </Card>
      {showBilling ? (
        <Card title="AI cost" description={rule}>
          <div className="space-y-5 text-sm" data-testid="ai-billing">
            <div data-testid="ai-month">
              <div className="flex flex-wrap justify-between gap-x-4">
                <span className="font-medium">{paid.periodLabel} so far</span>
                <span className="tabular-nums" data-testid="ai-month-amount">{dollarsNano(paid.monthBilledNano)} <span className="text-muted">of {dollars(paid.limitCents)} limit</span></span>
              </div>
              <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-subtle" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={spentPct} aria-label="Share of the monthly AI limit used">
                <div className={spentPct >= 100 ? "h-full bg-danger" : spentPct >= 80 ? "h-full bg-warning" : "h-full bg-accent"} style={{ width: `${spentPct}%` }} />
              </div>
              <p className="mt-2 text-muted">Billed on the 1st for the month before. When the limit is reached, AI pauses until the next month; owners are told at 80% and 100%.</p>
              {paid.limitCents < paid.limitSetCents ? <p className="mt-1 text-muted" data-testid="ai-new-card-cap">For now AI can use up to {dollars(paid.limitCents)} a month. This grows to twice what this workspace has paid for AI so far, until your limit of {dollars(paid.limitSetCents)} applies.</p> : null}
            </div>
            {isAdmin ? (
              <ActionForm action={setLimitAction.bind(null, ws)} submitLabel="Save limit" variant="secondary" className="space-y-3">
                <Field label="Monthly limit (US dollars)" htmlFor="ai-limit" hint="Between $5 and $1,000.">
                  <Input id="ai-limit" name="limit" inputMode="decimal" defaultValue={(paid.limitSetCents / 100).toFixed(2)} className="max-w-40" />
                </Field>
              </ActionForm>
            ) : null}
            <div className="border-t border-border pt-3" data-testid="ai-card">
              <p className="font-medium">Card</p>
              {paid.card ? (
                <>
                  <p className="mt-0.5 text-muted">{isAdmin ? `${CARD_BRAND[paid.card.brand] ?? "Card"} ending in ${paid.card.last4}` : "A card is on file. Owners and admins manage it."}</p>
                  {isAdmin ? <div className="mt-2"><ActionForm action={removeCardAction.bind(null, ws)} submitLabel="Remove card and turn off AI" variant="secondary" inlineSuccess /></div> : null}
                </>
              ) : (
                <>
                  <p className="mt-0.5 text-muted">No card on file. AI is off.</p>
                  {isAdmin && on ? <div className="mt-2"><ActionForm action={addCardAction.bind(null, ws)} submitLabel="Add a card" /></div> : null}
                </>
              )}
            </div>
            <div className="border-t border-border pt-3" data-testid="ai-by-app">
              <p className="font-medium">By app this month</p>
              {paid.byApp.length ? (
                <ul className="mt-1 divide-y divide-border">
                  {paid.byApp.map((a) => <li key={a.app} className="flex justify-between gap-4 py-1.5"><span className="min-w-0 break-words">{a.name}</span><span className="shrink-0 tabular-nums text-muted">{dollarsNano(a.billedNano)}</span></li>)}
                </ul>
              ) : <p className="mt-0.5 text-muted">No AI used yet this month.</p>}
            </div>
            {isAdmin && paid.byPerson.length ? (
              <div className="border-t border-border pt-3" data-testid="ai-by-person">
                <p className="font-medium">By person this month</p>
                <ul className="mt-1 divide-y divide-border">
                  {paid.byPerson.map((r) => <li key={r.principalId ?? "none"} className="flex justify-between gap-4 py-1.5"><span className="min-w-0 break-words">{who(r)}</span><span className="shrink-0 tabular-nums text-muted">{dollarsNano(r.billedNano)}</span></li>)}
                </ul>
              </div>
            ) : null}
            <div className="border-t border-border pt-3" data-testid="ai-invoices">
              <p className="font-medium">Bills</p>
              {paid.invoices.length ? (
                <ul className="mt-1 divide-y divide-border">
                  {paid.invoices.map((i) => (
                    <li key={i.period} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-1.5">
                      <span>{i.periodLabel}</span>
                      <span className="flex items-center gap-2 tabular-nums">{dollars(i.amountCents)} <Badge tone={INVOICE_STATUS[i.status]?.tone}>{INVOICE_STATUS[i.status]?.label ?? i.status}</Badge></span>
                    </li>
                  ))}
                </ul>
              ) : <p className="mt-0.5 text-muted">Your first bill comes on the 1st of next month. Amounts under $0.50 are added to the next bill.</p>}
            </div>
          </div>
        </Card>
      ) : null}
      {groups.length ? (
        <Card title="What AI adds">
          <div className="space-y-5">
            {groups.map((g) => (
              <section key={g.name}>
                <h3 className="text-2xs font-semibold text-faint">{g.name}</h3>
                <ul className="mt-2 divide-y divide-border">
                  {g.items.map((f) => (
                    <li key={f.id} className="py-2"><p className="font-medium">{f.label}</p><p className="text-sm text-muted">{f.description}</p></li>
                  ))}
                </ul>
              </section>
            ))}
          </div>
        </Card>
      ) : null}
    </div>
  );
}
