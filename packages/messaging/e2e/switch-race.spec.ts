import { test, expect as baseExpect, type Page, type Route } from "@playwright/test";
import { signUpWithWorkspace, warmUp } from "../../../tests/helpers";
import { stagingLatency } from "./latency";

/**
 * W2 checker 3, M3 (staging through the tunnel): after clicking another channel the old channel stayed on screen for
 * 3-4 s, so a message typed meanwhile was posted to the previous channel. The channel page load is held here for 4 s,
 * the same order a slow connection produced, so this fails the same way on any machine.
 * Required: the clicked channel shows at once, and whatever is typed and sent in that window lands in it, exactly once.
 */
const expect = baseExpect.configure({ timeout: 20_000 });
test.setTimeout(300_000);

test.beforeAll(async ({ request }) => {
  test.setTimeout(600_000);
  const w = "/w/warm";
  await warmUp(request, ["/signup", "/onboarding", w, `${w}/messaging`, `${w}/messaging/c/00000000-0000-4000-8000-000000000000`, "/api/w/warm/messaging/sidebar"]);
});

test.beforeEach(async ({ page }) => { await stagingLatency(page); });

const composer = (p: Page) => p.locator("section").getByRole("textbox").last();
const slowChannelPages = (p: Page, ms: number) =>
  p.route(/\/messaging\/c\/[^/?]+\?_rsc=/, async (route) => {
    await p.waitForTimeout(ms);
    await route.fallback().catch(() => undefined);
  });

async function channelLog(p: Page, slug: string, id: string) {
  const r = await p.request.get(`/api/w/${slug}/messaging/channels/${id}`);
  expect(r.ok()).toBe(true);
  return ((await r.json()) as { messages: { body: string }[] }).messages.map((m) => m.body);
}

test("a message typed while another channel is opening goes to that channel", async ({ page }) => {
  const { slug } = await signUpWithWorkspace(page, { name: "Sam Switch" });
  await page.goto(`/w/${slug}/messaging`);
  const nav = page.getByRole("navigation", { name: "Conversations" });
  await nav.getByRole("link", { name: "general" }).click();
  await page.waitForURL(/\/c\/[0-9a-f-]{36}/);
  await expect(page.getByRole("heading", { name: "general", exact: true })).toBeVisible();
  const generalId = page.url().match(/\/c\/([0-9a-f-]{36})/)![1]!;
  const randomId = (await nav.getByRole("link", { name: "random" }).getAttribute("href"))!.match(/\/c\/([0-9a-f-]{36})/)![1]!;
  // A half-written draft in #general must stay in #general.
  await composer(page).fill("draft for general");

  await slowChannelPages(page, 4000);
  await nav.getByRole("link", { name: "random" }).click();
  // The clicked channel shows at once, not after the page arrives.
  await expect(page.getByRole("heading", { name: "random", exact: true })).toBeVisible({ timeout: 1500 });
  await expect(composer(page)).toHaveValue("");
  await composer(page).fill("Typed while random was opening");
  await composer(page).press("Enter");
  expect(page.url(), "the send must happen before the channel page arrives, or this tests nothing").toContain(generalId);

  await page.waitForURL(new RegExp(`/c/${randomId}`));
  await expect(page.getByRole("log").getByText("Typed while random was opening")).toHaveCount(1);
  await expect(composer(page)).toHaveValue("");
  expect(await channelLog(page, slug, randomId)).toContain("Typed while random was opening");
  expect(await channelLog(page, slug, generalId)).not.toContain("Typed while random was opening");
  await page.reload();
  await expect(page.getByRole("log").getByText("Typed while random was opening")).toHaveCount(1);
  await expect(composer(page)).toHaveValue("");

  // Back in #general (also slow): its draft is still there and nothing else arrived in it.
  await nav.getByRole("link", { name: "general" }).click();
  await expect(page.getByRole("heading", { name: "general", exact: true })).toBeVisible({ timeout: 1500 });
  await page.waitForURL(new RegExp(`/c/${generalId}`));
  await expect(composer(page)).toHaveValue("draft for general");
  await expect(page.getByRole("log").getByText("Typed while random was opening")).toHaveCount(0);
});

