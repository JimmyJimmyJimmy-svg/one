/**
 * Notifications open over the current page (W4: a popover anchored to the bell on desktop) (no navigation away); Esc / outside click
 * close it; the page underneath stays; on a phone it is a full-screen sheet. Contract v1.2 side-pane slot.
 * Own workspace + 3 notifications written to the DB (2026-11-28: the full suite signed in to the demo account more
 * than its 10-per-15-min limit allows, so these two tests failed at sign-in). Needs the server's DB env (ONE_DATABASE_URL).
 */
import { expect, test, type Page } from "@playwright/test";
import postgres from "postgres";
import { signUpWithWorkspace } from "./helpers";

async function workspaceWithNotifications(page: Page): Promise<string> {
  const { slug } = await signUpWithWorkspace(page, { apps: ["crm"] });
  // @ts-expect-error plain .mjs helper shared with the migration runner
  const { loadEnv, migrationUrl } = await import("../scripts/env.mjs");
  loadEnv(process.cwd());
  const sql = postgres(migrationUrl(), { max: 1 });
  try {
    const [row] = await sql`select w.id ws, m.principal_id me from one.workspaces w join one.memberships m on m.workspace_id = w.id and m.role_id = 'owner' where w.slug = ${slug}`;
    for (const t of ["Deal moved to Proposal", "New lead from the website", "Invoice INV-0001 was paid"])
      await sql`insert into one.notifications (workspace_id, recipient_id, module_id, kind, title, body, link)
        values (${row!.ws}, ${row!.me}, 'core', 'test.pane', ${t}, 'Test notification', ${`/w/${slug}/crm`})`;
  } finally {
    await sql.end();
  }
  return slug;
}

test("bell opens notifications as a panel over the page; Esc and outside click close it", async ({ page }) => {
  const slug = await workspaceWithNotifications(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/w/${slug}/settings`);
  const url = page.url();
  const bell = page.getByTestId("shell-sidebar").getByRole("button", { name: /Notifications/ });
  const t0 = Date.now();
  await bell.click();
  const pane = page.getByTestId("shell-pane");
  await expect(pane).toBeVisible();
  await expect(pane.getByTestId("notifications-pane")).toBeVisible();
  await expect(pane.locator("li").first()).toBeVisible();
  console.log(`notifications panel visible with items in ${Date.now() - t0} ms`);
  expect(page.url()).toBe(url); // no navigation
  // A popover anchored to the bell (beside it, arrow at the bell), not a panel docked on the right.
  const box = (await pane.boundingBox())!;
  const bb = (await bell.boundingBox())!;
  expect(box.width).toBeLessThanOrEqual(420);
  expect(box.width).toBeGreaterThanOrEqual(320);
  expect(box.x).toBeGreaterThanOrEqual(bb.x + bb.width); // to the right of the bell
  expect(box.x - (bb.x + bb.width)).toBeLessThanOrEqual(24); // next to it
  const bellY = bb.y + bb.height / 2;
  expect(bellY).toBeGreaterThan(box.y);
  expect(bellY).toBeLessThan(box.y + box.height); // vertically beside the bell
  const arrow = (await pane.getByTestId("popover-arrow").boundingBox())!;
  expect(Math.abs(arrow.y + arrow.height / 2 - bellY)).toBeLessThanOrEqual(4);
  expect(box.y + box.height).toBeLessThanOrEqual(900); // inside the viewport
  // Same anchor with the sidebar hidden.
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Hide sidebar" }).click();
  const railBell = page.getByTestId("shell-rail").getByRole("button", { name: /Notifications/ });
  await railBell.click();
  const rb = (await railBell.boundingBox())!, rbox = (await pane.boundingBox())!;
  expect(rbox.x).toBeGreaterThanOrEqual(rb.x + rb.width);
  expect(rbox.x - (rb.x + rb.width)).toBeLessThanOrEqual(24);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Show sidebar" }).click();
  await page.keyboard.press("Escape");
  await expect(pane).toHaveCount(0);
  await bell.click();
  await expect(pane).toBeVisible();
  await page.mouse.click(1100, 450); // the page underneath (away from the popover)
  await expect(pane).toHaveCount(0);
  // Bell toggles; "See all notifications" goes to the full page and closes the panel.
  await bell.click();
  await pane.getByRole("link", { name: "See all notifications" }).click();
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/notifications$`), { timeout: 30_000 }); // cold dev compile can take >15 s
  await expect(pane).toHaveCount(0);
});

test("phone: notifications open as a full-screen sheet @mobile", async ({ page }) => {
  const slug = await workspaceWithNotifications(page);
  await page.goto(`/w/${slug}`);
  await page.getByRole("banner").getByRole("button", { name: /Notifications/ }).click();
  const pane = page.getByTestId("shell-pane");
  await expect(pane).toBeVisible();
  const vp = page.viewportSize()!;
  const box = (await pane.boundingBox())!;
  expect(Math.round(box.width)).toBe(vp.width);
  expect(Math.round(box.height)).toBeGreaterThanOrEqual(vp.height - 1);
  const close = pane.getByRole("button", { name: "Close notifications" });
  const cb = (await close.boundingBox())!;
  expect(cb.width).toBeGreaterThanOrEqual(44);
  await close.click();
  await expect(pane).toHaveCount(0);
});
