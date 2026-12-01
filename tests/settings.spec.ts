import { test, expect } from "@playwright/test";
import { signUpWithWorkspace, signIn, warmUp } from "./helpers";

/** W1 settings screens: business profile, per-app settings, notification prefs, your account. */

test.beforeAll(async ({ request }) => {
  test.setTimeout(600_000); // cold dev server compiles each route once
  await warmUp(request, ["/signup", "/login", "/onboarding", "/w/x/settings", "/w/x/settings/account", "/w/x/settings/notifications", "/w/x/settings/apps/marketing", "/w/x/settings/integrations"]);
});

test("business profile saves and persists after reload", async ({ page }) => {
  const { slug } = await signUpWithWorkspace(page);
  await page.goto(`/w/${slug}/settings`);
  await expect(page.getByRole("heading", { name: "Business profile" })).toBeVisible();
  await page.getByLabel("Legal business name").fill("Acme Widgets Ltd.");
  await page.getByLabel("Country").fill("Canada");
  await page.getByLabel("Time zone").selectOption("America/Toronto");
  await page.getByLabel("Currency").fill("cad");
  await page.getByLabel("Reply-to email").fill("Hello@Example.com");
  await page.getByLabel("Brand voice").fill("Warm and direct.");
  await page.getByRole("button", { name: "Save profile" }).click();
  await expect(page.getByText("Business profile saved.")).toBeVisible();

  await page.reload();
  await expect(page.getByLabel("Legal business name")).toHaveValue("Acme Widgets Ltd.");
  await expect(page.getByLabel("Country")).toHaveValue("Canada");
  await expect(page.getByLabel("Time zone")).toHaveValue("America/Toronto");
  await expect(page.getByLabel("Currency")).toHaveValue("CAD");
  await expect(page.getByLabel("Reply-to email")).toHaveValue("hello@example.com");
  await expect(page.getByLabel("Brand voice")).toHaveValue("Warm and direct.");

  // invalid reply-to is rejected with a plain message (bypass the browser's own email check)
  await page.getByLabel("Reply-to email").evaluate((el) => { (el as HTMLInputElement).form!.noValidate = true; });
  await page.getByLabel("Reply-to email").fill("not-an-email");
  await page.getByRole("button", { name: "Save profile" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "valid reply-to" })).toBeVisible();
});

test("an app setting saves from the Apps page", async ({ page }) => {
  const { slug } = await signUpWithWorkspace(page, { apps: ["marketing", "crm"] });
  await page.goto(`/w/${slug}/settings/apps`);
  const link = page.getByRole("link", { name: "Marketing settings" });
  // With stubbed modules (dev-module --only) no active app declares settings: nothing to exercise here.
  test.skip((await link.count()) === 0, "no active module declares settings");
  await link.click();
  await page.waitForURL(`**/settings/apps/marketing`);
  await expect(page.getByRole("heading", { name: "Marketing settings" })).toBeVisible();
  await page.getByLabel("Test recipients").fill("qa@example.com, @example.com");
  await page.getByRole("button", { name: "Save settings" }).click();
  await expect(page.getByText("Settings saved.")).toBeVisible();
  await page.reload();
  await expect(page.getByLabel("Test recipients")).toHaveValue("qa@example.com, @example.com");

  // an app that is off has no settings page
  const r = await page.goto(`/w/${slug}/settings/apps/erp`);
  expect(r?.status()).toBe(404);
});

test("notification email preference toggles and resets", async ({ page }) => {
  const { slug } = await signUpWithWorkspace(page);
  await page.goto(`/w/${slug}/settings/notifications`);
  const list = page.getByRole("list", { name: "Notification preferences" });
  test.skip((await list.count()) === 0, "no active app declares notification kinds (modules stubbed)");
  const row = list.getByRole("listitem").first();
  const sw = row.getByRole("switch");
  const before = await sw.getAttribute("aria-checked");
  await sw.click();
  await expect(page.getByText(before === "true" ? "Email turned off." : "Email turned on.")).toBeVisible();
  await page.reload();
  const row2 = page.getByRole("list", { name: "Notification preferences" }).getByRole("listitem").first();
  await expect(row2.getByRole("switch")).toHaveAttribute("aria-checked", before === "true" ? "false" : "true");
  await expect(row2.getByText("In app: always on")).toBeVisible();
  await row2.getByRole("button", { name: /^Reset .* to default$/ }).click();
  await expect(page.getByText("Back to the default.")).toBeVisible();
  await page.reload();
  const row3 = page.getByRole("list", { name: "Notification preferences" }).getByRole("listitem").first();
  await expect(row3.getByRole("switch")).toHaveAttribute("aria-checked", before!);
  await expect(row3.getByRole("button", { name: /^Reset .* to default$/ })).toHaveCount(0);
});

