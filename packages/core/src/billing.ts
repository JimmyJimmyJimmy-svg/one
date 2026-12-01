import "server-only";
/**
 * Paid AI: card on file (Stripe Checkout, mode=setup), monthly spend limit, monthly invoice in arrears at provider
 * list price x markup (config.aiMarkupBp). Metering and the gate live in services.ts; the math in billing-pure.ts.
 *
 * Stripe objects used: customers, checkout.sessions (setup), setup_intents, payment_methods, invoices, invoiceitems,
 * webhooks (checkout.session.completed, invoice.paid, invoice.payment_failed). Every write carries an
 * Idempotency-Key derived from our own ids, so a retried job or request never creates a second object.
 * Secrets: the API key is sent only in the Authorization header and never logged.
 */
import { sql, type Q, privilegedTx } from "./db";
import { config, jobOrigin } from "./env";
import { hasPermission } from "./perm";
import { installedModules } from "./registry";
import { onceForReceipt } from "./integrations/inbound";
import { aiBilledThisMonth, aiGateState, auditFor, sendNotification } from "./services";
import {
  DEFAULT_SPEND_LIMIT_CENTS, effectiveLimitCents, MAX_SPEND_LIMIT_CENTS, MIN_SPEND_LIMIT_CENTS, STRIPE_MIN_CHARGE_CENTS, dollars, invoiceLines,
  periodBounds, periodLabel, periodOf, previousPeriod, stripeForm, verifyStripeSignature,
} from "./billing-pure";
import type { Workspace } from "@one/contract";

export const AI_INVOICE_JOB = "core.__ai_invoice";
const ADMIN = "core.modules.manage";

export class BillingError extends Error {
  constructor(message: string) { super(message); this.name = "BillingError"; }
}

/* ───────── Stripe API (form-encoded, as the real API) ───────── */
type StripeErr = { error?: { message?: string; type?: string; code?: string; decline_code?: string } };
export class StripeApiError extends Error {
  constructor(readonly status: number, readonly type: string | null, readonly code: string | null, message: string) { super(message); this.name = "StripeApiError"; }
}
async function stripe<T>(method: "GET" | "POST" | "DELETE", path: string, params?: Record<string, unknown>, idempotencyKey?: string): Promise<T> {
  const key = config.stripeKey();
  if (!key) throw new BillingError("Paid AI is not set up on this server.");
  const body = method === "GET" ? undefined : stripeForm(params ?? {});
  const qs = method === "GET" && params ? `?${stripeForm(params)}` : "";
  let res: Response;
  try {
    res = await fetch(`${config.stripeApiBase()}${path}${qs}`, {
      method,
      headers: {
        authorization: `Bearer ${key}`, "content-type": "application/x-www-form-urlencoded", "stripe-version": "2025-03-31.basil",
        ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
      },
      body,
      signal: AbortSignal.timeout(20_000),
    });
  } catch (e) {
    throw new StripeApiError(0, null, null, `Stripe did not answer: ${(e as Error).message}`);
  }
  const j = (await res.json().catch(() => null)) as (T & StripeErr) | null;
  if (!res.ok || !j) {
    const err = j?.error;
    console.error(`[billing] stripe ${method} ${path.replace(/\/(cus|in|pm|seti|cs)_[A-Za-z0-9_]+/g, "/$1_…")} -> ${res.status} ${err?.type ?? ""} ${err?.code ?? ""}`);
    throw new StripeApiError(res.status, err?.type ?? null, err?.code ?? err?.decline_code ?? null, err?.message ?? `Stripe error ${res.status}`);
  }
  return j;
}

/* ───────── state ───────── */
type BillingRow = {
  workspace_id: string; stripe_customer_id: string | null; payment_method_id: string | null; card_brand: string | null; card_last4: string | null;
  status: "none" | "active" | "payment_failed" | "removed"; spend_limit_cents: number; checkout_session_id: string | null;
};
async function row(ws: string): Promise<BillingRow | null> {
  const [r] = await sql()<BillingRow[]>`select workspace_id, stripe_customer_id, payment_method_id, card_brand, card_last4, status, spend_limit_cents, checkout_session_id
    from one.ai_billing where workspace_id = ${ws}`;
  return r ?? null;
}
async function wsInfo(ws: string) {
  const [w] = await sql()<{ id: string; slug: string; name: string; override: boolean }[]>`select id, slug, name, (plan = 'pro' or ai_enabled) as override from one.workspaces where id = ${ws}`;
  if (!w) throw new BillingError("Workspace not found.");
  return w;
}
function requireAdmin(permissions: readonly string[]) {
  if (!hasPermission(permissions, ADMIN)) throw new BillingError("Only admins can change AI billing.");
}

