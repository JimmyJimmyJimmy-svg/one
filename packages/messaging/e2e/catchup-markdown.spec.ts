import { test, expect } from "@playwright/test";
import { signIn } from "../../../tests/helpers";

/**
 * Part-B checker MAJOR-1 (core 2026-11-29T05:39Z): the Catch up summary showed raw markdown (literal ** on every
 * line). The model's reply is markdown, so the panel renders it. The catch-up call is answered by the test (no AI
 * spend) with the shape the checker saw. Posts nothing.
 */
test.skip(!process.env.ONE_DEMO_PASSWORD, "needs ONE_DEMO_PASSWORD");

const SUMMARY = [
  "- **Maya** closed the **Acme renewal** at $48k; contract goes out Monday.",
  "- Open question: does **Northwind** get the Q1 discount? **Ben** is waiting on **Priya**.",
  "- *Follow up* with the trade-show leads before Friday.",
].join("\n");

for (const vp of [{ name: "desktop", width: 1440, height: 900 }, { name: "phone", width: 390, height: 844 }]) {
  test(`Catch up renders the summary as formatted text (${vp.name})`, async ({ page }) => {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await signIn(page, "demo-owner@example.com", process.env.ONE_DEMO_PASSWORD!);
    const side = (await (await page.request.get("/api/w/demo/messaging/sidebar")).json()) as { channels: { id: string; name: string }[] };
    const sales = side.channels.find((c) => c.name === "sales") ?? side.channels[0]!;
    await page.route("**/messaging/channels/*/catchup", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ summary: SUMMARY }) }));
    await page.goto(`/w/demo/messaging/c/${sales.id}`);
    await page.getByRole("button", { name: "Catch me up" }).click();
    const panel = page.locator("div", { has: page.getByRole("button", { name: "Close summary" }) }).last().locator("..");
    await expect(panel.locator("li")).toHaveCount(3);
    await expect(panel.locator("strong", { hasText: "Acme renewal" })).toBeVisible();
    await expect(panel.locator("em", { hasText: "Follow up" })).toBeVisible();
    await expect(panel).not.toContainText("**");
    await expect(panel).not.toContainText("- **");
    await page.screenshot({ path: `${process.env.ONE_PW_OUT ?? "/tmp"}/catchup_markdown_${vp.name}.png` });
    await page.getByRole("button", { name: "Close summary" }).click();
    await expect(panel.locator("li")).toHaveCount(0);
  });
}
