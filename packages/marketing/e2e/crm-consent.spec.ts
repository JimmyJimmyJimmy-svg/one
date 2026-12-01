/**
 * W2 checker 5 B2 (Lena): a person signs up on a website form (own "subscribed"), CRM links the contact, then staff
 * set CRM "Permission to message" to "No permission". The next broadcast must not reach them. Real browser form
 * post, real CRM edit through CRM's own API, real event delivery (drained), real outbox (end-to-end rule).
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { outboxFor, signUpWithWorkspace, uid, warmUp } from "../../../tests/helpers";

test.describe.configure({ mode: "serial", timeout: 300_000 });

let page: Page;
let slug = "";
let siteUrl = "";
const id = uid();
const L = `lena-${id}@example.com`, K = `kim-${id}@example.com`;

async function drainJobs(request: APIRequestContext) {
  const r = await request.post(`/api/core/dev/drain?workspace=${encodeURIComponent(slug)}`, { headers: { authorization: `Bearer ${process.env.CRON_SECRET ?? ""}` }, timeout: 120_000 });
  if (!r.ok()) throw new Error(`drain failed: ${r.status()} ${await r.text()}`);
}
async function call<T = any>(r: APIRequestContext, method: string, url: string, data?: unknown, expectStatus?: number): Promise<T> {
  const res = await r.fetch(url, { method, data, headers: { "content-type": "application/json" } });
  const body = await res.json().catch(() => ({}));
  if (expectStatus !== undefined) expect(res.status(), JSON.stringify(body)).toBe(expectStatus);
  else expect(res.ok(), `${method} ${url}: ${res.status()} ${JSON.stringify(body)}`).toBeTruthy();
  return body as T;
}
const mkt = (p: string) => `/api/w/${slug}/marketing/${p}`;
const email = (p: string) => mkt(`email/${p}`);
const crm = (p: string) => `/api/w/${slug}/crm/${p}`;
async function eventually<T>(r: APIRequestContext, fn: () => Promise<T>, ok: (v: T) => boolean, tries = 20): Promise<T> {
  let v = await fn();
  for (let i = 0; i < tries && !ok(v); i++) { await drainJobs(r); await new Promise((res) => setTimeout(res, 1000)); v = await fn(); }
  return v;
}
const rel = (absolute: string) => { const u = new URL(absolute); return u.pathname + u.search; };

test.beforeAll(async ({ browser }) => {
  test.setTimeout(600_000);
  page = await browser.newPage();
  await warmUp(page.request, ["/", "/signup", "/onboarding", "/login"]);
  await page.goto("/signup");
  await page.waitForLoadState("networkidle", { timeout: 120_000 }).catch(() => undefined);
  slug = (await signUpWithWorkspace(page, { apps: ["marketing", "crm"] })).slug;
});
test.afterAll(async () => page?.close());

/** A visitor signs up on the published form in a browser, ticking the news box (exact browser shape). */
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

