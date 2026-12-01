/**
 * Marketing "plan" area: Overview, F1 plan -> measure, F7 creative with the AI gate closed, F8 content calendar,
 * and a phone pass at 390px. Each UI step is checked against the module API (the same endpoints the UI calls), so
 * the resulting data is verified, not just the screen (end-to-end rule).
 */
import { expect as baseExpect, test, type APIRequestContext, type Page } from "@playwright/test";
import { signUpWithWorkspace, uid, warmUp } from "../../../tests/helpers";

test.describe.configure({ mode: "serial", timeout: 300_000 });
// The shared dev box is loaded: first hits of a route compile for tens of seconds.
const expect = baseExpect.configure({ timeout: 60_000 });

let page: Page;
let slug = "";
const run = uid();
const href = (p = "") => `/w/${slug}/marketing${p ? `/${p}` : ""}`;
async function api<T = any>(r: APIRequestContext, method: string, p: string, data?: unknown): Promise<T> {
  const res = await r.fetch(`/api/w/${slug}/marketing/${p}`, { method, data, headers: { "content-type": "application/json" } });
  const body = await res.json().catch(() => ({}));
  expect(res.ok(), `${method} ${p}: ${res.status()} ${JSON.stringify(body)}`).toBeTruthy();
  return body as T;
}
/** Sign-up through the real UI; retried because a hot reload on the shared dev server can wipe the form mid-way. */
async function signUp(p: Page) {
  for (let i = 1; ; i++) {
    try {
      return await signUpWithWorkspace(p, { apps: ["marketing"] });
    } catch (e) {
      if (i >= 3) throw e;
    }
  }
}
async function noHorizontalScroll(p: Page) {
  const overflow = await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow, "page scrolls sideways").toBeLessThanOrEqual(0);
}

let goalId = "";
let testId = "";
let campaignId = "";
/** Lets each test run on its own (--grep): builds the goal -> test -> campaign chain through the API if F1 did not run. */
async function ensureCampaign() {
  if (campaignId) return;
  const r = page.request;
  goalId = (await api(r, "POST", "plan/goals", { title: `Q1 leads ${run}` })).id;
  testId = (await api(r, "POST", "plan/hypotheses", { strategyId: goalId, statement: "Quote form converts 5%", metricKey: "form_conversion_rate", target: 5 })).id;
  campaignId = (await api(r, "POST", "campaigns", { name: `Spring quotes ${run}`, strategyId: goalId, hypothesisId: testId, channels: ["email", "web"] })).id;
}

