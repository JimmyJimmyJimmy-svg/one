/**
 * Layout rule: with Operations on and main
 * >= 960 px, CRM sits beside Operations (tops aligned) and Marketing directly beneath CRM in the same column (16 px gap
 * token). Own workspace (no demo login). Regression: Marketing on a new row below Operations.
 */
import { expect, test } from "@playwright/test";
import { signUpWithWorkspace } from "./helpers";

test("Home: Marketing sits directly under CRM beside Operations", async ({ page }) => {
  const { slug } = await signUpWithWorkspace(page, { apps: ["crm", "erp", "marketing", "messaging"] });
  for (const width of [1440, 1280]) {
    await page.setViewportSize({ width, height: 1000 });
    await page.goto(`/w/${slug}`);
    const card = (name: RegExp) => page.locator("#one-main section").filter({ has: page.getByRole("link", { name }) }).last(); // innermost section holding the link (outer sections hold every card)
    const ops = await card(/^Operations/).boundingBox();
    const crm = await card(/^CRM/).boundingBox();
    const mkt = await card(/^Marketing/).boundingBox();
    expect(ops && crm && mkt).toBeTruthy();
    expect(crm!.x).toBeGreaterThan(ops!.x + ops!.width - 1);
    expect(Math.abs(crm!.y - ops!.y)).toBeLessThanOrEqual(1);
    expect(Math.abs(mkt!.x - crm!.x)).toBeLessThanOrEqual(1);
    expect(mkt!.y - (crm!.y + crm!.height)).toBeGreaterThanOrEqual(15);
    expect(mkt!.y - (crm!.y + crm!.height)).toBeLessThanOrEqual(17);
  }
});
