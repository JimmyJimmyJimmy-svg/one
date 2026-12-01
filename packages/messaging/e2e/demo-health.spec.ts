import { test, expect } from "@playwright/test";
import { signIn } from "../../../tests/helpers";

/**
 * Opt-in (ONE_DEMO_SEED_CHECK=1, needs CRON_SECRET + ONE_DEMO_PASSWORD): seeds the demo workspace and checks that
 * Chat's #projects demo makes every part of Business health move (a flat demo hides the view) this week. Changes the demo workspace (adds #projects once).
 */
test.skip(!process.env.ONE_DEMO_SEED_CHECK, "opt-in: seeds the shared demo workspace");

test("demo seed: #projects questions move every part of Business health this week", async ({ page }) => {
  const seed = await page.request.post("/api/core/dev/seed", { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` }, data: { password: process.env.ONE_DEMO_PASSWORD } });
  expect(seed.status(), await seed.text()).toBe(200);
  expect(await seed.text()).not.toMatch(/"module":"messaging","ok":false/);
  await signIn(page, "demo-owner@example.com", process.env.ONE_DEMO_PASSWORD!);
  const h = await page.request.get("/api/core/health/demo?fresh=1");
  const body = await h.text();
  expect(h.status(), body).toBe(200);
  const t = (JSON.parse(body) as { byRecordType: { recordType: string; output: number; coordination: number; lost: number; stalled: number }[] }).byRecordType.find((x) => x.recordType === "messaging.question");
  console.log("messaging.question", JSON.stringify(t));
  expect(t, body).toBeTruthy();
  expect(t!.output).toBeGreaterThan(0);
  expect(t!.coordination).toBeGreaterThan(0);
  expect(t!.stalled).toBeGreaterThan(0);
  expect(t!.lost).toBeGreaterThan(0);
  // Home shows core's top 3 across apps; in the demo, overdue invoices/tasks outrank a waiting question (core's
  // ranking), so Chat's items are checked in attention.spec.ts with a workspace that has only Chat.
});