export type AiBillingSummary = {
  /** Paid AI is configured on this server (Stripe key set). */
  available: boolean;
  /** included = the server operator turned AI on at no charge; card = paid by card; off. */
  mode: "included" | "card" | "off";
  status: BillingRow["status"] | null;
  card: { brand: string; last4: string } | null;
  /** The limit in force (capped for a card that has not paid a bill yet); limitSetCents = what the admin chose. */
  limitCents: number;
  limitSetCents: number;
  monthBilledNano: number;
  period: string; periodLabel: string;
  byApp: { app: string; name: string; billedNano: number; calls: number }[];
  byPerson: { principalId: string | null; name: string | null; kind: "user" | "agent" | null; member: boolean; system: boolean; billedNano: number }[];
  invoices: { period: string; periodLabel: string; status: "pending" | "open" | "paid" | "failed" | "carried"; amountCents: number }[];
  markupBp: number;
  limitRange: { min: number; max: number };
};

async function paidCents(ws: string): Promise<number> {
  const [r] = await sql()<{ n: string }[]>`select coalesce(sum(amount_cents), 0)::text as n from one.ai_invoices where workspace_id = ${ws} and status = 'paid'`;
  return Number(r?.n ?? 0);
}

/** Everything Settings > AI (and GET /api/core/billing/<ws>) shows. Readable by every member. */
export async function summary(ws: string): Promise<AiBillingSummary> {
  const [w, b, gate] = await Promise.all([wsInfo(ws), row(ws), aiGateState(ws)]);
  const period = periodOf(new Date());
  const { start } = periodBounds(period);
  const mode: AiBillingSummary["mode"] = w.override ? "included" : config.paidAi() && b?.status === "active" ? "card" : "off";
  const apps = await sql()<{ module_id: string; n: string; calls: number }[]>`
    select module_id, sum(billed_nano)::text as n, count(*)::int as calls from one.ai_usage
    where workspace_id = ${ws} and billable and at >= ${start} group by 1 order by sum(billed_nano) desc`;
  const people = await sql()<{ principal_id: string | null; name: string | null; kind: string | null; n: string; member: boolean; system: boolean }[]>`
    select u.principal_id, p.name, p.kind, sum(u.billed_nano)::text as n,
      exists (select 1 from one.memberships m where m.workspace_id = ${ws} and m.principal_id = u.principal_id) as member,
      exists (select 1 from one.settings s where s.workspace_id = ${ws} and s.module_id = 'core' and s.key = 'system_agent_id' and (s.value #>> '{}') = u.principal_id::text) as system
    from one.ai_usage u left join one.principals p on p.id = u.principal_id
    where u.workspace_id = ${ws} and u.billable and u.at >= ${start} group by 1, 2, 3 order by sum(u.billed_nano) desc`;
  const invoices = await sql()<{ period: string; status: AiBillingSummary["invoices"][number]["status"]; amount_cents: string }[]>`
    select period, status, amount_cents::text from one.ai_invoices where workspace_id = ${ws} order by period desc limit 6`;
  const names = new Map(installedModules().map((m) => [m.id, m.name]));
  return {
    available: config.paidAi(), mode, status: b?.status ?? null,
    card: b?.card_last4 && b.status !== "removed" ? { brand: b.card_brand ?? "card", last4: b.card_last4 } : null,
    limitCents: effectiveLimitCents(b?.spend_limit_cents ?? DEFAULT_SPEND_LIMIT_CENTS, await paidCents(ws)),
    limitSetCents: b?.spend_limit_cents ?? DEFAULT_SPEND_LIMIT_CENTS,
    monthBilledNano: gate.billed ? gate.monthBilledNano : await aiBilledThisMonth(ws),
    period, periodLabel: periodLabel(period),
    byApp: apps.map((a) => ({ app: a.module_id, name: a.module_id === "core" ? "Across the workspace" : names.get(a.module_id) ?? a.module_id, billedNano: Number(a.n), calls: a.calls })),
    byPerson: people.map((p) => ({ principalId: p.principal_id, name: p.name, kind: p.kind as "user" | "agent" | null, member: p.member, system: p.system, billedNano: Number(p.n) })),
    invoices: invoices.map((i) => ({ period: i.period, periodLabel: periodLabel(i.period), status: i.status, amountCents: Number(i.amount_cents) })),
    markupBp: config.aiMarkupBp(),
    limitRange: { min: MIN_SPEND_LIMIT_CENTS, max: MAX_SPEND_LIMIT_CENTS },
  };
}

