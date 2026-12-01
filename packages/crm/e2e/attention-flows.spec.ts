/**
 * Contract 1.3.0 (W4) end to end, against a real server + the shared dev DB: CRM's attention items reach Home through
 * core's ranking, and CRM's moves (stage back-steps, a lost deal, a reopened task) reach core's Business health.
 * The moves are written by the database triggers (migration 0008), so this also proves every move is logged.
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { signUpWithWorkspace, uid } from "../../../tests/helpers";

test.describe.configure({ mode: "serial", timeout: 300_000 });
test.use({ actionTimeout: 120_000, navigationTimeout: 120_000 });

let page: Page;
let slug = "";
async function call<T = any>(r: APIRequestContext, method: string, p: string, data?: unknown): Promise<T> {
  const res = await r.fetch(`/api/w/${slug}/crm/${p}`, { method, data, headers: { "content-type": "application/json" } });
  const body = await res.json().catch(() => ({}));
  expect(res.ok(), `${method} ${p}: ${res.status()} ${JSON.stringify(body)}`).toBeTruthy();
  return body as T;
}

test.beforeAll(async ({ browser }) => {
  page = await browser.newPage();
  ({ slug } = await signUpWithWorkspace(page, { apps: ["crm"] }));
});
test.afterAll(async () => page?.close());

const id = uid();
let stages: { id: string; name: string; kind: string }[] = [];
let taskId = "";

test("moves: back-steps, a lost deal and a reopened task are all logged and reach Business health", async () => {
  const r = page.request;
  stages = (await call<any[]>(r, "GET", "pipelines"))[0].stages;
  const s = (n: string) => stages.find((x) => x.name === n)!.id;
  const c = await call(r, "POST", "contacts", { firstName: "Iris", lastName: `Moreau ${id}`, email: `iris-${id}@example.com` });
  const bounce = await call(r, "POST", "deals", { title: `Bounce ${id}`, amount: 4800, primaryContactId: c.id });
  for (const n of ["Qualified", "Proposal", "Negotiation", "Proposal", "Negotiation"]) await call(r, "POST", `deals/${bounce.id}/move`, { stageId: s(n) });
  const lost = await call(r, "POST", "deals", { title: `Lost ${id}`, amount: 1200 });
  await call(r, "POST", `deals/${lost.id}/move`, { stageId: s("Lost"), lostReason: "Went with a cheaper option" });
  const forward = await call(r, "POST", "deals", { title: `Forward ${id}`, amount: 900 });
  for (const n of ["Qualified", "Proposal", "Won"]) await call(r, "POST", `deals/${forward.id}/move`, { stageId: s(n) });
  const t = await call(r, "POST", "activities", { type: "task", subject: `Call Iris about the renewal ${id}`, contactId: c.id, dueAt: new Date(Date.now() - 26 * 3_600_000).toISOString() });
  taskId = t.id;
  await call(r, "POST", `tasks/${t.id}/complete`, { done: true });
  await call(r, "POST", `tasks/${t.id}/complete`, { done: false });

  const res = await r.get(`/api/core/health/${slug}?fresh=1`);
  expect(res.ok(), await res.text()).toBeTruthy();
  const h = await res.json();
  const deal = h.byRecordType.find((x: any) => x.recordType === "crm.deal");
  const task = h.byRecordType.find((x: any) => x.recordType === "crm.task");
  expect(deal, JSON.stringify(h.byRecordType)).toBeTruthy();
  expect(deal.output).toBeGreaterThan(0);
  expect(deal.coordination).toBeGreaterThan(0); // Proposal <-> Negotiation
  expect(deal.lost).toBeGreaterThanOrEqual(1);
  expect(task.coordination).toBeGreaterThan(0); // done -> to do again
  expect(h.enoughData).toBe(true);
  expect(JSON.stringify(h)).not.toMatch(/gradient/i);
  if (h.bottleneck) expect(h.bottleneck.sentence).not.toMatch(/__|lead_in|crm\./);
});

test("attention: my overdue task and my deal with no next step show on Home with one action each", async () => {
  await page.goto(`/w/${slug}`);
  const box = page.getByTestId("home-attention");
  await expect(box).toBeVisible();
  await expect(box.getByText(`Call Iris about the renewal ${id}`)).toBeVisible();
  await expect(box.getByRole("link", { name: "Open task" }).first()).toBeVisible();
  // Finishing the task takes it off Home.
  await call(page.request, "POST", `tasks/${taskId}/complete`, { done: true });
  await page.reload();
  await expect(page.getByTestId("home-attention").getByText(`Call Iris about the renewal ${id}`)).toHaveCount(0);
  await expect(page.getByTestId("home-attention").getByRole("link", { name: "Add next step" }).first()).toBeVisible();
});

test("demo seed: a fresh demo gets its loops once and Business health is not flat", async ({ browser }) => {
  const p2 = await browser.newPage();
  const { slug: s2 } = await signUpWithWorkspace(p2, { apps: ["crm"] });
  const seed = async () => { const res = await p2.request.post(`/api/w/${s2}/crm/demo/seed`); expect(res.ok(), await res.text()).toBeTruthy(); return res.json(); };
  const first = await seed();
  expect(first.seeded).toBe(true);
  expect(first.loops.backSteps).toBeGreaterThanOrEqual(3);
  expect(first.loops.lost).toBeGreaterThanOrEqual(1);
  expect(first.loops.reopenedLost).toBe(1);
  expect(first.loops.taskReopened).toBe(2);
  expect(first.loops.stalledLeft).toBe(2);
  expect((await seed()).loops).toBeNull(); // idempotent
  const h = await (await p2.request.get(`/api/core/health/${s2}?fresh=1`)).json();
  const area = (k: string) => h.scores.find((x: any) => x.area === k);
  expect(area("output").value).toBeGreaterThan(0);
  expect(area("coordination").value).toBeGreaterThan(0);
  expect(h.byRecordType.find((x: any) => x.recordType === "crm.deal").stalled).toBeGreaterThan(0);
  expect(h.bottleneck?.sentence ?? "").not.toMatch(/__|lead_in|crm\./);
  await p2.close();
});
