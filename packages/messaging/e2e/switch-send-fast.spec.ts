import { test, expect as baseExpect, type Page } from "@playwright/test";
import { signUpWithWorkspace, warmUp } from "../../../tests/helpers";
import { stagingLatency } from "./latency";

/**
 * W2 checker 4 (staging): clicking a channel, typing and pressing Enter right away, over and over, lost or merged
 * messages (12 sent -> 3 normal, 2 merged, 5 never delivered): Enter was ignored while the previous send (~4 s) was
 * in flight, or the text was held as a hidden draft and glued onto the next message. Also: a message sent just
 * before switching away was missing when the user came back.
 * Channel pages are slowed here by 0.3-1.2 s, the range seen on staging, so the switches overlap the sends.
 * Required: every Enter delivers exactly one message, to the channel on screen, and shows it in the log at once.
 */
const expect = baseExpect.configure({ timeout: 20_000 });
test.setTimeout(400_000);

test.beforeAll(async ({ request }) => {
  test.setTimeout(600_000);
  const w = "/w/warm";
  await warmUp(request, ["/signup", "/onboarding", w, `${w}/messaging`, `${w}/messaging/c/00000000-0000-4000-8000-000000000000`, "/api/w/warm/messaging/sidebar"]);
});

test.beforeEach(async ({ page }) => { await stagingLatency(page); });

const idOf = (href: string | null) => href!.match(/\/c\/([0-9a-f-]{36})/)![1]!;

async function bodies(p: Page, slug: string, id: string) {
  const r = await p.request.get(`/api/w/${slug}/messaging/channels/${id}?limit=100`);
  expect(r.ok()).toBe(true);
  return ((await r.json()) as { messages: { body: string }[] }).messages.map((m) => m.body);
}

/** Channel page loads held 0.3-1.2 s (fixed sequence, so every run is the same). */
async function slowPages(p: Page) {
  const delays = [700, 300, 1200, 500, 900, 400, 1100, 600];
  let i = 0;
  await p.route(/\/messaging\/c\/[^/?]+\?_rsc=/, async (route) => {
    await p.waitForTimeout(delays[i++ % delays.length]!);
    await route.fallback().catch(() => undefined);
  });
}

async function setUp(page: Page, name: string) {
  const { slug } = await signUpWithWorkspace(page, { name });
  const created = await page.request.post(`/api/w/${slug}/messaging/channels`, { data: { name: "sales" } });
  expect(created.ok()).toBe(true);
  await page.goto(`/w/${slug}/messaging`);
  const nav = page.getByRole("navigation", { name: "Conversations" });
  const ids: Record<string, string> = {};
  for (const n of ["general", "random", "sales"]) ids[n] = idOf(await nav.getByRole("link", { name: n, exact: true }).getAttribute("href"));
  await nav.getByRole("link", { name: "general", exact: true }).click();
  await page.waitForURL(new RegExp(`/c/${ids.general}`));
  await expect(page.locator('section[aria-busy="true"]')).toHaveCount(0);
  return { slug, nav, ids };
}

