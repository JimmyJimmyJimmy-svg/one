/**
 * Purchases + bank, end to end through the UI (plus agent API calls): receipt paid now, bill paid later,
 * member (agent with the member role) submits -> owner approves, CSV import -> match a bill + record a fee -> undo.
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { signUpWithWorkspace, uid } from "../../../tests/helpers";

test.describe.configure({ mode: "serial", timeout: 240_000 });

// 1x1 PNG
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const T = { timeout: 60_000 };
const id = uid();
let page: Page;
let slug = "";
let billId = "";
const today = new Date().toISOString().slice(0, 10);

async function op(r: APIRequestContext, name: string, data: unknown, status = 200) {
  const res = await r.post(`/api/w/${slug}/erp/ops/${name}`, { data });
  const body = await res.json().catch(() => ({}));
  expect(res.status(), JSON.stringify(body)).toBe(status);
  return body as { id?: string; data?: any; message?: string };
}

test.describe("purchases", () => {
  test.beforeAll(async ({ browser }) => {
    page = await browser.newPage();
    ({ slug } = await signUpWithWorkspace(page, { apps: ["erp"] }));
  });
  test.afterAll(async () => page?.close());

  test("receipt paid now: upload, record, shows as paid", async () => {
    await page.goto(`/w/${slug}/erp/expenses`);
    await expect(page.getByRole("heading", { name: "Expenses", level: 1 })).toBeVisible(T);
    await page.goto(`/w/${slug}/erp/expenses/new`);
    await expect(page.getByRole("heading", { name: "New expense" })).toBeVisible(T);
    await page.locator("#receipt").setInputFiles({ name: "receipt.png", mimeType: "image/png", buffer: PNG });
    await page.getByLabel("Supplier").fill(`Paper Co ${id}`);
    await page.getByLabel("Line 1 description").fill("Printer paper");
    await page.getByLabel("Line 1 price").fill("42.50");
    await page.getByRole("button", { name: "Save and record" }).click();
    await page.waitForURL(/\/erp\/expenses\/[0-9a-f-]{36}$/, T);
    await expect(page.getByRole("heading", { name: /EXP-\d+/ })).toBeVisible(T);
    await expect(page.getByText("Paid", { exact: true }).first()).toBeVisible();
    await expect(page.getByRole("img", { name: /Receipt/ })).toBeVisible();
  });

  test("bill to pay later, then paid", async () => {
    await page.goto(`/w/${slug}/erp/expenses/new`);
    await page.getByLabel("Supplier").fill(`Harbor ${id}`);
    await page.locator('select[name="paidFrom"]').selectOption("later");
    await page.locator('input[name="dueDate"]').fill(today);
    await page.getByLabel("Line 1 description").fill("Studio rent");
    await page.getByLabel("Line 1 price").fill("1200");
    await page.getByRole("button", { name: "Save and record" }).click();
    await page.waitForURL(/\/erp\/expenses\/[0-9a-f-]{36}$/, T);
    await expect(page.getByText("Unpaid", { exact: true }).first()).toBeVisible(T);
    await page.getByRole("button", { name: "Record payment" }).click();
    await expect(page.getByText("Paid", { exact: true }).first()).toBeVisible(T);
    const expId = page.url().split("/").pop()!;
    const body = await (await page.request.get(`/api/w/${slug}/erp/expenses/${expId}`)).json();
    expect(body.expense.status).toBe("paid");
    expect(body.payments).toHaveLength(1);
    // an unpaid bill for the bank match below, created through the agent API
    const b = await op(page.request, "expense.create", { supplierName: `Rent Co ${id}`, amount: "310.00", paidFrom: "later", dueDate: today, then: "post" });
    billId = b.id!;
    expect(b.data.status).toBe("posted");
    const due = await (await page.request.get(`/api/w/${slug}/erp/bills-due`)).json();
    expect(due.bills.map((x: { id: string }) => x.id)).toContain(billId);
  });

  test("a member submits, the owner approves", async ({ playwright, baseURL }) => {
    await page.goto(`/w/${slug}/settings/agents`);
    await page.getByLabel("Name").fill(`Bookkeeper ${id}`);
    await page.getByLabel("Role").selectOption("member");
    await page.getByRole("button", { name: "Create agent" }).click();
    const msg = await page.getByText(/one_agent_\S+/).first().textContent(T);
    const token = msg!.match(/one_agent_[^\s"'<]+/)![0];
    const agent = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { ...(process.env.VERCEL_BYPASS ? { "x-vercel-protection-bypass": process.env.VERCEL_BYPASS } : {}), authorization: `Bearer ${token}` } }); // spread the staging bypass: a context-level header map replaces the config one
    const sub = await op(agent, "expense.create", { supplierName: `Bistro ${id}`, amount: "86.40", description: `Client lunch ${id}`, then: "post" });
    expect(sub.data.status).toBe("submitted"); // members can't record directly
    await op(agent, "expense.approve", { id: sub.id }, 403);
    const mine = await (await agent.get(`/api/w/${slug}/erp/expenses`)).json();
    expect(mine.expenses.map((e: { id: string }) => e.id)).toEqual([sub.id]); // only their own
    await agent.dispose();

    await page.goto(`/w/${slug}/erp/expenses?status=approve`);
    await page.getByRole("link", { name: `Bistro ${id}` }).first().click();
    await expect(page.getByText("Waiting for approval").first()).toBeVisible(T);
    await page.getByRole("button", { name: "Approve" }).click();
    // Assert durable state, not the toast: on a cold dev compile the toast can come and go before the check runs.
    await expect(page.getByText("Approved by").first()).toBeVisible(T);
    await expect(page.getByText("Paid", { exact: true }).first()).toBeVisible(T);
  });

  test("bank: import a CSV, match a bill, record a fee, undo", async () => {
    const csv = ["Date,Description,Amount,Balance", `${today},RENT CO ${id} PAYMENT,-310.00,4690.00`, `${today},MONTHLY ACCOUNT FEE,-12.00,4678.00`].join("\n");
    await page.goto(`/w/${slug}/erp/bank`);
    await page.getByRole("link", { name: "Main bank account" }).first().click();
    await expect(page.getByRole("heading", { name: "Main bank account" })).toBeVisible(T);
    const accountUrl = page.url().split("?")[0]!.split("#")[0]!;
    await page.locator("#file").setInputFiles({ name: "statement.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
    await page.getByRole("button", { name: "Import", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Check the columns" })).toBeVisible(T);
    await page.getByRole("button", { name: "Import lines" }).click();
    await expect(page.getByText("2 new lines").first()).toBeVisible(T);
    await expect(page.getByRole("heading", { name: "Main bank account" })).toBeVisible(T);

    const rent = page.getByTestId("bank-line").filter({ hasText: `RENT CO ${id}` });
    await expect(rent.getByText(/Bill EXP-/).first()).toBeVisible(T);
    await rent.getByRole("button", { name: "Match", exact: true }).first().click();
    await expect(page.getByText(/Matched to EXP-/).first()).toBeVisible(T);

    const fee = page.getByTestId("bank-line").filter({ hasText: "MONTHLY ACCOUNT FEE" });
    await fee.getByText("Match or record").click();
    await fee.locator('select[name="accountId"]').selectOption({ label: "6700 Bank fees" });
    await fee.getByRole("button", { name: "Record", exact: true }).click();
    await expect(page.getByText("All lines are reviewed")).toBeVisible(T);

    const bill = await (await page.request.get(`/api/w/${slug}/erp/expenses/${billId}`)).json();
    expect(bill.expense.status).toBe("paid");
    expect(bill.payments[0].bankLineId).toBeTruthy();
    await expect(page.getByText("$4,678.00").first()).toBeVisible();
    const again = await op(page.request, "bank.import", { bankAccountId: accountUrl.split("/").pop(), fileText: csv });
    expect(again.data).toEqual({ added: 0, duplicates: 2 });

    await page.goto(`${accountUrl}?status=done`);
    const done = page.getByTestId("bank-line").filter({ hasText: `RENT CO ${id}` });
    await done.getByRole("button", { name: "Undo" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Undo" }).click();
    await expect(page.getByText("Back to review").first()).toBeVisible(T);
    const reopened = await (await page.request.get(`/api/w/${slug}/erp/expenses/${billId}`)).json();
    expect(reopened.expense.status).toBe("posted");
  });
});

test("@mobile new expense form works at 390px", async ({ page: p }) => {
  test.setTimeout(180_000);
  await p.setViewportSize({ width: 390, height: 844 });
  const { slug: s } = await signUpWithWorkspace(p, { apps: ["erp"] });
  await p.goto(`/w/${s}/erp/expenses/new`);
  await expect(p.getByRole("heading", { name: "New expense" })).toBeVisible(T);
  await expect(p.locator("#receipt")).toHaveAttribute("capture", "environment");
  const overflow = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  await p.locator("#receipt").setInputFiles({ name: "r.png", mimeType: "image/png", buffer: PNG });
  await p.getByLabel("Supplier").fill("Corner Cafe");
  await p.getByLabel("Line 1 price").fill("4.75");
  const save = p.getByRole("button", { name: "Save and record" });
  expect((await save.boundingBox())!.height).toBeGreaterThanOrEqual(40);
  await save.click();
  await p.waitForURL(/\/erp\/expenses\/[0-9a-f-]{36}$/, T);
  await expect(p.getByText("Paid", { exact: true }).first()).toBeVisible(T);
});
