/**
 * Owner ruling M3 (2026-11-28): a member (crm.records.edit, no crm.records.delete) who undoes their own import ARCHIVES
 * the records: they leave Sales, show under Import > "Archived from imports", and can be brought back (audited).
 * An admin (crm.records.delete) undoing an import removes them as before (nothing to bring back).
 * Real path: integrations file import -> core ctx.records -> CRM removeImported, then the CRM restore API + Import page.
 * Needs: SERVER_CMD="env ONE_STUB_MODULES=erp,marketing,messaging ONE_INTEGRATIONS=1 npx pnpm dev:module crm".
 */
import { expect, test, type APIRequestContext, type Browser, type Page } from "@playwright/test";
import { signUpWithWorkspace, uid, warmUp } from "../../../tests/helpers";

test.describe.configure({ mode: "serial", timeout: 300_000 });
test.use({ actionTimeout: 120_000, navigationTimeout: 120_000 });

const id = uid();
let owner: Page, member: Page, slug = "";
const crm = (p: string) => `/api/w/${slug}/crm/${p}`;
const integ = (p: string) => `/api/w/${slug}/integrations/${p}`;
async function raw(r: APIRequestContext, method: string, url: string, data?: unknown) {
  const res = await r.fetch(url, { method, data, headers: { "content-type": "application/json" } });
  return { status: res.status(), body: (await res.json().catch(() => ({}))) as any };
}
async function call(r: APIRequestContext, method: string, url: string, data?: unknown) {
  const x = await raw(r, method, url, data);
  expect(x.status < 300, `${method} ${url}: ${x.status} ${JSON.stringify(x.body)}`).toBeTruthy();
  return x.body;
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
  await warmUp(request, ["/signup", "/api/w/x/integrations/files/types", "/api/w/x/crm/contacts"]);
  owner = await browser.newPage();
  ({ slug } = await signUpWithWorkspace(owner, { apps: ["crm", "integrations"] }));
  member = await invite(browser, "meg");
});
test.afterAll(async () => { await owner?.close(); await member?.close(); });

const email = (n: string) => `${n}-${id}@example.com`;

test("member undo archives; admin and member both see it; bring back restores; a second restore is refused", async () => {
  const m = member.request;
  const s = await importFile(m, "mine.csv", ["First name,Last name,Email", `Ivy,Arch ${id},${email("ivy")}`, `Jon,Arch ${id},${email("jon")}`].join("\n"));
  const undo = await call(m, "POST", integ(`files/imports/${s.id}/undo`), {});
  expect(undo.removed, JSON.stringify(undo)).toBe(2);
  expect((await call(m, "GET", crm(`contacts?q=${id}`))).length).toBe(0);

  const mine = (await call(m, "GET", crm("imports/archived"))).items as any[];
  const ivy = mine.find((x) => x.detail === email("ivy"));
  expect(ivy, JSON.stringify(mine)).toBeTruthy();
  expect(ivy).toMatchObject({ type: "contact", reason: "undo_import", mine: true });
  const all = (await call(owner.request, "GET", crm("imports/archived"))).items as any[];
  expect(all.filter((x) => x.detail?.includes(id)).length).toBe(2);

  const back = await call(m, "POST", crm(`imports/archived/${ivy.id}/restore`), {});
  expect(back).toMatchObject({ ok: true, type: "contact" });
  const list = await call(m, "GET", crm(`contacts?q=${id}`));
  expect(list.map((c: any) => c.email)).toEqual([email("ivy")]);
  const timeline = await call(m, "GET", crm(`contacts/${back.id}/timeline`));
  expect(JSON.stringify(timeline)).toContain("Brought back from an archived import");
  expect((await raw(m, "POST", crm(`imports/archived/${ivy.id}/restore`), {})).status).toBe(404);
  // Members may import, but CRM export stays admin-only.
  const exp = await m.get(integ("files/export/crm.contact?format=csv"));
  expect(exp.status(), await exp.text()).not.toBe(200);
});

test("bring back is refused in plain words when someone with that email is already in Sales", async () => {
  const m = member.request;
  const jon = ((await call(m, "GET", crm("imports/archived"))).items as any[]).find((x) => x.detail === email("jon"));
  await call(owner.request, "POST", crm("contacts"), { firstName: "Jon", email: email("jon") });
  const r = await raw(m, "POST", crm(`imports/archived/${jon.id}/restore`), {});
  expect(r.status).toBe(409);
  expect(JSON.stringify(r.body)).toContain("is already in Sales");
});

test("bring back keeps an unsubscribe recorded on a newer copy of the same person (checker H1)", async () => {
  const o = owner.request, m = member.request;
  // The owner's Jon unsubscribes (via an import), then the owner deletes that copy.
  await importFile(o, "optout.csv", ["First name,Email,Unsubscribed", `Jon,${email("jon")},yes`].join("\n"));
  const ownersJon = (await call(o, "GET", crm(`contacts?q=${email("jon")}`)))[0];
  expect(ownersJon?.email_opt_out_at, JSON.stringify(ownersJon)).toBeTruthy();
  await call(o, "DELETE", crm(`contacts/${ownersJon.id}`));
  const jon = ((await call(m, "GET", crm("imports/archived"))).items as any[]).find((x) => x.detail === email("jon"));
  const back = await call(m, "POST", crm(`imports/archived/${jon.id}/restore`), {});
  const c = await call(m, "GET", crm(`contacts/${back.id}`));
  expect(c.email_opt_out_at ?? c.contact?.email_opt_out_at, JSON.stringify(c).slice(0, 400)).toBeTruthy();
});

test("admin undo deletes (nothing to bring back)", async () => {
  const o = owner.request;
  const s = await importFile(o, "admin.csv", ["First name,Email", `Kai,${email("kai")}`].join("\n"));
  const undo = await call(o, "POST", integ(`files/imports/${s.id}/undo`), {});
  expect(undo.removed, JSON.stringify(undo)).toBe(1);
  const all = (await call(o, "GET", crm("imports/archived"))).items as any[];
  expect(all.find((x) => x.detail === email("kai"))).toBeFalsy();
});

test("Import page: archived list with Bring back, desktop and phone", async () => {
  const m = member.request;
  const s = await importFile(m, "ui.csv", ["First name,Last name,Email", `Lou,Arch ${id},${email("lou")}`].join("\n"));
  await call(m, "POST", integ(`files/imports/${s.id}/undo`), {});
  await member.goto(`/w/${slug}/crm/import`);
  const card = member.getByTestId("archived-imports");
  await expect(card.getByText(`Lou Arch ${id}`)).toBeVisible();
  await member.screenshot({ path: "/tmp/crm-shots/m3_archived_desktop.png", fullPage: true });
  await member.setViewportSize({ width: 390, height: 844 });
  await member.reload();
  await expect(card.getByText(`Lou Arch ${id}`)).toBeVisible();
  await member.screenshot({ path: "/tmp/crm-shots/m3_archived_mobile.png", fullPage: true });
  await member.setViewportSize({ width: 1440, height: 900 });
  await member.reload();
  const row = card.locator("li").filter({ hasText: `Lou Arch ${id}` });
  await row.getByRole("button", { name: "Bring back" }).click();
  await member.getByRole("button", { name: "Bring back" }).last().click(); // confirm dialog
  await expect(member.getByText("Brought back to Sales")).toBeVisible();
  const list = await call(m, "GET", crm(`contacts?q=${id}`));
  expect(list.map((c: any) => c.email)).toContain(email("lou"));
});