test("switching fast and sending at once: every Enter delivers exactly one message to the channel on screen", async ({ page }) => {
  const { slug, nav, ids } = await setUp(page, "Fay Fast");
  await slowPages(page);
  const seq = ["random", "sales", "general", "sales", "random", "general", "random", "sales", "general", "random", "sales", "general"];
  const sent: { msg: string; ch: string }[] = [];
  const late: string[] = [];
  for (const [i, ch] of seq.entries()) {
    await nav.getByRole("link", { name: ch, exact: true }).click({ noWaitAfter: true });
    if (i % 3) await page.waitForTimeout(150);
    const msg = `fast-${i + 1}-for-${ch}`;
    // As the checker did: type into the first message box on the page, then press Enter on whatever has focus.
    await page.locator("textarea").first().pressSequentially(msg, { delay: 5 });
    await page.keyboard.press("Enter");
    sent.push({ msg, ch });
    // Shown in the conversation at once (sending), not after the server answers.
    const t0 = Date.now();
    const shown = await page.getByRole("log").getByText(msg, { exact: true }).first().waitFor({ timeout: 3000 }).then(() => true, () => false);
    if (!shown || Date.now() - t0 > 700) late.push(`${msg}: ${shown ? `${Date.now() - t0} ms` : "not shown"}`);
    await page.waitForTimeout(i % 2 ? 100 : 600);
  }
  // Everything the user sent arrives: wait until nothing is still sending, then count on the server.
  await expect(page.locator('[data-pending="sending"]')).toHaveCount(0, { timeout: 90_000 });
  await page.waitForTimeout(5000);
  await expect(page.locator('[data-pending="failed"]')).toHaveCount(0);
  const logs: Record<string, string[]> = {};
  for (const n of Object.keys(ids)) logs[n] = await bodies(page, slug, ids[n]!);
  const problems: string[] = [];
  for (const s of sent) {
    for (const n of Object.keys(ids)) {
      const count = logs[n]!.filter((b) => b === s.msg).length;
      const want = n === s.ch ? 1 : 0;
      if (count !== want) problems.push(`${s.msg}: ${count}x in #${n} (want ${want})`);
    }
  }
  const glued = Object.values(logs).flat().filter((b) => /^fast-/.test(b) && !sent.some((s) => s.msg === b));
  const delivered = Object.values(logs).flat().filter((b) => sent.some((s) => s.msg === b)).length;
  console.log(`switch-send-fast: sent ${sent.length}, delivered ${delivered}, merged/other ${glued.length}, shown late ${late.length}`);
  expect(glued, "no message is glued onto another").toEqual([]);
  expect(problems, "each message exactly once, in the channel it was sent in").toEqual([]);
  expect(delivered).toBe(sent.length);
  expect(late, "every message shows in the log right after Enter").toEqual([]);
  // No text left behind as a hidden draft anywhere.
  const drafts = await page.evaluate(() => Object.keys(sessionStorage).filter((k) => k.startsWith("one-chat-draft:") && sessionStorage.getItem(k)));
  expect(drafts).toEqual([]);
  await expect(page.locator("textarea").first()).toHaveValue("");
});

test("send, switch away at once and come back: the message is there, once", async ({ page }) => {
  const { slug, nav, ids } = await setUp(page, "Bo Back");
  await slowPages(page);
  const box = page.locator("section").getByRole("textbox").last();
  await box.fill("Sent just before switching");
  await box.press("Enter");
  await expect(box).toHaveValue("");
  await nav.getByRole("link", { name: "random", exact: true }).click({ noWaitAfter: true });
  await page.waitForTimeout(300);
  await nav.getByRole("link", { name: "general", exact: true }).click({ noWaitAfter: true });
  await expect(page.getByRole("heading", { name: "general", exact: true })).toBeVisible({ timeout: 1500 });
  await expect(page.getByRole("log").getByText("Sent just before switching", { exact: true })).toHaveCount(1, { timeout: 1500 });
  await page.waitForURL(new RegExp(`/c/${ids.general}`));
  await expect(page.locator('section[aria-busy="true"]')).toHaveCount(0);
  await expect(page.locator('[data-pending="sending"]')).toHaveCount(0, { timeout: 30_000 });
  await expect(page.getByRole("log").getByText("Sent just before switching", { exact: true })).toHaveCount(1);
  // Come back once more after it is confirmed (the page may come from the client cache): still there, once.
  await nav.getByRole("link", { name: "random", exact: true }).click();
  await page.waitForURL(new RegExp(`/c/${ids.random}`));
  await nav.getByRole("link", { name: "general", exact: true }).click();
  await page.waitForURL(new RegExp(`/c/${ids.general}`));
  await expect(page.locator('section[aria-busy="true"]')).toHaveCount(0);
  await expect(page.getByRole("log").getByText("Sent just before switching", { exact: true })).toHaveCount(1);
  expect((await bodies(page, slug, ids.general!)).filter((b) => b === "Sent just before switching")).toHaveLength(1);
  expect(await bodies(page, slug, ids.random!)).not.toContain("Sent just before switching");
});

