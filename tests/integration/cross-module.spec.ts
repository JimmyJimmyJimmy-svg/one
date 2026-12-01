/**
 * Cross-module flows. Each flow crosses a module boundary through the event bus
 * and asserts the effect through the RECEIVING module's own API or page. Links come from recorded emails or API
 * responses, never minted here.
 *
 * Env: ONE_E2E_URL, CRON_SECRET, VERCEL_BYPASS (staging), ONE_DEMO_PASSWORD (F4, demo workspace with AI open).
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { outboxFor, signIn, signUpWithWorkspace, uid } from "../helpers";

const MODULES = ["crm", "erp", "marketing", "messaging"] as const;
test.describe.configure({ timeout: 600_000 }); // flows are independent: one seam failure must not hide the others
test.use({ actionTimeout: 120_000, navigationTimeout: 120_000 });

/* ───────── helpers ───────── */

let page: Page;
let slug = "";
let ownerEmail = "";
const id = uid();

async function drain(r: APIRequestContext, ws = slug) {
  const res = await r.post(`/api/core/dev/drain?workspace=${encodeURIComponent(ws)}`, { headers: { authorization: `Bearer ${process.env.CRON_SECRET ?? ""}` }, timeout: 120_000 });
  expect(res.ok(), await res.text()).toBeTruthy();
  return (await res.json()) as { enqueued: number; ran: number; failed: number };
}
/** Event delivery runs after the response: drain + poll until the receiver shows the effect. */
async function eventually<T>(r: APIRequestContext, fn: () => Promise<T>, ok: (v: T) => boolean, tries = 15, ws = slug): Promise<T> {
  let v = await fn();
  for (let i = 0; i < tries && !ok(v); i++) { await drain(r, ws); await new Promise((res) => setTimeout(res, 1000)); v = await fn(); }
  return v;
}
async function call<T = any>(r: APIRequestContext, method: string, path: string, data?: unknown, expectStatus?: number): Promise<T> {
  const res = await r.fetch(path, { method, data, headers: { "content-type": "application/json" } });
  const body = await res.json().catch(() => ({}));
  if (expectStatus !== undefined) expect(res.status(), `${method} ${path}: ${JSON.stringify(body)}`).toBe(expectStatus);
  else expect(res.ok(), `${method} ${path}: ${res.status()} ${JSON.stringify(body)}`).toBeTruthy();
  return body as T;
}
const crm = (p: string) => `/api/w/${slug}/crm/${p}`;
const erp = (p: string) => `/api/w/${slug}/erp/${p}`;
const mkt = (p: string) => `/api/w/${slug}/marketing/${p}`;
const mail = (p: string) => `/api/w/${slug}/marketing/email/${p}`;
const chat = (p: string, ws = slug) => `/api/w/${ws}/messaging/${p}`;
/** Public links are absolute to the configured app URL; test against the server under test. */
const here = () => new URL(process.env.ONE_E2E_URL || "http://localhost:3177").origin;
const local = (absolute: string) => { const u = new URL(absolute); return here() + u.pathname + u.search; };
const publicApi = (absolute: string) => new URL(absolute).pathname.replace(/^\/p\//, "/api/public/");

test.beforeAll(async ({ browser }) => {
  page = await browser.newPage({ extraHTTPHeaders: stagingHeaders });
  const s = await signUpWithWorkspace(page, { apps: [...MODULES] });
  slug = s.slug;
  ownerEmail = s.user.email;
});
test.afterAll(async () => page?.close());

// Staging access header (Vercel protection bypass or the VPS access gate); empty locally.
const stagingHeaders: Record<string, string> = process.env.VERCEL_BYPASS ? { "x-vercel-protection-bypass": process.env.VERCEL_BYPASS } : {};

/* ───────── F1: deal won -> invoice -> payment -> feed card + notification ───────── */

let companyId = "", dealId = "", invoiceId = "", channelId = "";

test("F1 deal won -> ERP invoice -> customer pays -> messaging feed cards + notification", async ({ browser }) => {
  const r = page.request;
  // A channel that carries both feeds (set up first so the cards land when the events fire).
  const ch = await call(r, "POST", chat("channels"), { name: `wins-${id}`, kind: "public" }, 201);
  channelId = ch.id ?? ch.channel?.id;
  expect(channelId, JSON.stringify(ch)).toBeTruthy();
  await call(r, "POST", chat(`channels/${channelId}/feeds`), { eventType: "crm.deal.won" });
  await call(r, "POST", chat(`channels/${channelId}/feeds`), { eventType: "erp.invoice.paid" });

  const co = await call(r, "POST", crm("companies"), { name: `Northwind ${id}` });
  companyId = co.id;
  const ct = await call(r, "POST", crm("contacts"), { firstName: "Pat", lastName: "Payer", email: `pat-${id}@example.com`, companyId });
  const deal = await call(r, "POST", crm("deals"), { title: `Rollout ${id}`, amount: "4,200", companyId, primaryContactId: ct.id });
  dealId = deal.id;
  const board = await call(r, "GET", crm("board"));
  const won = board.stages.find((s: { kind: string }) => s.kind === "won");
  expect((await call(r, "POST", crm(`deals/${dealId}/move`), { stageId: won.id })).status).toBe("won");

  // ERP drafts exactly one invoice for the won deal, named after the CRM company.
  const findInv = async () => ((await call(r, "GET", erp(`invoices?q=${encodeURIComponent(`Northwind ${id}`)}`))).invoices ?? []) as { id: string; status: string }[];
  const drafts = await eventually(r, findInv, (l) => l.length > 0);
  expect(drafts, "one draft invoice from the won deal").toHaveLength(1);
  invoiceId = drafts[0]!.id;
  await drain(r);
  expect(await findInv(), "re-delivery does not duplicate the invoice").toHaveLength(1);

  // Issue + send (agent ops API), then the customer pays on the payment page like a real customer would.
  const issuedRes = await r.post(erp("ops/invoice.issue"), { data: { id: invoiceId } });
  expect(issuedRes.status(), await issuedRes.text()).toBe(200);
  const issued = (await issuedRes.json()).data;
  expect(issued.amountDue, `won deal amount carried into the invoice: ${JSON.stringify({ amountDue: issued.amountDue, total: issued.total, lines: issued.lines })}`).toBeGreaterThan(0);
  await r.post(erp("ops/invoice.send"), { data: { id: invoiceId } });
  const withLink = await eventually(r, async () => (await call(r, "GET", erp(`invoices/${invoiceId}`))).invoice, (i) => Boolean(i?.payUrl));
  expect(withLink.payUrl, `invoice has a payment link: ${JSON.stringify(withLink)}`.slice(0, 1500)).toBeTruthy();
  const customer = await browser.newPage({ extraHTTPHeaders: stagingHeaders });
  await customer.goto(local(withLink.payUrl));
  await customer.getByRole("button", { name: /pay/i }).first().click();
  await expect(customer.getByText(/paid|thank/i).first()).toBeVisible();
  await customer.close();

  const paid = await eventually(r, async () => (await call(r, "GET", erp(`invoices/${invoiceId}`))).invoice, (i) => i?.status === "paid");
  expect(paid.status).toBe("paid");

  // Messaging: both feed cards in the channel.
  const cards = await eventually(r, async () => ((await call(r, "GET", chat(`channels/${channelId}?limit=50`))).messages ?? []).filter((m: any) => m.card), (l) => l.length >= 2);
  const types = cards.map((m: any) => `${m.card.module}:${m.card.entity ?? m.card.type ?? ""}`).join(",");
  expect(cards.length, types).toBeGreaterThanOrEqual(2);
  expect(cards.some((m: any) => m.card.id === dealId || JSON.stringify(m.card).includes(dealId)), types).toBeTruthy();
  expect(cards.some((m: any) => m.card.id === invoiceId || JSON.stringify(m.card).includes(invoiceId)), types).toBeTruthy();

  // Shell: the owner has an in-app notification for the paid invoice.
  await page.goto(`/w/${slug}/notifications`);
  await expect(page.getByText(/paid/i).first()).toBeVisible();
});

/* ───────── F2: marketing form -> CRM lead ───────── */

test("F2 marketing website form -> CRM contact (once)", async ({ browser }) => {
  const r = page.request;
  const site = await call(r, "POST", mkt("sites"), { name: `Shop ${id}`, slug: `shop-${id}` }, 201);
  // Marketing refuses to publish unedited starter text (seam notice 2026-11-26): give the page real blocks first.
  await call(r, "PATCH", mkt(`pages/${site.homePageId}`), { blocks: [
    { type: "hero", heading: `Shop ${id}`, subheading: "Fresh flowers, delivered locally.", ctaLabel: "Get in touch", ctaHref: "#form" },
    { type: "form", formId: site.formId, heading: "Get in touch" },
  ] });
  await call(r, "POST", mkt(`pages/${site.homePageId}/publish`), {});
  const lead = `lead-${id}@example.com`;
  for (let n = 0; n < 2; n++) {
    const visitor = await browser.newPage({ extraHTTPHeaders: stagingHeaders }); // raw pages skip the config headers
    const appOrigin = new URL(site.site.url).origin;
    if (appOrigin !== here()) await visitor.route(`${appOrigin}/**`, (route) => route.continue({ url: here() + route.request().url().slice(appOrigin.length) }));
    await visitor.goto(local(site.site.url));
    await visitor.getByLabel("Name").fill("Lee Lead");
    await visitor.getByRole("textbox", { name: "Email", exact: true }).fill(lead);
    await visitor.waitForTimeout(2100); // hosted forms reject posts sooner than 2 s after render (marketing spam timer)
    const [posted] = await Promise.all([
      visitor.waitForResponse((res) => res.request().method() === "POST" && /\/marketing\/f(\?|$)/.test(new URL(res.url()).pathname + new URL(res.url()).search)),
      visitor.getByRole("button", { name: "Send" }).click(),
    ]);
    expect(posted.status()).toBe(303);
    await visitor.close();
  }
  const found = await eventually(r, async () => {
    const b = await call(r, "GET", crm(`contacts?q=${encodeURIComponent(lead)}`));
    return (Array.isArray(b) ? b : b.contacts ?? b.items ?? []) as { id: string; email: string }[];
  }, (l) => l.some((c) => c.email?.toLowerCase() === lead));
  expect(found.filter((c) => c.email?.toLowerCase() === lead), "one CRM contact for two submissions").toHaveLength(1);
});

/* ───────── F3: opt-out both ways ───────── */

const marketingContact = async (r: APIRequestContext, email: string) => {
  const b = await call(r, "GET", mail(`contacts?q=${encodeURIComponent(email)}`));
  const list = (Array.isArray(b) ? b : b.contacts ?? b.items ?? []) as Record<string, unknown>[];
  return list.find((c) => String(c.email).toLowerCase() === email) ?? null;
};
/** Marketing consent after an opt-out is "unsubscribed" (or "complained"); field values, not field names. */
const optedOutText = (c: Record<string, unknown> | null) => c !== null && ["unsubscribed", "complained"].includes(String(c.consent));

test("F3a CRM unsubscribe link -> marketing contact unsubscribed", async () => {
  const r = page.request;
  const email = `crm-out-${id}@example.com`;
  const ct = await call(r, "POST", crm("contacts"), { firstName: "Cara", lastName: "Out", email });
  const seq = await call(r, "POST", crm("sequences"), {
    name: `Hello ${id}`, sendWindow: { days: [1, 2, 3, 4, 5, 6, 7], start: "00:00", end: "23:59", tz: "UTC" },
    steps: [{ channel: "email", delayMinutes: 0, subject: `Hi ${id}`, body: "Hello." }],
  });
  await call(r, "POST", crm(`sequences/${seq.id}/status`), { status: "active" });
  await call(r, "POST", crm("enroll"), { sequenceId: seq.id, contactIds: [ct.id] });
  const out = await eventually(r, () => outboxFor(r, email), (o) => o.some((m) => m.subject === `Hi ${id}`));
  const link = out.find((m) => m.subject === `Hi ${id}`)!.body.match(/https?:\/\/\S+\/p\/[^\s/]+\/crm\/unsubscribe\/[^\s>)]+/)?.[0];
  expect(link, "unsubscribe link in the CRM email").toBeTruthy();
  const before = await eventually(r, () => marketingContact(r, email), (c) => Boolean(c));
  expect(optedOutText(before), `mirrored contact starts subscribed: ${JSON.stringify(before)}`).toBeFalsy();
  expect((await r.post(publicApi(link!), { headers: { accept: "application/json" } })).ok()).toBeTruthy();
  const mc = await eventually(r, () => marketingContact(r, email), (c) => optedOutText(c));
  expect(optedOutText(mc), JSON.stringify(mc)).toBeTruthy();
});

