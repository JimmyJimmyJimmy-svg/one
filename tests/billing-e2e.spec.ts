import { test, expect as baseExpect } from "@playwright/test";
import postgres from "postgres";
import { createHmac } from "node:crypto";
import { mkdirSync } from "node:fs";
import { signUpWithWorkspace, simulate, drainJobs } from "./helpers";

/**
 * Paid AI end to end against stripe-mock and a stub AI provider with fixed token counts.
 * Local only. Server env: ONE_STRIPE_SECRET_KEY=sk_test_..., ONE_STRIPE_API_BASE=<stripe-mock>, ONE_STRIPE_WEBHOOK_SECRET,
 * ONE_AI_STUB_URL=<stub answering prompt 120000 (20000 cached) / completion 180000>, ONE_AI_PROVIDER=openai,
 * ONE_OPENAI_MODEL=gpt-5.4, ONE_AI_DAILY_TOKEN_CAP >= 1000000, ONE_DEV_TOOLS=true,
 * ONE_AI_MARKUP=1.25 (an invented test markup; the default is no markup).
 * Runner env: ONE_BILLING_E2E=1, ONE_MIGRATION_URL (dev DB, to read amounts), ONE_BILLING_E2E_SECRET (= server CRON_SECRET; NOT
 * CRON_SECRET), ONE_STRIPE_WEBHOOK_SECRET,
 * H2_EVIDENCE (screenshot dir). Run without other suites: an open AI test run would turn these calls into test calls.
 *
 * Expected amounts (gpt-5.4 rates in nano per token: 2,500 in / 250 cached / 15,000 out; markup x1.25):
 *   cost per call   = 100000 x 2500 + 20000 x 250 + 180000 x 15000 = 2,955,000,000 nano ($2.955)
 *   billed per call = 2,955,000,000 x 1.25 = 3,693,750,000 nano (369.375 cents -> "$3.69")
 *   two calls       = 7,387,500,000 nano -> invoice 739 cents (738.75, rounded half up)
 */
const expect = baseExpect.configure({ timeout: 180_000 });
const CALL_COST = 2_955_000_000;
const CALL_BILLED = 3_693_750_000;

test.skip(!process.env.ONE_BILLING_E2E, "local billing e2e (stripe-mock + stub AI); see header");
// The cron secret comes in as ONE_BILLING_E2E_SECRET so the global setup does not open an AI test run (that would
// make every call here a non-billed test call); the helpers read CRON_SECRET in this worker.
// Dev server on a shared box recompiles while other work edits the tree: generous navigation/action ceilings.
test.use({ navigationTimeout: 300_000, actionTimeout: 180_000 });
if (process.env.ONE_BILLING_E2E_SECRET) process.env.CRON_SECRET = process.env.ONE_BILLING_E2E_SECRET;

