/**
 * CRM flows through the agent/API surface (the same endpoints the UI calls), against a real server + dev DB.
 * Links (unsubscribe, signing) are taken from the recorded email bodies, never minted server-side (end-to-end rule).
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { drainJobs, outboxFor, signUpWithWorkspace, uid } from "../../../tests/helpers";

test.describe.configure({ mode: "serial", timeout: 600_000 }); // drain runs every module's due jobs on the shared dev DB
test.use({ actionTimeout: 150_000, navigationTimeout: 150_000 }); // drain sweeps every suite's due jobs on the shared dev DB

let page: Page;
let slug = "";
const api = (p: string) => `/api/w/${slug}/crm/${p}`;
async function call<T = any>(r: APIRequestContext, method: string, p: string, data?: unknown, expectStatus?: number): Promise<T> {
  const res = await r.fetch(api(p), { method, data: data === undefined ? undefined : data, headers: { "content-type": "application/json" } });
  const body = await res.json().catch(() => ({}));
  if (expectStatus !== undefined) expect(res.status(), JSON.stringify(body)).toBe(expectStatus);
  else expect(res.ok(), `${method} ${p}: ${res.status()} ${JSON.stringify(body)}`).toBeTruthy();
  return body as T;
}
const publicUrl = (absolute: string) => { const u = new URL(absolute); return u.pathname.replace(/^\/p\//, "/api/public/"); };
/** Event delivery is async (after the response + drain): poll until the effect is visible. */
async function eventually<T>(r: APIRequestContext, fn: () => Promise<T>, ok: (v: T) => boolean, tries = 20): Promise<T> {
  let v = await fn();
  for (let i = 0; i < tries && !ok(v); i++) { await drainJobs(r, slug); await new Promise((res) => setTimeout(res, 1000)); v = await fn(); }
  return v;
}
const linkIn = (text: string, kind: string) => text.match(new RegExp(`https?://\\S+/p/[^\\s/]+/crm/${kind}/[^\\s>)]+`))?.[0] ?? null;

test.beforeAll(async ({ browser }) => {
  page = await browser.newPage();
  ({ slug } = await signUpWithWorkspace(page, { apps: ["crm"] }));
});
test.afterAll(async () => page?.close());

const id = uid();
const email = `ana-${id}@example.com`;
let contactId = "", companyId = "", dealId = "", sequenceId = "";
let stages: { id: string; name: string; kind: string }[] = [];

test("records + default pipeline", async () => {
  const r = page.request;
  const pipelines = await call<any[]>(r, "GET", "pipelines");
  expect(pipelines[0].name).toBe("Sales");
  stages = pipelines[0].stages;
  expect(stages.map((s) => s.name)).toEqual(["Lead in", "Qualified", "Proposal", "Negotiation", "Won", "Lost"]);
  companyId = (await call(r, "POST", "companies", { name: `Acme ${id}`, domain: `https://www.acme-${id}.example/about` })).id;
  const co = await call(r, "GET", `companies/${companyId}`);
  expect(co.company.domain).toBe(`acme-${id}.example`);
  const c = await call(r, "POST", "contacts", { firstName: "Ana", lastName: "Ruiz", email: email.toUpperCase(), companyId, timezone: "America/Toronto" });
  contactId = c.id;
  expect(c.email).toBe(email);
  await call(r, "POST", "contacts", { email }, 409); // duplicate email
  const list = await call<any[]>(r, "GET", `contacts?q=ruiz`);
  expect(list.map((x) => x.id)).toContain(contactId);
});

test("automation: deal to Proposal over 10k creates a task once", async () => {
  const r = page.request;
  const proposal = stages.find((s) => s.name === "Proposal")!;
  await call(r, "POST", "automations", {
    name: "Proposal follow-up", enabled: true,
    trigger: { event: "crm.deal.stage_changed", filter: { toStageId: proposal.id } },
    conditions: [{ field: "deal.amount", op: "gte", value: 10000 }],
    actions: [{ type: "create_task", subject: `Check proposal ${id}`, dueInDays: 2, assignTo: "deal_owner" }],
  });
  await call(r, "POST", "automations", { name: "bad", trigger: { event: "crm.deal.won" }, actions: [{ type: "update_field", field: "owner_id", value: "x" }] }, 400);
  const d = await call(r, "POST", "deals", { title: `Acme rollout ${id}`, amount: "12,500", primaryContactId: contactId });
  dealId = d.id;
  expect(Number(d.amount_cents)).toBe(1_250_000);
  expect(d.company_id).toBe(companyId); // inherited from contact
  await call(r, "POST", `deals/${dealId}/move`, { stageId: proposal.id });
  const tasks = await eventually(r, () => call<any[]>(r, "GET", "tasks"), (t) => t.some((x) => x.subject === `Check proposal ${id}`));
  expect(tasks.filter((t) => t.subject === `Check proposal ${id}`)).toHaveLength(1);
  const autos = await call<any[]>(r, "GET", "automations");
  const a = autos.find((x) => x.name === "Proposal follow-up");
  expect(a.succeeded).toBe(1);
});

