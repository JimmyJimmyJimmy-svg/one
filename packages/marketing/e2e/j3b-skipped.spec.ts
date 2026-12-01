/**
 * W2 checker 6 J3b: people excluded from a broadcast for lack of permission (CRM "No permission") or because they
 * unsubscribed are listed as Skipped with the reason, counted in "Skipped" and in the finished notification, and the
 * "Send now" confirmation counts who will really get it at the moment it is opened (not when the page loaded).
 * Real browser form post, real CRM edits through CRM's API, real event delivery (drained), real outbox (end-to-end rule).
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { outboxFor, signUpWithWorkspace, uid, warmUp } from "../../../tests/helpers";

test.describe.configure({ mode: "serial", timeout: 300_000 });

let page: Page;
let slug = "";
const id = uid();
const Y = `yuri-${id}@example.com`, Z = `zack-${id}@example.com`, Q = `quinn-${id}@example.com`, U = `uma-${id}@example.com`;

async function drainJobs(request: APIRequestContext) {
  const r = await request.post(`/api/core/dev/drain?workspace=${encodeURIComponent(slug)}`, { headers: { authorization: `Bearer ${process.env.CRON_SECRET ?? ""}` }, timeout: 120_000 });
  if (!r.ok()) throw new Error(`drain failed: ${r.status()} ${await r.text()}`);
}
async function call<T = any>(r: APIRequestContext, method: string, url: string, data?: unknown): Promise<T> {
  const res = await r.fetch(url, { method, data, headers: { "content-type": "application/json" } });
  const body = await res.json().catch(() => ({}));
  expect(res.ok(), `${method} ${url}: ${res.status()} ${JSON.stringify(body)}`).toBeTruthy();
  return body as T;
}
const mkt = (p: string) => `/api/w/${slug}/marketing/${p}`;
const email = (p: string) => mkt(`email/${p}`);
const crm = (p: string) => `/api/w/${slug}/crm/${p}`;
async function eventually<T>(r: APIRequestContext, fn: () => Promise<T>, ok: (v: T) => boolean, tries = 25): Promise<T> {
  let v = await fn();
  for (let i = 0; i < tries && !ok(v); i++) { await drainJobs(r); await new Promise((res) => setTimeout(res, 1000)); v = await fn(); }
  return v;
}
const rel = (absolute: string) => { const u = new URL(absolute); return u.pathname + u.search; };
const mContact = async (r: APIRequestContext, addr: string) =>
  (await call(r, "GET", email(`contacts?q=${encodeURIComponent(addr)}`))).contacts.find((c: any) => c.email === addr);
const notificationFor = async (r: APIRequestContext, name: string) =>
  ((await call(r, "GET", `/api/core/notifications/${slug}`)).items as any[]).find((n) => n.title === `"${name}" has finished sending`);

test.beforeAll(async ({ browser }) => {
  test.setTimeout(600_000);
  page = await browser.newPage();
  await warmUp(page.request, ["/", "/signup", "/onboarding", "/login"]);
  await page.goto("/signup");
  await page.waitForLoadState("networkidle", { timeout: 120_000 }).catch(() => undefined);
  slug = (await signUpWithWorkspace(page, { apps: ["marketing", "crm"] })).slug;
});
test.afterAll(async () => page?.close());

async function signUpOnForm(siteUrl: string, name: string, addr: string) {
  const visitor = await page.context().browser()!.newPage();
  const appOrigin = new URL(siteUrl).origin;
  const here = new URL(process.env.ONE_E2E_URL || "http://localhost:3177").origin;
  if (appOrigin !== here) await visitor.route(`${appOrigin}/**`, (route) => route.continue({ url: here + route.request().url().slice(appOrigin.length) }));
  await visitor.goto(rel(siteUrl));
  await visitor.getByLabel("Name").fill(name);
  await visitor.getByRole("textbox", { name: "Email", exact: true }).fill(addr);
  await visitor.getByLabel(/news and offers/).check();
  await visitor.waitForTimeout(2600); // time-to-fill
  const [posted] = await Promise.all([
    visitor.waitForResponse((res) => res.request().method() === "POST" && /\/marketing\/f(\?|$)/.test(new URL(res.url()).pathname + new URL(res.url()).search)),
    visitor.getByRole("button", { name: "Send" }).click(),
  ]);
  expect(posted.status()).toBe(303);
  await visitor.close();
}

let crmIds: Record<string, string> = {};
let templateId = "";

test("J3b: set to 'No permission' seconds before Send now -> confirm counts 1, both listed as skipped with the reason", async () => {
  const r = page.request;
  await call(r, "PATCH", email("settings"), { postalAddress: "12 Main St, Toronto ON M5V 1A1" });
  const site = await call(r, "POST", mkt("sites"), { name: `Shop ${id}`, slug: `shop-${id}` });
  await call(r, "PATCH", mkt(`pages/${site.homePageId}`), { blocks: [
    { type: "hero", heading: `Shop ${id}`, subheading: "Fresh bread every morning.", ctaLabel: "Get in touch", ctaHref: "#form" },
    { type: "form", formId: site.formId, heading: "Get in touch" }] });
  await call(r, "POST", mkt(`pages/${site.homePageId}/publish`), {});

  // Yuri signs up on the web form; Zack, Quinn and Uma are created in CRM with "Said yes".
  await signUpOnForm(site.site.url, "Yuri Webform", Y);
  for (const [first, addr] of [["Zack", Z], ["Quinn", Q], ["Uma", U]] as const) {
    const c = await call(r, "POST", crm("contacts"), { firstName: first, email: addr, consentBasis: "express" });
    crmIds[addr] = c.id;
  }
  for (const addr of [Y, Z, Q, U]) {
    const c = await eventually(r, () => mContact(r, addr), (c) => c?.consent === "subscribed" && !!c?.crmContactId);
    expect(c.consent, addr).toBe("subscribed");
    crmIds[addr] = c.crmContactId;
  }
  // Uma unsubscribes (from Marketing): she is not emailed, and the broadcast must say so too.
  await call(r, "POST", email(`contacts/${(await mContact(r, U)).id}/unsubscribe`), {});

  const t = await call(r, "POST", email("templates"), { name: `News ${id}`, subject: `News ${id}`, blocks: [{ type: "text", body: "Hi,\n\nFresh rye is back." }] });
  templateId = t.template.id;
  const name = `B5 ${id}`;
  const b = (await call(r, "POST", email("broadcasts"), { name, templateId })).broadcast;

  // The owner opens the broadcast while all three are still subscribed.
  await page.goto(`/w/${slug}/marketing/email/broadcasts/${b.id}`);
  await expect(page.getByText("Goes to 3 people right away.")).toBeVisible();

  // Then Yuri (form subscriber) and Zack (CRM "Said yes") are set to "No permission" in CRM; no waiting for sync.
  await call(r, "PATCH", crm(`contacts/${crmIds[Y]}`), { consentBasis: "none" });
  await call(r, "PATCH", crm(`contacts/${crmIds[Z]}`), { consentBasis: "none" });

  // Send now, on the page loaded before the change: the confirmation counts who will really get it now.
  await page.getByRole("button", { name: "Send now" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("It goes to 1 person");
  await expect(dialog).toContainText(/3 will be skipped/);
  await dialog.getByRole("button", { name: "Send now" }).click();

  const sent = await eventually(r, () => call(r, "GET", email(`broadcasts/${b.id}`)), (d) => d.broadcast.status === "sent");
  expect(sent.broadcast.counts.sent).toBe(1);
  expect(sent.broadcast.counts.suppressed).toBe(3);
  const byTo = new Map((sent.messages as any[]).map((m) => [m.to, m]));
  expect(byTo.get(Q)?.status).toBe("sent");
  for (const addr of [Y, Z]) {
    expect(byTo.get(addr)?.status, addr).toBe("suppressed");
    expect(byTo.get(addr)?.reason, addr).toBe("crm_no_permission");
  }
  expect(byTo.get(U)?.status).toBe("suppressed");
  expect(byTo.get(U)?.reason).toBe("unsubscribed");
  for (const addr of [Y, Z, U]) expect((await outboxFor(r, addr)).filter((m) => m.subject === `News ${id}`), addr).toHaveLength(0);
  expect((await outboxFor(r, Q)).filter((m) => m.subject === `News ${id}`)).toHaveLength(1);

  // What the owner sees: Skipped 3, each person listed with the reason; the notification agrees.
  await page.goto(`/w/${slug}/marketing/email/broadcasts/${b.id}`);
  const rec = page.getByTestId("recipients");
  for (const addr of [Y, Z]) await expect(rec.locator("li").filter({ hasText: addr })).toContainText("Skipped: No permission in CRM");
  await expect(rec.locator("li").filter({ hasText: U })).toContainText("Skipped: Unsubscribed");
  const n = await eventually(r, () => notificationFor(r, name), (x) => !!x);
  expect(n?.body).toBe("1 sent, 3 skipped.");
});

test("J3b: after sync, the next broadcast still lists them as skipped (estimate, counts, notification agree)", async () => {
  const r = page.request;
  for (const addr of [Y, Z]) await eventually(r, () => mContact(r, addr), (c) => c?.consent === "pending" && c?.crmMark === "none");
  const name = `B6 ${id}`;
  const b = (await call(r, "POST", email("broadcasts"), { name, templateId })).broadcast;
  const est = (await call(r, "GET", email(`broadcasts/${b.id}`))).estimate;
  expect(est.willSend).toBe(1);
  expect(est.skipped).toBe(3);
  expect(est.reasons).toEqual({ crm_no_permission: 2, unsubscribed: 1 });

  await page.goto(`/w/${slug}/marketing/email/broadcasts/${b.id}`);
  await page.getByRole("button", { name: "Send now" }).click();
  await expect(page.getByRole("dialog")).toContainText("It goes to 1 person; 3 will be skipped");
  await page.getByRole("dialog").getByRole("button", { name: "Send now" }).click();

  const sent = await eventually(r, () => call(r, "GET", email(`broadcasts/${b.id}`)), (d) => d.broadcast.status === "sent");
  expect(sent.broadcast.counts.sent).toBe(1);
  expect(sent.broadcast.counts.suppressed).toBe(3);
  const reasons = Object.fromEntries((sent.messages as any[]).filter((m) => m.status === "suppressed").map((m) => [m.to, m.reason]));
  expect(reasons).toEqual({ [Y]: "crm_no_permission", [Z]: "crm_no_permission", [U]: "unsubscribed" });
  const n = await eventually(r, () => notificationFor(r, name), (x) => !!x);
  expect(n?.body).toBe("1 sent, 3 skipped.");
});