const db = () => postgres(process.env.ONE_MIGRATION_URL!, { max: 1, onnotice: () => {} });
const whsec = () => process.env.ONE_STRIPE_WEBHOOK_SECRET!;
const sign = (body: string, t = Math.floor(Date.now() / 1000), secret = whsec()) =>
  `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
const shot = (name: string) => {
  const d = process.env.H2_EVIDENCE;
  if (!d) return undefined;
  mkdirSync(d, { recursive: true });
  return `${d}/${name}.png`;
};

test("free workspace -> add a card -> metered AI -> spend limit -> monthly invoice -> failed and paid", async ({ page, request }) => {
  test.setTimeout(1_800_000);
  const sql = db();
  try {
    const { slug, user } = await signUpWithWorkspace(page, { apps: ["crm"] });
    const [w] = await sql<{ id: string }[]>`select id from one.workspaces where slug = ${slug}`;
    const ws = w!.id;
    const [run] = await sql<{ n: number }[]>`select count(*)::int as n from one.ai_test_runs where ended_at is null and expires_at > now() and (workspace_id is null or workspace_id = ${ws})`;
    expect(run!.n, "an AI test run is open on the dev DB; calls would count as test calls").toBe(0);

    // 1. Free workspace: AI off, the price rule and "Add a card".
    await page.goto(`/w/${slug}/settings/ai`);
    const off = page.getByTestId("ai-paid-off");
    await expect(off).toContainText("AI is billed at the AI provider's price plus 25%.");
    expect((await simulate(request, { kind: "ai", workspace: slug })).reason).toBe("plan");
    await page.screenshot({ path: shot("01_free_desktop"), fullPage: true });

    // 2. Add a card -> Stripe Checkout (mode=setup). stripe-mock returns a canned checkout URL; we stop there.
    await page.route("https://checkout.stripe.com/**", (r) => r.fulfill({ contentType: "text/html", body: "<h1>Stripe Checkout (mock)</h1>" }));
    await off.getByRole("button", { name: "Add a card" }).click();
    await page.waitForURL(/checkout\.stripe\.com/);
    const [b] = await sql<{ stripe_customer_id: string; checkout_session_id: string; status: string }[]>`select stripe_customer_id, checkout_session_id, status from one.ai_billing where workspace_id = ${ws}`;
    expect(b!.stripe_customer_id).toMatch(/^cus_/);
    expect(b!.checkout_session_id).toMatch(/^cs_/);
    expect(b!.status).toBe("none");

    // 3. Stripe's webhook: signature checked, then the card is saved and AI opens. Bad/stale signatures are refused.
    const completed = JSON.stringify({ id: `evt_cs_${ws}`, type: "checkout.session.completed", data: { object: {
      id: b!.checkout_session_id, object: "checkout.session", mode: "setup", status: "complete", customer: b!.stripe_customer_id,
      setup_intent: "seti_mock", metadata: { workspace_id: ws } } } });
    const hook = (body: string, sig: string) => request.post("/api/core/webhooks/stripe", { data: body, headers: { "content-type": "application/json", "stripe-signature": sig } });
    expect((await hook(completed, sign(completed, Math.floor(Date.now() / 1000), "whsec_wrong"))).status()).toBe(400);
    expect((await hook(completed, sign(completed, Math.floor(Date.now() / 1000) - 600))).status()).toBe(400);
    const ok = await hook(completed, sign(completed));
    expect(ok.status(), await ok.text()).toBe(200);
    expect(await ok.json()).toMatchObject({ ok: true, activated: true });
    expect(await (await hook(completed, sign(completed))).json()).toMatchObject({ duplicate: true }); // same event id once
    const [b2] = await sql<{ status: string; card_last4: string; payment_method_id: string }[]>`select status, card_last4, payment_method_id from one.ai_billing where workspace_id = ${ws}`;
    expect(b2).toMatchObject({ status: "active", card_last4: "4242" });

    await page.goto(`/w/${slug}/settings/ai`);
    await expect(page.getByText(/^AI for /).first()).toContainText("On");
    await expect(page.getByTestId("ai-card")).toContainText("Visa ending in 4242");

    // 4. One AI call (stub: fixed tokens) -> exact cost on the row and on the page.
    const r1 = await simulate(request, { kind: "ai", workspace: slug });
    expect(r1.ok, JSON.stringify(r1)).toBe(true);
    const rows = await sql<{ input_tokens: number; cached_input_tokens: number; output_tokens: number; cost_nano: string; billed_nano: string; billable: boolean; markup_bp: number; model: string }[]>`
      select input_tokens, cached_input_tokens, output_tokens, cost_nano::text, billed_nano::text, billable, markup_bp, model from one.ai_usage where workspace_id = ${ws}`;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ input_tokens: 120000, cached_input_tokens: 20000, output_tokens: 180000, cost_nano: String(CALL_COST), billed_nano: String(CALL_BILLED), billable: true, markup_bp: 12500, model: "gpt-5.4" });
    await page.reload();
    await expect(page.getByTestId("ai-month-amount")).toContainText("$3.69");
    // A new card is held to $10 a month until its first bill is paid; the admin's $25 shows in the note and input.
    await expect(page.getByTestId("ai-month-amount")).toContainText("of $10.00 limit");
    await expect(page.getByTestId("ai-new-card-cap")).toContainText("your limit of $25.00 applies");
    await expect(page.getByTestId("ai-by-app")).toContainText("$3.69");
    await expect(page.getByTestId("ai-by-person")).toContainText("Automations");
    await page.screenshot({ path: shot("02_on_desktop"), fullPage: true });
    const api = await page.request.get(`/api/core/billing/${slug}`);
    expect(api.status()).toBe(200);
    expect(await api.json()).toMatchObject({ mode: "card", month_to_date: { billed_nano: CALL_BILLED, text: "$3.69" }, spend_limit: { cents: 1000, set_cents: 2500 } });

    // 5. Spend limit: the admin sets the lowest allowed limit. The next call is allowed (3.69 + one realistic call < 5); after it the month
    //    (7.39) is past the limit, so the gate closes with the limit message and owners are told.
    const lim = page.getByTestId("ai-billing");
    await lim.getByLabel("Monthly limit (US dollars)").fill("4.99");
    await lim.getByRole("button", { name: "Save limit" }).click();
    await expect(lim.getByRole("alert")).toContainText("between $5 and $1,000");
    await lim.getByLabel("Monthly limit (US dollars)").fill("5");
    await lim.getByRole("button", { name: "Save limit" }).click();
    await expect(page.getByText("Monthly limit set to $5.00.")).toBeVisible();
    expect((await simulate(request, { kind: "ai", workspace: slug })).ok).toBe(true);
    const r3 = await simulate(request, { kind: "ai", workspace: slug });
    expect(r3).toMatchObject({ ok: false, code: "AI_GATE_CLOSED" });
    expect(String(r3.error)).toContain("monthly AI spending limit");
    expect((r3.gate as { reason: string }).reason).toBe("spend_limit");
    const [cnt] = await sql<{ n: number }[]>`select count(*)::int as n from one.ai_usage where workspace_id = ${ws}`;
    expect(cnt!.n).toBe(2); // the refused call left no row
    const notes = await sql<{ title: string }[]>`select n.title from one.notifications n join one.principals p on p.id = n.recipient_id
      where n.workspace_id = ${ws} and n.kind = 'core.ai_spend' and p.email = ${user.email}`;
    expect(notes.map((n) => n.title)).toEqual(["AI reached this month's spending limit"]);
    await page.reload();
    await expect(page.getByText(/^AI for /).first()).toContainText("Monthly limit reached");
    await page.screenshot({ path: shot("03_limit_reached_desktop"), fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: shot("04_limit_reached_mobile390"), fullPage: true });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.setViewportSize({ width: 1440, height: 900 });

    // 6. Month end: move this usage into last month, run the tick -> one invoice for last month, items per app,
    //    amounts already marked up. Running again (and a duplicate job) creates nothing new.
    await sql`update one.ai_usage set at = date_trunc('month', now() at time zone 'utc') at time zone 'utc' - interval '2 days' where workspace_id = ${ws}`;
    // M1 (metering check): a reservation never settled (function killed mid-call) is released unbilled by the tick's sweep
    // and never lands on an invoice.
    const [stale] = await sql<{ id: string }[]>`insert into one.ai_usage (workspace_id, principal_id, module_id, feature, model, input_tokens, output_tokens, source,
        price_in_nano, price_cached_nano, price_out_nano, markup_bp, cost_nano, billed_nano, billable, reserved, at)
      values (${ws}, null, 'core', 'test.stale', 'gpt-5.4', 1000, 1000, 'people', 2500, 250, 15000, 12500, 17500000, 21875000, true, true,
        date_trunc('month', now() at time zone 'utc') at time zone 'utc' - interval '1 day') returning id::text as id`;
    const d1 = await drainJobs(request, slug);
    const [st] = await sql<{ reserved: boolean; billable: boolean; billed_nano: string; invoice_id: string | null }[]>`select reserved, billable, billed_nano::text, invoice_id::text from one.ai_usage where id = ${stale!.id}::bigint`;
    expect(st).toEqual({ reserved: false, billable: false, billed_nano: "0", invoice_id: null });
    expect(d1.enqueued).toBeGreaterThanOrEqual(1);
    const inv = await sql<{ id: string; period: string; status: string; amount_cents: string; billed_nano: string; items: { app: string; cents: number; billedNano: number }[]; stripe_invoice_id: string }[]>`
      select id, period, status, amount_cents::text, billed_nano::text, items, stripe_invoice_id from one.ai_invoices where workspace_id = ${ws}`;
    expect(inv).toHaveLength(1);
    const lastMonth = new Date(); lastMonth.setUTCDate(1); lastMonth.setUTCMonth(lastMonth.getUTCMonth() - 1);
    expect(inv[0]!.period).toBe(`${lastMonth.getUTCFullYear()}-${String(lastMonth.getUTCMonth() + 1).padStart(2, "0")}`);
    expect(inv[0]).toMatchObject({ status: "open", amount_cents: "739", billed_nano: String(2 * CALL_BILLED) });
    expect(inv[0]!.items).toEqual([{ app: "core", cents: 739, billedNano: 2 * CALL_BILLED }]);
    expect(inv[0]!.stripe_invoice_id).toMatch(/^in_/);
    const [onInv] = await sql<{ n: number }[]>`select count(*)::int as n from one.ai_usage where workspace_id = ${ws} and invoice_id = ${inv[0]!.id}`;
    expect(onInv!.n).toBe(2);
    expect((await drainJobs(request, slug)).enqueued).toBe(0);
    await sql`insert into one.jobs (workspace_id, module_id, name, payload, origin) values (${ws}, 'core', 'core.__ai_invoice', ${sql.json({ period: inv[0]!.period })}, null)`;
    await drainJobs(request, slug);
    const again = await sql<{ amount_cents: string; status: string }[]>`select amount_cents::text, status from one.ai_invoices where workspace_id = ${ws}`;
    expect(again).toEqual([{ amount_cents: "739", status: "open" }]);
    // This month starts at zero: AI is open again.
    expect((await simulate(request, { kind: "ai", workspace: slug })).ok).toBe(true);

    // 7. invoice.payment_failed closes the gate with a clear message; invoice.paid reopens it.
    const evt = (type: string) => JSON.stringify({ id: `evt_${type}_${ws}`, type, data: { object: { id: inv[0]!.stripe_invoice_id, object: "invoice" } } });
    const failed = evt("invoice.payment_failed");
    expect((await hook(failed, sign(failed))).status()).toBe(200);
    const r4 = await simulate(request, { kind: "ai", workspace: slug });
    expect(r4).toMatchObject({ ok: false, code: "AI_GATE_CLOSED" });
    expect(String(r4.error)).toContain("could not be charged");
    await page.goto(`/w/${slug}/settings/ai`);
    await expect(page.getByText(/^AI for /).first()).toContainText("Paused");
    await expect(page.getByTestId("ai-invoices")).toContainText("Not paid");
    await page.screenshot({ path: shot("05_payment_failed_desktop"), fullPage: true });
    const paid = evt("invoice.paid");
    expect((await hook(paid, sign(paid))).status()).toBe(200);
    expect((await simulate(request, { kind: "ai", workspace: slug })).ok).toBe(true);
    await page.reload();
    await expect(page.getByTestId("ai-invoices")).toContainText("$7.39");
    await expect(page.getByTestId("ai-invoices")).toContainText("Paid");
    await page.screenshot({ path: shot("06_paid_desktop"), fullPage: true });

    // 8. Remove the card -> AI off.
    await page.getByRole("button", { name: "Remove card and turn off AI" }).click();
    await expect(page.getByText("No card on file. AI is off.")).toBeVisible();
    expect((await simulate(request, { kind: "ai", workspace: slug })).reason).toBe("plan");

    // 9. M3 (metering check): an invoice stuck in pending stops after the try limit; items are never posted again.
    // Gives up only after more than 4 tries AND 20 h; marked for an operator, not a card failure.
    await sql`update one.ai_invoices set status = 'pending', attempts = 4, items_posted_at = now(), created_at = now() - interval '21 hours' where id = ${inv[0]!.id}`;
    await sql`insert into one.jobs (workspace_id, module_id, name, payload, origin) values (${ws}, 'core', 'core.__ai_invoice', ${sql.json({ period: inv[0]!.period })}, null)`;
    await drainJobs(request, slug);
    const [capped] = await sql<{ status: string; attempts: number; last_error: string | null; amount_cents: string }[]>`select status, attempts, last_error, amount_cents::text from one.ai_invoices where id = ${inv[0]!.id}`;
    expect(capped).toEqual({ status: "failed", attempts: 5, last_error: "not charged after 5 tries; needs an operator", amount_cents: "739" });
  } finally {
    await sql.end();
  }
});
