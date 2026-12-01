/**
 * Security: an anonymous post on a live hosted
 * form cannot edit an existing person (name, consent record), cannot bring back an archived one or add it to a list,
 * and one page load gives one submission. Posts are made in the page's own shape with the page's signed render time.
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import postgres from "postgres";
import { signUpWithWorkspace, uid, warmUp } from "../../../tests/helpers";
// @ts-expect-error plain .mjs helper shared with the migration runner
import { loadEnv, migrationUrl } from "../../../scripts/env.mjs";

test.describe.configure({ mode: "serial", timeout: 300_000 });

let page: Page;
let slug = "";
let sql: ReturnType<typeof postgres>;
const id = uid();
const KEEP = `keep-${id}@example.com`, GONE = `gone-${id}@example.com`;
const mkt = (p: string) => `/api/w/${slug}/marketing/${p}`;

async function call<T = any>(r: APIRequestContext, method: string, url: string, data?: unknown): Promise<T> {
  const res = await r.fetch(url, { method, data, headers: { "content-type": "application/json" } });
  const body = await res.json().catch(() => ({}));
  expect(res.ok(), `${method} ${url}: ${res.status()} ${JSON.stringify(body)}`).toBeTruthy();
  return body as T;
}
const rel = (absolute: string) => { const u = new URL(absolute); return u.pathname + u.search; };

let pageUrl = "", action = "", formId = "", segId = "";
/** A fresh render time from the live page, old enough to pass the time-to-fill check. */
async function freshTs(r: APIRequestContext): Promise<string> {
  const html = await (await r.get(rel(pageUrl))).text();
  action = html.match(/<form[^>]*action="([^"]+)"/)?.[1]?.replace(/&amp;/g, "&") ?? action;
  const ts = html.match(/name="_ts" value="([^"]+)"/)?.[1];
  expect(ts, "page carries a signed render time").toBeTruthy();
  await new Promise((res) => setTimeout(res, 2100));
  return ts!;
}
const post = (r: APIRequestContext, ts: string, email: string, name: string) =>
  r.post(action, { data: { formId, _ts: ts, name, email, message: `hello ${id}`, _consent: "yes", _hp: "" } });
const contactRow = async (email: string) =>
  (await sql<{ id: string; name: string | null; consent: string; consent_basis: string | null; consent_source: string | null; archived_at: Date | null; crm_contact_id: string | null }[]>`
    select c.id, c.name, c.consent, c.consent_basis, c.consent_source, c.archived_at, c.crm_contact_id from one_marketing.contacts c
    join one.workspaces w on w.id = c.workspace_id where w.slug = ${slug} and c.email = ${email}`)[0];
const submissionsFor = async (email: string) =>
  (await sql<{ data: any; contact_id: string }[]>`select s.data, s.contact_id from one_marketing.form_submissions s
    join one.workspaces w on w.id = s.workspace_id where w.slug = ${slug} and s.data->>'email' = ${email}`);

test.beforeAll(async ({ browser }) => {
  test.setTimeout(600_000);
  page = await browser.newPage();
  await warmUp(page.request, ["/", "/signup", "/onboarding", "/login"]);
  slug = (await signUpWithWorkspace(page, { apps: ["marketing"] })).slug;
  loadEnv(process.cwd());
  sql = postgres(migrationUrl(), { max: 1 });
  const r = page.request;
  const site = await call(r, "POST", mkt("sites"), { name: `Shop ${id}`, slug: `shop-${id}` });
  formId = site.formId;
  const seg = await call(r, "POST", mkt("email/segments"), { name: `Form list ${id}`, kind: "static" });
  segId = seg.segment?.id ?? seg.id;
  await call(r, "PATCH", mkt(`forms/${formId}`), { addToSegmentId: segId });
  await call(r, "PATCH", mkt(`pages/${site.homePageId}`), { blocks: [
    { type: "hero", heading: `Shop ${id}`, subheading: "Fresh bread every morning.", ctaLabel: "Get in touch", ctaHref: "#form" },
    { type: "form", formId, heading: "Get in touch" }] });
  await call(r, "POST", mkt(`pages/${site.homePageId}/publish`), {});
  pageUrl = site.site.url;
  // An existing person (added by staff, existing customer) and one archived in CRM.
  await call(r, "POST", mkt("email/contacts"), { email: KEEP, name: "Real Name", consent: "implied" });
  await call(r, "POST", mkt("email/contacts"), { email: GONE, name: "Gone Person", consent: "express" });
  await sql`update one_marketing.contacts c set archived_at = now() from one.workspaces w where w.id = c.workspace_id and w.slug = ${slug} and c.email = ${GONE}`;
});
test.afterAll(async () => {
  if (sql) await sql.end();
  await page?.close();
});

