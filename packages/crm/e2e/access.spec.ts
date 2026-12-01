/**
 * Own-scope + data-integrity regressions from the independent re-check (H1, M5, M1, M4, M7), through the API surface.
 * A guest sees only records they own: no timelines, agreements or details of other people's records.
 */
import { expect, test, type Browser, type APIRequestContext, type Page } from "@playwright/test";
import { signUpWithWorkspace, uid } from "../../../tests/helpers";

test.describe.configure({ mode: "serial", timeout: 600_000 });
test.use({ actionTimeout: 150_000, navigationTimeout: 150_000 });

const run = uid();
let owner: Page, guest: Page, member: Page, slug = "";
const api = (p: string) => `/api/w/${slug}/crm/${p}`;
async function call<T = any>(r: APIRequestContext, method: string, p: string, data?: unknown): Promise<{ status: number; body: T }> {
  const res = await r.fetch(api(p), { method, data, headers: { "content-type": "application/json" } });
  return { status: res.status(), body: (await res.json().catch(() => ({}))) as T };
}

async function inviteGuest(browser: Browser, role: "guest" | "member" = "guest", who = "gus") {
  const o = await (await browser.newContext({ storageState: await owner.context().storageState() })).newPage();
  await o.goto(`/w/${slug}/settings/members`);
  await o.getByLabel("Email").fill(`${who}-${run}@example.com`);
  await o.getByLabel("Role", { exact: true }).selectOption(role);
  await o.getByRole("button", { name: "Send invite" }).click();
  const link = (await o.getByRole("status").filter({ hasText: "Invite sent" }).textContent())!.match(/https?:\/\/\S+\/invite\/\S+/)![0];
  const g = await (await browser.newContext()).newPage();
  await g.goto(new URL(link).pathname);
  await g.getByRole("link", { name: "Create an account to join" }).click();
  await g.getByLabel("Your name").fill(role === "guest" ? "Gus Guest" : "Meg Member");
  await g.getByLabel("Password").fill(`pw-${run}-${who}`);
  await g.getByRole("button", { name: "Create account" }).click();
  await g.getByRole("button", { name: "Accept and join" }).click();
  await g.waitForURL(`**/w/${slug}`, { timeout: 120_000 });
  await o.close();
  return g;
}

let contactId = "", dealId = "", agreementId = "", leadId = "", leadCompanyId = "", leadDealId = "";
test.beforeAll(async ({ browser }) => {
  test.setTimeout(900_000);
  owner = await browser.newPage();
  ({ slug } = await signUpWithWorkspace(owner, { apps: ["crm"] }));
  const r = owner.request;
  contactId = (await call(r, "POST", "contacts", { firstName: "Olive", email: `olive-${run}@example.com` })).body.id;
  dealId = (await call(r, "POST", "deals", { title: `Secret deal ${run}`, primaryContactId: contactId })).body.id;
  agreementId = (await call(r, "POST", "agreements", { contactId, title: `NDA ${run}`, body: "Terms for {{contact.first_name}}" })).body.id;
  expect(contactId && dealId && agreementId).toBeTruthy();
  // An unowned lead, company and deal, as web-form capture leaves them (W2 checker: guests read every inbound lead).
  leadId = (await call(r, "POST", "contacts", { firstName: "Lena", email: `lena-${run}@example.com` })).body.id;
  leadCompanyId = (await call(r, "POST", "companies", { name: `Lead Co ${run}` })).body.id;
  leadDealId = (await call(r, "POST", "deals", { title: `Lead deal ${run}`, primaryContactId: leadId })).body.id;
  for (const [p, key] of [[`contacts/${leadId}`, "ownerId"], [`companies/${leadCompanyId}`, "ownerId"], [`deals/${leadDealId}`, "ownerId"]] as const) {
    const u = await call(r, "PATCH", p, { [key]: "" });
    expect(u.status, `${p} ${JSON.stringify(u.body)}`).toBe(200);
    expect(u.body.owner_id ?? null).toBeNull();
  }
  guest = await inviteGuest(browser);
  member = await inviteGuest(browser, "member", "meg");
});
test.afterAll(async () => { await owner?.close(); await guest?.close(); await member?.close(); });

