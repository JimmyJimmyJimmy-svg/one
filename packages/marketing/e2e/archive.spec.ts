/**
 * M3 archive seam (crm 2026-11-28): a member undoes their own CRM import -> CRM ARCHIVES the records and sends
 * crm.contact.deleted archived:true; Bring back sends crm.contact.created restored:true. Marketing keeps the row
 * (history, lists), hides it and sends nothing while archived; an unsubscribe received meanwhile reaches CRM on restore.
 * Real path: integrations file import -> CRM, CRM consent edit, broadcast + outbox, unsubscribe link, CRM undo/restore.
 * Needs: SERVER_CMD="env ONE_STUB_MODULES=erp,messaging ONE_INTEGRATIONS=1 npx pnpm dev:module marketing" + CRON_SECRET.
 */
import { expect, test, type APIRequestContext, type Browser, type Page } from "@playwright/test";
import { outboxFor, signUpWithWorkspace, uid, warmUp } from "../../../tests/helpers";

test.describe.configure({ mode: "serial", timeout: 300_000 });
test.use({ actionTimeout: 120_000, navigationTimeout: 120_000 });

const id = uid();
let owner: Page, member: Page, slug = "";
const crm = (p: string) => `/api/w/${slug}/crm/${p}`;
const integ = (p: string) => `/api/w/${slug}/integrations/${p}`;
const mail = (p: string) => `/api/w/${slug}/marketing/email/${p}`;
const addr = (n: string) => `${n}-${id}@example.com`;
const rel = (absolute: string) => { const u = new URL(absolute); return u.pathname + u.search; };
const linkIn = (text: string, kind: "c" | "u") => text.match(new RegExp(`https?://\\S+/marketing/${kind}/[A-Za-z0-9._~%-]+`))?.[0] ?? null;

async function raw(r: APIRequestContext, method: string, url: string, data?: unknown) {
  const res = await r.fetch(url, { method, data, headers: { "content-type": "application/json" } });
  return { status: res.status(), body: (await res.json().catch(() => ({}))) as any };
}
async function call(r: APIRequestContext, method: string, url: string, data?: unknown) {
  const x = await raw(r, method, url, data);
  expect(x.status < 300, `${method} ${url}: ${x.status} ${JSON.stringify(x.body)}`).toBeTruthy();
  return x.body;
}
async function drain(r: APIRequestContext) {
  const res = await r.post(`/api/core/dev/drain?workspace=${encodeURIComponent(slug)}`, { headers: { authorization: `Bearer ${process.env.CRON_SECRET ?? ""}` }, timeout: 120_000 });
  if (!res.ok()) throw new Error(`drain failed: ${res.status()} ${await res.text()}`);
}
async function eventually<T>(r: APIRequestContext, fn: () => Promise<T>, ok: (v: T) => boolean, tries = 20): Promise<T> {
  let v = await fn();
  for (let i = 0; i < tries && !ok(v); i++) { await drain(r); await new Promise((res) => setTimeout(res, 1000)); v = await fn(); }
  return v;
}
async function importFile(r: APIRequestContext, name: string, csv: string) {
  const up = await r.post(integ("files/imports"), { multipart: { recordRef: "crm.contact", file: { name, mimeType: "text/csv", buffer: Buffer.from(csv) } } });
  expect(up.status(), await up.text()).toBe(201);
  const s = await up.json();
  const run = await r.post(integ(`files/imports/${s.id}/run`), { data: { dryRun: false } });
  expect(run.status(), await run.text()).toBe(200);
  return s;
}
async function invite(browser: Browser, who: string) {
  const o = await (await browser.newContext({ storageState: await owner.context().storageState() })).newPage();
  await o.goto(`/w/${slug}/settings/members`);
  await o.getByLabel("Email").fill(`${who}-${id}@example.com`);
  await o.getByLabel("Role", { exact: true }).selectOption("member");
  await o.getByRole("button", { name: "Send invite" }).click();
  const link = (await o.getByRole("status").filter({ hasText: "Invite sent" }).textContent())!.match(/https?:\/\/\S+\/invite\/\S+/)![0];
  const g = await (await browser.newContext()).newPage();
  await g.goto(new URL(link).pathname);
  await g.getByRole("link", { name: "Create an account to join" }).click();
  await g.getByLabel("Your name").fill("Meg Member");
  await g.getByLabel("Password").fill(`pw-${id}-${who}`);
  await g.getByRole("button", { name: "Create account" }).click();
  await g.getByRole("button", { name: "Accept and join" }).click();
  await g.waitForURL(`**/w/${slug}`, { timeout: 120_000 });
  await o.close();
  return g;
}

test.beforeAll(async ({ browser, request }) => {
  test.setTimeout(600_000);
  await warmUp(request, ["/signup", "/api/w/x/integrations/files/types", "/api/w/x/crm/contacts", "/api/w/x/marketing/email/contacts"]);
  owner = await browser.newPage();
  ({ slug } = await signUpWithWorkspace(owner, { apps: ["crm", "integrations", "marketing"] }));
  member = await invite(browser, "meg");
});
test.afterAll(async () => { await owner?.close(); await member?.close(); });

