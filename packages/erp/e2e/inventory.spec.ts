import { test, expect, type Page } from "@playwright/test";
import { signUpWithWorkspace, uid } from "../../../tests/helpers";

const T = { timeout: 60_000 };

async function toast(page: Page, text: string | RegExp) {
  await expect(page.getByText(text).first()).toBeVisible(T);
}

test("inventory: item with opening stock, PO send/receive/bill, count, transfer, agent API", async ({ page }) => {
  test.setTimeout(300_000);
  const { slug } = await signUpWithWorkspace(page, { apps: ["erp"] });
  const sku = `E2E-${uid()}`.toUpperCase();

  // second location (for the transfer later)
  await page.goto(`/w/${slug}/erp/inventory/locations`);
  await page.getByLabel("Location name").fill("Back room");
  await page.getByRole("button", { name: "Add location" }).click();
  await toast(page, "Back room added");

  // stock item with opening stock 10 @ 5.00
  await page.goto(`/w/${slug}/erp/inventory/items/new`);
  await page.getByLabel("Name", { exact: true }).fill("Test poster");
  await page.getByLabel("SKU", { exact: true }).fill(sku);
  await page.getByLabel("Sale price").fill("25.00");
  await page.getByLabel("Purchase price").fill("5.00");
  await page.getByLabel("Reorder point").fill("3");
  await page.getByLabel("Opening quantity").fill("10");
  await page.getByLabel("Cost per unit").fill("5.00");
  await page.getByRole("button", { name: "Create item" }).click();
  await page.waitForURL(/\/inventory\/items\/[0-9a-f-]{36}$/, T);
  const itemUrl = page.url();
  await expect(page.getByRole("heading", { name: "Test poster" })).toBeVisible(T);
  await expect(page.getByText("10 units").first()).toBeVisible();
  await expect(page.getByText("$50.00").first()).toBeVisible();

  // purchase order for 5
  await page.goto(`/w/${slug}/erp/inventory/purchase-orders/new`);
  await page.getByLabel("New supplier name").fill("E2E Supplies");
  await page.getByLabel("New supplier email").fill(`supplier-${uid()}@example.com`);
  await page.getByLabel("Line 1 item").selectOption({ label: `Test poster (${sku})` });
  await page.getByLabel("Line 1 quantity").fill("5");
  await expect(page.getByLabel("Line 1 price")).toHaveValue("5.00");
  await page.getByRole("button", { name: "Save draft" }).click();
  await page.waitForURL(/\/inventory\/purchase-orders\/[0-9a-f-]{36}$/, T);
  const poUrl = page.url();
  await expect(page.getByRole("heading", { name: "Draft purchase order" })).toBeVisible(T);

  await page.getByRole("button", { name: "Mark as sent" }).click();
  await toast(page, /marked as sent/);
  await expect(page.getByRole("heading", { name: /Purchase order PO-\d+/ })).toBeVisible(T);

  // receive 3 (partial), then 2
  const recv = page.getByLabel("Quantity received for Test poster");
  await recv.fill("3");
  await page.getByRole("button", { name: "Receive", exact: true }).click();
  await toast(page, "Received. The rest is still to come.");
  await expect(page.getByText("Partly received").first()).toBeVisible(T);
  await expect(page.getByText("3 of 5 received")).toBeVisible(T);
  await expect(recv).toHaveValue("2");
  await page.getByRole("button", { name: "Receive", exact: true }).click();
  await toast(page, "Everything received");
  await expect(page.getByRole("button", { name: "Create bill" })).toBeVisible(T);
  await expect(page.getByText("Partly received")).toHaveCount(0);

  await page.goto(itemUrl);
  await expect(page.getByText("15 units").first()).toBeVisible(T);
  await expect(page.getByText(/Received · PO-\d+/).first()).toBeVisible();

  // create bill -> expense draft
  await page.goto(poUrl);
  await page.getByRole("button", { name: "Create bill" }).click();
  await page.waitForURL(/\/expenses\/[0-9a-f-]{36}$/, T);
  const expenseId = page.url().split("/").pop()!;
  const po = await page.request.get(`/api/w/${slug}/erp/inventory/purchase-orders/${poUrl.split("/").pop()}`);
  expect(po.status(), await po.text()).toBe(200);
  const poJson = await po.json();
  expect(poJson.bills.map((b: { id: string }) => b.id)).toContain(expenseId);
  expect(poJson.lines[0].quantityBilled).toBe(5);

  // count adjustment to 12
  await page.goto(itemUrl);
  await page.getByLabel("Counted quantity").fill("12");
  await page.getByRole("button", { name: "Save count" }).click();
  await toast(page, "Count saved (-3)");
  await expect(page.getByText("12 units").first()).toBeVisible(T);
  await expect(page.getByText("Count adjustment").first()).toBeVisible();

  // transfer 2 to Back room
  await page.getByLabel("Move to").selectOption({ label: "Back room" });
  await page.getByLabel("Quantity to move").fill("2");
  await page.getByRole("button", { name: "Move", exact: true }).click();
  await toast(page, "Moved 2");
  await expect(page.getByText("Moved in").first()).toBeVisible(T);

  // agent API: read stock + create a draft PO
  const items = await page.request.get(`/api/w/${slug}/erp/inventory/items?q=${encodeURIComponent(sku)}`);
  expect(items.status(), await items.text()).toBe(200);
  const body = await items.json();
  expect(body.items).toHaveLength(1);
  expect(body.items[0].onHand).toBe(12);
  const detail = await (await page.request.get(`/api/w/${slug}/erp/inventory/items/${body.items[0].id}`)).json();
  const back = detail.byLocation.find((l: { locationName: string }) => l.locationName === "Back room");
  expect(back.onHand).toBe(2);
  const created = await page.request.post(`/api/w/${slug}/erp/ops/purchase_order.save`, {
    data: { supplierName: "E2E Supplies", lines: [{ itemId: body.items[0].id, quantity: 4, unitPrice: 500 }] },
  });
  expect(created.status(), await created.text()).toBe(200);
  expect((await created.json()).ok).toBe(true);
  const bad = await page.request.post(`/api/w/${slug}/erp/ops/stock.count`, { data: { itemId: body.items[0].id, counted: -1 } });
  expect(bad.status()).toBe(400);
});

test("inventory items list fits a phone @mobile", async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 390, height: 844 });
  const { slug } = await signUpWithWorkspace(page, { apps: ["erp"] });
  const r = await page.request.post(`/api/w/${slug}/erp/ops/item.save`, {
    data: { name: "A rather long poster name that should wrap nicely on a phone", sku: `M-${uid()}`, salePriceCents: 1200, openingQty: 4, openingCostCents: 300, reorderPoint: 5 },
  });
  expect(r.status(), await r.text()).toBe(200);
  await page.goto(`/w/${slug}/erp/inventory`);
  await expect(page.getByRole("heading", { name: "Inventory" })).toBeVisible(T);
  await expect(page.getByText("Low stock").first()).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});
