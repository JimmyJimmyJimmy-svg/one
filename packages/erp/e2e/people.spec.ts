import { test, expect } from "@playwright/test";
import { signUpWithWorkspace } from "../../../tests/helpers";

const iso = (d: Date) => d.toISOString().slice(0, 10);
/** Monday + Tuesday of next week (UTC). */
function nextMonTue(): [string, string] {
  const d = new Date();
  const dow = d.getUTCDay();
  const mon = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + ((8 - dow) % 7 || 7)));
  return [iso(mon), iso(new Date(mon.getTime() + 86_400_000))];
}

test("people: person, salary, time off, timesheet, payroll + payslip PDF", async ({ page }) => {
  test.setTimeout(300_000);
  const { slug, user } = await signUpWithWorkspace(page, { apps: ["erp"] });
  const year = new Date().getUTCFullYear();

  // add a person linked to the signed-in owner
  await page.goto(`/w/${slug}/erp/people/new`);
  await page.getByLabel("Full name").fill("Alex Rivera");
  await page.getByLabel("Job title").fill("Designer");
  await page.getByLabel("Signs in as").selectOption({ label: `${user.name} (${user.email})` });
  await page.getByLabel("Start date").fill(`${year}-01-01`);
  await page.getByRole("button", { name: "Add person" }).click();
  await expect(page.getByRole("heading", { name: "Alex Rivera" })).toBeVisible({ timeout: 60_000 });

  // set salary
  await page.getByRole("link", { name: "Edit" }).click();
  await page.getByLabel("How they are paid").selectOption("salary");
  await page.getByLabel("Salary per year, or hourly rate").fill("60000");
  await page.locator('input[name="deductions_label_0"]').fill("Income tax");
  await page.locator('input[name="deductions_value_0"]').fill("10%");
  await page.getByRole("button", { name: "Save changes" }).click();
  await page.waitForURL((u) => !u.pathname.endsWith("/edit"), { timeout: 90_000 });
  await expect(page.getByRole("heading", { name: "Alex Rivera" })).toBeVisible({ timeout: 60_000 });
  await page.goto(page.url().split("?")[0] + "?tab=pay");
  await expect(page.getByText("$60,000.00")).toBeVisible({ timeout: 60_000 });

  // request 2 days off
  const [mon, tue] = nextMonTue();
  await page.goto(`/w/${slug}/erp/people/time-off`);
  await page.getByLabel("First day").fill(mon);
  await page.getByLabel("Last day").fill(tue);
  await expect(page.getByText("2 working days")).toBeVisible();
  await page.getByRole("button", { name: "Send request" }).click();
  await expect(page.getByText("Requested 2 days off").first()).toBeVisible({ timeout: 60_000 });

  // approve as owner (the only approver in the workspace, so the domain rule allows it)
  await page.goto(`/w/${slug}/erp/people/time-off?view=approve`);
  await expect(page.getByText("Alex Rivera")).toBeVisible({ timeout: 60_000 });
  await page.getByRole("button", { name: "Approve" }).click();
  await expect(page.getByText("Time off approved").first()).toBeVisible({ timeout: 60_000 });
  await page.goto(`/w/${slug}/erp/people/time-off`);
  await expect(page.getByText(/2 used · 0 pending/)).toBeVisible({ timeout: 60_000 });

  // agent API: balances, who is off, overlap rejected
  const mine = await page.request.get(`/api/w/${slug}/erp/people/time-off`);
  expect(mine.status(), await mine.text()).toBe(200);
  const mj = (await mine.json()) as { balances: { used: number }[]; requests: { status: string }[] };
  expect(mj.balances[0]!.used).toBe(2);
  expect(mj.requests[0]!.status).toBe("approved");
  const off = await page.request.get(`/api/w/${slug}/erp/people/time-off?view=off&from=${mon}&to=${tue}`);
  expect(((await off.json()) as { off: { name: string }[] }).off.map((o) => o.name)).toContain("Alex Rivera");
  const overlap = await page.request.post(`/api/w/${slug}/erp/ops/timeoff.request`, { data: { startDate: mon } });
  expect(overlap.status()).toBe(400);

  // timesheet: enter hours -> submit -> approve
  await page.goto(`/w/${slug}/erp/people/timesheets`);
  await page.getByLabel("Hours").fill("6");
  await page.getByLabel("What did you work on?").fill("Logo concepts");
  await page.getByRole("button", { name: "Add hours" }).click();
  await expect(page.getByText("Added 6 h").first()).toBeVisible({ timeout: 60_000 });
  await page.getByRole("button", { name: "Submit for approval" }).click();
  await expect(page.getByText("Sent for approval").first()).toBeVisible({ timeout: 60_000 });
  await page.goto(`/w/${slug}/erp/people/timesheets?view=approve`);
  await expect(page.getByText("Logo concepts")).toBeVisible({ timeout: 60_000 });
  await page.getByRole("button", { name: "Approve" }).click();
  await expect(page.getByText("Nothing waiting for you").first()).toBeVisible({ timeout: 60_000 });

  // payroll run -> finalize -> payslip PDF + ledger
  await page.goto(`/w/${slug}/erp/payroll/new`);
  await page.getByRole("button", { name: "Create draft" }).click();
  await expect(page.getByRole("heading", { name: "Draft payroll" })).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText("Gross $5,000.00 · Net $4,500.00")).toBeVisible();
  const runId = page.url().split("?")[0]!.split("/").pop()!;
  await page.getByRole("button", { name: "Finalize" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Finalize" }).click();
  await expect(page.getByRole("heading", { name: /Payroll PAY-/ })).toBeVisible({ timeout: 60_000 });
  const href = await page.getByRole("link", { name: "Payslip PDF" }).getAttribute("href");
  const pdf = await page.request.get(href!);
  expect(pdf.status()).toBe(200);
  expect(pdf.headers()["content-type"]).toContain("application/pdf");
  expect((await pdf.body()).subarray(0, 5).toString()).toBe("%PDF-");
  const run = await page.request.get(`/api/w/${slug}/erp/payroll/${runId}`);
  const rj = (await run.json()) as { run: { status: string }; ledger: { accountCode: string; debit: number; credit: number }[] };
  expect(rj.run.status).toBe("finalized");
  expect(rj.ledger.find((l) => l.accountCode === "6000")?.debit).toBe(500_000);
  expect(rj.ledger.find((l) => l.accountCode === "2200")?.credit).toBe(450_000);
  expect(rj.ledger.find((l) => l.accountCode === "2210")?.credit).toBe(50_000);

  // the person sees their own payslip
  await page.goto(`/w/${slug}/erp/people/me/payslips`);
  await expect(page.getByRole("link", { name: "Download" }).first()).toBeVisible({ timeout: 60_000 });
  const own = await page.request.get(`/api/w/${slug}/erp/people/me/payslips`);
  expect(((await own.json()) as { payslips: unknown[] }).payslips).toHaveLength(1);
});

test.describe("mobile", () => {
  test.use({ viewport: { width: 390, height: 844 } });
  test("people: time-off request form fits a phone @mobile", async ({ page }) => {
    test.setTimeout(180_000);
    const { slug } = await signUpWithWorkspace(page, { apps: ["erp"] });
    const r = await page.request.post(`/api/w/${slug}/erp/ops/person.save`, { data: { name: "Mo Bile", principalId: "me", startDate: "2020-01-01" } });
    expect(r.status(), await r.text()).toBe(200);
    await page.goto(`/w/${slug}/erp/people/time-off`);
    await expect(page.getByLabel("First day")).toBeVisible({ timeout: 60_000 });
    const btn = page.getByRole("button", { name: "Send request" });
    await expect(btn).toBeVisible();
    expect((await btn.boundingBox())!.height).toBeGreaterThanOrEqual(36);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(1);
  });
});
