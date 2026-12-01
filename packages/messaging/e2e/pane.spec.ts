import { test, expect, type Page } from "@playwright/test";
import { signUpWithWorkspace } from "../../../tests/helpers";
import { budgetsOn } from "./budgets";
import { armSend, sendMs } from "./inpage";

/**
 * Chat panel (owner directive 2026-11-28): open from anywhere, list, open a conversation, send, live update,
 * switch, close, reopen instantly. Runs against the dev/staging preview path (messaging/pane-preview) until the
 * shell mounts the panel; then the same steps run from the shell button. Timings are printed as "PANE {...}".
 */
test.setTimeout(300_000);
const med = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]!; };

async function seed(page: Page) {
  const { slug } = await signUpWithWorkspace(page, { apps: ["messaging"] });
  await page.goto(`/w/${slug}/messaging`);
  // Phones show only the list on the chat home: open each conversation by its address.
  const nav = page.getByRole("navigation", { name: "Conversations" });
  const general = (await nav.getByRole("link", { name: /general/ }).first().getAttribute("href"))!;
  const other = (await nav.getByRole("link", { name: /random|announcements/ }).first().getAttribute("href"))!;
  const box = page.locator("section").getByRole("textbox").last();
  await page.goto(general);
  await box.fill("pane seed general"); await box.press("Enter");
  await expect(page.locator("[data-pending]")).toHaveCount(0, { timeout: 30_000 });
  await page.goto(other);
  await box.fill("pane seed other"); await box.press("Enter");
  await expect(page.locator("[data-pending]")).toHaveCount(0, { timeout: 30_000 });
  return { slug, otherId: other.split("/c/")[1]! };
}
const panel = (p: Page) => p.getByRole("region", { name: "Chat panel" });

test("chat panel: open, read, send, live update, switch, close and reopen", async ({ page, browser }) => {
  const { slug, otherId } = await seed(page);
  await page.goto(`/w/${slug}/messaging/pane-preview`);
  const t: Record<string, number[]> = { open_cold_list: [], open_conversation_cold: [], send_feedback: [], switch: [], reopen_warm: [], live_from_other_tab: [], live_post_answer: [], live_after_answer: [] };

  let s = Date.now();
  await page.getByRole("button", { name: "Open chat panel" }).click();
  await expect(panel(page).getByRole("button", { name: /general/ })).toBeVisible();
  t.open_cold_list.push(Date.now() - s);

  s = Date.now();
  await panel(page).getByRole("button", { name: /general/ }).click();
  await expect(panel(page).getByText("pane seed general")).toBeVisible();
  t.open_conversation_cold.push(Date.now() - s);
  await expect(panel(page).getByRole("heading", { name: "#general", exact: true })).toBeVisible();

  // Send: on screen at once, then confirmed.
  const box = panel(page).getByRole("textbox").last();
  await box.fill("sent from the panel"); await armSend(page, "sent from the panel"); s = Date.now(); await box.press("Enter");
  await expect(panel(page).getByText("sent from the panel").first()).toBeVisible(); t.send_feedback_harness = [Date.now() - s];
  t.send_feedback.push(await sendMs(page)); // in-page: keydown -> message node (the budgeted number)
  await expect(panel(page).locator("[data-pending]")).toHaveCount(0, { timeout: 30_000 });

  // A message posted elsewhere (another tab, same person, through the API) arrives live.
  const other = await browser.newContext({ storageState: await page.context().storageState() });
  const generalId = await page.evaluate(() => sessionStorage.getItem(Object.keys(sessionStorage).find((k) => k.startsWith("one.chat.pane.last"))!));
  s = Date.now();
  const r = await other.request.post(`/api/w/${slug}/messaging/channels/${generalId}/messages`, { data: { body: "posted in another tab" }, headers: process.env.VERCEL_BYPASS ? { "x-vercel-protection-bypass": process.env.VERCEL_BYPASS } : {} });
  expect(r.ok()).toBeTruthy();
  const answered = Date.now();
  t.live_post_answer.push(answered - s); // the sender's own request (server work for a post)
  await expect(panel(page).getByText("posted in another tab")).toBeVisible({ timeout: 10_000 });
  t.live_from_other_tab.push(Date.now() - s);
  t.live_after_answer.push(Date.now() - answered); // live signal + the viewer's fetch
  await other.close();

  // Switch to another conversation via the list (prefetched by now: shows at once).
  await panel(page).getByRole("button", { name: "All conversations" }).click();
  s = Date.now();
  await panel(page).locator(`button[data-chat-id="${otherId}"]`).click();
  await expect(panel(page).getByText("pane seed other")).toBeVisible(); t.switch.push(Date.now() - s);

  // Desktop panel is not modal: a click on the page keeps it open. Esc (focus inside) closes it; reopen shows the
  // last conversation at once, nothing else on the page changed.
  await page.mouse.click(10, 300);
  await expect(panel(page)).toBeVisible();
  await panel(page).getByRole("textbox").last().focus();
  await page.keyboard.press("Escape");
  await expect(panel(page)).toHaveCount(0);
  await expect(page).toHaveURL(/pane-preview/);
  for (let i = 0; i < 5; i++) {
    s = Date.now();
    await page.getByRole("button", { name: "Open chat panel" }).click();
    await expect(panel(page).getByText("pane seed other")).toBeVisible(); t.reopen_warm.push(Date.now() - s);
    await page.getByRole("button", { name: "Close chat panel" }).click(); // the opener toggles
    await expect(panel(page)).toHaveCount(0);
  }

  // "Open full chat" goes to the conversation in the full chat.
  await page.getByRole("button", { name: "Open chat panel" }).click();
  await panel(page).getByRole("link", { name: "Open full chat" }).click();
  await expect(page).toHaveURL(new RegExp(`/messaging/c/${otherId}`));
  await expect(page.locator("section").first().getByText("pane seed other")).toBeVisible();

  const out = Object.fromEntries(Object.entries(t).map(([k, v]) => [k, { median: med(v), all: v }]));
  console.log("PANE " + JSON.stringify({ url: process.env.ONE_E2E_URL, ...out }));
  if (budgetsOn()) {
    expect.soft(med(t.reopen_warm), "panel open, cached <= 500 ms").toBeLessThanOrEqual(500);
    expect.soft(med(t.open_cold_list), "panel open, cold <= 1500 ms").toBeLessThanOrEqual(1500);
    expect.soft(med(t.switch), "conversation switch <= 500 ms").toBeLessThanOrEqual(500);
    expect.soft(med(t.send_feedback), "send feedback <= 100 ms").toBeLessThanOrEqual(100);
    expect.soft(med(t.live_from_other_tab), "message from elsewhere <= 2000 ms").toBeLessThanOrEqual(2000);
  }
});