test.describe("desktop", () => {
test.beforeAll(async ({ browser }) => {
  test.setTimeout(600_000);
  page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultNavigationTimeout(120_000);
  page.setDefaultTimeout(90_000);
  ({ slug } = await signUp(page));
  await warmUp(page.request, [href(), href("plan"), href("campaigns"), href("calendar")]);
});
test.afterAll(async () => page?.close());

test("Overview: first run shows one clear way to start", async () => {
  await page.goto(href());
  await expect(page.getByRole("heading", { name: "Start with a goal" })).toBeVisible();
  const start = page.getByRole("main").getByRole("button", { name: "Start with a goal" });
  await expect(start).toHaveCount(1);
  const stats = await api(page.request, "GET", "stats");
  expect(stats).toBeTruthy();
});

test("F1: goal -> test -> campaign -> running with a current value", async () => {
  // Goal, from the Overview's primary action.
  await page.getByRole("main").getByRole("button", { name: "Start with a goal" }).click();
  const goalDialog = page.getByRole("dialog", { name: "Set a goal" });
  await goalDialog.getByRole("button", { name: "Create goal" }).click();
  await expect(goalDialog.locator('[role=\"alert\"]:not(#__next-route-announcer__)')).toContainText("Add a name"); // inline error, no alert()
  await goalDialog.getByLabel("Name").fill(`Q1 leads ${run}`);
  await goalDialog.getByLabel("What does success look like?").fill("More quote requests from the website");
  await goalDialog.getByRole("button", { name: "Create goal" }).click();
  await page.waitForURL(/\/marketing\/plan\/[0-9a-f-]{36}$/);
  goalId = page.url().split("/").pop()!;
  await expect(page.getByRole("heading", { name: `Q1 leads ${run}` })).toBeVisible();

  // Test (hypothesis).
  await page.getByRole("button", { name: "Add a test" }).first().click();
  const tDialog = page.getByRole("dialog", { name: "Add a test" });
  await tDialog.getByLabel("What do you expect to happen?").fill("A landing page with a quote form converts at least 5% of visitors");
  await tDialog.getByLabel("Number to watch").selectOption("form_conversion_rate");
  await tDialog.getByLabel("Target (%)").fill("150");
  await tDialog.getByRole("button", { name: "Add test" }).click();
  await expect(tDialog.locator('[role=\"alert\"]:not(#__next-route-announcer__)')).toContainText("Percentages go from 0 to 100");
  await tDialog.getByLabel("Target (%)").fill("5");
  await tDialog.getByRole("button", { name: "Add test" }).click();
  await expect(tDialog).toBeHidden();
  const row = page.getByTestId("test-row");
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("Not started");

  const goal = await api(page.request, "GET", `plan/goals/${goalId}`);
  expect(goal.hypotheses).toHaveLength(1);
  testId = goal.hypotheses[0].id;
  expect(goal.hypotheses[0]).toMatchObject({ metricKey: "form_conversion_rate", target: 5, status: "proposed", scopeType: "campaign" });

  // Campaign linked to the test, from the test row.
  await row.getByRole("button", { name: "Add campaign" }).click();
  const cDialog = page.getByRole("dialog", { name: "New campaign" });
  await cDialog.getByLabel("Name").fill(`Spring quotes ${run}`);
  await cDialog.getByRole("checkbox", { name: "Email" }).check();
  await cDialog.getByRole("checkbox", { name: "Website" }).check();
  await cDialog.getByRole("button", { name: "Create campaign" }).click();
  await page.waitForURL(/\/marketing\/campaigns\/[0-9a-f-]{36}$/);
  campaignId = page.url().split("/").pop()!;
  await expect(page.getByTestId("utm")).toContainText("utm_campaign=");
  const detail = await api(page.request, "GET", `campaigns/${campaignId}`);
  expect(detail.campaign).toMatchObject({ strategyId: goalId, hypothesisId: testId, status: "draft", channels: ["email", "web"] });

  // Start the campaign and the test.
  await page.getByRole("button", { name: "Start campaign" }).click();
  await expect(page.getByRole("button", { name: "Mark finished" })).toBeVisible();
  await page.goto(href(`plan/${goalId}`));
  await page.getByTestId("test-row").getByRole("button", { name: "Start" }).click();
  await expect(page.getByTestId("test-row")).toContainText("Running");
  await expect(page.getByTestId("test-current")).toHaveText(/Not enough data|%/);
  await expect(page.getByTestId("test-row").getByRole("progressbar")).toBeVisible();
  await api(page.request, "POST", "stats/rollup");
  const h = await api(page.request, "GET", `plan/hypotheses/${testId}`);
  expect(h.status).toBe("running");
  expect(h.startedAt).toBeTruthy();
  expect((await api(page.request, "GET", `campaigns/${campaignId}`)).campaign.status).toBe("active");

  // Decide, with a required note.
  await page.getByTestId("test-row").getByRole("button", { name: "Decide" }).click();
  const dDialog = page.getByRole("dialog", { name: "Decide this test" });
  await dDialog.getByLabel("No, it didn't work").check();
  await dDialog.getByRole("button", { name: "Save decision" }).click();
  await expect(dDialog.locator('[role=\"alert\"]:not(#__next-route-announcer__)')).toBeVisible();
  await dDialog.getByLabel("What did you learn?").fill("Visitors wanted prices before asking for a quote.");
  await dDialog.getByRole("button", { name: "Save decision" }).click();
  await expect(dDialog).toBeHidden();
  await expect(page.getByTestId("test-row")).toContainText("Didn't work");
  await expect(page.getByTestId("test-row")).toContainText("Learned: Visitors wanted prices");
  expect((await api(page.request, "GET", `plan/hypotheses/${testId}`)).status).toBe("invalidated");

  // Overview now shows the dashboard instead of the first-run state.
  await page.goto(href());
  await expect(page.getByRole("heading", { name: "Tests running" })).toBeVisible();
  await expect(page.getByText("Website visits")).toBeVisible();
});

test("Campaigns: list and every detail tab render", async () => {
  await ensureCampaign();
  await page.goto(href("campaigns"));
  await expect(page.getByRole("link", { name: new RegExp(`Spring quotes ${run}`) })).toBeVisible();
  for (const [tab, text] of [["Emails", "No emails in this campaign"], ["Pages", "No pages in this campaign"], ["Overview", "Form fill rate"]] as const) {
    await page.goto(href(`campaigns/${campaignId}`));
    await page.getByRole("navigation", { name: "Sections" }).getByRole("link", { name: tab, exact: true }).click();
    await expect(page.getByText(text).first()).toBeVisible();
  }
});

test("F7: creative is complete without AI; the closed AI gate is an inline panel", async () => {
  await ensureCampaign();
  await page.goto(href(`campaigns/${campaignId}/creative`));
  const panel = page.getByTestId("ai-closed");
  await expect(panel).toContainText("Generate variants is an AI feature, coming to paid plans.");
  await expect(panel.getByRole("link", { name: "Ask to be notified" })).toHaveAttribute("href", /\/settings\/ai$/);
  await expect(page.getByRole("button", { name: "Generate variants" })).toHaveCount(0); // no dead button
  await page.getByRole("button", { name: "Add creative" }).click();
  const dialog = page.getByRole("dialog", { name: "Add creative" });
  await dialog.getByLabel("Type").selectOption("ad");
  await dialog.getByLabel("Name").fill("Ad A");
  await dialog.getByLabel("Headline").fill("Free quotes this week");
  await dialog.getByLabel("Main text").fill("Tell us about your project and get a price in a day.");
  await dialog.getByLabel("Button text").fill("Get a quote");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog).toBeHidden();
  const card = page.getByTestId("asset-card");
  await expect(card).toContainText("Free quotes this week");
  await card.getByRole("button", { name: "Approve" }).click();
  await expect(card).toContainText("Approved");
  const { assets } = await api(page.request, "GET", `campaigns/${campaignId}/assets`);
  expect(assets).toHaveLength(1);
  expect(assets[0]).toMatchObject({ kind: "ad", status: "approved", source: "manual" });
  // The agent surface gives the same answer as the screen: the gate is closed, no error page.
  const gen = await page.request.post(`/api/w/${slug}/marketing/campaigns/${campaignId}/assets/generate`, { data: { feature: "marketing.ai_copy", brief: "spring", count: 3 } });
  expect(gen.status()).toBeGreaterThanOrEqual(400);
  expect(gen.status()).toBeLessThan(500);
});

test("F8: add to the calendar, move by drag, mark done", async () => {
  await ensureCampaign();
  await page.goto(href("calendar"));
  await expect(page.getByTestId("calendar-title")).toBeVisible();
  const days = await page.locator("[data-day]:visible").evaluateAll((els) => els.map((e) => e.getAttribute("data-day")!));
  const today = await page.locator("[data-day] .bg-accent").first().evaluate((e) => e.closest("[data-day]")!.getAttribute("data-day")!).catch(() => days[10]!);
  const target = days[days.indexOf(today) + 1] ?? days[days.indexOf(today) - 1]!;

  await page.getByTestId("calendar-add").click();
  const dialog = page.getByRole("dialog", { name: "Add to calendar" });
  await dialog.getByLabel("Title").fill(`Spring email ${run}`);
  await dialog.getByLabel("Channel").selectOption("email");
  await dialog.getByLabel("Date").fill(today);
  await dialog.getByLabel("Time").fill("10:30");
  await dialog.getByLabel("Campaign").selectOption(campaignId);
  if (await dialog.getByLabel("Creative").locator("option", { hasText: "Ad A" }).count()) await dialog.getByLabel("Creative").selectOption({ label: "Ad A" });
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  await expect(dialog).toBeHidden();
  const chip = page.locator(`[data-day="${today}"]`).getByRole("button", { name: new RegExp(`Spring email ${run}`) });
  await expect(chip).toBeVisible();
  await expect(chip).toContainText("10:30");

  const list = async () => (await api(page.request, "GET", "calendar")).items.find((i: any) => i.title === `Spring email ${run}`);
  const created = await list();
  expect(created).toMatchObject({ channel: "email", campaignId, status: "planned" });
  const itemId = created.id as string;

  // Drag to the next day; the time of day is kept.
  // A person's drag in steps, target centred first: Playwright's one-jump dragTo drops nothing when the target cell
  // touches the viewport's bottom edge (today = Sunday -> next Monday is the last grid row; probe s27, 2026-11-29).
  const cell = page.locator(`[data-day="${target}"]:visible`);
  await cell.evaluate((e) => e.scrollIntoView({ block: "center" }));
  const a = (await chip.boundingBox())!, b = (await cell.boundingBox())!;
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 12 });
  await page.mouse.up();
  await expect(page.locator(`[data-day="${target}"]`).getByRole("button", { name: new RegExp(`Spring email ${run}`) })).toBeVisible();
  const moved = await api(page.request, "GET", `calendar/${itemId}`);
  expect(moved.scheduledAt.slice(11, 16)).toBe(created.scheduledAt.slice(11, 16));
  expect(Date.parse(moved.scheduledAt) - Date.parse(created.scheduledAt)).toBe((Date.parse(target) - Date.parse(today)));

  // Mark done.
  await page.locator(`[data-day="${target}"]`).getByRole("button", { name: new RegExp(`Spring email ${run}`) }).click();
  const itemDialog = page.getByRole("dialog", { name: "Calendar item" });
  await itemDialog.getByRole("button", { name: "Mark done" }).click();
  await expect(itemDialog).toBeHidden();
  expect((await api(page.request, "GET", `calendar/${itemId}`)).status).toBe("done");
});