/* ───────── card on file ───────── */
async function ensureCustomer(ws: string): Promise<string> {
  const b = await row(ws);
  if (b?.stripe_customer_id) return b.stripe_customer_id;
  const w = await wsInfo(ws);
  const c = await stripe<{ id: string }>("POST", "/v1/customers", { name: w.name.slice(0, 200), metadata: { workspace_id: ws, workspace_slug: w.slug } }, `one-customer-${ws}`);
  await sql()`insert into one.ai_billing (workspace_id, stripe_customer_id) values (${ws}, ${c.id})
    on conflict (workspace_id) do update set stripe_customer_id = coalesce(one.ai_billing.stripe_customer_id, excluded.stripe_customer_id), updated_at = now()`;
  return (await row(ws))!.stripe_customer_id!;
}

/** Admin clicks "Add a card": a Stripe Checkout page (mode=setup) that saves a card for this workspace. */
export async function startCheckout(ws: string, actorId: string, permissions: readonly string[]): Promise<{ url: string }> {
  requireAdmin(permissions);
  if (!config.paidAi()) throw new BillingError("Paid AI is not set up on this server.");
  const w = await wsInfo(ws);
  const customer = await ensureCustomer(ws);
  const back = `${config.appUrl()}/w/${w.slug}/settings/ai`;
  const s = await stripe<{ id: string; url: string | null }>("POST", "/v1/checkout/sessions", {
    // Cards only (incl. Apple/Google Pay wallets, which are cards): a Link-saved method has no card fingerprint and would be
    // refused as "card in use" after the person finished the page (independent check 2026-11-30, paid-AI open).
    mode: "setup", currency: "usd", payment_method_types: ["card"], customer, client_reference_id: ws,
    success_url: `${back}?card=added&session_id={CHECKOUT_SESSION_ID}`, cancel_url: `${back}?card=cancelled`,
    metadata: { workspace_id: ws }, setup_intent_data: { metadata: { workspace_id: ws } },
  });
  if (!s.url) throw new BillingError("Could not open the card page. Please try again.");
  await sql()`update one.ai_billing set checkout_session_id = ${s.id}, updated_at = now() where workspace_id = ${ws}`;
  await auditFor(ws, "core", actorId).log({ action: "core.ai_billing.checkout_started", targetType: "workspace", targetId: ws });
  return { url: s.url };
}

type CardPm = { id: string; card?: { brand?: string; last4?: string; fingerprint?: string } };
type SetupIntent = { id: string; status: string; customer: string | null; payment_method: null | string | CardPm };
type CheckoutSession = { id: string; mode: string; status: string | null; customer: string | null; setup_intent: string | SetupIntent | null; metadata?: Record<string, string> | null };

/**
 * A completed setup session -> card saved as the customer's default, billing active, gate open. Called from the
 * signed webhook (authoritative) and from the return URL (faster; only when Stripe says the session is complete).
 * The session must belong to this workspace's customer.
 */
