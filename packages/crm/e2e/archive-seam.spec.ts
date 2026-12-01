/**
 * M3 archive seam, CRM side (marketing M3_ARCHIVE_SEAM_DONE 2026-11-28T23:39Z): checks what Marketing shows for
 * the CRM paths Marketing's own archive.spec does not drive: the address reused by a NEW live CRM record while the old
 * one is archived (Bring back then refused), and Bring back re-linking the same Marketing row to the CRM record.
 * Needs Marketing live: SERVER_CMD="env ONE_STUB_MODULES=erp,messaging ONE_INTEGRATIONS=1 npx pnpm dev:module crm" + CRON_SECRET.
 */
import { expect, test, type APIRequestContext, type Browser, type Page } from "@playwright/test";
import { signUpWithWorkspace, uid, warmUp } from "../../../tests/helpers";

test.describe.configure({ mode: "serial", timeout: 300_000 });
test.use({ actionTimeout: 120_000, navigationTimeout: 120_000 });

const id = uid();
let owner: Page, member: Page, slug = "";
const crm = (p: string) => `/api/w/${slug}/crm/${p}`;
const integ = (p: string) => `/api/w/${slug}/integrations/${p}`;
const mail = (p: string) => `/api/w/${slug}/marketing/email/${p}`;
const addr = (n: string) => `${n}-${id}@example.com`;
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

test("archive hides in Marketing; a new CRM record with the address shows again; Bring back re-links the same row", async () => {
  const o = owner.request, m = member.request;
  const IVY = addr("ivy"), JON = addr("jon");
  const mContact = async (e: string) => ((await call(o, "GET", mail(`contacts?q=${encodeURIComponent(e)}`))).contacts as any[]).find((c) => c.email === e);

  const s = await importFile(m, "people.csv", ["First name,Last name,Email", `Ivy,Seam ${id},${IVY}`, `Jon,Seam ${id},${JON}`].join("\n"));
  const ivy0 = await eventually(o, () => mContact(IVY), (c) => !!c);
  const jon0 = await eventually(o, () => mContact(JON), (c) => !!c);
  expect(ivy0 && jon0, "Marketing mirrors both imported contacts").toBeTruthy();

  await call(m, "POST", integ(`files/imports/${s.id}/undo`), {});
  expect(await eventually(o, () => mContact(IVY), (c) => !c), "Ivy hidden in Marketing after archive").toBeUndefined();
  expect(await eventually(o, () => mContact(JON), (c) => !c), "Jon hidden in Marketing after archive").toBeUndefined();

  // Owner adds Jon again as a NEW live CRM record: Marketing shows the address again.
  const jonNew = await call(o, "POST", crm("contacts"), { firstName: "Jon", lastName: `New ${id}`, email: JON });
  const jonNewId = jonNew.id ?? jonNew.contact?.id;
  const jon1 = await eventually(o, () => mContact(JON), (c) => !!c);
  expect(jon1, "Jon shows in Marketing for the new CRM record").toBeTruthy();
  // Bring back of the old Jon is refused in plain words; Marketing still shows Jon (no re-hide).
  const jonArch = ((await call(m, "GET", crm("imports/archived"))).items as any[]).find((x) => x.detail === JON);
  const refused = await raw(m, "POST", crm(`imports/archived/${jonArch.id}/restore`), {});
  expect(refused.status).toBe(409);
  expect(JSON.stringify(refused.body)).toContain("is already in Sales");
  await drain(o);
  expect(await mContact(JON), "Jon still visible after a refused Bring back").toBeTruthy();
  // Removing the new CRM Jon hides the address in Marketing again (normal delete path still works).
  await call(o, "DELETE", crm(`contacts/${jonNewId}`));
  expect(await eventually(o, () => mContact(JON), (c) => !c), "Jon hidden after the new CRM record is deleted").toBeUndefined();

  // Bring back Ivy: the SAME Marketing row shows again, linked to the restored CRM record.
  const ivyArch = ((await call(m, "GET", crm("imports/archived"))).items as any[]).find((x) => x.detail === IVY);
  const back = await call(m, "POST", crm(`imports/archived/${ivyArch.id}/restore`), {});
  const ivy1 = await eventually(o, () => mContact(IVY), (c) => !!c);
  expect(ivy1?.id, "same Marketing row after Bring back").toBe(ivy0.id);
  const detail = await call(o, "GET", mail(`contacts/${ivy0.id}`));
  expect(detail.contact?.crmContactId, JSON.stringify(detail).slice(0, 400)).toBe(back.id);
});
