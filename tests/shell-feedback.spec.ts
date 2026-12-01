import { test, expect, type Page } from "@playwright/test";
import postgres from "postgres";
import { signUpWithWorkspace } from "./helpers";

/**
 * Checker 7 (2026-11-28) majors on the shell:
 *  2  a menu click must show a visible response within 100 ms (measured inside the page: click -> the clicked item is
 *     marked current or the loading bar shows), and the phone menu closes at once;
 *  7  secondary ("faint") text meets WCAG AA 4.5:1 on the surfaces it sits on;
 *  8  notification titles/bodies never show raw markdown.
 */

/** ms from the click to the first frame where the target link is aria-current or the loading bar is in the DOM. */
async function clickFeedback(page: Page, selector: string): Promise<number> {
  await page.evaluate((sel) => {
    const w = window as unknown as { __fb: number | null; __t0: number };
    w.__fb = null;
    const target = document.querySelector(sel) as HTMLAnchorElement;
    const done = () => target.getAttribute("aria-current") === "page" || !!document.querySelector('[data-testid="nav-pending"]');
    // Start at pointerdown on window (capture): runs before the shell's own click handler, whose re-render (and the
    // mutation it causes) happens inside the click event.
    w.__t0 = 0;
    window.addEventListener("pointerdown", () => { w.__t0 = performance.now(); }, { capture: true, once: true });
    if (!target) throw new Error(`no link ${sel}`);
    const mo = new MutationObserver(() => { if (w.__fb == null && w.__t0 && done()) { w.__fb = performance.now() - w.__t0; mo.disconnect(); } });
    mo.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["aria-current", "class"] });
  }, selector);
  await page.locator(selector).first().click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __fb: number | null }).__fb), { timeout: 10_000 }).not.toBeNull();
  return (await page.evaluate(() => (window as unknown as { __fb: number }).__fb))!;
}

test("menu click shows a response within 100 ms (in-page), then the page arrives", async ({ page }) => {
  test.setTimeout(120_000);
  const { slug } = await signUpWithWorkspace(page, { apps: ["crm", "erp"] });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/w/${slug}`);
  await page.waitForLoadState("networkidle").catch(() => undefined);
  const times: number[] = [];
  for (const [href, next] of [[`/w/${slug}/crm`, "crm"], [`/w/${slug}/erp`, "erp"], [`/w/${slug}/crm`, "crm"], [`/w/${slug}`, ""], [`/w/${slug}/erp`, "erp"]] as const) {
    const ms = await clickFeedback(page, `[data-testid="shell-sidebar"] a[href="${href}"]`);
    times.push(ms);
    await page.waitForURL(new RegExp(`/w/${slug}${next ? `/${next}` : ""}(\\?|$|/)`));
    await expect(page.getByTestId("nav-pending")).toHaveCount(0, { timeout: 15_000 });
  }
  console.log("NAV_FEEDBACK_MS " + JSON.stringify(times));
  const sorted = [...times].sort((a, b) => a - b);
  expect(sorted[Math.floor(sorted.length / 2)], `median click feedback ${JSON.stringify(times)}`).toBeLessThanOrEqual(100);
});

test("phone: tapping an app in the menu closes the menu at once @mobile", async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 390, height: 844 });
  const { slug } = await signUpWithWorkspace(page, { apps: ["crm"] });
  await page.getByRole("button", { name: /menu/i }).first().click();
  const dialog = page.getByRole("dialog", { name: "Menu" });
  await expect(dialog).toBeVisible();
  const t0 = Date.now();
  await dialog.locator(`a[href="/w/${slug}/crm"]`).first().click();
  await expect(dialog).toBeHidden({ timeout: 1_000 });
  console.log("DRAWER_CLOSE_MS " + (Date.now() - t0));
  await page.waitForURL(`**/w/${slug}/crm**`);
});

test("notifications show bold text, not markdown stars", async ({ page }) => {
  test.setTimeout(120_000);
  const { slug } = await signUpWithWorkspace(page, { apps: ["crm"] });
  // @ts-expect-error plain .mjs helper shared with the migration runner
  const { loadEnv, migrationUrl } = await import("../scripts/env.mjs");
  loadEnv(process.cwd());
  const sql = postgres(migrationUrl(), { max: 1 });
  try {
    const [row] = await sql`select w.id ws, m.principal_id me from one.workspaces w join one.memberships m on m.workspace_id = w.id and m.role_id = 'owner' where w.slug = ${slug}`;
    await sql`insert into one.notifications (workspace_id, recipient_id, module_id, kind, title, body, link)
      values (${row!.ws}, ${row!.me}, 'core', 'test.markdown', 'Created CRM contact **Gwen Test**', 'See \`crm\` and [the record](/x) for _details_', ${`/w/${slug}/crm`})`;
  } finally {
    await sql.end();
  }
  await page.goto(`/w/${slug}/notifications`);
  const item = page.getByText("Created CRM contact").first();
  await expect(item).toBeVisible();
  await expect(page.getByRole("main")).not.toContainText("**");
  await expect(page.getByRole("main")).toContainText("See crm and the record for details");
  await expect(page.getByRole("main").locator("strong", { hasText: "Gwen Test" })).toHaveCount(1);
  // Same in the bell panel.
  await page.goto(`/w/${slug}`);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByTestId("shell-sidebar").getByRole("button", { name: /Notifications/ }).click();
  const pane = page.getByTestId("notifications-pane");
  await expect(pane.getByText("Created CRM contact")).toBeVisible();
  await expect(pane).not.toContainText("**");
});

for (const scheme of ["light", "dark"] as const) {
test(`secondary text meets 4.5:1 contrast on its background (${scheme})`, async ({ page }) => {
  await page.emulateMedia({ colorScheme: scheme });
  const { slug } = await signUpWithWorkspace(page, { apps: ["crm", "messaging"] });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/w/${slug}`);
  const worst = await page.evaluate(() => {
    const lum = (c: number[]) => { const f = (v: number) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c[0]!) + 0.7152 * f(c[1]!) + 0.0722 * f(c[2]!); };
    const rgb = (s: string) => (s.match(/[\d.]+/g) ?? []).map(Number);
    const bgOf = (el: Element | null): number[] => { while (el) { const c = rgb(getComputedStyle(el).backgroundColor); if (c.length >= 3 && (c[3] ?? 1) > 0.5) return c; el = el.parentElement; } return [255, 255, 255]; };
    let min = 99, at = "";
    for (const el of Array.from(document.querySelectorAll(".text-faint, .text-muted"))) {
      if (!(el as HTMLElement).innerText?.trim() || (el as HTMLElement).offsetWidth === 0) continue;
      const fg = rgb(getComputedStyle(el).color), bg = bgOf(el);
      const a = lum(fg), b = lum(bg); const r = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      if (r < min) { min = r; at = (el as HTMLElement).innerText.slice(0, 40); }
    }
    return { min: Math.round(min * 100) / 100, at };
  });
  console.log(`MIN_CONTRAST_${scheme} ` + JSON.stringify(worst));
  expect(worst.min, `lowest contrast at "${worst.at}"`).toBeGreaterThanOrEqual(4.5);
});
}