async function activateFromSession(ws: string, s: CheckoutSession, via: "webhook" | "return"): Promise<boolean | "card_in_use" | "not_card"> {
  const b = await row(ws);
  if (!b?.stripe_customer_id || s.mode !== "setup") return false;
  if (s.customer !== b.stripe_customer_id) {
    console.error(`[billing] session ${s.id} customer does not match workspace ${ws}; ignored`);
    return false;
  }
  const siId = typeof s.setup_intent === "string" ? s.setup_intent : s.setup_intent?.id;
  if (!siId) return false;
  const si = await stripe<SetupIntent>("GET", `/v1/setup_intents/${encodeURIComponent(siId)}`, { expand: ["payment_method"] });
  if (si.customer && si.customer !== b.stripe_customer_id) return false;
  const pm: CardPm | null = typeof si.payment_method === "string" ? { id: si.payment_method } : si.payment_method;
  if (!pm?.id) return false;
  const last4 = /^\d{4}$/.test(pm.card?.last4 ?? "") ? pm.card!.last4! : null;
  // One card backs AI on one workspace at a time: stripe-mock gives every card the same fingerprint, so the check
  // runs against the real Stripe API only.
  const realStripe = config.stripeApiBase() === "https://api.stripe.com";
  const fingerprint = realStripe && /^[A-Za-z0-9]{1,64}$/.test(pm.card?.fingerprint ?? "") ? pm.card!.fingerprint! : null;
  if (realStripe && !fingerprint) {
    // Not a card, or a card without a fingerprint: cannot be checked for reuse, so it is not accepted.
    await stripe("POST", `/v1/payment_methods/${encodeURIComponent(pm.id)}/detach`, {}, `one-detach-${ws}-${pm.id}`).catch(() => undefined);
    await auditFor(ws, "core", null).log({ action: "core.ai_billing.card_refused", targetType: "workspace", targetId: ws, data: { via, reason: "no card fingerprint" } });
    // Own answer (not "in use"): Stripe offers Link on the card page even for cards-only sessions (2026-11-30).
    return "not_card";
  }
  // In use = backing AI on another workspace, or on one that still owes money for AI (removed or not): a removed card
  // is not free for another workspace until that workspace's AI use is paid.
  const inUse = async (q: Q) => !!fingerprint && (await q`select 1 from one.ai_billing b where b.card_fingerprint = ${fingerprint} and b.workspace_id <> ${ws}
    and (b.status in ('active', 'payment_failed')
      or exists (select 1 from one.ai_invoices i where i.workspace_id = b.workspace_id and i.status in ('pending', 'open', 'failed'))
      or exists (select 1 from one.ai_usage u where u.workspace_id = b.workspace_id and u.billable and u.invoice_id is null)) limit 1`).length > 0;
  // Pre-check before touching the Stripe customer; re-checked under a lock with the update (two workspaces at once).
  if (!(await inUse(sql()))) await stripe("POST", `/v1/customers/${encodeURIComponent(b.stripe_customer_id)}`, { invoice_settings: { default_payment_method: pm.id } }, `one-default-pm-${ws}-${pm.id}`);
  const r = await privilegedTx(async (tx) => {
    if (fingerprint) {
      await tx`select pg_advisory_xact_lock(hashtext(${"ai-card:" + fingerprint}))`;
      if (await inUse(tx)) return "card_in_use" as const;
    }
    // A workspace with an unpaid AI invoice stays paused until that invoice is paid (invoice.paid reopens it).
    return tx<{ status: string }[]>`update one.ai_billing set payment_method_id = ${pm.id}, card_brand = ${pm.card?.brand ?? null}, card_last4 = ${last4}, card_fingerprint = ${fingerprint},
        status = case when exists (select 1 from one.ai_invoices i where i.workspace_id = ${ws} and i.status = 'failed') then 'payment_failed' else 'active' end,
        activated_at = coalesce(activated_at, now()), updated_at = now()
      where workspace_id = ${ws} returning status`;
  });
  if (r === "card_in_use") {
    await stripe("POST", `/v1/payment_methods/${encodeURIComponent(pm.id)}/detach`, {}, `one-detach-${ws}-${pm.id}`)
      .catch((e) => console.error(`[billing] detach refused card ws=${ws}: ${(e as Error).message}`));
    await auditFor(ws, "core", null).log({ action: "core.ai_billing.card_refused", targetType: "workspace", targetId: ws, data: { via, reason: "card already pays for AI on another workspace", last4 } });
    return "card_in_use";
  }
  if (r[0]?.status === "payment_failed") await retryFailedInvoices(ws).catch((e) => console.error(`[billing] retry after new card ws=${ws}: ${(e as Error).message}`));
  await auditFor(ws, "core", null).log({ action: "core.ai_billing.card_added", targetType: "workspace", targetId: ws, data: { via, brand: pm.card?.brand ?? null, last4 } });
  return true;
}

/** Return URL after Checkout: confirm with Stripe (the session id must be the one we started). */
export async function confirmCheckout(ws: string, sessionId: string): Promise<"active" | "pending" | "ignored" | "card_in_use" | "not_card"> {
  if (!config.paidAi() || !/^cs_[A-Za-z0-9_]{1,250}$/.test(sessionId)) return "ignored";
  const b = await row(ws);
  if (!b || b.checkout_session_id !== sessionId) return b?.status === "active" ? "active" : "ignored";
  if (b.status === "active") return "active";
  const s = await stripe<CheckoutSession>("GET", `/v1/checkout/sessions/${encodeURIComponent(sessionId)}`);
  if (s.status !== "complete") return "pending";
  const a = await activateFromSession(ws, s, "return");
  return a === "card_in_use" || a === "not_card" ? a : a ? "active" : "pending";
}

