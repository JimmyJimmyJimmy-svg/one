/**
 * when background work runs late, the shell says so ("Catching up"), and the notice goes away once it
 * has caught up. An overdue job is inserted directly (no server owns it yet), then removed.
 */
import { test, expect } from "@playwright/test";
import postgres from "postgres";
import { signUpWithWorkspace } from "./helpers";
// scripts/env.mjs is loaded with a dynamic import inside the test: a second static import of the same .mjs from
// another spec (erp deal-won) makes Playwright's loader fail the whole run ("Cannot use import statement").


test("shell shows Catching up while background work is overdue, and clears after", async ({ page }) => {
  test.setTimeout(120_000);
  const { slug } = await signUpWithWorkspace(page, { apps: [] });
  await expect(page.getByTestId("shell-status")).toHaveCount(0);
  await expect(page.getByTestId("shell-status-chip")).toHaveCount(0);
  const r0 = await page.request.get(`/api/core/status/${slug}`);
  expect(r0.ok()).toBeTruthy();
  expect((await r0.json()).lagSeconds).toBeLessThan(60);

  // @ts-expect-error plain .mjs helper shared with the migration runner
  const { loadEnv, migrationUrl } = await import("../scripts/env.mjs");
  loadEnv(process.cwd());
  const sql = postgres(migrationUrl(), { max: 1 });
  try {
    const [ws] = await sql`select id from one.workspaces where slug = ${slug}`;
    await sql`insert into one.jobs (workspace_id, module_id, name, payload, run_at, max_attempts, origin)
      values (${ws!.id}, 'core', 'test.hold.catching_up', '{}', now() - interval '5 minutes', 1, null)`;
    const r1 = await page.request.get(`/api/core/status/${slug}`);
    expect((await r1.json()).lagSeconds).toBeGreaterThanOrEqual(290);
    await page.reload();
    const notice = page.getByTestId("shell-status"); // desktop side panel (mobile: top-bar chip, same text)
    await expect(notice).toBeVisible();
    await expect(notice).toContainText("5 minutes behind");
    await sql`delete from one.jobs where workspace_id = ${ws!.id} and name = 'test.hold.catching_up'`;
    // Client re-checks when the tab becomes visible again (and every 30 s).
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await expect(notice).toHaveCount(0, { timeout: 10_000 });
    const r2 = await page.request.get(`/api/core/status/${slug}`);
    expect((await r2.json()).lagSeconds).toBe(0);
  } finally {
    await sql`delete from one.jobs where name = 'test.hold.catching_up'`;
    await sql.end();
  }
});

test("status route needs a member", async ({ request }) => {
  const r = await request.get(`/api/core/status/not-a-workspace-${Date.now()}`);
  expect(r.status()).toBe(401);
});
