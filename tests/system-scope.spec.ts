/**
 * Background jobs run as the workspace's
 * Automations agent, which reads every record of its own workspace whatever an admin removes from the Admin role.
 * Scenario: an admin unticks CRM "See everyone's records" on the Admin role. CRM contacts owned by a person (not the
 * agent) must still be checked at send time: the yes is sent, the "No permission" is skipped with the CRM reason, and
 * no recipient falls to "Couldn't check permission in CRM". Real role edit in the browser, real CRM API, real
 * delivery (drained), real outbox.
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { outboxFor, signUpWithWorkspace, uid } from "./helpers";

test.describe.configure({ mode: "serial", timeout: 600_000 });

let page: Page;
let slug = "";
const id = uid();
const YES = `ann-${id}@example.com`, NO = `nora-${id}@example.com`;

async function drain(r: APIRequestContext) {
  const res = await r.post(`/api/core/dev/drain?workspace=${encodeURIComponent(slug)}`, { headers: { authorization: `Bearer ${process.env.CRON_SECRET ?? ""}` }, timeout: 120_000 });
  if (!res.ok()) throw new Error(`drain failed: ${res.status()} ${await res.text()}`);
}
async function call<T = any>(r: APIRequestContext, method: string, url: string, data?: unknown): Promise<T> {
  const res = await r.fetch(url, { method, data, headers: { "content-type": "application/json" } });
  const body = await res.json().catch(() => ({}));
  expect(res.ok(), `${method} ${url}: ${res.status()} ${JSON.stringify(body)}`).toBeTruthy();
  return body as T;
}
async function eventually<T>(r: APIRequestContext, fn: () => Promise<T>, ok: (v: T) => boolean, tries = 25): Promise<T> {
  let v = await fn();
  for (let i = 0; i < tries && !ok(v); i++) { await drain(r); await new Promise((res) => setTimeout(res, 1000)); v = await fn(); }
  return v;
}

test.beforeAll(async ({ browser }) => {
  page = await browser.newPage();
  slug = (await signUpWithWorkspace(page, { apps: ["marketing", "crm"] })).slug;
});
test.afterAll(async () => page?.close());

test("Admin without 'See everyone's records': send-time consent checks still see owned contacts", async () => {
  const r = page.request;
  const email = (p: string) => `/api/w/${slug}/marketing/email/${p}`;
  const crm = (p: string) => `/api/w/${slug}/crm/${p}`;

  // Admin role edit in the browser: untick CRM "See everyone's records" and save.
  await page.goto(`/w/${slug}/settings/roles`);
  const admin = page.locator("section, div").filter({ has: page.getByRole("button", { name: "Save Admin" }) }).last();
  const viewAll = admin.getByLabel("See everyone's records");
  await expect(viewAll).toBeChecked();
  await viewAll.uncheck();
  await admin.getByRole("button", { name: "Save Admin" }).click();
  await expect(page.getByText("Role saved.")).toBeVisible();
  await page.reload();
  await expect(page.locator("section, div").filter({ has: page.getByRole("button", { name: "Save Admin" }) }).last().getByLabel("See everyone's records")).not.toBeChecked();

  // Two CRM contacts owned by the workspace owner (a person, not the Automations agent).
  await call(r, "PATCH", email("settings"), { postalAddress: "12 Main St, Toronto ON M5V 1A1" });
  await call(r, "POST", crm("contacts"), { firstName: "Ann", email: YES, consentBasis: "express" });
  await call(r, "POST", crm("contacts"), { firstName: "Nora", email: NO, consentBasis: "express" });
  const mContact = async (addr: string) => (await call(r, "GET", email(`contacts?q=${encodeURIComponent(addr)}`))).contacts.find((c: any) => c.email === addr);
  for (const addr of [YES, NO]) expect((await eventually(r, () => mContact(addr), (c) => c?.consent === "subscribed"))?.consent).toBe("subscribed");

  // Staff set Nora to "No permission", then send.
  const nora = (await call<any[]>(r, "GET", crm(`contacts?q=${encodeURIComponent(NO)}`))).find((c: any) => c.email === NO);
  await call(r, "PATCH", crm(`contacts/${nora.id}`), { consentBasis: "none" });

  const t = await call(r, "POST", email("templates"), { name: `Note ${id}`, subject: `Note ${id}`, blocks: [{ type: "text", body: "Hi,\n\nA short note." }] });
  const b = (await call(r, "POST", email("broadcasts"), { name: `Note ${id}`, templateId: t.template.id })).broadcast;
  await call(r, "POST", email(`broadcasts/${b.id}/send`), {});
  const sent = await eventually(r, () => call(r, "GET", email(`broadcasts/${b.id}`)), (d) => d.broadcast.status === "sent");

  const unchecked = sent.messages.filter((m: any) => m.reason === "crm_unchecked");
  expect(unchecked, "no recipient falls to 'Couldn't check permission in CRM' (system reads stay whole)").toHaveLength(0);
  expect(sent.messages.find((m: any) => m.to === YES)?.status, "the yes is sent (not skipped silently)").not.toBe("suppressed");
  expect((await outboxFor(r, YES)).filter((m) => m.subject === `Note ${id}`)).toHaveLength(1);
  const noraMsg = sent.messages.find((m: any) => m.to === NO);
  // Nora is either dropped before the send (sync applied No first) or skipped at send time with the CRM reason.
  if (noraMsg) { expect(noraMsg.status).toBe("suppressed"); expect(noraMsg.reason).toBe("crm_no_permission"); }
  expect((await outboxFor(r, NO)).filter((m) => m.subject === `Note ${id}`), "the No permission is never sent (no fail open)").toHaveLength(0);
});