/** Remove the card: the card is detached at Stripe and AI turns off. Usage so far is still billed at month end. */
export async function removeCard(ws: string, actorId: string, permissions: readonly string[]): Promise<void> {
  requireAdmin(permissions);
  const b = await row(ws);
  if (!b || !b.payment_method_id || b.status === "removed") throw new BillingError("There is no card to remove.");
  try {
    await stripe("POST", `/v1/payment_methods/${encodeURIComponent(b.payment_method_id)}/detach`, {}, `one-detach-${ws}-${b.payment_method_id}`);
  } catch (e) {
    // Already detached at Stripe: still turn AI off here.
    if (!(e instanceof StripeApiError) || e.status !== 400) throw e;
  }
  await sql()`update one.ai_billing set status = 'removed', payment_method_id = null, card_brand = null, card_last4 = null, updated_at = now() where workspace_id = ${ws}`;
  await auditFor(ws, "core", actorId).log({ action: "core.ai_billing.card_removed", targetType: "workspace", targetId: ws });
}

export async function setSpendLimit(ws: string, actorId: string, permissions: readonly string[], cents: number): Promise<void> {
  requireAdmin(permissions);
  if (!Number.isInteger(cents) || cents < MIN_SPEND_LIMIT_CENTS || cents > MAX_SPEND_LIMIT_CENTS) throw new BillingError("Choose a limit between $5 and $1,000 a month.");
  const prev = await row(ws);
  await sql()`insert into one.ai_billing (workspace_id, spend_limit_cents) values (${ws}, ${cents})
    on conflict (workspace_id) do update set spend_limit_cents = excluded.spend_limit_cents,
      -- A higher limit re-arms the alerts that no longer apply.
      alerted_pct = case when excluded.spend_limit_cents > one.ai_billing.spend_limit_cents then 0 else one.ai_billing.alerted_pct end,
      updated_at = now()`;
  await auditFor(ws, "core", actorId).log({ action: "core.ai_billing.limit_changed", targetType: "workspace", targetId: ws, data: { from_cents: prev?.spend_limit_cents ?? DEFAULT_SPEND_LIMIT_CENTS, to_cents: cents } });
}

/* ───────── monthly invoice (in arrears) ───────── */
type InvoiceRow = { id: string; status: "pending" | "open" | "paid" | "failed" | "carried"; stripe_invoice_id: string | null; amount_cents: string; items: { app: string; cents: number; billedNano: number }[];
  items_posted_at?: Date | null; finalized_at?: Date | null; attempts?: number };
/** A pending invoice stops retrying after more than this many tries AND 20 h since it was created (chargeInvoice). */
export const MAX_INVOICE_ATTEMPTS = 4;

/**
 * Invoice one workspace for one month: every billable usage row before the month's end not yet on an invoice
 * (so carried-over months are included). Idempotent per (workspace, period): the ai_invoices unique key, and
 * Stripe idempotency keys from the invoice row id, make reruns and retries safe.
 */