test("form sign-up, then CRM 'No permission': the broadcast skips them (an unrelated CRM edit does not)", async () => {
  const r = page.request;
  await call(r, "PATCH", email("settings"), { postalAddress: "12 Main St, Toronto ON M5V 1A1" });
  const site = await call(r, "POST", mkt("sites"), { name: `Shop ${id}`, slug: `shop-${id}` }, 201);
  await call(r, "PATCH", mkt(`pages/${site.homePageId}`), { blocks: [
    { type: "hero", heading: `Shop ${id}`, subheading: "Fresh flowers, delivered locally.", ctaLabel: "Get in touch", ctaHref: "#form" },
    { type: "form", formId: site.formId, heading: "Get in touch" }] });
  await call(r, "POST", mkt(`pages/${site.homePageId}/publish`), {});
  siteUrl = site.site.url;

  await signUpOnForm(site.site.url, "Lena Lead", L);
  await signUpOnForm(site.site.url, "Kim Keep", K);

  // Both are subscribed in Marketing (own sign-up) and CRM has created + linked a contact for each.
  const mContact = async (addr: string) => (await call(r, "GET", email(`contacts?q=${encodeURIComponent(addr)}`))).contacts.find((c: any) => c.email === addr);
  const crmContact = async (addr: string) => (await call<any[]>(r, "GET", crm(`contacts?q=${encodeURIComponent(addr)}`))).find((c: any) => c.email === addr);
  for (const addr of [L, K]) {
    const c = await eventually(r, () => mContact(addr), (c) => !!c?.crmContactId);
    expect(c.consent).toBe("subscribed");
    expect(c.crmContactId).toBeTruthy();
  }
  const lenaCrm = await eventually(r, () => crmContact(L), (c) => !!c);
  const kimCrm = await eventually(r, () => crmContact(K), (c) => !!c);

  // Staff set Lena to "No permission" in CRM; Kim only gets a phone number.
  await call(r, "PATCH", crm(`contacts/${lenaCrm.id}`), { consentBasis: "none" });
  await call(r, "PATCH", crm(`contacts/${kimCrm.id}`), { phone: "+1 416 555 0100" });
  const lena = await eventually(r, () => mContact(L), (c) => c?.consent !== "subscribed");
  expect(lena.consent).toBe("pending");
  expect(lena.crmMark).toBe("none");
  await drainJobs(r); await drainJobs(r);
  expect((await mContact(K)).consent).toBe("subscribed");
  expect((await mContact(K)).crmMark).toBe(null);

  // Broadcast to "Everyone subscribed": Kim only.
  const t = await call(r, "POST", email("templates"), { name: `News ${id}`, subject: `News ${id}`, blocks: [{ type: "text", body: "Hi,\n\nNew bouquets are in." }] }, 201);
  const b = (await call(r, "POST", email("broadcasts"), { name: `News ${id}`, templateId: t.template.id }, 201)).broadcast;
  const detail = await call(r, "GET", email(`broadcasts/${b.id}`));
  expect(detail.estimate.willSend).toBe(1);
  await call(r, "POST", email(`broadcasts/${b.id}/send`), {});
  const sent = await eventually(r, () => call(r, "GET", email(`broadcasts/${b.id}`)), (d) => d.broadcast.status === "sent");
  expect(sent.broadcast.counts.sent).toBe(1);
  expect((await outboxFor(r, K)).filter((m) => m.subject === `News ${id}`)).toHaveLength(1);
  expect((await outboxFor(r, L)).filter((m) => m.subject === `News ${id}`)).toHaveLength(0);

  // Send-time check, independent of background sync: Lena signs up on the form again. Marketing now holds her own
  // yes, CRM still says "No permission" (CRM is the record of truth for people it holds). Broadcast 2 asks CRM right
  // before sending and skips her with a visible reason.
  await signUpOnForm(site.site.url, "Lena Lead", L);
  expect((await eventually(r, () => mContact(L), (c) => c?.consent === "subscribed")).consent).toBe("subscribed");
  const b2 = (await call(r, "POST", email("broadcasts"), { name: `News 2 ${id}`, templateId: t.template.id }, 201)).broadcast;
  // Consent adjudication 2026-11-28: she is shown as signed up again, and the estimate leaves her out (matches what is sent).
  const lenaAgain = await mContact(L);
  expect(lenaAgain.signedUpAfterNoAt).toBeTruthy();
  const est2 = (await call(r, "GET", email(`broadcasts/${b2.id}`))).estimate;
  expect(est2.willSend).toBe(1);
  expect(est2.reasons.crm_no_permission).toBe(1);
  await page.goto(`/w/${slug}/marketing/email/audience`);
  await expect(page.getByRole("link").filter({ hasText: L }).getByTestId("signed-up-after-no")).toContainText(/Signed up again on .+ after permission was removed/);
  await page.goto(`/w/${slug}/marketing/email/audience/contacts/${lenaAgain.id}`);
  const note = page.getByTestId("signed-up-after-no");
  await expect(note).toContainText(/Signed up again on .+ after permission was removed/);
  const restore = note.getByRole("link", { name: "Restore permission" });
  await expect(restore).toBeVisible();
  expect(await restore.getAttribute("href")).toContain(lenaCrm.id);
  await call(r, "POST", email(`broadcasts/${b2.id}/send`), {});
  const sent2 = await eventually(r, () => call(r, "GET", email(`broadcasts/${b2.id}`)), (d) => d.broadcast.status === "sent");
  expect(sent2.broadcast.counts.sent).toBe(1);
  const lenaMsg = sent2.messages.find((m: any) => m.to === L);
  expect(lenaMsg?.status).toBe("suppressed");
  expect(lenaMsg?.reason).toBe("crm_no_permission");
  expect((await outboxFor(r, L)).filter((m) => m.subject === `News ${id}`)).toHaveLength(0);
  await page.goto(`/w/${slug}/marketing/email/broadcasts/${b2.id}`);
  await expect(page.getByTestId("recipients")).toContainText("No permission in CRM");

  // Staff restore her permission in CRM (CRM write; the Restore button leads there). The note goes and the next
  // broadcast reaches her.
  await call(r, "PATCH", crm(`contacts/${lenaCrm.id}`), { consentBasis: "express" });
  const restored = await eventually(r, () => mContact(L), (c) => !c?.signedUpAfterNoAt);
  expect(restored.signedUpAfterNoAt).toBeNull();
  expect(restored.consent).toBe("subscribed");
  const b3 = (await call(r, "POST", email("broadcasts"), { name: `News 3 ${id}`, templateId: t.template.id }, 201)).broadcast;
  expect((await call(r, "GET", email(`broadcasts/${b3.id}`))).estimate.willSend).toBe(2);
  await call(r, "POST", email(`broadcasts/${b3.id}/send`), {});
  const sent3 = await eventually(r, () => call(r, "GET", email(`broadcasts/${b3.id}`)), (d) => d.broadcast.status === "sent");
  expect(sent3.broadcast.counts.sent).toBe(2);
  expect(sent3.messages.find((m: any) => m.to === L)?.status).not.toBe("suppressed");
});