test("chat panel on a phone is a full-screen sheet @mobile", async ({ page }) => {
  const { slug } = await seed(page);
  await page.goto(`/w/${slug}/messaging/pane-preview`);
  await page.getByRole("button", { name: "Open chat panel" }).click();
  const box = await panel(page).boundingBox();
  const vp = page.viewportSize()!;
  expect(box!.width).toBeGreaterThanOrEqual(vp.width - 1);
  await panel(page).getByRole("button", { name: /general/ }).click();
  await expect(panel(page).getByText("pane seed general")).toBeVisible();
  // Tap targets in the header are at least 44 px.
  for (const name of ["All conversations", "Close chat"]) {
    const b = await panel(page).getByRole("button", { name }).boundingBox();
    expect(b!.height).toBeGreaterThanOrEqual(44);
  }
  await panel(page).getByRole("button", { name: "Close chat" }).click();
  await expect(panel(page)).toHaveCount(0);
});

// Contract v1.2 + core decision 2026-11-28T05:22Z: the shell mounts the panel. On desktop it is a non-modal
// 400 px column beside the page (the page reflows); sidebar links, Back and clicks on the page keep it open;
// Esc closes it when focus is inside; the opener toggles it.
test("chat panel from the shell button stays open across navigation", async ({ page }) => {
  const { slug } = await seed(page);
  await page.goto(`/w/${slug}/settings`);
  await page.getByTestId("shell-sidebar").getByRole("link", { name: "Home" }).first().click();
  await expect(page).toHaveURL(new RegExp(`/w/${slug}$`));
  const opener = page.getByTestId("shell-sidebar").getByRole("button", { name: "Open Chat in a panel" });
  let s = Date.now();
  await opener.click();
  const shellPane = page.getByTestId("shell-pane");
  await expect(shellPane.getByRole("region", { name: "Chat panel" })).toBeVisible();
  await expect(panel(page).getByRole("button", { name: /general/ })).toBeVisible();
  const openMs = Date.now() - s;
  const box = (await shellPane.boundingBox())!;
  expect(box.x + box.width).toBeGreaterThan((page.viewportSize()!.width) - 2); // docked right
  await expect(shellPane).toHaveAttribute("role", "complementary");
  await expect(shellPane).not.toHaveAttribute("aria-modal", /.*/);
  const main = (await page.locator("#one-main").boundingBox())!;
  expect(main.x + main.width).toBeLessThanOrEqual(box.x + 1); // beside the page, not over it
  await panel(page).getByRole("button", { name: /general/ }).click();
  await expect(panel(page).getByText("pane seed general")).toBeVisible();
  const input = panel(page).getByRole("textbox").last();
  await input.fill("sent from the shell panel"); await input.press("Enter");
  await expect(panel(page).locator("[data-pending]")).toHaveCount(0, { timeout: 30_000 });
  // Navigate in the app (Back): panel stays, same conversation.
  await page.goBack();
  await expect(page).toHaveURL(/\/settings/);
  await expect(panel(page).getByText("sent from the shell panel")).toBeVisible();
  // Sidebar link: panel stays, same conversation, still typeable.
  await page.getByTestId("shell-sidebar").getByRole("link", { name: "Home" }).first().click();
  await expect(page).toHaveURL(new RegExp(`/w/${slug}$`));
  await expect(panel(page).getByText("sent from the shell panel")).toBeVisible();
  // Esc with focus on the page does nothing to the panel; with focus inside it closes it.
  await page.locator("#one-main").focus();
  await page.keyboard.press("Escape");
  await expect(shellPane).toBeVisible();
  await panel(page).getByRole("textbox").last().focus();
  await page.keyboard.press("Escape");
  await expect(shellPane).toHaveCount(0);
  s = Date.now();
  await opener.click();
  await expect(panel(page).getByText("sent from the shell panel")).toBeVisible();
  const reopenMs = Date.now() - s;
  // Opener toggles closed and open again.
  await opener.click();
  await expect(shellPane).toHaveCount(0);
  await opener.click();
  await expect(panel(page).getByText("sent from the shell panel")).toBeVisible();
  console.log("SHELLPANE " + JSON.stringify({ open_cold: openMs, reopen: reopenMs }));
  await panel(page).getByRole("button", { name: "Close chat" }).click();
  await expect(shellPane).toHaveCount(0);
});