test("C9: Home has a Marketing card with figures and links; Overview tests text agrees with Goals", async () => {
  await ensureCampaign();
  await page.goto(`/w/${slug}`);
  const card = page.getByTestId("marketing-home");
  await expect(card).toBeVisible();
  await expect(card.getByRole("link", { name: /Emails sent/ })).toHaveAttribute("href", new RegExp(`/w/${slug}/marketing/email$`));
  await expect(card.getByRole("link", { name: /Next email/ })).toBeVisible();
  await expect(card.getByRole("link", { name: /Campaigns running/ })).toHaveAttribute("href", new RegExp(`/w/${slug}/marketing/campaigns$`));
  // Design W4-2 M1: nothing in the card is cut off at the common desktop widths (two-column Home >= 1280).
  for (const [width, height] of [[1440, 900], [1280, 800], [1024, 768], [390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await expect(card.getByText("Next email")).toBeVisible();
    // Width or height overflow (truncate, line-clamp) on any span, link or item, and no text box outside its tile.
    const clipped = await card.evaluate((root) => {
      const out: string[] = [];
      for (const el of root.querySelectorAll<HTMLElement>("li, a, span")) {
        if (el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1) out.push(`${el.tagName}:${el.textContent}`);
        const tile = el.closest("a");
        if (tile && el !== tile && el.tagName === "SPAN") {
          const b = el.getBoundingClientRect(), t = tile.getBoundingClientRect();
          if (b.right > t.right + 1 || b.bottom > t.bottom + 1) out.push(`outside:${el.textContent}`);
        }
      }
      return out;
    });
    expect(clipped, `clipped at ${width}px`).toEqual([]);
    if (process.env.ONE_CAPTURE_DIR) await card.screenshot({ path: `${process.env.ONE_CAPTURE_DIR}/home_card_${width}.png` });
  }
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto(href());
  // F1 decided its only test: the Overview must not call it "not started", and the Goals line agrees.
  await expect(page.getByText("No tests running right now. Open a goal to start a new one.")).toBeVisible();
  await expect(page.getByText("not started")).toHaveCount(0);
});

});