test("guest: unowned leads, companies and deals are invisible via the API (W2 release blocker)", async () => {
  const g = guest.request;
  const contacts = await call<any[]>(g, "GET", "contacts");
  expect(contacts.status).toBe(200);
  expect(contacts.body.map((c) => c.id)).not.toContain(leadId);
  expect(contacts.body.map((c) => c.id)).not.toContain(contactId);
  expect((await call(g, "GET", `contacts/${leadId}`)).status).toBe(404);
  expect((await call(g, "GET", `contacts/${leadId}/timeline`)).status).toBe(404);
  expect((await call(g, "PATCH", `contacts/${leadId}`, { title: "x" })).status).toBe(404);
  expect((await call(g, "PATCH", `contacts/${leadId}`, { ownerId: "00000000-0000-4000-8000-000000000000" })).status).toBeGreaterThanOrEqual(403);
  const companies = await call<any[]>(g, "GET", "companies");
  expect(companies.body.map((c) => c.id)).not.toContain(leadCompanyId);
  expect((await call(g, "GET", `companies/${leadCompanyId}`)).status).toBe(404);
  expect((await call(g, "GET", `deals/${leadDealId}`)).status).toBe(404);
  const board = await call<any>(g, "GET", "board");
  expect(board.status).toBe(200);
  expect(board.body.deals.map((d: any) => d.id)).not.toContain(leadDealId);
  expect(board.body.deals.map((d: any) => d.id)).not.toContain(dealId);
  const search = await call<any[]>(g, "GET", `contacts?q=lena-${run}`);
  expect(search.body).toHaveLength(0);
});

