import { test, expect } from "@playwright/test";
import { signUpWithWorkspace } from "../../../tests/helpers";

test("erp framework: setup, form op, api op", async ({ page }) => {
  test.setTimeout(180_000);
  const { slug } = await signUpWithWorkspace(page, { apps: ["erp"] });
  await page.goto(`/w/${slug}/erp`);
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
  await page.goto(`/w/${slug}/erp/settings`);
  await page.getByLabel("Payment terms (days)").fill("14");
  await page.getByRole("button", { name: "Save settings" }).click();
  await expect(page.getByText("Settings saved").first()).toBeVisible({ timeout: 60_000 });
  await page.reload();
  await expect(page.getByLabel("Payment terms (days)")).toHaveValue("14");
  const ops = await page.request.get(`/api/w/${slug}/erp/ops`);
  expect(ops.ok()).toBeTruthy();
  const r = await page.request.post(`/api/w/${slug}/erp/ops/books.update`, { data: { paymentTermsDays: 30, baseCurrency: "USD" } });
  expect(r.status(), await r.text()).toBe(200);
  const bad = await page.request.post(`/api/w/${slug}/erp/ops/books.update`, { data: { paymentTermsDays: 999 } });
  expect(bad.status()).toBe(400);
});