export async function invoiceMonth(ws: string, period: string): Promise<{ status: InvoiceRow["status"] | "nothing"; amountCents: number; items: InvoiceRow["items"] }> {
  const { end } = periodBounds(period);
  type Claim = { kind: "nothing" } | { kind: "done"; inv: InvoiceRow } | { kind: "run"; inv: InvoiceRow };
  const claimed: Claim = await privilegedTx(async (tx): Promise<Claim> => {
    await tx`select pg_advisory_xact_lock(hashtext(${"ai-invoice:" + ws}))`;
    const [ex] = await tx<InvoiceRow[]>`select id, status, stripe_invoice_id, amount_cents::text, items, items_posted_at, finalized_at, attempts from one.ai_invoices where workspace_id = ${ws} and period = ${period}`;
    if (ex && ex.status !== "pending") return { kind: "done", inv: ex };
    // Items already sent to Stripe: the invoice is fixed; finish charging it as it is (no recompute, no new rows).
    // Created at Stripe (items may be partly posted): the invoice is fixed; finish charging it as it is (re-check m3).
    if (ex?.stripe_invoice_id || ex?.items_posted_at) return { kind: "run", inv: ex };
    // Lock and total the same rows that get assigned, so a call settling meanwhile cannot land on the invoice unbilled (re-check m1).
    const rows = await tx<{ id: string }[]>`select id::text as id from one.ai_usage
      where workspace_id = ${ws} and billable and not reserved and (invoice_id is null ${ex ? tx`or invoice_id = ${ex.id}` : tx``}) and at < ${end} for update`;
    const ids = rows.map((r) => r.id);
    const byApp = await tx<{ app: string; n: string }[]>`select module_id as app, sum(billed_nano)::text as n from one.ai_usage where id = any(${ids}::bigint[]) group by 1`;
    const calc = invoiceLines(byApp.map((a) => ({ app: a.app, billedNano: Number(a.n) })));
    if (!ex && calc.totalNano === 0) return { kind: "nothing" };
    const carried = calc.totalCents < STRIPE_MIN_CHARGE_CENTS;
    const [inv] = ex
      ? await tx<InvoiceRow[]>`update one.ai_invoices set amount_cents = ${calc.totalCents}, billed_nano = ${calc.totalNano}, items = ${tx.json(calc.lines as never)},
          status = ${carried ? "carried" : "pending"}, updated_at = now() where id = ${ex.id} returning id, status, stripe_invoice_id, amount_cents::text, items, items_posted_at, finalized_at, attempts`
      : await tx<InvoiceRow[]>`insert into one.ai_invoices (workspace_id, period, status, amount_cents, billed_nano, items)
          values (${ws}, ${period}, ${carried ? "carried" : "pending"}, ${calc.totalCents}, ${calc.totalNano}, ${tx.json(calc.lines as never)})
          returning id, status, stripe_invoice_id, amount_cents::text, items, items_posted_at, finalized_at, attempts`;
    // Carried: rows stay unassigned and roll into next month's invoice. Otherwise they belong to this invoice.
    if (carried) await tx`update one.ai_usage set invoice_id = null where invoice_id = ${inv!.id}`;
    // A call still in flight at month end (reserved) is not invoiced: it rolls into the next invoice once settled.
    else await tx`update one.ai_usage set invoice_id = ${inv!.id} where id = any(${ids}::bigint[])`;
    return { kind: "run", inv: inv! };
  });
  if (claimed.kind === "nothing") return { status: "nothing", amountCents: 0, items: [] };
  if (claimed.kind === "done") return { status: claimed.inv.status, amountCents: Number(claimed.inv.amount_cents), items: claimed.inv.items };
  const inv = claimed.inv;
  if (inv.status === "carried") {
    console.info(`[billing] ws=${ws} period=${period} ${dollars(Number(inv.amount_cents))} below minimum charge; carried to next month`);
    return { status: "carried", amountCents: Number(inv.amount_cents), items: inv.items };
  }
  return chargeInvoice(ws, period, inv);
}