test("phone: chat panel from the top bar is a full-screen sheet @mobile", async ({ page }) => {
  const { slug } = await seed(page);
  await page.goto(`/w/${slug}`);
  await page.getByRole("banner").getByRole("button", { name: "Open Chat" }).click();
  const shellPane = page.getByTestId("shell-pane");
  await expect(panel(page)).toBeVisible();
  const vp = page.viewportSize()!;
  const box = (await shellPane.boundingBox())!;
  expect(Math.round(box.width)).toBe(vp.width);
  await expect(shellPane).toHaveAttribute("role", "dialog");
  await expect(shellPane).toHaveAttribute("aria-modal", "true");
  await panel(page).getByRole("button", { name: /general/ }).click();
  await expect(panel(page).getByText("pane seed general")).toBeVisible();
  const close = (await panel(page).getByRole("button", { name: "Close chat" }).boundingBox())!;
  expect(close.height).toBeGreaterThanOrEqual(44);
  await panel(page).getByRole("button", { name: "Close chat" }).click();
  await expect(shellPane).toHaveCount(0);
});

// Core's resurrection condition (05:22Z): is a 400 px column usable at 1024-1279 px? Measure the page width left
// beside the panel on key pages and check nothing scrolls sideways. Screenshots for the design review.
test("desktop widths: page beside the open chat panel", async ({ page }) => {
  const { slug, otherId } = await seed(page);
  const out: Record<string, unknown>[] = [];
  const shots = process.env.ONE_PANE_SHOTS;
  for (const w of [1024, 1152, 1280, 1440]) {
    await page.setViewportSize({ width: w, height: 800 });
    for (const [name, path] of [["home", ""], ["chat", `/messaging/c/${otherId}`], ["settings", "/settings"]] as const) {
      await page.goto(`/w/${slug}${path}`);
      const shellPane = page.getByTestId("shell-pane");
      if (!(await shellPane.count())) await page.getByTestId("shell-sidebar").getByRole("button", { name: "Open Chat in a panel" }).click();
      await expect(panel(page).getByRole("button", { name: /general/ })).toBeVisible();
      const main = (await page.locator("#one-main").boundingBox())!;
      if (name === "chat") {
        // The chat page fits the space beside the panel: one column (the conversation) when narrow, list + conversation when wide.
        const conv = (await page.locator("#one-main section").first().boundingBox())!;
        expect.soft(conv.width, `${w}px chat: conversation uses the page width`).toBeGreaterThanOrEqual(Math.min(main.width - 2, 500));
      }
      const sideways = await page.evaluate(() => {
        const m = document.getElementById("one-main")!;
        return { doc: document.documentElement.scrollWidth > window.innerWidth, main: m.scrollWidth > m.clientWidth + 1 };
      });
      out.push({ w, page: name, main_w: Math.round(main.width), ...sideways });
      expect.soft(sideways.doc, `${w}px ${name}: no sideways scroll of the window`).toBe(false);
      expect.soft(sideways.main, `${w}px ${name}: no sideways scroll of the page`).toBe(false);
      if (shots) await page.screenshot({ path: `${shots}/pane_${w}_${name}.png` });
    }
  }
  console.log("PANEWIDTHS " + JSON.stringify(out));
  // Closing the panel widens the page without a window resize: the conversation list comes back beside the
  // conversation (layout follows the page width, not the window).
  await page.setViewportSize({ width: 1024, height: 800 });
  await page.goto(`/w/${slug}/messaging/c/${otherId}`);
  await page.getByTestId("shell-sidebar").getByRole("button", { name: "Open Chat in a panel" }).click();
  await expect(panel(page)).toBeVisible();
  const list = page.locator("#one-main").getByRole("navigation", { name: "Conversations" });
  await expect(list).toBeHidden();
  await panel(page).getByRole("button", { name: "Close chat" }).click();
  await expect(list).toBeVisible();
});