test("change name and password; other sessions end; sign in with the new password", async ({ page, browser, baseURL }) => {
  const { user, slug } = await signUpWithWorkspace(page);
  // A second device signed in as the same user.
  const other = await browser.newContext({ baseURL });
  const otherPage = await other.newPage();
  await signIn(otherPage, user.email, user.password);

  await page.goto(`/w/${slug}/settings/account`);
  await page.getByLabel("Your name").fill("Renamed Owner");
  await page.getByRole("button", { name: "Save name" }).click();
  await expect(page.getByText("Name saved.")).toBeVisible();

  const next = `${user.password}-new`;
  await page.getByLabel("Current password").fill("wrong-password-1");
  await page.getByLabel("New password", { exact: true }).fill(next);
  await page.getByLabel("Confirm new password").fill(next);
  await page.getByRole("button", { name: "Change password" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "current password is incorrect" })).toBeVisible();

  await page.getByLabel("Current password").fill(user.password);
  await page.getByLabel("New password", { exact: true }).fill(next);
  await page.getByLabel("Confirm new password").fill(next);
  await page.getByRole("button", { name: "Change password" }).click();
  await expect(page.getByText("Password saved.")).toBeVisible();

  // this session stays; the other device is signed out
  await page.reload();
  await expect(page.getByLabel("Your name")).toHaveValue("Renamed Owner");
  await otherPage.goto(`/w/${slug}/settings/account`);
  await expect(otherPage).toHaveURL(/\/login/);
  await other.close();

  // sign out, then the old password fails and the new one works
  await page.context().clearCookies();
  await page.goto("/login");
  await page.getByLabel("Email").fill(user.email);
  await page.getByLabel("Password").fill(user.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByText("Email or password is incorrect.")).toBeVisible();
  await signIn(page, user.email, next);
  await page.goto(`/w/${slug}/settings/account`);
  await expect(page.getByLabel("Your name")).toHaveValue("Renamed Owner");
});

test("account page has no horizontal scroll at 390px @mobile", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { slug } = await signUpWithWorkspace(page);
  for (const path of ["settings/account", "settings", "settings/notifications"]) {
    await page.goto(`/w/${slug}/${path}`);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, `horizontal overflow on ${path}`).toBeLessThanOrEqual(0);
  }
});

test("Apps page: one switch per app named by the app, no on/off text next to it", async ({ page }) => {
  const { slug } = await signUpWithWorkspace(page, { apps: ["crm"] });
  await page.goto(`/w/${slug}/settings/apps`);
  const rows = page.getByRole("main").getByRole("listitem");
  await expect(rows.first()).toBeVisible();
  const n = await rows.count();
  expect(n).toBeGreaterThanOrEqual(4);
  for (let i = 0; i < n; i++) {
    const r = rows.nth(i);
    const sw = r.getByRole("switch");
    await expect(sw).toHaveCount(1);
    const name = (await r.locator("p.font-medium").first().textContent())!.trim();
    await expect(r.getByRole("switch", { name })).toHaveCount(1);
    // Visible text next to the switch: none.
    const visible = await r.locator("label").evaluate((el) => Array.from(el.querySelectorAll("span")).filter((s) => !s.classList.contains("sr-only") && s.getBoundingClientRect().width > 1 && (s.textContent ?? "").trim()).length);
    expect(visible, `${name}: text beside the switch`).toBe(0);
    await expect(r.getByText(/^(on|off)$|\s(on|off)$/i)).toHaveCount(0);
  }
  // State is carried by aria-checked: turning ERP on flips it, still without text.
  const erp = page.getByRole("switch", { name: /Operations|ERP/ });
  await expect(erp).toHaveAttribute("aria-checked", "false");
  await erp.click();
  await expect(erp).toHaveAttribute("aria-checked", "true");
  // The switch flips at once and saves in the background (disabled while saving); reload only after the save is done.
  await expect(erp).toBeEnabled({ timeout: 15_000 });
  await page.reload();
  await expect(page.getByRole("switch", { name: /Operations|ERP/ })).toHaveAttribute("aria-checked", "true");
});

test("free workspace: Settings > AI offers 'Ask to be notified', records it once, tells the owner, says so after reload", async ({ page }) => {
  const { slug } = await signUpWithWorkspace(page, { apps: ["crm"] });
  await page.goto(`/w/${slug}/settings/ai`);
  const box = page.getByTestId("ai-request");
  await expect(box).toContainText("Paid AI is opening soon");
  await box.getByRole("button", { name: "Ask to be notified" }).click();
  await expect(page.getByTestId("ai-request")).toContainText(/You asked on |We'll tell you here/);
  await page.reload();
  await expect(page.getByTestId("ai-request")).toContainText(/You asked on /);
  await expect(page.getByTestId("ai-request").getByRole("button", { name: "Ask to be notified" })).toHaveCount(0);
  // The owner (here: the same person) gets a notification about the request.
  await page.goto(`/w/${slug}/notifications`);
  await expect(page.getByText(/asked to be told when AI is available/).first()).toBeVisible();
});
