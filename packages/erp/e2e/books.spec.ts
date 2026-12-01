import { test, expect, type Page } from "@playwright/test";
import { signUpWithWorkspace } from "../../../tests/helpers";

const T = { timeout: 60_000 };

async function serverToday(page: Page, slug: string): Promise<string> {
  const r = await page.request.get(`/api/w/${slug}/erp/overview`);
  expect(r.status(), await r.text()).toBe(200);
  return ((await r.json()) as { today: string }).today;
}

function shift(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

test("books: overview, journal entry, reports, tax, fx, csv, lock date", async ({ page }) => {
  test.setTimeout(300_000);
  const { slug } = await signUpWithWorkspace(page, { apps: ["erp"] });

  // 1. new workspace: overview with the get-started checklist
  await page.goto(`/w/${slug}/erp`);
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible(T);
  await expect(page.getByText("Get started")).toBeVisible(T);
  await expect(page.getByText("Create your first invoice")).toBeVisible();
  const today = await serverToday(page, slug);

  // 2. manual journal entry through the UI
  await page.goto(`/w/${slug}/erp/reports/journal/new`);
  await expect(page.getByRole("heading", { name: "New journal entry" })).toBeVisible(T);
  await page.getByLabel("Description").fill("Office rent e2e");
  await page.getByLabel("Line 1 account").selectOption({ label: "6100 Rent" });
  await page.getByLabel("Line 1 debit").fill("250.00");
  await page.getByLabel("Line 2 account").selectOption({ label: "1000 Bank account" });
  await page.getByLabel("Line 2 credit").fill("250.00");
  await expect(page.getByRole("status")).toHaveText("Balanced");
  await page.getByRole("button", { name: "Post entry" }).click();
  await expect(page.getByRole("heading", { name: /Journal entry #\d+/ })).toBeVisible(T);
  await expect(page.getByText("Office rent e2e").first()).toBeVisible();

  // trial balance balances
  await page.goto(`/w/${slug}/erp/reports/trial-balance`);
  await expect(page.getByText("Debits equal credits")).toBeVisible(T);
  // P&L for this month shows the rent, and drills down to the ledger
  await page.goto(`/w/${slug}/erp/reports/profit-and-loss?period=this-month`);
  await expect(page.getByRole("heading", { name: "Profit and loss" })).toBeVisible(T);
  // reports show account names only (codes stay in the CSV and the Accounts tab)
  const rent = page.getByRole("link", { name: "Rent", exact: true }).first();
  await expect(rent).toBeVisible();
  await expect(page.getByText("-$250.00").first()).toBeVisible();
  await rent.click();
  await expect(page.getByRole("heading", { name: "6100 Rent" })).toBeVisible(T);
  await expect(page.getByText("Office rent e2e").first()).toBeVisible();

  // agent read: trial balance JSON + P&L JSON agree
  const tb = await page.request.get(`/api/w/${slug}/erp/reports/trial-balance`);
  expect(tb.status()).toBe(200);
  const tbj = (await tb.json()) as { balanced: boolean; totalDebit: number };
  expect(tbj.balanced).toBe(true);
  expect(tbj.totalDebit).toBe(25000);
  const pl = (await (await page.request.get(`/api/w/${slug}/erp/reports/profit-and-loss?period=this-month`)).json()) as { netProfit: { amount: number } };
  expect(pl.netProfit.amount).toBe(-25000);

  // 3. CSV export: download from the UI + direct API
  const dl = page.waitForEvent("download");
  await page.goto(`/w/${slug}/erp/reports/trial-balance`);
  await page.getByRole("link", { name: "Download CSV" }).click();
  const file = await dl;
  expect(file.suggestedFilename()).toMatch(/^trial-balance_.*\.csv$/);
  const csv = await page.request.get(`/api/w/${slug}/erp/export/profit-and-loss?period=this-month`);
  expect(csv.headers()["content-type"]).toContain("text/csv");
  const text = await csv.text();
  expect(text).toContain("Expenses,6100,Rent,250.00");
  expect(text).toContain("Net profit,-250.00");

  // 4. add a tax rate
  await page.goto(`/w/${slug}/erp/settings/tax/new`);
  await page.getByLabel("Name").fill("Tourism levy 3.5%");
  await page.locator('input[name="componentPercent_0"]').fill("3.5");
  await page.getByRole("button", { name: "Add tax rate" }).click();
  await expect(page.getByRole("heading", { name: "Tax rates" })).toBeVisible(T);
  await expect(page.getByText("Tourism levy 3.5%").first()).toBeVisible();

  // 5. add an exchange rate
  await page.goto(`/w/${slug}/erp/settings/currencies`);
  await page.getByLabel("Currency").fill("EUR");
  await page.getByLabel(/^Rate/).fill("1.0825");
  await page.getByRole("button", { name: "Save rate" }).click();
  await expect(page.getByText(/1 EUR = 1\.0825/).first()).toBeVisible(T);

  // 6. lock date blocks a back-dated entry (UI + agent API)
  await page.goto(`/w/${slug}/erp/settings`);
  await page.getByLabel("Lock date").fill(shift(today, -1));
  await page.getByRole("button", { name: "Save settings" }).click();
  await expect(page.getByText("Settings saved").first()).toBeVisible(T);
  await page.goto(`/w/${slug}/erp/reports/journal/new`);
  await page.getByLabel("Date", { exact: true }).fill(shift(today, -5));
  await page.getByLabel("Line 1 account").selectOption({ label: "6100 Rent" });
  await page.getByLabel("Line 1 debit").fill("10");
  await page.getByLabel("Line 2 account").selectOption({ label: "1000 Bank account" });
  await page.getByLabel("Line 2 credit").fill("10");
  await page.getByRole("button", { name: "Post entry" }).click();
  await expect(page.getByText(/The books are locked up to/).first()).toBeVisible(T);
  const accts = (await (await page.request.get(`/api/w/${slug}/erp/accounts`)).json()) as { accounts: { id: string; code: string }[] };
  const id = (code: string) => accts.accounts.find((a) => a.code === code)!.id;
  const locked = await page.request.post(`/api/w/${slug}/erp/ops/journal.post`, {
    data: { date: shift(today, -3), memo: "api", lines: [{ accountId: id("6100"), debitCents: 500 }, { accountId: id("1000"), creditCents: 500 }] },
  });
  expect(locked.status()).toBe(400);
  expect(((await locked.json()) as { error: string }).error).toContain("locked");
  const ok = await page.request.post(`/api/w/${slug}/erp/ops/journal.post`, {
    data: { date: today, memo: "api ok", lines: [{ accountId: id("6100"), debitCents: 500 }, { accountId: id("1000"), creditCents: 500 }] },
  });
  expect(ok.status(), await ok.text()).toBe(200);
  const unbalanced = await page.request.post(`/api/w/${slug}/erp/ops/journal.post`, {
    data: { date: today, lines: [{ accountId: id("6100"), debitCents: 500 }, { accountId: id("1000"), creditCents: 400 }] },
  });
  expect(unbalanced.status()).toBe(400);

  // overview no longer shows the checklist once something is recorded
  await page.goto(`/w/${slug}/erp`);
  await expect(page.getByText("Cash in your books")).toBeVisible(T);
  await expect(page.getByText("Get started")).toHaveCount(0);
});

test("books: reports readable on a phone @mobile", async ({ page }) => {
  test.setTimeout(180_000);
  const { slug } = await signUpWithWorkspace(page, { apps: ["erp"] });
  await page.setViewportSize({ width: 390, height: 844 });
  for (const path of ["reports/profit-and-loss?compare=1", "reports/balance-sheet", "reports/aging", "reports/accounts", ""]) {
    await page.goto(`/w/${slug}/erp/${path}`);
    await expect(page.locator("h1").first()).toBeVisible(T);
    const w = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(w, path).toBeLessThanOrEqual(390);
  }
});