test("a channel that never finishes opening still gets the message, shown at once", async ({ page }) => {
  const { slug } = await signUpWithWorkspace(page, { name: "Hal Hang" });
  await page.goto(`/w/${slug}/messaging`);
  const nav = page.getByRole("navigation", { name: "Conversations" });
  await nav.getByRole("link", { name: "general" }).click();
  await page.waitForURL(/\/c\/[0-9a-f-]{36}/);
  await expect(page.locator('section[aria-busy="true"]')).toHaveCount(0);
  const generalId = page.url().match(/\/c\/([0-9a-f-]{36})/)![1]!;
  const randomId = (await nav.getByRole("link", { name: "random" }).getAttribute("href"))!.match(/\/c\/([0-9a-f-]{36})/)![1]!;
  // The channel page never arrives (connection hangs).
  await page.route(/\/messaging\/c\/[^/?]+\?_rsc=/, () => undefined);
  await nav.getByRole("link", { name: "random" }).click();
  await expect(page.getByRole("heading", { name: "random", exact: true })).toBeVisible({ timeout: 1500 });
  await composer(page).fill("Must not vanish");
  await composer(page).press("Enter");
  // Sent to #random straight away (W2 checker 4: holding it back lost messages); shown while #random opens.
  await expect(composer(page)).toHaveValue("");
  await expect(page.getByRole("log").getByText("Must not vanish")).toHaveCount(1, { timeout: 1000 });
  await expect(page.locator('[data-pending="sending"]')).toHaveCount(0, { timeout: 30_000 });
  await expect(page.getByRole("log").getByText("Must not vanish")).toHaveCount(1);
  expect((await channelLog(page, slug, randomId)).filter((b) => b === "Must not vanish")).toHaveLength(1);
  expect(await channelLog(page, slug, generalId)).not.toContain("Must not vanish");
  // After a while the user is offered a reload (a full page load, which the hang doesn't affect): still once.
  await page.getByRole("link", { name: "Reload" }).click({ timeout: 20_000 });
  await page.waitForURL(new RegExp(`/c/${randomId}`));
  await expect(page.locator('section[aria-busy="true"]')).toHaveCount(0);
  await expect(page.getByRole("log").getByText("Must not vanish")).toHaveCount(1);
  await expect(composer(page)).toHaveValue("");
  expect((await channelLog(page, slug, randomId)).filter((b) => b === "Must not vanish")).toHaveLength(1);
  expect(await channelLog(page, slug, generalId)).not.toContain("Must not vanish");
});

test("clicking back to the channel on screen mid-switch never strands or duplicates a message", async ({ page }) => {
  const { slug } = await signUpWithWorkspace(page, { name: "Bea Back" });
  await page.goto(`/w/${slug}/messaging`);
  const nav = page.getByRole("navigation", { name: "Conversations" });
  await nav.getByRole("link", { name: "general" }).click();
  await page.waitForURL(/\/c\/[0-9a-f-]{36}/);
  await expect(page.locator('section[aria-busy="true"]')).toHaveCount(0);
  const generalId = page.url().match(/\/c\/([0-9a-f-]{36})/)![1]!;
  const randomId = (await nav.getByRole("link", { name: "random" }).getAttribute("href"))!.match(/\/c\/([0-9a-f-]{36})/)![1]!;
  // #random's page is held until the user is back in #general, then let through: the abandoned switch lands late.
  const hang = /\/messaging\/c\/[^/?]+\?_rsc=/;
  const held: Route[] = [];
  const hold = (route: Route) => { held.push(route); };
  await page.route(hang, hold);
  await nav.getByRole("link", { name: "random" }).click();
  await expect(page.getByRole("heading", { name: "random", exact: true })).toBeVisible({ timeout: 1500 });
  await composer(page).fill("Sent while random opened");
  await composer(page).press("Enter");
  // Back to #general (the page on screen) at once: #general shows again with a working box (a reload, after the
  // message to #random is confirmed).
  await nav.getByRole("link", { name: "general" }).click();
  await expect(page.getByRole("heading", { name: "general", exact: true })).toBeVisible();
  await expect(page.locator('section[aria-busy="true"]')).toHaveCount(0);
  await page.unroute(hang, hold); // (keeps the staging latency)
  for (const r of held.splice(0)) await r.fallback().catch(() => undefined);
  // The abandoned switch must not land later and replace #general.
  await page.waitForTimeout(3000);
  expect(page.url()).toContain(generalId);
  await expect(page.getByRole("heading", { name: "general", exact: true })).toBeVisible();
  await composer(page).fill("Posted in general");
  await composer(page).press("Enter");
  await expect(page.getByRole("log").getByText("Posted in general")).toBeVisible();
  // The message sent while #random opened is in #random, once, and its box is empty.
  await nav.getByRole("link", { name: "random" }).click();
  await page.waitForURL(new RegExp(`/c/${randomId}`));
  await expect(page.locator('section[aria-busy="true"]')).toHaveCount(0);
  await expect(composer(page)).toHaveValue("");
  await expect(page.getByRole("log").getByText("Sent while random opened")).toHaveCount(1);
  expect((await channelLog(page, slug, randomId)).filter((b) => b === "Sent while random opened")).toHaveLength(1);
  expect(await channelLog(page, slug, generalId)).not.toContain("Sent while random opened");
  expect(await channelLog(page, slug, generalId)).toContain("Posted in general");
});
