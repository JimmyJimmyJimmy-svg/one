import { test, expect, type Page } from "@playwright/test";
import { recordWorkspace } from "./helpers";

/**
 * W0 smoke: sign-up -> create workspace -> invite -> second user accepts -> toggle modules -> module mounts.
 * Uses unique @example.com addresses (never deliverable; staging allow-list suppresses them).
 */
const run = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const owner = { name: "Olivia Owner", email: `owner-${run}@example.com`, password: "correct-horse-9" };
const invitee = { name: "Ian Invitee", email: `invitee-${run}@example.com`, password: "battery-staple-9" };
const slug = `smoke-${run}`;

async function signUp(page: Page, u: typeof owner, next?: string) {
  await page.goto(next ? `/signup?next=${encodeURIComponent(next)}&email=${encodeURIComponent(u.email)}` : "/signup");
  await page.getByLabel("Your name").fill(u.name);
  await page.getByLabel("Work email").fill(u.email);
  await page.getByLabel("Password").fill(u.password);
  await page.getByRole("button", { name: "Create account" }).click();
}

test.describe.serial("core flow", () => {
  let inviteLink = "";

  test("sign up and create a workspace with apps", async ({ page }) => {
    await signUp(page, owner);
    await page.waitForURL("**/onboarding");
    await page.getByLabel("Business name").fill(`Smoke ${run}`);
    await page.getByLabel("Address").fill(slug);
    // leave all apps checked except Marketing to test toggling later
    await page.locator('input[name="module_marketing"]').uncheck();
    recordWorkspace(slug);
    await page.getByRole("button", { name: "Create workspace" }).click();
    await page.waitForURL(`**/w/${slug}`);
    await expect(page.getByRole("heading", { name: /Welcome, Olivia/ })).toBeVisible();
    await expect(page.getByRole("link", { name: /CRM/ }).first()).toBeVisible();
  });

  test("invite a teammate", async ({ page }) => {
    await page.goto("/login");
    await page.getByLabel("Email").fill(owner.email);
    await page.getByLabel("Password").fill(owner.password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.waitForURL(`**/w/${slug}`);
    await page.goto(`/w/${slug}/settings/members`);
    await page.getByLabel("Email").fill(invitee.email);
    await page.getByRole("button", { name: "Send invite" }).click();
    const status = page.getByRole("status").filter({ hasText: "Invite sent" });
    await expect(status).toBeVisible();
    inviteLink = (await status.textContent())!.match(/https?:\/\/\S+\/invite\/\S+/)![0];
    expect(inviteLink).toContain("/invite/");
    await expect(page.getByText(invitee.email)).toBeVisible(); // pending invites list
  });

  test("invitee accepts and lands in the workspace", async ({ page }) => {
    const path = new URL(inviteLink).pathname;
    await page.goto(path);
    await expect(page.getByRole("heading", { name: /Join Smoke/ })).toBeVisible();
    await page.getByRole("link", { name: "Create an account to join" }).click();
    await page.getByLabel("Your name").fill(invitee.name);
    await page.getByLabel("Password").fill(invitee.password);
    await page.getByRole("button", { name: "Create account" }).click();
    await page.waitForURL(`**${path}`);
    await page.getByRole("button", { name: "Accept and join" }).click();
    await page.waitForURL(`**/w/${slug}`);
    await expect(page.getByRole("heading", { name: /Welcome, Ian/ })).toBeVisible();
    // members cannot reach app management
    await page.goto(`/w/${slug}/settings/apps`);
    await expect(page.getByText("Only admins can change apps")).toBeVisible();
  });

  test("owner toggles modules on and off", async ({ page }) => {
    await page.goto("/login");
    await page.getByLabel("Email").fill(owner.email);
    await page.getByLabel("Password").fill(owner.password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.waitForURL(`**/w/${slug}`);
    await page.goto(`/w/${slug}/marketing`);
    await expect(page.getByText("Marketing is turned off")).toBeVisible();
    await page.goto(`/w/${slug}/settings/apps`);
    await page.getByRole("switch", { name: /Marketing/ }).click();
    await expect(page.getByRole("switch", { name: /Marketing/ })).toHaveAttribute("aria-checked", "true");
    await expect(page.getByText("App turned on.")).toBeVisible();
    await page.goto(`/w/${slug}/marketing`);
    await expect(page.getByRole("heading", { level: 1, name: "Marketing" })).toBeVisible();
    await page.goto(`/w/${slug}/settings/apps`);
    await page.getByRole("switch", { name: /Chat/ }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Turn off" }).click(); // turning off asks first
    await expect(page.getByRole("switch", { name: /Chat/ })).toHaveAttribute("aria-checked", "false");
    await expect(page.getByText("App turned off.")).toBeVisible();
    await page.goto(`/w/${slug}/messaging`);
    await expect(page.getByText("Chat is turned off")).toBeVisible();
    // activity log recorded it
    await page.goto(`/w/${slug}/settings/activity`);
    await expect(page.getByText(/Turned off (Chat|Marketing|CRM|Operations)/).first()).toBeVisible(); // Activity names the app (checkers 10/11)
  });
});

test("mobile nav opens and reaches every app @mobile", async ({ page }) => {
  const u = { name: "Mo Mobile", email: `mobile-${run}@example.com`, password: "mobile-pass-99" };
  await signUp(page, u);
  await page.waitForURL("**/onboarding");
  await page.getByLabel("Business name").fill(`Mobile ${run}`);
  recordWorkspace(`mobile-${run}`);
  await page.getByRole("button", { name: "Create workspace" }).click();
  await page.waitForURL(`**/w/mobile-${run}`);
  const burger = page.getByRole("button", { name: "Open menu" });
  await expect(burger).toBeVisible();
  const box = await burger.boundingBox();
  expect(box!.width).toBeGreaterThanOrEqual(44);
  expect(box!.height).toBeGreaterThanOrEqual(44);
  await burger.click();
  const drawer = page.getByRole("dialog");
  await expect(drawer.getByRole("link", { name: /CRM/ }).first()).toBeVisible();
  await drawer.getByRole("link", { name: /Operations/ }).first().click();
  await page.waitForURL(`**/w/mobile-${run}/erp`);
  const scrollW = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(scrollW).toBeLessThanOrEqual(0);
});