test.describe("phone @mobile", () => {
  test.use({ viewport: { width: 390, height: 844 }, navigationTimeout: 180_000, actionTimeout: 90_000 });
  test("every plan screen fits 390px with no sideways scroll", async ({ page: phone }) => {
    test.setTimeout(300_000);
    const { slug: s } = await signUp(phone);
    slug = s;
    const r = phone.request;
    const g = await api(r, "POST", "plan/goals", { title: `Phone goal ${run}`, goal: "More bookings" });
    const h = await api(r, "POST", "plan/hypotheses", { strategyId: g.id, statement: "Booking page converts 3%", metricKey: "form_conversion_rate", target: 3 });
    const c = await api(r, "POST", "campaigns", { name: `A rather long campaign name for small screens ${run}`, strategyId: g.id, hypothesisId: h.id, channels: ["email", "web", "social", "ads"] });
    const today = new Date().toISOString().slice(0, 10);
    await api(r, "POST", "calendar", { title: "Post on the shop page", channel: "social", date: today, time: "09:00", campaignId: c.id });
    for (const p of ["", "plan", `plan/${g.id}`, "campaigns", `campaigns/${c.id}`, `campaigns/${c.id}/creative`, "calendar"]) {
      await phone.goto(href(p));
      await expect(phone.getByRole("main").getByRole("heading").first()).toBeVisible();
      await noHorizontalScroll(phone);
    }
    // Calendar on a phone is an agenda list with a reachable add button (>= 44px tall).
    await phone.goto(href("calendar"));
    await expect(phone.getByRole("button", { name: /Post on the shop page/ })).toBeVisible();
    const add = phone.getByTestId("calendar-add");
    const box = await add.boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(44);
  });
});
