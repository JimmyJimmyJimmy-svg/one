/**
 * Design inventory setup (opt-in: INV_AUTH_SETUP=1). Signs in once per account and saves storage states to INV_AUTH
 * (owner.json, member.json, empty.json) so the capture runs never trip the demo sign-in rate limit. Creates the empty
 * workspace (all apps on, no records) through the normal sign-up path; its slug is written to INV_AUTH/empty_slug.
 * The slug uses the test pattern (t-<uid>) so scripts/prune-e2e-workspaces.mjs removes it afterwards. Not recorded for the suite
 * cleanup reporter (that would delete it at the end of this run), so sign-up is done inline here.
 */
import { test } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { signIn, uid } from "./helpers";

const AUTH = process.env.INV_AUTH ?? join(__dirname, "..", "test-results", "design-inventory", "inv_auth");
test.skip(process.env.INV_AUTH_SETUP !== "1" || !process.env.ONE_DEMO_PASSWORD, "opt-in: INV_AUTH_SETUP=1 + ONE_DEMO_PASSWORD");

test("design inventory: storage states + empty workspace", async ({ browser }) => {
  mkdirSync(AUTH, { recursive: true, mode: 0o700 });
  for (const [name, email] of [["owner", "demo-owner@example.com"], ["member", "demo-member@example.com"]] as const) {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    await signIn(page, email, process.env.ONE_DEMO_PASSWORD!);
    await ctx.storageState({ path: join(AUTH, `${name}.json`) });
    await ctx.close();
  }
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const id = uid();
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
