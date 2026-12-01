/**
 * marketing.contact through integrations' file import (contract 1.3.1, end-to-end rule: the path a customer takes).
 * Consent comes only from the list's choice; a "subscribed" column never creates permission; opt-outs travel in;
 * an opted-out person is never resubscribed; undo removes only untouched new people.
 * Needs integrations mounted: SERVER_CMD="ONE_STUB_MODULES=erp,messaging,crm ONE_INTEGRATIONS=1 npx pnpm dev:module marketing" or full dev.
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { signUpWithWorkspace, uid, warmUp } from "../../../tests/helpers";

let page: Page;
let slug = "";
test.describe.configure({ mode: "serial" });

async function call<T = any>(r: APIRequestContext, method: string, url: string, data?: unknown, expectStatus?: number): Promise<T> {
  const res = await r.fetch(url, { method, data, headers: { "content-type": "application/json" } });
  const body = await res.json().catch(() => ({}));
  if (expectStatus !== undefined) expect(res.status(), JSON.stringify(body)).toBe(expectStatus);
  else expect(res.ok(), `${method} ${url}: ${res.status()} ${JSON.stringify(body)}`).toBeTruthy();
  return body as T;
}
const int = (p: string) => `/api/w/${slug}/integrations/${p}`;
const email = (p: string) => `/api/w/${slug}/marketing/email/${p}`;

test.beforeAll(async ({ browser }) => {
  test.setTimeout(300_000);
  page = await browser.newPage();
  await warmUp(page.request, ["/", "/signup", "/onboarding", "/login"]);
  slug = (await signUpWithWorkspace(page, { apps: ["marketing", "integrations"] })).slug;
});
test.afterAll(async () => page?.close());

test("subscriber CSV into Marketing: list choice required, opt-outs kept, undo removes only untouched new people", async () => {
  test.setTimeout(240_000);
  const r = page.request;
  const id = uid();
  const PEN = `pen.${id}@example.com`, CLN = `cln.${id}@example.com`, OUT = `out.${id}@example.com`, NEW = `new.${id}@example.com`, UNS = `uns.${id}@example.com`, OLD = `old.${id}@example.com`;
  const mContact = async (addr: string) => (await call(r, "GET", email(`contacts?q=${encodeURIComponent(addr)}`))).contacts.find((c: any) => c.email === addr);

  // Before: one person who unsubscribed in One, one existing person without permission yet.
  const out = (await call(r, "POST", email("contacts"), { email: OUT, name: "Out Person", consent: "express" })).contact;
  await call(r, "POST", email(`contacts/${out.id}/unsubscribe`), {});
  await call(r, "POST", email("contacts"), { email: OLD, name: "Old Name", consent: "none", tags: ["mine"] });

  const types = await call<any[]>(r, "GET", int("files/types?purpose=import"));
  const t = types.find((x) => x.ref === "marketing.contact");
  expect(t, JSON.stringify(types.map((x) => x.ref))).toBeTruthy();
  expect(t.importOptions.map((o: any) => o.key)).toEqual(["consent_choice", "add_tags"]);

  const csv = `Email,Name,Status,Tags\n${OUT},Out Again,subscribed,\n${NEW},New Person,subscribed,a\n${UNS},Uns Person,unsubscribed,\n${OLD},Other Name,subscribed,b\n${PEN},Pen Person,pending,\n${CLN},Cln Person,cleaned,\nnot-an-email,Bad,,\n`;
  const up = await r.post(int("files/imports"), { multipart: { recordRef: "marketing.contact", file: { name: "subscribers.csv", mimeType: "text/csv", buffer: Buffer.from(csv) } } });
  expect(up.status(), await up.text()).toBe(201);
  const s = await up.json();
  expect(s.totalRows).toBe(7);

  // Without the list's permission choice the import is refused.
  const refused = await r.post(int(`files/imports/${s.id}/run`), { data: { dryRun: false } });
  expect(refused.ok()).toBeFalsy();
  expect(await mContact(NEW)).toBeUndefined();

  await call(r, "PATCH", int(`files/imports/${s.id}`), { options: { consent_choice: "express", add_tags: ["from-file"] } });
  const dry = await call(r, "POST", int(`files/imports/${s.id}/run`), { dryRun: true });
  expect(await mContact(NEW), JSON.stringify(dry)).toBeUndefined();
  const real = await call(r, "POST", int(`files/imports/${s.id}/run`), { dryRun: false });
  expect(real.counts.created, JSON.stringify(real)).toBe(4);

  const n = await mContact(NEW);
  expect(n.consent).toBe("subscribed");
  expect(n.consentBasis).toBe("express");
  expect(n.tags.sort()).toEqual(["a", "from-file"]);
  expect((await mContact(UNS)).consent).toBe("unsubscribed"); // opt-out travelled in
  expect((await mContact(PEN)).consent).toBe("pending"); // unconfirmed in the other app: no permission from the list
  expect((await mContact(CLN)).consent).toBe("bounced"); // Mailchimp "cleaned" = bounced
  expect((await mContact(OUT)).consent).toBe("unsubscribed"); // "subscribed" column did not resubscribe
  const o = await mContact(OLD);
  expect(o.name).toBe("Old Name"); // One's name kept (conflict reported, not overwritten)
  expect(o.tags.sort()).toEqual(["b", "from-file", "mine"]);
  expect(o.consent).toBe("subscribed"); // list choice applied to a person without permission yet

  // Undo: the untouched new person goes; the opted-out new person stays as suppression.
  const undo = await call(r, "POST", int(`files/imports/${s.id}/undo`), {});
  expect(undo.removed, JSON.stringify(undo)).toBe(2); // NEW + PEN; UNS + CLN kept as suppression
  expect(JSON.stringify(undo.kept)).toContain("opted out");
  expect(await mContact(NEW)).toBeUndefined();
  expect((await mContact(UNS)).consent).toBe("unsubscribed");
  expect(await mContact(OLD)).toBeTruthy(); // existed before: never removed

  // Export needs "Export contacts"; the owner has every permission.
  const exp = await r.get(int("files/export/marketing.contact?format=csv"));
  expect(exp.status(), await exp.text()).toBe(200);
  const text = await exp.text();
  expect(text).toContain(UNS);
  expect(text).not.toContain(NEW);
});

test("checker H2: 600 rows imported in one go export completely (cursor keeps microseconds)", async () => {
  test.setTimeout(240_000);
  const r = page.request;
  const id = uid();
  const rows = Array.from({ length: 600 }, (_, i) => `bulk${i}.${id}@example.com,Bulk ${i}`);
  const up = await r.post(int("files/imports"), { multipart: { recordRef: "marketing.contact", file: { name: "bulk.csv", mimeType: "text/csv", buffer: Buffer.from(`Email,Name\n${rows.join("\n")}\n`) } } });
  expect(up.status(), await up.text()).toBe(201);
  const s = await up.json();
  await call(r, "PATCH", int(`files/imports/${s.id}`), { options: { consent_choice: "none" } });
  const real = await call(r, "POST", int(`files/imports/${s.id}/run`), { dryRun: false });
  expect(real.counts.created, JSON.stringify(real.counts)).toBe(600);
  const exp = await r.get(int("files/export/marketing.contact?format=csv"), { timeout: 60_000 });
  expect(exp.status()).toBe(200);
  const text = await exp.text();
  const n = text.split("\n").filter((l) => l.includes(`.${id}@example.com`)).length;
  expect(n).toBe(600);
});

test("n12: a member without 'Export contacts' is not offered the Marketing export (core hides it; download refused)", async ({ browser }) => {
  test.setTimeout(300_000);
  const run = uid();
  // Invite a member through the owner's members screen (same path as crm/e2e/access.spec.ts).
  const o = await (await browser.newContext({ storageState: await page.context().storageState() })).newPage();
  await o.goto(`/w/${slug}/settings/members`);
  await o.getByLabel("Email").fill(`meg-${run}@example.com`);
  await o.getByLabel("Role", { exact: true }).selectOption("member");
  await o.getByRole("button", { name: "Send invite" }).click();
  const link = (await o.getByRole("status").filter({ hasText: "Invite sent" }).textContent())!.match(/https?:\/\/\S+\/invite\/\S+/)![0];
  await o.close();
  const m = await (await browser.newContext()).newPage();
  await m.goto(new URL(link).pathname);
  await m.getByRole("link", { name: "Create an account to join" }).click();
  await m.getByLabel("Your name").fill("Meg Member");
  await m.getByLabel("Password").fill(`pw-${run}-meg`);
  await m.getByRole("button", { name: "Create account" }).click();
  await m.getByRole("button", { name: "Accept and join" }).click();
  await m.waitForURL(`**/w/${slug}`, { timeout: 120_000 });

  // The export list (Download as a spreadsheet) does not offer Marketing email contacts to her.
  await m.goto(`/w/${slug}/integrations/import`);
  const exportSection = m.locator("section[aria-labelledby='files-export']");
  await expect(exportSection).toBeVisible();
  await expect(exportSection).not.toContainText("Email contacts");
  // A direct download is refused by the type check (canExport false), before Marketing's own check.
  const res = await m.request.get(int("files/export/marketing.contact?format=csv"));
  expect(res.status()).not.toBe(200);
  expect(await res.text()).toContain("You cannot download this kind of record.");
  // The owner still can (has every permission).
  expect((await page.request.get(int("files/export/marketing.contact?format=csv"))).status()).toBe(200);
  await m.close();
});
