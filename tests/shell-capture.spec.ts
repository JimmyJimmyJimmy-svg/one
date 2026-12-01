/**
 * Shell capture with all four apps on (demo workspace): every module home + the tablet/phone menu, at
 * 1440 / 768 / 390. Asserts no horizontal page overflow and 44 px menu affordance below lg. Screenshots go to
 * ONE_SHOTS_DIR (default test-results/shell). Run against staging: ONE_E2E_URL + VERCEL_BYPASS + ONE_DEMO_PASSWORD.
 */
import { expect, test } from "@playwright/test";
import { signIn } from "./helpers";

const DIR = process.env.ONE_SHOTS_DIR ?? "test-results/shell";
const VIEWS = [
  { name: "d", width: 1440, height: 900 },
  { name: "t", width: 768, height: 1024 },
  { name: "m", width: 390, height: 844 },
];
const PAGES = ["", "crm", "erp", "marketing", "messaging", "notifications", "settings"];

test.skip(!process.env.ONE_DEMO_PASSWORD, "needs ONE_DEMO_PASSWORD (demo workspace)");
test.describe.configure({ timeout: 600_000 });

for (const v of VIEWS) {
  test(`shell with all apps on @ ${v.width}`, async ({ browser }) => {
    const ctx = await browser.newContext({ viewport: { width: v.width, height: v.height }, hasTouch: v.name !== "d", isMobile: v.name === "m" });
    const page = await ctx.newPage();
    await signIn(page, "demo-owner@example.com", process.env.ONE_DEMO_PASSWORD!);
    const problems: string[] = [];
    for (const p of PAGES) {
      await page.goto(`/w/demo/${p}`);
      await page.waitForLoadState("networkidle").catch(() => undefined);
      const label = p || "home";
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      if (overflow > 1) problems.push(`${label}@${v.width}: page scrolls sideways by ${overflow}px`);
      await page.screenshot({ path: `${DIR}/${v.name}_${label}.png` });
      if (v.name !== "d") {
        const menu = page.getByRole("button", { name: /menu/i }).first();
        await expect(menu, `${label}@${v.width}: menu affordance visible`).toBeVisible();
        const box = await menu.boundingBox();
        if (!box || box.width < 44 || box.height < 44) problems.push(`${label}@${v.width}: menu button ${box?.width}x${box?.height} < 44`);
        if (p === "crm" || p === "") {
          await menu.click();
          await page.waitForTimeout(300);
          await page.screenshot({ path: `${DIR}/${v.name}_${label}_menu.png` });
          await page.keyboard.press("Escape");
        }
      } else {
        await expect(page.getByRole("navigation", { name: "Apps" })).toBeVisible();
      }
    }
    await ctx.close();
    expect(problems, problems.join("\n")).toEqual([]);
  });
}
