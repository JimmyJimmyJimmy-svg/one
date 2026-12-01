/**
 * Unknown public marketing link (website visitors, no sign-in): a centred card with the existing words, light and dark,
 * at 1440 / 768 / 390, no sideways scroll. W6 U14 iteration 3 X-M1. Screenshots go to ONE_CAPTURE_DIR when set.
 */
import { expect, test } from "@playwright/test";
import { signUpWithWorkspace } from "../../../tests/helpers";

test("public not-found is a centred card", async ({ page, browser }) => {
  const { slug } = await signUpWithWorkspace(page);
  const url = `/p/${slug}/marketing/nope`;
  for (const scheme of ["light", "dark"] as const) {
    for (const width of [1440, 768, 390]) {
      const ctx = await browser.newContext({ viewport: { width, height: width === 390 ? 844 : 900 }, colorScheme: scheme });
      const p = await ctx.newPage();
      const res = await p.goto(url);
      expect(res?.status() ?? 0).toBeLessThan(500);
      const h1 = p.getByRole("heading", { level: 1, name: "This page does not exist." });
      await expect(h1).toBeVisible();
      const card = h1.locator("xpath=..");
      const box = (await card.boundingBox())!;
      expect(Math.abs(box.x + box.width / 2 - width / 2), "card centred").toBeLessThanOrEqual(2);
      expect(box.width).toBeLessThanOrEqual(440);
      const font = await h1.evaluate((el) => getComputedStyle(el).fontFamily);
      expect(font).not.toMatch(/^system-ui/);
      const { sw, cw } = await p.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
      expect(sw).toBeLessThanOrEqual(cw + 1);
      if (process.env.ONE_CAPTURE_DIR) await p.screenshot({ path: `${process.env.ONE_CAPTURE_DIR}/marketing__public-not-found__${width}__${scheme}.png`, fullPage: true });
      await ctx.close();
    }
  }
});