test("Audience screen labels: CRM 'No permission' on a pending contact", async () => {
  const r = page.request;
  const C = `carl-${id}@example.com`;
  const c = await call(r, "POST", crm("contacts"), { firstName: "Carl", email: C, consentBasis: "none" });
  expect(c.id).toBeTruthy();
  const mc = await eventually(r, async () => (await call(r, "GET", email(`contacts?q=${encodeURIComponent(C)}`))).contacts.find((x: any) => x.email === C), (x) => x?.crmMark === "none");
  expect(mc.consent).toBe("pending");
  await page.goto(`/w/${slug}/marketing/email/audience`);
  await expect(page.getByRole("link").filter({ hasText: C })).toContainText("No permission");
  // Staff cannot mark them "Said yes" in Marketing while CRM says No (restore happens in CRM; one write path).
  const refused = await call(r, "POST", email("contacts"), { email: C, consent: "express" }, 400);
  expect(JSON.stringify(refused)).toContain("Restore permission in CRM");
  const after = (await call(r, "GET", email(`contacts?q=${encodeURIComponent(C)}`))).contacts.find((x: any) => x.email === C);
  expect(after.consent).toBe("pending");
});

test("someone who unsubscribed signs up on the form again: still unsubscribed, and the contact says why (crm L6)", async () => {
  const r = page.request;
  expect(siteUrl).toBeTruthy();
  const mContact = async (addr: string) => (await call(r, "GET", email(`contacts?q=${encodeURIComponent(addr)}`))).contacts.find((c: any) => c.email === addr);
  const kim = await mContact(K);
  expect(kim.consent).toBe("subscribed");
  await call(r, "POST", email(`contacts/${kim.id}/unsubscribe`), {});
  expect((await mContact(K)).consent).toBe("unsubscribed");
  await page.goto(`/w/${slug}/marketing/email/audience/contacts/${kim.id}`);
  await expect(page.getByTestId("signed-up-while-out")).toHaveCount(0);
  await signUpOnForm(siteUrl, "Kim Keep", K);
  await drainJobs(r);
  expect((await mContact(K)).consent).toBe("unsubscribed");
  const day = new Date().toLocaleDateString("en", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
  await page.goto(`/w/${slug}/marketing/email/audience/contacts/${kim.id}`);
  await expect(page.getByTestId("signed-up-while-out")).toContainText(`Signed up again on ${day}. Still not emailed: they unsubscribed earlier`);
});
