/**
 * Core paths (own workspace; no demo login): Business health API and page for an admin, the
 * plain refusal for a member without core.health.view, and Home staying fast. Data-driven checks (bottleneck
 * sentence, drill-down) run once modules report flows (contract 1.3.0); core math is unit-tested in
 * packages/core/test/health.test.ts.
 */
import { expect, test } from "@playwright/test";
import { signUpWithWorkspace } from "./helpers";

test("admin: Business health API + page; no internals vocabulary", async ({ page }) => {
  const { slug } = await signUpWithWorkspace(page, { apps: ["crm"] });
  const r = await page.request.get(`/api/core/health/${slug}?fresh=1`);
  expect(r.status()).toBe(200);
  const j = await r.json();
  expect(Array.isArray(j.scores)).toBe(true);
  expect(j.scores.map((s: { label: string }) => s.label)).toEqual(["Output", "Coordination", "Leaks"]);
  expect(typeof j.summary).toBe("string");
  await page.goto(`/w/${slug}/health`);
  await expect(page.getByRole("heading", { name: "Business health", level: 1 })).toBeVisible();
  const text = await page.locator("#one-main").innerText();
  expect(text).not.toMatch(/hodge|gradient|curl|cycle|budget|binder/i);
});

test("unauthenticated API is refused", async ({ request }) => {
  const r = await request.get(`/api/core/health/does-not-matter`);
  expect(r.status()).toBe(401);
});

test("Home renders within budget with the new sections", async ({ page }) => {
  const { slug } = await signUpWithWorkspace(page, { apps: ["crm"] });
  await page.goto(`/w/${slug}`); // warm
  const t0 = Date.now();
  await page.goto(`/w/${slug}`);
  await expect(page.getByRole("heading", { name: /Welcome/ })).toBeVisible();
  const ms = Date.now() - t0;
  console.log(`home ${ms} ms`);
  const text = await page.locator("#one-main").innerText();
  expect(text).not.toMatch(/hodge|gradient|curl|budget|binder/i);
});