test("F3b marketing one-click unsubscribe -> CRM contact opted out", async () => {
  const r = page.request;
  const email = `mkt-out-${id}@example.com`;
  const ct = await call(r, "POST", crm("contacts"), { firstName: "Max", lastName: "Out", email });
  await eventually(r, () => marketingContact(r, email), (c) => Boolean(c)); // mirrored from CRM
  // Non-degenerate: before the unsubscribe, CRM can email this person.
  const pre = await r.fetch(crm("messages"), { method: "POST", data: { channel: "email", contactId: ct.id, subject: "Before", body: "Allowed" }, headers: { "content-type": "application/json" } });
  expect(pre.status(), `CRM email allowed before opt-out: ${await pre.text()}`).toBeLessThan(300);
  await call(r, "PATCH", mail("settings"), { postalAddress: "12 Main St, Toronto ON M5V 1A1" });
  await call(r, "POST", mail("contacts"), { email, consent: "express" }).catch(() => undefined); // may already exist
  const tpl = await call(r, "POST", mail("templates"), { name: `News ${id}`, subject: `News ${id}`, blocks: [{ type: "text", body: "News" }] }, 201);
  const b = await call(r, "POST", mail("broadcasts"), { name: `News ${id}`, templateId: tpl.template.id }, 201);
  await call(r, "POST", mail(`broadcasts/${b.id ?? b.broadcast?.id}/send`), {});
  const out = await eventually(r, () => outboxFor(r, email), (o) => o.some((m) => m.subject === `News ${id}`));
  const link = out.find((m) => m.subject === `News ${id}`)!.body.match(/https?:\/\/\S+\/marketing\/u\/[A-Za-z0-9._~%-]+/)?.[0];
  expect(link, "unsubscribe link in the marketing email").toBeTruthy();
  const u = new URL(link!);
  await r.post((u.pathname + u.search).replace(/^\/p\//, "/api/public/"), { form: { "List-Unsubscribe": "One-Click" } });
  // Behaviour, not field names: a manual CRM email to the person is now refused.
  const blocked = await eventually(r, async () => (await r.fetch(crm("messages"), { method: "POST", data: { channel: "email", contactId: ct.id, subject: "Hi", body: "Manual" }, headers: { "content-type": "application/json" } })).status(), (s) => s === 409);
  expect(blocked, "CRM refuses email after a marketing unsubscribe").toBe(409);
});

/* ───────── F4: agent in a channel acts on a CRM record (demo workspace: AI gate open) ───────── */

test("F4 agent mentioned in a channel logs a note on a CRM contact", async ({ browser }) => {
  // Writes into demo (soft-deleted contact) and makes a live AI call: opt-in only (AI test runs).
  test.skip(!process.env.ONE_DEMO_PASSWORD || process.env.ONE_AI_LIVE !== "1", "opt-in: needs ONE_DEMO_PASSWORD and ONE_AI_LIVE=1 (writes into demo, live AI)");
  const demo = await browser.newPage({ extraHTTPHeaders: stagingHeaders });
  await signIn(demo, "demo-owner@example.com", process.env.ONE_DEMO_PASSWORD!);
  const r = demo.request;
  const D = "demo";
  const people = (await call(r, "GET", chat("members", D))).members as { id: string; name: string; kind: string }[];
  // The seeded demo agent by name: reviewers (and checkers) add their own agents to the demo workspace, which may have
  // fewer apps, so "the first agent" is not stable.
  const agent = people.find((p) => p.kind === "agent" && p.name === "Research Assistant") ?? people.find((p) => p.kind === "agent" && p.name !== "Automations");
  expect(agent, "demo workspace has an agent").toBeTruthy();
  const name = `Agent Target ${id}`;
  // Owned by the agent: CRM members (the agent's role) edit only records they own (CRM W2 role scoping).
  const ct = await call(r, "POST", `/api/w/${D}/crm/contacts`, { firstName: "Agent", lastName: `Target ${id}`, email: `agent-target-${id}@example.com`, ownerId: agent!.id });
  // The owner's one DM with the agent (reused every run): the demo workspace is what the owner reviews, so this test
  // leaves no channel behind (it used to create a private "agent-<id>" channel per run; checker 7 MAJOR 2026-11-28).
  const dm = await call(r, "POST", chat("dm", D), { with: [agent!.id] });
  const cid = dm.id;
  const marker = `W2-${id}`;
  try {
    // Mentions are written as <@principal-id> (messaging lib/text.ts MENTION_RE); the UI renders them as @Name.
    await call(r, "POST", chat(`channels/${cid}/messages`, D), { body: `<@${agent!.id}> please log a note on the CRM contact "${name}" that says ${marker}. Then reply done.` });
    const timeline = await eventually(r, async () => (await call<any[]>(r, "GET", `/api/w/${D}/crm/contacts/${ct.id}/timeline`)), (t) => JSON.stringify(t).includes(marker), 40, D);
    const note = timeline.find((x: any) => JSON.stringify(x).includes(marker));
    expect(note, "note on the CRM contact").toBeTruthy();
    expect(JSON.stringify(note)).toContain(agent!.id); // authored by the agent principal, not the human
  } finally {
    await r.delete(`/api/w/${D}/crm/contacts/${ct.id}`).catch(() => undefined); // test contact out of the demo again
    await demo.close();
  }
});

/* ───────── F5: an app off keeps the seams quiet ───────── */

test("F5 ERP off: won deal makes no invoice and no failed deliveries", async () => {
  const r = page.request;
  await page.goto(`/w/${slug}/settings/apps`);
  const erpToggle = page.getByRole("switch", { name: /operations|erp/i }).first();
  if (await erpToggle.isChecked()) await erpToggle.click();
  await page.getByRole("button", { name: /save|turn off|confirm/i }).first().click().catch(() => undefined);
  const deal = await call(r, "POST", crm("deals"), { title: `Quiet ${id}`, amount: "100" });
  const board = await call(r, "GET", crm("board"));
  await call(r, "POST", crm(`deals/${deal.id}/move`), { stageId: board.stages.find((s: { kind: string }) => s.kind === "won").id });
  const d = await drain(r);
  expect(d.failed, "no failed deliveries with ERP off").toBe(0);
  expect((await r.get(erp("invoices"))).status(), "ERP API closed while the app is off").toBeGreaterThanOrEqual(400);

  // Contract v1.1: the won deal was kept for Operations. Turning it back on delivers it flagged replayed: a notice
  // for review, and no invoice created on its own.
  await page.goto(`/w/${slug}/settings/apps`);
  const toggle = page.getByRole("switch", { name: /operations|erp/i }).first();
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(toggle).toBeChecked();
  await expect(page.getByText("App turned on.")).toBeVisible();
  await page.goto(`/w/${slug}/erp/invoices`);
  const notice = page.getByText(/won deals? arrived while Operations was off/i).first();
  for (let i = 0; i < 15 && !(await notice.isVisible()); i++) { await drain(r); await page.reload(); }
  await expect(notice, "held won deal is offered for review after Operations is back on").toBeVisible();
  const quiet = ((await call(r, "GET", erp(`invoices?q=${encodeURIComponent(`Quiet ${id}`)}`))).invoices ?? []) as unknown[];
  expect(quiet, "no invoice created automatically for a won deal that arrived while Operations was off").toHaveLength(0);
  expect((await drain(r)).failed, "no failed deliveries after turning Operations back on").toBe(0);
});

/* ───────── workspace creation time (budget: < 3 s) ───────── */

test("workspace creation with all four apps finishes in under 3 s", async ({ browser }) => {
  const p = await browser.newPage({ extraHTTPHeaders: stagingHeaders });
  const s = await signUpWithWorkspace(p, { apps: [...MODULES] });
  console.log(`[W2] create workspace (4 apps, click -> workspace address): ${s.createMs} ms`);
  expect(s.createMs, `create workspace took ${s.createMs} ms`).toBeLessThan(3000);
  await p.close();
});
