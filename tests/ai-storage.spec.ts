import { test, expect } from "@playwright/test";
import { signUpWithWorkspace, signIn, simulate } from "./helpers";

/**
 * W1 core 2 (staging): the AI gate is open only for the demo workspace, capped per day; a real completion goes
 * through key + model + metering; new workspaces stay closed. File bytes go to object storage when it is on.
 * Env: DEMO_EMAIL / DEMO_PASSWORD (demo owner), EXPECT_OBJECT_STORAGE=1 on staging.
 */

test("demo workspace: AI is on with today's allowance and who used it; a regular run makes no live call, a live run one metered call", async ({ page, request }) => {
  test.skip(!process.env.DEMO_PASSWORD, "needs the demo owner password");
  await signIn(page, process.env.DEMO_EMAIL ?? "demo-owner@example.com", process.env.DEMO_PASSWORD!);
  await page.goto("/w/demo/settings/ai");
  await expect(page.getByText(/^AI for /).first()).toContainText(/On|Used up today/); // heading + On (or used up for the day)
  await expect(page.getByTestId("ai-allowance")).toBeVisible();
  await expect(page.getByTestId("ai-usage-today")).toContainText(/Used today/);
  // Test usage is listed apart from the team's over 30 days.
  await expect(page.getByTestId("ai-usage-30d")).toContainText(/Last 30 days[\s\S]*Your team: [\d,]+ AI units/);
  const r = await simulate(request, { kind: "ai", workspace: "demo" });
  const gate = r.gate as { open: boolean; usedToday: number; dailyCap: number };
  expect(gate.dailyCap).toBeGreaterThan(0);
  if (!gate.open) { expect(r.reason, JSON.stringify(r)).toBe("daily_limit"); return; } // allowance used up for today
  if (!process.env.ONE_AI_LIVE) {
    // The regular suite makes no live AI calls (test run = as if the server had no key).
    expect(r.ok, JSON.stringify(r)).toBe(false);
    expect(String(r.error)).toContain("not configured");
    return;
  }
  expect(r.ok, JSON.stringify(r)).toBe(true);
  const usage = r.usage as { inputTokens: number; outputTokens: number };
  expect(usage.inputTokens).toBeGreaterThan(0);
  expect(gate.usedToday).toBeGreaterThan(0);
});

test("a new workspace keeps AI off and the gate refuses calls", async ({ page, request }) => {
  const { slug } = await signUpWithWorkspace(page, { apps: ["crm"] });
  await page.goto(`/w/${slug}/settings/ai`);
  await expect(page.getByTestId("ai-request")).toBeVisible(); // off: explains + Ask for AI
  await expect(page.getByTestId("ai-allowance")).toHaveCount(0);
  const r = await simulate(request, { kind: "ai", workspace: slug });
  expect(r.ok).toBe(false);
  expect(r.code).toBe("AI_GATE_CLOSED");
  expect(r.reason).toBe("plan");
});

test("logo upload is stored, served back, and removable", async ({ page, request }) => {
  const { slug } = await signUpWithWorkspace(page, { apps: ["crm"] });
  await page.goto(`/w/${slug}/settings`);
  await page.locator("#logo").setInputFiles("tests/fixtures/logo.png");
  await page.getByRole("button", { name: "Upload logo" }).click();
  await expect(page.getByAltText("Business logo")).toBeVisible();
  await page.reload();
  const img = page.getByAltText("Business logo");
  await expect(img).toBeVisible();
  expect(await img.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBe(16);
  const where = await simulate(request, { kind: "file", workspace: slug });
  if (process.env.EXPECT_OBJECT_STORAGE === "1") {
    expect(where.backend).toBe("object");
    expect(where.hasDbBytes).toBe(false);
  }
  await page.getByRole("button", { name: /Remove logo/ }).click();
  await expect(page.getByText("No logo")).toBeVisible();
});
