/**
 * W4-2 design check fixes, end to end on a real server + the dev DB:
 *  M4  a deal's History shows its stage moves (forward, back-step, lost, reopen) with who and when;
 *  m1  the attention task row and its "Open task" button open the same place: the task, highlighted in Tasks;
 *  M1  the CRM Home tile text is not cut at 1280 / 1440.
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
let dealId = "";
let taskId = "";

test("M4: deal History lists its stage moves incl. back-step, lost and reopen, with who and when", async () => {
  const r = page.request;
  const stages: { id: string; name: string }[] = (await call<any[]>(r, "GET", "pipelines"))[0].stages;
  const s = (n: string) => stages.find((x) => x.name === n)!.id;
  const d = await call(r, "POST", "deals", { title: `Bounce ${id}`, amount: 4800 });
  dealId = d.id;
  for (const n of ["Qualified", "Proposal", "Negotiation", "Proposal"]) await call(r, "POST", `deals/${d.id}/move`, { stageId: s(n) });
  await call(r, "POST", `deals/${d.id}/move`, { stageId: s("Lost"), lostReason: "No budget" });
  await call(r, "POST", `deals/${d.id}/move`, { stageId: s("Proposal") });
  await page.goto(`/w/${slug}/crm/deals/${d.id}`);
  await expect(page.getByText("Nothing here yet")).toHaveCount(0);
  for (const t of ["Moved forward: Proposal → Negotiation", "Moved back: Negotiation → Proposal", "Lost (from Proposal)", "Reopened: Lost → Proposal"]) {
    await expect(page.getByText(t, { exact: true }).first(), t).toBeVisible();
  }
  await expect(page.locator("li", { hasText: "Moved back: Negotiation → Proposal" }).locator("time")).toHaveCount(1);
  await expect(page.getByText(/^Moved to /)).toHaveCount(0); // no double rows from the older stage_change activities
  await page.screenshot({ path: "test-results/w4_2_deal_history.png", fullPage: true });
});

test("m1: attention task row and Open task both open the task, highlighted in Tasks", async () => {
  const t = await call(page.request, "POST", "activities", { type: "task", subject: `Call about renewal ${id}`, dealId, dueAt: new Date(Date.now() - 26 * 3_600_000).toISOString() });
  taskId = t.id;
  await page.goto(`/w/${slug}`);
  const box = page.getByTestId("home-attention");
  const row = box.locator("li", { hasText: `Call about renewal ${id}` });
  await expect(row).toBeVisible();
  const hrefs = await row.locator("a").evaluateAll((as) => [...new Set(as.map((a) => (a as HTMLAnchorElement).getAttribute("href")))]);
  expect(hrefs, JSON.stringify(hrefs)).toHaveLength(1);
  expect(hrefs[0]).toContain(`task=${taskId}`);
  await row.getByRole("link", { name: "Open task" }).click();
  await page.waitForURL(new RegExp(`task=${taskId}`));
  const li = page.locator(`#task-${taskId}`);
  await expect(li).toHaveAttribute("aria-current", "true");
  await expect(li).toBeInViewport();
  await page.screenshot({ path: "test-results/w4_2_task_focus.png" });
});

for (const w of [1280, 1440, 1024, 390]) {
  test(`M1: CRM Home tiles not cut at ${w}`, async () => {
    await page.setViewportSize({ width: w, height: 900 });
    await page.goto(`/w/${slug}`);
    const tile = page.getByRole("link", { name: /Due today/ }).first();
    await expect(tile).toBeVisible();
    expect(await page.locator("ul:has(> li > a:has-text('Due today')) > li > a").count()).toBe(3);
    const cut = await page.locator("ul:has(> li > a:has-text('Due today')) > li > a").evaluateAll((as) => as.flatMap((a) =>
      [...a.querySelectorAll("span")].filter((s) => s.scrollWidth > s.clientWidth + 1).map((s) => s.textContent)));
    expect(cut, `cut at ${w}: ${JSON.stringify(cut)}`).toEqual([]);
    await tile.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `test-results/w4_2_home_${w}.png` });
  });
}

test("M4 demo: the seeded demo's bouncing deals show their back-steps on the deal page", async ({ browser }) => {
  const p2 = await browser.newPage();
  const { slug: s2 } = await signUpWithWorkspace(p2, { apps: ["crm"] });
  const res = await p2.request.post(`/api/w/${s2}/crm/demo/seed`);
  expect(res.ok(), await res.text()).toBeTruthy();
  await p2.goto(`/w/${s2}/crm`);
  const hrefs = [...new Set(await p2.locator("a[href*='/crm/deals/']").evaluateAll((as) => as.map((a) => (a as HTMLAnchorElement).getAttribute("href")!)))];
  expect(hrefs.length).toBeGreaterThan(3);
  let empty = 0, back = 0;
  for (const h of hrefs.slice(0, 25)) {
    await p2.goto(h);
    if (await p2.getByText("Nothing here yet").count()) empty++;
    if (await p2.getByText(/^Moved back: /).count()) { back++; if (back === 1) await p2.screenshot({ path: "test-results/w4_2_demo_deal_back.png", fullPage: true }); }
  }
  expect(empty, "demo deals with an empty History").toBe(0);
  expect(back, "demo deals showing a back-step").toBeGreaterThan(0);
  await p2.close();
});