async function chargeInvoice(ws: string, period: string, inv: InvoiceRow) {
  // Retries: the job runner retries within minutes and the monthly enqueue every 6 h; give up only after a day
  // (inside Stripe's 24 h idempotency window). Giving up does NOT pause the customer's AI or claim their card failed
  // (the card may never have been tried): the invoice is marked failed for an operator, AI stays as it is (re-check N1).
  const [att] = await sql()<{ attempts: number; stale: boolean }[]>`update one.ai_invoices set attempts = attempts + 1, updated_at = now()
    where id = ${inv.id} returning attempts, created_at < now() - interval '20 hours' as stale`;
  if (att?.stale && (att.attempts ?? 0) > MAX_INVOICE_ATTEMPTS) {
    console.error(`[billing] ws=${ws} period=${period} invoice ${inv.id} not charged after ${att.attempts} tries over 20 h; needs an operator`);
    await sql()`update one.ai_invoices set status = 'failed', last_error = ${"not charged after " + att.attempts + " tries; needs an operator"}, updated_at = now()
      where id = ${inv.id} and status = 'pending'`;
    return { status: "failed" as const, amountCents: Number(inv.amount_cents), items: inv.items };
  }
  const b = await row(ws);
  if (!b?.stripe_customer_id) throw new Error(`workspace ${ws} has billable AI usage but no Stripe customer`);
  const names = new Map(installedModules().map((m) => [m.id, m.name]));
  const { start, end } = periodBounds(period);
  let stripeId = inv.stripe_invoice_id;
  if (!stripeId) {
    const created = await stripe<{ id: string }>("POST", "/v1/invoices", {
      customer: b.stripe_customer_id, currency: "usd", collection_method: "charge_automatically", auto_advance: "false",
      pending_invoice_items_behavior: "exclude", description: `AI use in ${periodLabel(period)}`,
      metadata: { workspace_id: ws, period, one_invoice_id: inv.id },
    }, `one-invoice-${inv.id}`);
    stripeId = created.id;
    await sql()`update one.ai_invoices set stripe_invoice_id = ${stripeId}, updated_at = now() where id = ${inv.id}`;
  }
  if (!inv.items_posted_at) for (const it of inv.items) {
    await stripe("POST", "/v1/invoiceitems", {
      customer: b.stripe_customer_id, invoice: stripeId, currency: "usd", amount: it.cents,
      description: `AI in ${it.app === "core" ? "the workspace" : names.get(it.app) ?? it.app}, ${periodLabel(period)}`,
      period: { start: Math.floor(start.getTime() / 1000), end: Math.floor(end.getTime() / 1000) - 1 },
      metadata: { workspace_id: ws, period, app: it.app },
    }, `one-invoice-item-${inv.id}-${it.app}`);
  }
  if (!inv.items_posted_at) await sql()`update one.ai_invoices set items_posted_at = now(), updated_at = now() where id = ${inv.id}`;
  if (!inv.finalized_at) {
    await stripe("POST", `/v1/invoices/${encodeURIComponent(stripeId)}/finalize`, { auto_advance: "false" }, `one-invoice-finalize-${inv.id}`);
    await sql()`update one.ai_invoices set finalized_at = now(), updated_at = now() where id = ${inv.id}`;
  }
  let status: "open" | "paid" | "failed" = "open";
  try {
    // Charge this workspace's own card, not whatever the Stripe customer's default is.
    const paid = await stripe<{ status: string }>("POST", `/v1/invoices/${encodeURIComponent(stripeId)}/pay`, b.payment_method_id ? { payment_method: b.payment_method_id } : {}, `one-invoice-pay-${inv.id}`);
    if (paid.status === "paid") status = "paid";
  } catch (e) {
    // Card declined (402) -> failed now. Anything else (network, 5xx): stay pending and throw, so the job retries;
    // items and finalize are not repeated, and the pay call reuses its idempotency key (re-check N2).
    if (e instanceof StripeApiError && e.status === 402) status = "failed";
    else throw e;
  }
  await sql()`update one.ai_invoices set status = ${status}, updated_at = now() where id = ${inv.id} and status in ('pending', 'open')`;
  if (status === "failed") await markPaymentFailed(ws, inv.id);
  if (status === "paid") await markPaid(ws, inv.id);
  return { status, amountCents: Number(inv.amount_cents), items: inv.items };
}

async function retryFailedInvoices(ws: string) {
  const pmId = (await row(ws))?.payment_method_id ?? null; // this workspace's card, not the customer default
  const failed = await sql()<{ id: string; stripe_invoice_id: string | null }[]>`select id, stripe_invoice_id from one.ai_invoices where workspace_id = ${ws} and status = 'failed' and stripe_invoice_id is not null`;
  for (const f of failed) {
    try {
      const r = await stripe<{ status: string }>("POST", `/v1/invoices/${encodeURIComponent(f.stripe_invoice_id!)}/pay`, pmId ? { payment_method: pmId } : {}, `one-invoice-repay-${f.id}-${Date.now()}`);
      if (r.status === "paid") await markPaid(ws, f.id);
    } catch (e) { if (!(e instanceof StripeApiError) || e.status !== 402) throw e; }
  }
}

async function markPaid(ws: string, invoiceId: string) {
  await sql()`update one.ai_invoices set status = 'paid', last_error = null, updated_at = now() where id = ${invoiceId}`;
  // Reopen AI once nothing is left unpaid (and a card is still on file).
  await sql()`update one.ai_billing set status = 'active', updated_at = now() where workspace_id = ${ws} and status = 'payment_failed'
    and payment_method_id is not null and not exists (select 1 from one.ai_invoices i where i.workspace_id = ${ws} and i.status = 'failed')`;
}

async function markPaymentFailed(ws: string, invoiceId: string) {
  await sql()`update one.ai_invoices set status = 'failed', updated_at = now() where id = ${invoiceId} and status <> 'paid'`;
  const r = await sql()`update one.ai_billing set status = 'payment_failed', updated_at = now() where workspace_id = ${ws} and status = 'active'`;
  if (!r.count) return;
  const w = await wsInfo(ws);
  const owners = await sql()<{ id: string }[]>`select principal_id as id from one.memberships where workspace_id = ${ws} and role_id = 'owner'`;
  await sendNotification({ id: ws, slug: w.slug, name: w.name } as Workspace, "core", {
    to: owners.map((o) => o.id), kind: "core.ai_payment_failed", title: "AI is paused: the AI bill could not be charged",
    body: "Your apps keep working. Update the card in Settings > AI and AI turns back on once the bill is paid.",
    link: `/w/${w.slug}/settings/ai`, channels: ["in_app", "email"],
  });
}

