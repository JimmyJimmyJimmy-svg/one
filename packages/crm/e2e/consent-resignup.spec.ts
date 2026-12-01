/**
 * Consent adjudication 2026-11-28: a person signs up on a Marketing form, staff set "No permission", the person signs
 * up again. Staff's No stays; the contact shows "Signed up again on <date> after permission was removed" with
 * "Restore permission". Restoring records "Subscribed" (who + when audited; check the audit columns in the database after this spec)
 * and Marketing stops holding them out of broadcasts.
 * Runs through the real hosted form, like a visitor (end-to-end rule). Env: ONE_E2E_URL, CRON_SECRET.
 */
import { writeFileSync, mkdirSync } from "node:fs";
import { expect, test, type APIRequestContext, type Browser, type Page } from "@playwright/test";
import { drainJobs, signUpWithWorkspace, uid } from "../../../tests/helpers";

test.describe.configure({ mode: "serial", timeout: 600_000 });
test.use({ actionTimeout: 150_000, navigationTimeout: 150_000 });

let page: Page;
let slug = "";
const id = uid();
const lead = `again-${id}@example.com`;
let siteUrl = "";
let contactId = "";

async function call<T = any>(r: APIRequestContext, method: string, path: string, data?: unknown, expectStatus?: number): Promise<T> {
  const res = await r.fetch(path, { method, data, headers: { "content-type": "application/json" } });
  const body = await res.json().catch(() => ({}));
  if (expectStatus !== undefined) expect(res.status(), `${method} ${path}: ${JSON.stringify(body)}`).toBe(expectStatus);
  else expect(res.ok(), `${method} ${path}: ${res.status()} ${JSON.stringify(body)}`).toBeTruthy();
  return body as T;
}
async function eventually<T>(r: APIRequestContext, fn: () => Promise<T>, ok: (v: T) => boolean, tries = 20): Promise<T> {
  let v = await fn();
  for (let i = 0; i < tries && !ok(v); i++) { await drainJobs(r, slug); await new Promise((res) => setTimeout(res, 1000)); v = await fn(); }
  return v;
}
const crm = (p: string) => `/api/w/${slug}/crm/${p}`;
const mkt = (p: string) => `/api/w/${slug}/marketing/${p}`;
const mail = (p: string) => `/api/w/${slug}/marketing/email/${p}`;
const here = () => new URL(process.env.ONE_E2E_URL || "http://localhost:3177").origin;

async function signUpOnForm(browser: Browser) {
  const visitor = await browser.newPage();
  const appOrigin = new URL(siteUrl).origin;
  if (appOrigin !== here()) await visitor.route(`${appOrigin}/**`, (route) => route.continue({ url: here() + route.request().url().slice(appOrigin.length) }));
  const u = new URL(siteUrl);
  await visitor.goto(here() + u.pathname + u.search);
  await visitor.getByLabel("Name").fill("Rae Again");
  await visitor.getByRole("textbox", { name: "Email", exact: true }).fill(lead);
  await visitor.getByLabel(/news and offers/i).check();
  await visitor.waitForTimeout(2100); // hosted forms reject posts sooner than 2 s after render (spam timer)
  const [posted] = await Promise.all([
    visitor.waitForResponse((res) => res.request().method() === "POST" && /\/marketing\/f(\?|$)/.test(new URL(res.url()).pathname + new URL(res.url()).search)),
    visitor.getByRole("button", { name: "Send" }).click(),
  ]);
  expect(posted.status()).toBe(303);
  await visitor.close();
}
const getContact = async (r: APIRequestContext) => (await call(r, "GET", crm(`contacts/${contactId}`))).contact as Record<string, any>;
const marketingContact = async (r: APIRequestContext) => {
  const b = await call(r, "GET", mail(`contacts?q=${encodeURIComponent(lead)}`));
  const list = (Array.isArray(b) ? b : b.contacts ?? b.items ?? []) as Record<string, any>[];
  return list.find((c) => String(c.email).toLowerCase() === lead) ?? null;
};

