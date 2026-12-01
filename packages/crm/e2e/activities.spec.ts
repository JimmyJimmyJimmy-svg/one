/**
 * crm.activity (integrations ask 2026-11-29T12:05Z) + small import/export asks (12:35Z), through the real customer path
 * (integrations file import -> core ctx.records -> CRM) on a real server + the shared dev DB.
 * Needs: SERVER_CMD="env ONE_STUB_MODULES=erp,marketing,messaging ONE_INTEGRATIONS=1 npx pnpm dev:module crm".
 * The sync path (row ids, deleted, participants changing) is covered by a separate sync probe (not shipped).
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { signUpWithWorkspace, uid, warmUp } from "../../../tests/helpers";

test.describe.configure({ mode: "serial", timeout: 300_000 });
test.use({ actionTimeout: 120_000, navigationTimeout: 120_000 });

let page: Page;
let slug = "";
const id = uid();
const api = (p: string) => `/api/w/${slug}/crm/${p}`;
const integ = (p: string) => `/api/w/${slug}/integrations/${p}`;
async function call<T = any>(r: APIRequestContext, method: string, url: string, data?: unknown): Promise<T> {
  const res = await r.fetch(url, { method, data, headers: { "content-type": "application/json" } });
  const body = await res.json().catch(() => ({}));
  expect(res.ok(), `${method} ${url}: ${res.status()} ${JSON.stringify(body)}`).toBeTruthy();
  return body as T;
}
async function importFile(r: APIRequestContext, ref: string, name: string, csv: string) {
  const up = await r.post(integ("files/imports"), { multipart: { recordRef: ref, file: { name, mimeType: "text/csv", buffer: Buffer.from(csv) } } });
  expect(up.status(), await up.text()).toBe(201);
  const s = await up.json();
  const run = await r.post(integ(`files/imports/${s.id}/run`), { data: { dryRun: false } });
  const out = await run.json();
  expect(run.status(), JSON.stringify(out)).toBe(200);
  return { session: s, out };
}

const ADA = `ada-${id}@example.com`, BOB = `bob-${id}@example.com`;
let ada = "", bob = "", company = "";

test.beforeAll(async ({ browser, request }) => {
  test.setTimeout(400_000);
  await warmUp(request, ["/signup", "/api/w/x/integrations/files/types", "/api/w/x/crm/contacts"]);
  page = await browser.newPage();
  ({ slug } = await signUpWithWorkspace(page, { apps: ["crm", "integrations"] }));
  const r = page.request;
  company = (await call(r, "POST", api("companies"), { name: `Acme ${id}` })).id;
  ada = (await call(r, "POST", api("contacts"), { firstName: "Ada", lastName: `Lace${id}`, email: ADA, companyId: company })).id;
  bob = (await call(r, "POST", api("contacts"), { firstName: "Bob", lastName: `Stone${id}`, email: BOB, companyId: company })).id;
  for (const e of ["1", "2"]) await call(r, "POST", api("contacts"), { firstName: "Sam", lastName: `Twin${id}`, email: `sam${e}-${id}@example.com` });
});
test.afterAll(async () => page?.close());

let imp: { session: any; out: any };

test("type is offered with the agreed field keys", async () => {
  const types = await call<any[]>(page.request, "GET", integ("files/types?purpose=import"));
  const t = types.find((x) => x.ref === "crm.activity");
  expect(t, JSON.stringify(types.map((x) => x.ref))).toBeTruthy();
  expect(t.fields.map((f: any) => f.key)).toEqual(["type", "subject", "body", "occurred_at", "ends_at", "all_day", "location", "video_link", "direction", "participants", "thread_key", "status", "my_response", "my_email"]);
  const exp = await call<any[]>(page.request, "GET", integ("files/types?purpose=export"));
  expect(exp.map((x) => x.ref), "meetings and emails are not exported").not.toContain("crm.activity");
});

test("meetings and emails land on the matching contacts only; no contact = skipped with the agreed message", async () => {
  const r = page.request;
  const csv = [
    "Type,Subject,Snippet,When,Ends,Location,Direction,Attendees",
    `meeting,Kickoff ${id},,2026-11-20T15:00:00Z,2026-11-20T16:00:00Z,Room 1,,"Ada <${ADA}>; ${BOB}; stranger-${id}@nowhere.test"`,
    `email,Quote ${id},Thanks for the quote,2026-11-21T09:00:00Z,,,inbound,${ADA}`,
    `email,Nobody ${id},,2026-11-21T09:00:00Z,,,outbound,nobody-${id}@nowhere.test`,
  ].join("\n");
  imp = await importFile(r, "crm.activity", "activity.csv", csv);
  expect(imp.out.counts.created, JSON.stringify(imp.out)).toBe(2);
  expect(JSON.stringify(imp.out)).toContain("No contact in One for these addresses.");
  const tl = await call<any[]>(r, "GET", api(`contacts/${ada}/timeline`));
  const meet = tl.find((x) => x.subject === `Kickoff ${id}`), mail = tl.find((x) => x.subject === `Quote ${id}`);
  expect(meet?.type, JSON.stringify(tl)).toBe("meeting");
  expect(meet.meta).toMatchObject({ record: "crm.activity", imported: true, location: "Room 1" });
  expect(mail?.type).toBe("email");
  expect(mail.meta.direction).toBe("inbound");
  expect(mail.body).toBe("Thanks for the quote");
  const tb = await call<any[]>(r, "GET", api(`contacts/${bob}/timeline`));
  expect(tb.some((x) => x.subject === `Kickoff ${id}`), "Bob was in the meeting too").toBeTruthy();
  expect(tb.some((x) => x.subject === `Quote ${id}`)).toBeFalsy();
  const tc = await call<any[]>(r, "GET", api(`companies/${company}/timeline`));
  expect(tc.filter((x) => x.subject === `Kickoff ${id}`).length, "one meeting with two of the company's people shows once").toBe(1);
  const list = await call<any[]>(r, "GET", api(`contacts?q=${id}`));
  expect(list.find((c) => c.email === `stranger-${id}@nowhere.test`), "never creates contacts from addresses").toBeFalsy();
});

test("contact page shows where it came from", async () => {
  await page.goto(`/w/${slug}/crm/contacts/${ada}`);
  await expect(page.getByText(`Meeting: Kickoff ${id}`).first()).toBeVisible();
  await expect(page.getByText(`Received email: Quote ${id}`).first()).toBeVisible();
  await expect(page.getByText("From a file").first()).toBeVisible();
  await page.screenshot({ path: `/tmp/crm-shots/activities_contact_${id}.png`, fullPage: true });
});

test("undo removes them from every timeline", async () => {
  const r = page.request;
  const undo = await call(r, "POST", integ(`files/imports/${imp.session.id}/undo`), {});
  expect(undo.removed, JSON.stringify(undo)).toBe(2);
  for (const c of [ada, bob]) {
    const tl = await call<any[]>(r, "GET", api(`contacts/${c}/timeline`));
    expect(tl.some((x) => String(x.subject ?? "").includes(id) && x.meta?.record === "crm.activity"), JSON.stringify(tl)).toBeFalsy();
  }
});

test("deal import relinks the contact by name, by 'Name <email>', and says so when two people share a name", async () => {
  const r = page.request;
  const csv = [
    "Deal name,Contact",
    `By name ${id},Ada Lace${id}`,
    `By display ${id},Bob Stone${id} <${BOB}>`,
    `Twins ${id},Sam Twin${id}`,
  ].join("\n");
  const { out } = await importFile(r, "crm.deal", "deals.csv", csv);
  expect(out.counts.created, JSON.stringify(out)).toBe(3);
  expect(JSON.stringify(out)).toContain(`More than one contact is called`);
  const board = await call(r, "GET", api("board"));
  const deal = (t: string) => board.deals.find((d: any) => d.title === t);
  const contactOf = async (t: string) => { const d = await call(r, "GET", api(`deals/${deal(t).id}`)); return d.deal.primary_contact_id ?? d.deal.primaryContactId ?? null; };
  expect(await contactOf(`By name ${id}`)).toBe(ada);
  expect(await contactOf(`By display ${id}`)).toBe(bob);
  expect(await contactOf(`Twins ${id}`)).toBeNull();
});

test("People > Export downloads contacts-YYYY-MM-DD.csv (same name as the Integrations export)", async () => {
  await page.goto(`/w/${slug}/crm/contacts`);
  const [dl] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Export" }).click()]);
  expect(dl.suggestedFilename()).toMatch(/^contacts-\d{4}-\d{2}-\d{2}\.csv$/);
});
