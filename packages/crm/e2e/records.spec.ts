/**
 * Contract 1.3.1 (W5) end to end: CRM's crm.contact / crm.deal record types through the real customer path
 * (integrations file import -> core ctx.records -> CRM), against a real server + the shared dev DB.
 * Needs the integrations module: SERVER_CMD="env ONE_STUB_MODULES=erp,marketing,messaging ONE_INTEGRATIONS=1 npx pnpm dev:module crm".
 * Checks: companies created from contact rows, unknown stage reported not guessed, opt-out imported (and never undone
 * by a later "no"), note added once, imported contacts don't start automations unless the rule opts in, deals by stage
 * name with a plain error listing stages, export, and undo keeping a contact that now has a deal.
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { drainJobs, signUpWithWorkspace, uid, warmUp } from "../../../tests/helpers";

test.describe.configure({ mode: "serial", timeout: 300_000 });
test.use({ actionTimeout: 120_000, navigationTimeout: 120_000 });

let page: Page;
let slug = "";
const id = uid();
const crm = (p: string) => `/api/w/${slug}/crm/${p}`;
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
async function drain(r: APIRequestContext) { for (let i = 0; i < 4; i++) { const d = await drainJobs(r, slug); if (!d.ran) break; } }

test.beforeAll(async ({ browser, request }) => {
  test.setTimeout(400_000);
  await warmUp(request, ["/signup", "/api/w/x/integrations/files/types", "/api/w/x/crm/contacts"]);
  page = await browser.newPage();
  ({ slug } = await signUpWithWorkspace(page, { apps: ["crm", "integrations"] }));
});
test.afterAll(async () => page?.close());

let imported: { session: any; out: any };
let ana = "", ben = "";

test("types: CRM declares contact, company and deal with the agreed field rules", async () => {
  const types = await call<any[]>(page.request, "GET", integ("files/types?purpose=import"));
  const refs = types.map((t) => t.ref);
  for (const r of ["crm.contact", "crm.company", "crm.deal"]) expect(refs, JSON.stringify(refs)).toContain(r);
  const contact = types.find((t) => t.ref === "crm.contact");
  const f = (k: string) => contact.fields.find((x: any) => x.key === k);
  expect(f("email_opt_out").merge).toBe("module");
  expect(f("sms_opt_out").merge).toBe("module");
  expect(f("company").createsMissing).toBe(true);
});

test("contacts import: companies created, unknown stage never guessed, opt-out kept, note once; automations skip imports unless opted in", async () => {
  const r = page.request;
  // Two rules on "A contact is created": the default one must not run for imported people; the opted-in one (customers
  // only, so the undo below is not blocked by its notes) must.
  await call(r, "POST", crm("automations"), { name: `Default ${id}`, enabled: true, trigger: { event: "crm.contact.created" }, conditions: [], actions: [{ type: "add_note", body: `RULE-DEFAULT-${id}` }] });
  await call(r, "POST", crm("automations"), { name: `Imported too ${id}`, enabled: true, trigger: { event: "crm.contact.created", includeImported: true }, conditions: [{ field: "contact.lifecycle", op: "eq", value: "customer" }], actions: [{ type: "add_note", body: `RULE-IMPORTED-${id}` }] });
  const autos = await call<any[]>(r, "GET", crm("automations"));
  expect(autos.find((a) => a.name === `Imported too ${id}`)?.trigger?.includeImported).toBe(true);

  const csv = [
    "First name,Last name,Email,Company,Stage,Unsubscribed,Notes",
    `Ana,Silva ${id},ana-${id}@example.com,Rivera Tiles ${id},Customer,,Met at the trade show`,
    `Ben,Okafor ${id},ben-${id}@example.com,Rivera Tiles ${id},,yes,`,
    `Cleo,Park ${id},cleo-${id}@example.com,,,,`,
    `Eve,Stone ${id},eve-${id}@example.com,,marketingqualifiedlead,,`,
  ].join("\n");
  imported = await importFile(r, "crm.contact", "people.csv", csv);
  // An unknown stage is never guessed: integrations' file check rejects the row naming the valid stages, or (sync
  // path) CRM skips just that field and leaves Lead. Either way the other rows land.
  // Integrations accepted lenient select (RECORDS_LIVE_DECISIONS 21:25Z): the row lands and the stage is reported as left.
  const eveRejected = (imported.out.problems ?? []).some((x: any) => /marketingqualifiedlead/.test(x.message) && /Customer/.test(x.message) && !/left as it was/.test(x.message));
  expect(imported.out.counts.created, JSON.stringify(imported.out)).toBe(eveRejected ? 3 : 4);

  const list = await call<any[]>(r, "GET", crm(`contacts?q=${id}`));
  const by = (e: string) => list.find((c) => c.email === e)!;
  ana = by(`ana-${id}@example.com`).id; ben = by(`ben-${id}@example.com`).id;
  expect(by(`ana-${id}@example.com`).company_name).toBe(`Rivera Tiles ${id}`);
  expect(by(`ben-${id}@example.com`).company_id).toBe(by(`ana-${id}@example.com`).company_id); // one company, not two
  expect(by(`ana-${id}@example.com`).lifecycle).toBe("customer");
  expect(by(`ben-${id}@example.com`).lifecycle).toBe("lead");
  if (!eveRejected) expect(by(`eve-${id}@example.com`).lifecycle).toBe("lead"); // unknown stage: left as Lead and reported
  expect(by(`ben-${id}@example.com`).email_opt_out_at).toBeTruthy();
  const companies = await call<any[]>(r, "GET", crm(`companies?q=${id}`));
  expect(companies.filter((c) => c.name === `Rivera Tiles ${id}`)).toHaveLength(1);

  // A person-created contact for comparison, then let events + automations run.
  const manual = await call(r, "POST", crm("contacts"), { firstName: "Dana", lastName: `Manual ${id}`, email: `dana-${id}@example.com` });
  await drain(r);
  const notesOf = async (cid: string) => (await call<any[]>(r, "GET", crm(`contacts/${cid}/timeline`))).map((t) => String(t.body ?? "")).join("\n");
  const anaNotes = await notesOf(ana);
  expect(anaNotes).toContain("Met at the trade show");
  expect(anaNotes).toContain(`RULE-IMPORTED-${id}`);
  expect(anaNotes, "default rule must not run for an imported contact").not.toContain(`RULE-DEFAULT-${id}`);
  const danaNotes = await notesOf(manual.id);
  expect(danaNotes).toContain(`RULE-DEFAULT-${id}`);
  expect(danaNotes, "opted-in rule only matches customers").not.toContain(`RULE-IMPORTED-${id}`);
});

test("re-import: fills an empty field, keeps a different value already in One, never clears an opt-out, never adds the note again", async () => {
  const r = page.request;
  const csv = [
    "First name,Last name,Email,Phone,Unsubscribed,Notes",
    `Ana,Silva-Reyes ${id},ana-${id}@example.com,,,Met at the trade show`,
    `Ben,Okafor ${id},ben-${id}@example.com,(416) 555-0142,no,`,
  ].join("\n");
  const { out } = await importFile(r, "crm.contact", "people-again.csv", csv);
  expect(out.counts.updated ?? 0, JSON.stringify(out)).toBeGreaterThanOrEqual(1);
  expect(out.counts.created ?? 0).toBe(0);
  const a = await call(r, "GET", crm(`contacts/${ana}`));
  // No previous values for a file import: an empty One value is filled, a different one is kept and reported
  // (shared first-import rule, integrations 2026-11-29).
  expect(a.contact.last_name).toBe(`Silva ${id}`);
  expect(JSON.stringify(out.problems ?? []), JSON.stringify(out)).toMatch(/last_name|Last name/);
  const b = await call(r, "GET", crm(`contacts/${ben}`));
  expect(String(b.contact.phone ?? "")).toContain("4165550142");
  expect(b.contact.email_opt_out_at, "an incoming 'no' never undoes an unsubscribe").toBeTruthy();
  const notes = (await call<any[]>(r, "GET", crm(`contacts/${ana}/timeline`))).filter((t) => t.body === "Met at the trade show");
  expect(notes).toHaveLength(1);
});

test("deals import: stage by name, money in minor units, plain error listing stages; export", async () => {
  const r = page.request;
  const csv = [
    "Deal name,Stage,Amount,Currency,Company,Contact",
    `Kitchen tiles ${id},Qualified,4800.00,USD,Rivera Tiles ${id},ana-${id}@example.com`,
    `Bathroom ${id},Somewhere else,100,USD,,`,
  ].join("\n");
  const { out } = await importFile(r, "crm.deal", "deals.csv", csv);
  expect(out.counts.created, JSON.stringify(out)).toBe(1);
  const problems = JSON.stringify(out.problems ?? out);
  const board = await call(r, "GET", crm("board"));
  const deal = board.deals.find((d: any) => d.title === `Kitchen tiles ${id}`);
  expect(deal, JSON.stringify(board.deals.map((d: any) => d.title))).toBeTruthy();
  expect(Number(deal.amount_cents)).toBe(480000);
  expect(board.stages.find((s: any) => s.id === deal.stage_id)?.name).toBe("Qualified");
  const full = await call(r, "GET", crm(`deals/${deal.id}`));
  expect(full.deal.primary_contact_id ?? full.deal.primaryContactId).toBe(ana);
  expect(problems, "CRM names the bad stage and lists the real ones").toContain("Somewhere else");
  expect(problems).toContain("Qualified");
  const exp = await r.get(integ("files/export/crm.deal?format=csv"));
  expect(exp.status()).toBe(200);
  const text = await exp.text();
  expect(text).toContain(`Kitchen tiles ${id}`);
  expect(text).toContain("Qualified");
});

test("undo contacts import: removes untouched imports, keeps the one with a deal and says why", async () => {
  const r = page.request;
  const undo = await call(r, "POST", integ(`files/imports/${imported.session.id}/undo`), {});
  expect(undo.removed, JSON.stringify(undo)).toBeGreaterThanOrEqual(1);
  const reasons = JSON.stringify(undo.kept);
  expect(reasons).toContain("deals");
  const list = await call<any[]>(r, "GET", crm(`contacts?q=${id}`));
  expect(list.find((c) => c.id === ana), "Ana has a deal: kept").toBeTruthy();
  expect(list.find((c) => c.email === `cleo-${id}@example.com`), "Cleo untouched: removed").toBeFalsy();
  expect(list.find((c) => c.email === `dana-${id}@example.com`), "created in One: never removed").toBeTruthy();
});

// Integrations check A m6 + m7: a single "Name" column is split by CRM; undo also removes the company that import
// created for its contacts, but never one that was already in Sales.
test("name column split; undo removes the company the import created, keeps an existing one", async () => {
  const r = page.request;
  const csv = [
    "Name,Email,Company",
    `Grace Hop${id},grace-${id}@example.com,Solo Co ${id}`,
    `"Lovelace${id}, Ada",ada-${id}@example.com,Rivera Tiles ${id}`,
  ].join("\n");
  const imp = await importFile(r, "crm.contact", "names.csv", csv);
  expect(imp.out.counts.created, JSON.stringify(imp.out)).toBe(2);
  const list = await call<any[]>(r, "GET", crm(`contacts?q=${id}`));
  const g = list.find((c) => c.email === `grace-${id}@example.com`)!, a = list.find((c) => c.email === `ada-${id}@example.com`)!;
  expect([g.first_name, g.last_name]).toEqual(["Grace", `Hop${id}`]);
  expect([a.first_name, a.last_name]).toEqual(["Ada", `Lovelace${id}`]);
  const exp = await r.get(integ("files/export/crm.contact?format=csv"));
  expect(exp.status()).toBe(200);
  expect(await exp.text()).toContain(`Grace Hop${id}`);
  const undo = await call(r, "POST", integ(`files/imports/${imp.session.id}/undo`), {});
  expect(undo.removed, JSON.stringify(undo)).toBe(2);
  const after = await call<any[]>(r, "GET", crm(`contacts?q=${id}`));
  expect(after.find((c) => c.email === `grace-${id}@example.com`)).toBeFalsy();
  const cos = (await call<any[]>(r, "GET", crm(`companies?q=${id}`))).map((c) => c.name);
  expect(cos, "made by this import, used by nothing else: removed").not.toContain(`Solo Co ${id}`);
  expect(cos, "already in Sales before this import: kept").toContain(`Rivera Tiles ${id}`);
});