test("guest: the CRM pages show no unowned lead (UI)", async () => {
  await guest.goto(`/w/${slug}/crm/contacts`);
  await expect(guest.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(guest.getByText(`lena-${run}@example.com`)).toHaveCount(0);
  await guest.goto(`/w/${slug}/crm/contacts/${leadId}`);
  await expect(guest.getByText(`lena-${run}@example.com`)).toHaveCount(0);
});

test("member: sees everyone, edits only own; an unowned lead must be claimed first (W2)", async () => {
  const m = member.request;
  const mine = await call(m, "POST", "contacts", { firstName: "Mo", email: `mo-${run}@example.com` });
  expect([200, 201], JSON.stringify(mine.body)).toContain(mine.status);
  const memberId = mine.body.owner_id as string;
  expect(memberId).toBeTruthy();
  expect((await call(m, "PATCH", `contacts/${mine.body.id}`, { title: "Buyer" })).status).toBe(200);
  // view_all: sees the owner's and the unowned records
  const ids = (await call<any[]>(m, "GET", "contacts")).body.map((c) => c.id);
  expect(ids).toEqual(expect.arrayContaining([leadId, contactId]));
  // cannot edit someone else's record, nor an unowned one without claiming it
  expect((await call(m, "PATCH", `contacts/${contactId}`, { title: "x" })).status).toBe(403);
  expect((await call(m, "PATCH", `contacts/${leadId}`, { title: "x" })).status).toBe(403);
  expect((await call(m, "PATCH", `companies/${leadCompanyId}`, { industry: "x" })).status).toBe(403);
  expect((await call(m, "PATCH", `deals/${leadDealId}`, { title: "x" })).status).toBe(403);
  // cannot take a record that already has an owner
  expect((await call(m, "PATCH", `contacts/${contactId}`, { ownerId: memberId })).status).toBe(403);
  // cannot hand an unowned record to someone else
  expect((await call(m, "PATCH", `contacts/${leadId}`, { ownerId: (await call(owner.request, "GET", `contacts/${contactId}`)).body.contact.owner_id })).status).toBe(403);
  // claiming makes it theirs, then edits work
  const claim = await call(m, "PATCH", `contacts/${leadId}`, { ownerId: memberId });
  expect(claim.status, JSON.stringify(claim.body)).toBe(200);
  expect(claim.body.owner_id).toBe(memberId);
  expect((await call(m, "PATCH", `contacts/${leadId}`, { title: "Lead" })).status).toBe(200);
  expect((await call(m, "PATCH", `deals/${leadDealId}`, { ownerId: memberId })).status).toBe(200);
  // members can't delete or export
  const del = await call(m, "DELETE", `contacts/${leadId}`);
  expect(del.status).toBe(403);
  // Readable sentence for people, permission key kept for agents (checker 9 J7).
  expect(del.body.error).toBe("You don't have permission for this (delete records). Ask a workspace admin.");
  expect(del.body.permission).toBe("crm.records.delete");
});

test("member: read-only details on someone else's records say why (checker 7, J7)", async () => {
  const companyId = (await call(owner.request, "POST", "companies", { name: `Owned Co ${run}` })).body.id;
  for (const [path, noun] of [[`contacts/${contactId}`, "contact"], [`deals/${dealId}`, "deal"], [`companies/${companyId}`, "company"]] as const) {
    await member.goto(`/w/${slug}/crm/${path}`);
    await expect(member.getByRole("note").filter({ hasText: `or an admin can edit this ${noun}` })).toBeVisible();
    await expect(member.getByRole("button", { name: "Save details" })).toHaveCount(0);
  }
  // the owner sees no such note
  await owner.goto(`/w/${slug}/crm/contacts/${contactId}`);
  await expect(owner.getByRole("button", { name: "Save details" })).toBeVisible();
  await expect(owner.getByRole("note").filter({ hasText: "can edit this contact" })).toHaveCount(0);
});

test("member: can't write on records owned by someone else (notes, agreements, sequences, inbox) (W2 checker)", async () => {
  const m = member.request;
  expect((await call(m, "POST", "activities", { type: "note", body: "x", contactId })).status).toBe(403);
  expect((await call(m, "POST", "activities", { type: "note", body: "x", dealId })).status).toBe(403);
  expect((await call(m, "POST", `agreements/${agreementId}/void`)).status).toBe(403);
  expect((await call(m, "PATCH", `agreements/${agreementId}`, { body: "rewritten" })).status).toBe(403);
  expect((await call(m, "POST", "agreements", { contactId, title: "Mine now", body: "Terms" })).status).toBe(403);
  // the member can still read them (view_all)
  expect((await call(m, "GET", `agreements/${agreementId}`)).status).toBe(200);
  expect((await call(m, "GET", `deals/${dealId}`)).status).toBe(200);
});

test("guest: can't log notes", async () => {
  const g = guest.request;
  expect((await call(g, "POST", "activities", { type: "note", body: "x", contactId })).status).toBeGreaterThanOrEqual(403);
});

test("admin: edits and reassigns anything", async () => {
  const r = owner.request;
  expect((await call(r, "PATCH", `contacts/${leadId}`, { title: "Owner edit" })).status).toBe(200);
  expect((await call(r, "PATCH", `companies/${leadCompanyId}`, { industry: "Retail" })).status).toBe(200);
});

test("guest can't read another owner's contact, timelines or agreements (H1, M5)", async () => {
  const g = guest.request;
  expect((await call(g, "GET", `contacts/${contactId}`)).status).toBe(404);
  expect((await call(g, "GET", `contacts/${contactId}/timeline`)).status).toBe(404);
  expect((await call(g, "GET", `deals/${dealId}/timeline`)).status).toBe(404);
  expect((await call(g, "GET", `agreements/${agreementId}`)).status).toBe(404);
  const list = await call<any[]>(g, "GET", "agreements");
  expect(list.status).toBe(200);
  expect(list.body.map((a) => a.id)).not.toContain(agreementId);
  // the owner still sees all of it
  expect((await call(owner.request, "GET", `contacts/${contactId}/timeline`)).status).toBe(200);
  expect((await call<any[]>(owner.request, "GET", "agreements")).body.map((a) => a.id)).toContain(agreementId);
});

test("merge works when the duplicate has only an email (M1)", async () => {
  const r = owner.request;
  const keep = (await call(r, "POST", "contacts", { firstName: "Kim", lastName: `Keep ${run}` })).body.id;
  const dup = (await call(r, "POST", "contacts", { email: `kim-${run}@example.com` })).body.id;
  const m = await call(r, "POST", "contacts/merge", { survivorId: keep, loserId: dup });
  expect([200, 201], JSON.stringify(m.body)).toContain(m.status);
  expect(m.body.contact.email).toBe(`kim-${run}@example.com`);
  expect((await call(r, "GET", `contacts/${dup}`)).status).toBe(404);
});

test("idempotency keys can't fetch another contact's message (M4); import rejects create mode (M7)", async () => {
  const r = owner.request;
  const other = (await call(r, "POST", "contacts", { firstName: "Pat", email: `pat-${run}@example.com` })).body.id;
  const first = await call(r, "POST", "messages", { channel: "email", contactId, subject: "Hi", body: "One", idempotencyKey: `k-${run}` });
  expect([200, 201], JSON.stringify(first.body)).toContain(first.status);
  const again = await call(r, "POST", "messages", { channel: "email", contactId, subject: "Hi", body: "One", idempotencyKey: `k-${run}` });
  expect(again.body.id).toBe(first.body.id);
  const reuse = await call(r, "POST", "messages", { channel: "email", contactId: other, subject: "Hi", body: "Two", idempotencyKey: `k-${run}` });
  expect(reuse.status).toBe(409);
  const imp = await call(r, "POST", "import", { entity: "contact", csv: `Email\nolive-${run}@example.com`, dedupe: "create" });
  expect(imp.status).toBe(400);
});