test("existing person: nothing on them changes; the typed values stay on the submission", async () => {
  const r = page.request;
  const before = (await contactRow(KEEP))!;
  expect(before.consent).toBe("subscribed");
  const res = await post(r, await freshTs(r), KEEP, "Mallory Typed");
  expect(res.status(), await res.text()).toBe(200);
  const after = (await contactRow(KEEP))!;
  expect(after.name).toBe("Real Name");
  expect([after.consent, after.consent_basis, after.consent_source]).toEqual([before.consent, before.consent_basis, before.consent_source]);
  const subs = await submissionsFor(KEEP);
  expect(subs).toHaveLength(1);
  expect(subs[0]!.data.name).toBe("Mallory Typed");
  expect(subs[0]!.contact_id).toBe(after.id);
});

test("archived person stays archived and linked, and is not added to the form's list", async () => {
  const r = page.request;
  const before = (await contactRow(GONE))!;
  const res = await post(r, await freshTs(r), GONE, "Back Again");
  expect(res.status(), await res.text()).toBe(200);
  const after = (await contactRow(GONE))!;
  expect(after.archived_at).not.toBeNull();
  expect(after.name).toBe("Gone Person");
  expect(after.crm_contact_id).toBe(before.crm_contact_id);
  const [m] = await sql<{ n: number }[]>`select count(*)::int n from one_marketing.segment_members where segment_id = ${segId} and contact_id = ${after.id}`;
  expect(m!.n).toBe(0);
  expect(await submissionsFor(GONE)).toHaveLength(1);
});

test("one page load, one submission: the same render time stores nothing the second time", async () => {
  const r = page.request;
  const ts = await freshTs(r);
  const NEW1 = `new1-${id}@example.com`, NEW2 = `new2-${id}@example.com`;
  expect((await post(r, ts, NEW1, "First Post")).status()).toBe(200);
  const again = await post(r, ts, NEW2, "Second Post");
  expect(again.status()).toBe(200); // answered like a double click ("sent"), nothing stored
  expect(await submissionsFor(NEW2)).toHaveLength(0);
  expect(await contactRow(NEW2)).toBeUndefined();
  // a brand-new person on a fresh load is created with what they typed (normal sign-up still works)
  expect((await contactRow(NEW1))!.name).toBe("First Post");
  expect((await contactRow(NEW1))!.consent).toBe("subscribed");
});

test("double click: two posts at the same moment with one render time -> both answered, exactly one stored, no 500", async () => {
  const r = page.request;
  const ts = await freshTs(r);
  const D1 = `dbl1-${id}@example.com`, D2 = `dbl2-${id}@example.com`;
  const [a, b] = await Promise.all([post(r, ts, D1, "Double One"), post(r, ts, D2, "Double Two")]);
  expect([a.status(), b.status()], `${await a.text()} ${await b.text()}`).toEqual([200, 200]);
  const n = (await submissionsFor(D1)).length + (await submissionsFor(D2)).length;
  expect(n).toBe(1);
  // the loser rolled back completely: no contact for it either
  const made = [await contactRow(D1), await contactRow(D2)].filter(Boolean);
  expect(made).toHaveLength(1);
});
