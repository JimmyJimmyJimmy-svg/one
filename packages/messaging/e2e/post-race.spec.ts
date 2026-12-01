import { test, expect as baseExpect } from "@playwright/test";
import { signUpWithWorkspace, warmUp } from "../../../tests/helpers";

/**
 * W2 regression (staging, production build): the chat home shows #general with its own message box. Sending there
 * while the click-through to the channel page is still loading used to lose the message on screen: the new page's box
 * reloaded the unsent draft and the new page's snapshot predated the post. The POST is held here until the page has
 * moved, which is the order a slow connection produced on staging, so this fails the same way on any machine.
 */
const expect = baseExpect.configure({ timeout: 20_000 });
test.setTimeout(300_000);

test.beforeAll(async ({ request }) => {
  test.setTimeout(600_000);
  const w = "/w/warm";
  await warmUp(request, ["/signup", "/onboarding", w, `${w}/messaging`, `${w}/messaging/c/00000000-0000-4000-8000-000000000000`, "/api/w/warm/messaging/sidebar"]);
});

test("a message sent while the channel page is loading still shows and clears the box", async ({ page }) => {
  const { slug } = await signUpWithWorkspace(page, { name: "Rita Race" });
  await page.goto(`/w/${slug}/messaging`);
  const nav = page.getByRole("navigation", { name: "Conversations" });
  await expect(nav.getByRole("link", { name: "general" })).toBeVisible();
  const box = page.locator("section").getByRole("textbox").last();
  await expect(box).toBeVisible();

  let held = false;
  await page.route(/\/api\/w\/[^/]+\/messaging\/channels\/[^/]+\/messages$/, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    held = true;
    await page.waitForURL(/\/messaging\/c\//, { timeout: 30_000 }).catch(() => undefined);
    await page.waitForTimeout(800);
    await route.continue();
  });

  // Slow the click-through down so the send below happens on the home's box, as it did on staging.
  await page.route(/\/messaging\/c\/[^/?]+\?_rsc=/, async (route) => {
    await page.waitForTimeout(1500);
    await route.continue();
  });

  await nav.getByRole("link", { name: "general" }).click();
  await box.fill("Sent while the page was loading");
  await box.press("Enter");
  expect(page.url(), "the send must happen before the channel page arrives, or this tests nothing").not.toMatch(/\/messaging\/c\//);

  await page.waitForURL(/\/messaging\/c\//);
  await expect(page.getByRole("log").getByText("Sent while the page was loading")).toBeVisible();
  expect(held).toBe(true);
  await expect(page.locator("section").getByRole("textbox").last()).toHaveValue("");
  // And it stays sent: a reload neither duplicates it nor brings the text back into the box.
  await page.reload();
  await expect(page.getByRole("log").getByText("Sent while the page was loading")).toHaveCount(1);
  await expect(page.locator("section").getByRole("textbox").last()).toHaveValue("");

  // Same race, but the server refuses: the message stays in the conversation, marked not sent, with Retry.
  await page.unrouteAll({ behavior: "wait" });
  await page.goto(`/w/${slug}/messaging`);
  await expect(box).toBeVisible();
  await page.route(/\/api\/w\/[^/]+\/messaging\/channels\/[^/]+\/messages$/, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    await page.waitForURL(/\/messaging\/c\//, { timeout: 30_000 }).catch(() => undefined);
    await page.waitForTimeout(800);
    await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Could not send (test)." }) });
  });
  await page.route(/\/messaging\/c\/[^/?]+\?_rsc=/, async (route) => {
    await page.waitForTimeout(1500);
    await route.continue();
  });
  await nav.getByRole("link", { name: "general" }).click();
  await box.fill("This one fails");
  await box.press("Enter");
  expect(page.url()).not.toMatch(/\/messaging\/c\//);
  await page.waitForURL(/\/messaging\/c\//);
  const failed = page.locator('[data-pending="failed"]');
  await expect(failed).toHaveCount(1);
  await expect(failed.getByText("This one fails")).toBeVisible();
  await expect(failed.getByText(/Not sent: Could not send \(test\)\./)).toBeVisible();
  await expect(page.locator("section").getByRole("textbox").last()).toHaveValue("");
  // Retry (server fine again): delivered once, the not-sent mark is gone.
  await page.unrouteAll({ behavior: "wait" });
  await failed.getByRole("button", { name: "Retry" }).click();
  await expect(page.locator("[data-pending]")).toHaveCount(0, { timeout: 30_000 });
  await expect(page.getByRole("log").getByText("This one fails")).toHaveCount(1);
  await page.reload();
  await expect(page.getByRole("log").getByText("This one fails")).toHaveCount(1);
});
