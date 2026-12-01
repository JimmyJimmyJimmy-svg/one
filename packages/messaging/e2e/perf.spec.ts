import { test, expect, type Page } from "@playwright/test";
import { signUpWithWorkspace } from "../../../tests/helpers";
import { budgetsOn } from "./budgets";
import { armSend, sendMs } from "./inpage";

/**
 * Chat speed gate (owner directive 2026-11-28, budgets through the staging tunnel, median of 5). Timings are printed
 * as one JSON line "PERF {...}". Budgets are asserted by default against https (staging); on local http servers
 * only measured (dev servers compile on first hit). ONE_PERF_BUDGETS=1/0 forces it; ONE_PERF_N sets the count.
 * Run against the box (http://127.0.0.1:3190) and the tunnel to separate server time from round-trip time.
 */
const N = Number(process.env.ONE_PERF_N ?? 5);
const med = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
test.setTimeout(600_000);

async function visibleMessages(p: Page) {
  await expect(p.locator("section").first().getByText("perf seed 3")).toBeVisible({ timeout: 30_000 });
}

test("chat timings", async ({ page }) => {
  const { slug } = await signUpWithWorkspace(page, { apps: ["messaging"] });
  const base = `/w/${slug}/messaging`;
  await page.goto(base);
  const box = page.locator("section").getByRole("textbox").last();
  for (const t of ["perf seed 1", "perf seed 2", "perf seed 3"]) { await box.fill(t); await box.press("Enter"); }
  await expect(page.locator("[data-pending]")).toHaveCount(0, { timeout: 30_000 });
  const general = await page.getByRole("navigation", { name: "Conversations" }).getByRole("link", { name: /general/ }).first().getAttribute("href");
  const other = await page.getByRole("navigation", { name: "Conversations" }).getByRole("link", { name: /random|announcements/ }).first().getAttribute("href");
  // A message in the other conversation, to see when its content (not just its name) is on screen.
  await page.goto(other!);
  await box.fill("perf other 1"); await box.press("Enter");
  await expect(page.locator("[data-pending]")).toHaveCount(0, { timeout: 30_000 });
  const r: Record<string, number[]> = { ttfb_chat_doc: [], ttfb_home_doc: [], api_sidebar: [], ttfb_notifications_doc: [], ttfb_settings_doc: [], api_members: [], api_messages: [], doc_to_messages: [], nav_home_to_chat: [], switch_content: [], switch: [], switch_back_content: [], switch_back: [], send_feedback: [], send_feedback_harness: [] };

  for (let i = 0; i < N; i++) {
    // Server answer for the chat document and the workspace home (fetch includes one round trip).
    let t = Date.now(); await page.request.get(general!); r.ttfb_chat_doc.push(Date.now() - t);
    t = Date.now(); await page.request.get(`/w/${slug}`); r.ttfb_home_doc.push(Date.now() - t);
    t = Date.now(); await page.request.get(`/api/w/${slug}/messaging/sidebar`); r.api_sidebar.push(Date.now() - t);
    // Core-only pages (shell cost without chat) and the chat API calls a client-side switch would use.
    t = Date.now(); await page.request.get(`/w/${slug}/notifications`); r.ttfb_notifications_doc.push(Date.now() - t);
    t = Date.now(); await page.request.get(`/w/${slug}/settings`); r.ttfb_settings_doc.push(Date.now() - t);
    t = Date.now(); await page.request.get(`/api/w/${slug}/messaging/members`); r.api_members.push(Date.now() - t);
    t = Date.now(); await page.request.get(`/api/w/${slug}/messaging/channels/${general!.split("/c/")[1]}`); r.api_messages.push(Date.now() - t);
    // Full load of a chat address -> messages visible.
    t = Date.now(); await page.goto(general!, { waitUntil: "commit" }); await visibleMessages(page); r.doc_to_messages.push(Date.now() - t);
    // From the workspace home, click Chat in the shell nav -> messages visible.
    await page.goto(`/w/${slug}`); await page.waitForLoadState("networkidle").catch(() => undefined);
    t = Date.now();
    await page.locator(`a[href="${base}"]`).first().click();
    await visibleMessages(page); r.nav_home_to_chat.push(Date.now() - t);
    // Switch conversation and back.
    await page.waitForLoadState("networkidle").catch(() => undefined);
    await page.waitForTimeout(1500); // a person reads before switching; the likely next conversations load meanwhile
    // switch_content: the other conversation's messages on screen (cached copy counts); switch: its live page.
    t = Date.now(); await page.locator(`nav a[href="${other}"]`).first().click();
    await expect(page.locator("section").first().getByText("perf other 1")).toBeVisible({ timeout: 30_000 }); r.switch_content.push(Date.now() - t);
    await expect(page.locator('section[aria-busy="true"]')).toHaveCount(0, { timeout: 30_000 }); await expect(page).toHaveURL(new RegExp(other!)); r.switch.push(Date.now() - t);
    t = Date.now(); await page.locator(`nav a[href="${general}"]`).first().click();
    await visibleMessages(page); r.switch_back_content.push(Date.now() - t);
    await expect(page.locator('section[aria-busy="true"]')).toHaveCount(0, { timeout: 30_000 }); r.switch_back.push(Date.now() - t);
    // Send -> own message on screen.
    const txt = `perf send ${i}-${Date.now()}`;
    await box.fill(txt); await armSend(page, txt); t = Date.now(); await box.press("Enter");
    await expect(page.getByText(txt).first()).toBeVisible(); r.send_feedback_harness.push(Date.now() - t);
    r.send_feedback.push(await sendMs(page)); // in-page: keydown -> message node (the budgeted number)
    await expect(page.locator("[data-pending]")).toHaveCount(0, { timeout: 30_000 });
  }
  const out = Object.fromEntries(Object.entries(r).map(([k, v]) => [k, { median: med(v), all: v }]));
  console.log("PERF " + JSON.stringify({ url: process.env.ONE_E2E_URL, n: N, ...out }));
  if (budgetsOn()) {
    const m = (k: string) => med(r[k]!);
    expect.soft(m("doc_to_messages"), "first paint of a chat page <= 1000 ms").toBeLessThanOrEqual(1000);
    expect.soft(m("nav_home_to_chat"), "navigation to chat <= 1000 ms").toBeLessThanOrEqual(1000);
    expect.soft(m("switch_content"), "conversation switch <= 500 ms").toBeLessThanOrEqual(500);
    expect.soft(m("switch_back_content"), "conversation switch back <= 500 ms").toBeLessThanOrEqual(500);
    expect.soft(m("send_feedback"), "send feedback <= 100 ms").toBeLessThanOrEqual(100);
  }
});