test("lead to won: lost needs a reason, history recorded", async () => {
  const r = page.request;
  const lost = stages.find((s) => s.kind === "lost")!, won = stages.find((s) => s.kind === "won")!;
  await call(r, "POST", `deals/${dealId}/move`, { stageId: lost.id }, 400);
  const w = await call(r, "POST", `deals/${dealId}/move`, { stageId: won.id });
  expect(w.status).toBe("won");
  expect(w.closed_at).toBeTruthy();
  const full = await call(r, "GET", `deals/${dealId}`);
  expect(full.history.map((h: any) => h.to_name)).toEqual(["Lead in", "Proposal", "Won"]);
  const tl = await call<any[]>(r, "GET", `deals/${dealId}/timeline`);
  // Since W4-2 the deal timeline shows the move row (with from/to) instead of the older "Moved to X" activity row.
  expect(tl.some((x) => x.kind === "move" && x.to_name === "Won")).toBeTruthy();
  expect(tl.some((x) => x.type === "stage_change")).toBeFalsy();
  const board = await call(r, "GET", "board");
  expect(board.stages).toHaveLength(6);
});

test("sequence sends inside the window, then unsubscribe link stops everything", async () => {
  const r = page.request;
  const s = await call(r, "POST", "sequences", {
    name: `Intro ${id}`, sendWindow: { days: [1, 2, 3, 4, 5, 6, 7], start: "00:00", end: "23:59", tz: "UTC" },
    steps: [{ channel: "email", delayMinutes: 0, subject: "Hi {{contact.first_name}}", body: "Hello {{contact.first_name}} from {{workspace.name}}." },
      { channel: "email", delayMinutes: 60 * 24, subject: "Following up", body: "Second note." }],
  });
  sequenceId = s.id;
  await call(r, "POST", `sequences/${sequenceId}/status`, { status: "active" });
  const en = await call(r, "POST", "enroll", { sequenceId, contactIds: [contactId] });
  expect(en.enrolled).toBe(1);
  expect((await call(r, "POST", "enroll", { sequenceId, contactIds: [contactId] })).skipped[0].reason).toBe("already in this sequence");
  // Commit order: core writes the outbox row on its own connection while the provider call returns, i.e. BEFORE the
  // tick's CRM transaction (message row + position) commits. So wait on the CRM commit, which comes last; the
  // outbox must already hold the mail by then. (W2 defect: reading the position right after the outbox was early.)
  const seq = await eventually(r, () => call(r, "GET", `sequences/${sequenceId}`), (x) => x.enrollments[0]?.current_position === 1);
  expect(seq.enrollments[0].current_position).toBe(1);
  expect(seq.enrollments[0].status).toBe("active");
  const out = await outboxFor(r, email);
  const sent = out.filter((m) => m.subject === "Hi Ana");
  expect(sent, JSON.stringify(out.map((m) => m.subject))).toHaveLength(1); // one send, even with concurrent ticks
  const first = sent[0];
  expect(first!.body).toContain("Hello Ana from");

  const link = linkIn(first!.body, "unsubscribe");
  expect(link, first!.body).toBeTruthy();
  const unsub = await r.post(publicUrl(link!), { headers: { accept: "application/json" } });
  expect(unsub.ok(), await unsub.text()).toBeTruthy();
  const after = await call(r, "GET", `sequences/${sequenceId}`);
  expect(after.enrollments[0].status).toBe("unsubscribed"); // set in the same transaction as the opt-out
  const blocked = await call(r, "POST", "messages", { channel: "email", contactId, subject: "Hi", body: "Manual" }, 409);
  expect(blocked.error).toMatch(/unsubscribed/i);
  // checker 7 J3a: the permission picker no longer reads "Said yes" next to the Unsubscribed badge
  await page.goto(`/w/${slug}/crm/contacts/${contactId}`);
  const perm = page.getByLabel("Permission to message");
  await expect(perm).toBeDisabled();
  await expect(perm.locator("option:checked")).toHaveText("Unsubscribed");
  // saving other details keeps the stored permission (the locked picker is not sent)
  const before = (await call(r, "GET", `contacts/${contactId}`)).contact;
  await page.getByLabel("Job title").fill("Buyer");
  await page.getByRole("button", { name: "Save details" }).click();
  await expect.poll(async () => (await call(r, "GET", `contacts/${contactId}`)).contact.title).toBe("Buyer");
  const saved = (await call(r, "GET", `contacts/${contactId}`)).contact;
  expect([saved.consent_basis, saved.consent_recorded_at]).toEqual([before.consent_basis, before.consent_recorded_at]);
  // Tamper a middle character: the last base64url char can carry only padding bits, so changing it may not change the signature.
  const at = link!.length - 6;
  const tampered = link!.slice(0, at) + (link![at] === "A" ? "B" : "A") + link!.slice(at + 1);
  const bad = await r.post(publicUrl(tampered), { headers: { accept: "application/json" } });
  expect(bad.status()).toBe(403);
});

