/**
 * Design inventory setup (opt-in: INV_AUTH_SETUP=1). Signs in once per account and saves Playwright storage states
 * to INV_AUTH (owner.json, member.json), so capture runs never sign in and never trip a sign-in rate limit. With
 * INV_EMPTY=1 it also creates an empty workspace (every app on, no records) through the normal sign-up path and
 * writes its slug to INV_AUTH/empty_slug; the slug starts with "t-" so a test-workspace cleanup job can remove it.
 *
 * Env: INV_AUTH (default ./design-inventory/auth), INV_OWNER_EMAIL / INV_MEMBER_EMAIL (default the seeded demo
 * accounts demo-owner@example.com / demo-member@example.com), ONE_DEMO_PASSWORD (required; from your environment,
 * never from a file in the repo), INV_EMPTY=1 to create the empty workspace.
 * The labels below are One's sign-in and sign-up forms; adjust them if your fork renames them.
 * The storage states are session cookies: keep INV_AUTH out of git (it is created with mode 700).
 */
import { expect, test, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const AUTH = process.env.INV_AUTH ?? join(process.cwd(), "design-inventory", "auth");
test.skip(process.env.INV_AUTH_SETUP !== "1" || !process.env.ONE_DEMO_PASSWORD, "opt-in: INV_AUTH_SETUP=1 + ONE_DEMO_PASSWORD");

async function signIn(page: Page, email: string, password: string) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login/);
}

test("design inventory: storage states (+ empty workspace)", async ({ browser }) => {
  mkdirSync(AUTH, { recursive: true, mode: 0o700 });
  const accounts = [["owner", process.env.INV_OWNER_EMAIL ?? "demo-owner@example.com"], ["member", process.env.INV_MEMBER_EMAIL ?? "demo-member@example.com"]];
  for (const [name, email] of accounts) {
    const ctx = await browser.newContext();
    await signIn(await ctx.newPage(), email, process.env.ONE_DEMO_PASSWORD!);
    await ctx.storageState({ path: join(AUTH, `${name}.json`) });
    await ctx.close();
  }
  if (process.env.INV_EMPTY !== "1") return;
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const id = Math.random().toString(36).slice(2, 10);
  const slug = `t-${id}`;
  await page.goto("/signup");
  await page.getByLabel("Your name").fill("Avery Empty");
  await page.getByLabel("Work email").fill(`owner-${id}@example.com`);
  await page.getByLabel("Password").fill(`pw-${id}-ok`);
  await page.getByRole("button", { name: "Create account" }).click();
  await page.waitForURL("**/onboarding");
  await page.getByLabel("Business name").fill("Brightwater Co");
  await page.getByLabel("Address").fill(slug);
  for (const box of await page.locator('input[name^="module_"]').all()) await box.check();
  await page.getByRole("button", { name: "Create workspace" }).click();
  await page.waitForURL(`**/w/${slug}`);
  await ctx.storageState({ path: join(AUTH, "empty.json") });
  writeFileSync(join(AUTH, "empty_slug"), slug);
  await ctx.close();
});