/**
 * Called from tickCron: on or after the 1st (UTC), queue one invoice job per workspace with billable usage before
 * this month that is not invoiced yet, plus every invoice still pending (any month). A month already settled
 * (open/paid/failed/carried) is never queued again; a failed job is retried at most every 6 hours.
 */
export async function enqueueDueInvoices(now = new Date(), workspaceId?: string): Promise<number> {
  const only = workspaceId ?? null;
  const period = previousPeriod(now);
  const { end } = periodBounds(period);
  // Two sources: last month's usage not yet on an invoice, and any invoice still pending (its usage is already
  // assigned, so the first source misses it; a Stripe outage longer than the job's own retries left it there).
  const ins = await sql()`insert into one.jobs (workspace_id, module_id, name, payload, dedupe_key, origin)
    select d.workspace_id, 'core', ${AI_INVOICE_JOB}, jsonb_build_object('period', d.period), 'ai-invoice:' || d.period, ${jobOrigin()}
    from (
      select distinct workspace_id, ${period}::text as period from one.ai_usage where billable and not reserved and invoice_id is null and at < ${end}
        and not exists (select 1 from one.ai_invoices i where i.workspace_id = ai_usage.workspace_id and i.period = ${period} and i.status <> 'pending')
      union
      select workspace_id, period from one.ai_invoices where status = 'pending'
    ) d
    where (${only}::uuid is null or d.workspace_id = ${only}::uuid)
      and not exists (select 1 from one.jobs j where j.workspace_id = d.workspace_id and j.name = ${AI_INVOICE_JOB} and j.dedupe_key = 'ai-invoice:' || d.period
        and (j.status in ('pending', 'running') or j.created_at > now() - interval '6 hours'))
    on conflict do nothing`;
  return ins.count;
}

/* ───────── webhook ───────── */
type StripeEvent = { id: string; type: string; data: { object: Record<string, unknown> } };

/** POST /api/core/webhooks/stripe. Signature checked (5 min tolerance); each event id is handled once. */
export async function handleWebhook(rawBody: string, signature: string | null, nowSeconds = Date.now() / 1000): Promise<{ status: number; body: Record<string, unknown> }> {
  const secret = config.stripeWebhookSecret();
  if (!secret) return { status: 503, body: { error: "not configured" } };
  const v = verifyStripeSignature(secret, signature, rawBody, nowSeconds, 300);
  if (!v.ok) return { status: 400, body: { error: "bad signature" } };
  let ev: StripeEvent;
  try { ev = JSON.parse(rawBody) as StripeEvent; } catch { return { status: 400, body: { error: "bad json" } }; }
  if (typeof ev?.id !== "string" || typeof ev.type !== "string" || !ev.data?.object) return { status: 400, body: { error: "bad event" } };
  const out = await onceForReceipt("stripe-billing", ev.id, () => handleEvent(ev));
  return { status: 200, body: out ?? { ok: true, duplicate: true } };
}

async function handleEvent(ev: StripeEvent): Promise<Record<string, unknown>> {
  const o = ev.data.object;
  if (ev.type === "checkout.session.completed") {
    const s = o as unknown as CheckoutSession;
    const ws = s.metadata?.workspace_id;
    if (s.mode !== "setup" || !ws || !/^[0-9a-f-]{36}$/i.test(ws)) return { ok: true, ignored: "not ours" };
    return { ok: true, activated: await activateFromSession(ws, s, "webhook") };
  }
  if (ev.type === "invoice.paid" || ev.type === "invoice.payment_failed") {
    const id = String(o.id ?? "");
    const [inv] = await sql()<{ id: string; workspace_id: string }[]>`select id, workspace_id from one.ai_invoices where stripe_invoice_id = ${id}`;
    if (!inv) return { ok: true, ignored: "unknown invoice" };
    if (ev.type === "invoice.paid") await markPaid(inv.workspace_id, inv.id);
    else await markPaymentFailed(inv.workspace_id, inv.id);
    return { ok: true, invoice: inv.id, status: ev.type === "invoice.paid" ? "paid" : "failed" };
  }
  return { ok: true, ignored: ev.type };
}