test("a lost answer, a retry and a reload never lose or double a message", async ({ page }) => {
  const { slug, ids } = await setUp(page, "Lou Lost");
  const box = page.locator("section").getByRole("textbox").last();
  const posts = /\/api\/w\/[^/]+\/messaging\/channels\/[^/]+\/messages$/;
  // The server saves the message but its answer never arrives: shown as not sent; Retry must not make a copy.
  await page.route(posts, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    await route.fetch().catch(() => undefined);
    await route.abort("connectionreset");
  });
  // Live updates are held back until "Not sent" shows: otherwise (W3: they now arrive fast) the saved copy reaches
  // the page first and replaces the pending one, and the Retry path below would not be exercised.
  const live = /\/api\/core\/realtime\/|\/messaging\/channels\/[^/]+\?after=/;
  await page.route(live, (route) => route.abort("connectionrefused"));
  await box.fill("Answer lost");
  await box.press("Enter");
  // Usually "Not sent" with Retry. But the outbox's own re-send of an unanswered post may go out as a keepalive
  // request, which Playwright cannot intercept (seen W3 04:25Z: second POST 201); then the saved copy simply
  // arrives. Both are correct; the checks below (shown once, stored once) hold for both. The path taken is logged.
  const failed = page.locator('[data-pending="failed"]');
  const outcome = async () => ((await failed.count()) ? "failed" : (await page.locator("[data-pending]").count()) === 0 && (await page.getByRole("log").getByText("Answer lost", { exact: true }).count()) > 0 ? "saved" : "waiting");
  await expect.poll(outcome, { timeout: 30_000 }).not.toBe("waiting");
  await page.unrouteAll({ behavior: "ignoreErrors" });
  if (await failed.count()) {
    console.log("lost answer: Retry path");
    await failed.getByRole("button", { name: "Retry" }).click({ timeout: 10_000 }).catch(async () => { if (await failed.count()) throw new Error("Retry button did not respond"); });
  } else console.log("lost answer: saved copy arrived first (keepalive re-send)");
  await expect(page.locator("[data-pending]")).toHaveCount(0, { timeout: 30_000 });
  await expect(page.getByRole("log").getByText("Answer lost", { exact: true })).toHaveCount(1);
  expect((await bodies(page, slug, ids.general!)).filter((b) => b === "Answer lost")).toHaveLength(1);

  // Reloaded while the send hangs: after the reload it is shown again and delivered, once.
  await page.route(posts, (route) => (route.request().method() === "POST" ? undefined : route.fallback()));
  await box.fill("Sent before a reload");
  await box.press("Enter");
  await expect(page.locator('[data-pending="sending"]')).toHaveCount(1);
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await page.reload();
  await expect(page.getByRole("log").getByText("Sent before a reload", { exact: true })).toHaveCount(1);
  await expect(page.locator("[data-pending]")).toHaveCount(0, { timeout: 30_000 });
  await expect(page.getByRole("log").getByText("Sent before a reload", { exact: true })).toHaveCount(1);
  expect((await bodies(page, slug, ids.general!)).filter((b) => b === "Sent before a reload")).toHaveLength(1);

  // Agents and scripts: the same key twice posts once.
  const one = await page.request.post(`/api/w/${slug}/messaging/channels/${ids.random}/messages`, { data: { body: "Keyed", clientKey: "k-e2e-same-key" } });
  const two = await page.request.post(`/api/w/${slug}/messaging/channels/${ids.random}/messages`, { data: { body: "Keyed", clientKey: "k-e2e-same-key" } });
  expect(one.status()).toBe(201);
  expect(two.status()).toBe(201);
  expect(((await two.json()) as { message: { id: string } }).message.id).toBe(((await one.json()) as { message: { id: string } }).message.id);
  expect((await bodies(page, slug, ids.random!)).filter((b) => b === "Keyed")).toHaveLength(1);
});