test.beforeAll(async ({ browser }) => {
  page = await browser.newPage();
  ({ slug } = await signUpWithWorkspace(page, { apps: ["crm", "marketing"] }));
});
test.afterAll(async () => page?.close());

test("first sign-up with the box ticked -> CRM contact 'Subscribed'", async ({ browser }) => {
  const r = page.request;
  const site = await call(r, "POST", mkt("sites"), { name: `Again ${id}`, slug: `again-${id}` }, 201);
  await call(r, "PATCH", mkt(`pages/${site.homePageId}`), { blocks: [
    { type: "hero", heading: `Again ${id}`, subheading: "Garden design, done properly.", ctaLabel: "Get in touch", ctaHref: "#form" },
    { type: "form", formId: site.formId, heading: "Get in touch" },
  ] });
  await call(r, "POST", mkt(`pages/${site.homePageId}/publish`), {});
  siteUrl = site.site.url;
  await signUpOnForm(browser);
  const found = await eventually(r, async () => (await call<any[]>(r, "GET", crm(`contacts?q=${encodeURIComponent(lead)}`))).filter((c) => c.email === lead), (l) => l.length === 1);
  expect(found).toHaveLength(1);
  contactId = found[0].id;
  expect((await getContact(r)).consent_basis).toBe("express");
});

test("staff set 'No permission'; the person signs up again -> No stays, line shows", async ({ browser }) => {
  const r = page.request;
  await call(r, "PATCH", crm(`contacts/${contactId}`), { consentBasis: "none" });
  // Restore is refused while there is no new sign-up.
  await call(r, "POST", crm(`contacts/${contactId}/restore-permission`), {}, 409);
  await signUpOnForm(browser);
  const c = await eventually(r, () => getContact(r), (x) => !!x.consent_resignup_at);
  expect(c.consent_resignup_at, "sign-up date recorded").toBeTruthy();
  expect(c.consent_basis, "staff's No stays in force").toBe("none");

  const held = await eventually(r, () => marketingContact(r), (x) => !!x?.signedUpAfterNoAt);
  expect(held?.signedUpAfterNoAt, `Marketing holds them out of broadcasts meanwhile: ${JSON.stringify(held)}`).toBeTruthy();

  await page.goto(`/w/${slug}/crm/contacts/${contactId}`);
  const note = page.getByTestId("signed-up-again");
  await expect(note).toContainText(/Signed up again on [A-Z][a-z]{2} \d{1,2}, \d{4} after permission was removed/);
  await expect(page.getByText("Email: No permission")).toBeVisible();
});

test("Restore permission -> Subscribed, line gone, Marketing no longer holds them", async () => {
  const r = page.request;
  await page.getByTestId("signed-up-again").getByRole("button", { name: "Restore permission" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Restore permission" }).click();
  await expect(page.getByTestId("signed-up-again")).toHaveCount(0);
  await expect(page.getByText("Email: Subscribed")).toBeVisible();
  const c = await getContact(r);
  expect(c.consent_basis).toBe("express");
  expect(c.consent_resignup_at).toBeNull();
  expect(new Date(c.consent_recorded_at).getTime()).toBeGreaterThan(Date.now() - 10 * 60_000);
  await call(r, "POST", crm(`contacts/${contactId}/restore-permission`), {}, 409); // once only

  const m = await eventually(r, () => marketingContact(r), (x) => !!x && x.consent === "subscribed" && !x.signedUpAfterNoAt);
  expect(m?.consent, JSON.stringify(m)).toBe("subscribed");
  expect(m?.signedUpAfterNoAt ?? null, "Marketing clears its hold (sends next broadcast)").toBeNull();

  mkdirSync("/tmp/one-crm-pw", { recursive: true });
  writeFileSync("/tmp/one-crm-pw/resignup.json", JSON.stringify({ slug, contactId }));
});