test("agreement: needs acknowledgement, signer signs from the emailed link", async () => {
  const r = page.request;
  const signer = `signer-${id}@example.com`;
  const a = await call(r, "POST", "agreements", { dealId, title: "Service agreement", body: "# Agreement\n\nFor {{company.name}}: {{deal.title}}." });
  expect(a.body_md).toContain(`Acme ${id}`);
  await call(r, "POST", `agreements/${a.id}/send`, { signerName: "Sam Signer", signerEmail: signer }, 400);
  await call(r, "POST", `agreements/${a.id}/acknowledge`);
  await call(r, "POST", `agreements/${a.id}/send`, { signerName: "Sam Signer", signerEmail: signer });
  const mail = (await outboxFor(r, signer)).find((m) => m.subject?.includes("Service agreement"));
  const link = linkIn(mail!.body, "sign");
  expect(link, mail!.body).toBeTruthy();
  const noConsent = await r.post(publicUrl(link!), { form: { decision: "accept", signature: "Sam Signer" }, headers: { accept: "application/json" } });
  expect(noConsent.status()).toBe(400);
  const ok = await r.post(publicUrl(link!), { form: { decision: "accept", signature: "Sam Signer", consent: "on" }, headers: { accept: "application/json" } });
  expect(ok.ok(), await ok.text()).toBeTruthy();
  const got = await call(r, "GET", `agreements/${a.id}`);
  expect(got.agreement.status).toBe("accepted");
  expect(got.signers[0].accepted_content_sha256).toBe(got.agreement.sent_content_sha256);
  await call(r, "PATCH", `agreements/${a.id}`, { body: "changed" }, 409);
});

test("import + export round trip", async () => {
  const r = page.request;
  const csv = ["First name,Last name,Email,Company,Phone", `Bo,Lee,bo-${id}@example.com,Zeta ${id},(416) 555-0100`, `Cy,Ng,cy-${id}@example.com,Zeta ${id},`,
    `Ana,Ruiz-Updated,${email},,`, `Bad,Row,not-an-email,,`, `"Doe, Jane",,jane-${id}@example.com,"=cmd()",`].join("\n");
  const dry = await call(r, "POST", "import", { entity: "contact", csv, dryRun: true });
  expect(dry.counts).toEqual({ created: 3, updated: 1, skipped: 0, errors: 1 });
  const run = await call(r, "POST", "import", { entity: "contact", csv });
  expect(run.errorCsv).toContain("not-an-email");
  const res = await r.get(api("export/contacts"));
  expect(res.ok()).toBeTruthy();
  const text = await res.text();
  expect(text).toContain(`bo-${id}@example.com`);
  expect(text).toContain("+14165550100");
  expect(text).toContain("'=cmd()"); // formula guarded on export
});

test("AI features are gated on the free plan; other workspaces can't see records", async ({ browser }) => {
  const r = page.request;
  const res = await r.post(api("research"), { data: { targetKind: "company", targetId: companyId } });
  expect(res.status()).toBe(402);
  const other = await browser.newPage();
  const { slug: s2 } = await signUpWithWorkspace(other, { apps: ["crm"] });
  const peek = await other.request.get(`/api/w/${s2}/crm/contacts/${contactId}`);
  expect(peek.status()).toBe(404);
  const cross = await other.request.get(`/api/w/${slug}/crm/contacts/${contactId}`);
  expect(cross.ok()).toBeFalsy();
  await other.close();
});

test("demo seed fills an empty workspace once", async ({ browser }) => {
  const p2 = await browser.newPage();
  const { slug: s3 } = await signUpWithWorkspace(p2, { apps: ["crm"] });
  const first = await p2.request.post(`/api/w/${s3}/crm/demo/seed`);
  expect(first.ok(), await first.text()).toBeTruthy();
  expect(await first.json()).toMatchObject({ seeded: true, companies: 25, contacts: 60, deals: 30 });
  expect((await (await p2.request.post(`/api/w/${s3}/crm/demo/seed`)).json()).seeded).toBe(false);
  const board = await (await p2.request.get(`/api/w/${s3}/crm/board`)).json();
  expect(board.deals.length).toBeGreaterThan(10);
  const rep = await p2.request.get(`/api/w/${s3}/crm/reports`);
  expect(rep.ok(), await rep.text()).toBeTruthy();
  await p2.close();
});