test("archive hides and stops email; unsubscribe while archived reaches CRM on Bring back; history kept", async () => {
  const o = owner.request, m = member.request;
  const IVY = addr("ivy"), JON = addr("jon");
  const mContact = async (e: string) => ((await call(o, "GET", mail(`contacts?q=${encodeURIComponent(e)}`))).contacts as any[]).find((c) => c.email === e);

  // Member imports two people into CRM; Marketing mirrors both.
  const s = await importFile(m, "people.csv", ["First name,Last name,Email", `Ivy,Arch ${id},${IVY}`, `Jon,Arch ${id},${JON}`].join("\n"));
  const ivyCrm = (await call(o, "GET", crm(`contacts?q=${encodeURIComponent(IVY)}`)))[0];
  await call(o, "PATCH", crm(`contacts/${ivyCrm.id}`), { consentBasis: "express" });
  const ivy = await eventually(o, () => mContact(IVY), (c) => c?.consent === "subscribed");
  expect(ivy.consent).toBe("subscribed");
  expect(await eventually(o, () => mContact(JON), (c) => !!c)).toBeTruthy();

  // History: Ivy on a list and sent one broadcast (unsubscribe link kept for later).
  await call(o, "PATCH", mail("settings"), { postalAddress: "12 Main St, Toronto ON M5V 1A1" });
  const seg = (await call(o, "POST", mail("segments"), { name: `Arch list ${id}`, kind: "static" })).segment;
  expect((await call(o, "POST", mail(`segments/${seg.id}/members`), { emails: `${IVY}, ${JON}` })).added).toBe(2);
  const tpl = (await call(o, "POST", mail("templates"), { name: `Arch ${id}`, subject: `Arch news ${id}`, blocks: [{ type: "heading", text: "News" }, { type: "text", body: "Hello from the shop." }] })).template;
  const b1 = (await call(o, "POST", mail("broadcasts"), { name: `Arch one ${id}`, templateId: tpl.id })).broadcast;
  await call(o, "POST", mail(`broadcasts/${b1.id}/send`), {});
  await eventually(o, () => call(o, "GET", mail(`broadcasts/${b1.id}`)), (d) => d.broadcast.status === "sent");
  const sent = (await outboxFor(o, IVY)).filter((x) => x.subject === `Arch news ${id}`);
  expect(sent).toHaveLength(1);
  const unsub = linkIn(sent[0]!.body, "u")!;
  expect(unsub).toBeTruthy();

  // Member undoes the import: CRM archives; Marketing hides both and keeps the rows.
  await call(m, "POST", integ(`files/imports/${s.id}/undo`), {});
  expect(await eventually(o, () => mContact(IVY), (c) => !c)).toBeUndefined();
  expect(await mContact(JON)).toBeUndefined();
  expect((await raw(o, "GET", mail(`contacts/${ivy.id}`))).status).toBe(404);
  expect((await call(o, "GET", mail(`segments/${seg.id}`))).members ?? []).toHaveLength(0);
  // Nothing goes to an archived person: a new broadcast to everyone subscribed has nobody.
  const b2 = (await call(o, "POST", mail("broadcasts"), { name: `Arch two ${id}`, templateId: tpl.id })).broadcast;
  expect((await call(o, "GET", mail(`broadcasts/${b2.id}`))).estimate.willSend).toBe(0);

  // Ivy clicks the unsubscribe link from the earlier email while archived: it still works.
  await owner.goto(rel(unsub));
  await owner.getByRole("button", { name: "Unsubscribe" }).click();
  await expect(owner.getByRole("heading", { name: "You're unsubscribed" })).toBeVisible();

  // Member brings Ivy back in CRM: Marketing shows the same row again (lists, sent email kept), unsubscribed,
  // and CRM gets the opt-out.
  const arch = ((await call(m, "GET", crm("imports/archived"))).items as any[]).find((x) => x.detail === IVY);
  const back = await call(m, "POST", crm(`imports/archived/${arch.id}/restore`), {});
  const shown = await eventually(o, () => mContact(IVY), (c) => !!c);
  expect(shown.id).toBe(ivy.id);
  expect(shown.consent).toBe("unsubscribed");
  const detail = await call(o, "GET", mail(`contacts/${ivy.id}`));
  expect(detail.segments.map((x: any) => x.id)).toContain(seg.id);
  expect(detail.messages.map((x: any) => x.subject)).toContain(`Arch news ${id}`);
  const crmIvy = await eventually(o, () => call(o, "GET", crm(`contacts/${back.id}`)), (c) => !!(c.email_opt_out_at ?? c.contact?.email_opt_out_at));
  expect(crmIvy.email_opt_out_at ?? crmIvy.contact?.email_opt_out_at, JSON.stringify(crmIvy).slice(0, 400)).toBeTruthy();
  // Jon stays hidden (not brought back) and is not added to a sequence or list by address.
  expect(await mContact(JON)).toBeUndefined();
  const add2 = await raw(o, "POST", mail(`segments/${seg.id}/members`), { emails: JON });
  expect(add2.status).toBe(200);
  expect(add2.body.added).toBe(0);
  expect(add2.body.notFound).toEqual([JON]);
  // Staff use the address again in Marketing: the same row shows again as its own person (unlinked from the
  // archived CRM record, which CRM also lets be used again).
  const again = await call(o, "POST", mail("contacts"), { email: JON, consent: "express" });
  expect(again.created).toBe(false);
  expect(again.contact.crmContactId).toBeNull();
  expect((await mContact(JON))?.consent).toBe("subscribed");
});
