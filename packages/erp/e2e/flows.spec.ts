import { test, expect, type Page } from "@playwright/test";
import { signIn, signUpWithWorkspace } from "../../../tests/helpers";

const T = { timeout: 60_000 };
const uid = () => Math.random().toString(36).slice(2, 8);

function shift(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

type ByType = { recordType: string; output: number; coordination: number; lost: number; stalled: number };
async function health(page: Page, slug: string) {
  const r = await page.request.get(`/api/core/health/${slug}?fresh=1`);
  expect(r.status(), await r.text()).toBe(200);
  return (await r.json()) as { byRecordType: ByType[]; enoughData: boolean; summary: string; causing: { type: string; title: string; link: string | null }[] };
}

test("flows: every invoice move reaches Business health; overdue invoice on Home", async ({ page }) => {
  test.setTimeout(300_000);
  const { slug } = await signUpWithWorkspace(page, { apps: ["erp"] });
  const api = async (op: string, data: unknown) => {
    const r = await page.request.post(`/api/w/${slug}/erp/ops/${op}`, { data });
    expect(r.status(), `${op}: ${await r.text()}`).toBe(200);
    return (await r.json()) as { id: string; data?: Record<string, unknown> };
  };
  const ov = await page.request.get(`/api/w/${slug}/erp/overview`);
  const today = ((await ov.json()) as { today: string }).today;
  const email = `flows-${uid()}@example.com`;

  // A: overdue, sent twice (second send = a repeat)
  const a = await api("invoice.save", { customerName: "Overdue Customer", customerEmail: email, issueDate: shift(today, -20), dueDate: shift(today, -5), lines: [{ description: "Design", quantity: 1, unitPrice: 48000 }] });
  await api("invoice.issue", { id: a.id });
  await api("invoice.send", { id: a.id });
  await api("invoice.send", { id: a.id });
  // B: paid, payment voided (back to awaiting payment), paid again
  const b = await api("invoice.save", { customerName: "Bounce Customer", lines: [{ description: "Print", quantity: 1, unitPrice: 20000 }] });
  await api("invoice.issue", { id: b.id });
  const p1 = await api("invoice.recordPayment", { id: b.id });
  await api("payment.void", { id: p1.id });
  await api("invoice.recordPayment", { id: b.id });
  // C: issued then voided (lost)
  const c = await api("invoice.save", { customerName: "Cancel Customer", lines: [{ description: "Proofs", quantity: 1, unitPrice: 9000 }] });
  await api("invoice.issue", { id: c.id });
  await api("invoice.void", { id: c.id });

  const h = await health(page, slug);
  const inv = h.byRecordType.find((x) => x.recordType === "erp.invoice");
  expect(inv, JSON.stringify(h.byRecordType)).toBeTruthy();
  expect(inv!.output).toBeGreaterThan(0);        // draft -> sent -> paid
  expect(inv!.coordination).toBeGreaterThan(0);  // re-send + paid <-> awaiting payment
  expect(inv!.lost).toBeGreaterThanOrEqual(1);   // voided
  expect(h.enoughData).toBe(true);
  expect(h.summary).not.toMatch(/erp\.|record_moves|partly_paid|to_pay/);

  // Home: the overdue invoice this person raised, one action
  // (dev server: the first Home render compiles on demand inside core's 400 ms budget)
  const box = page.getByTestId("home-attention");
  await expect(async () => {
    await page.goto(`/w/${slug}`);
    await expect(box.getByText("Invoice INV-0001 to Overdue Customer")).toBeVisible({ timeout: 5_000 });
  }).toPass({ timeout: 120_000 });
  await expect(box.getByRole("link", { name: "Open invoice" }).first()).toBeVisible();
  await box.getByRole("link", { name: "Open invoice" }).first().click();
  await expect(page).toHaveURL(new RegExp(`/w/${slug}/erp/invoices/${a.id}`), T);
});

test("flows: demo workspace has real loops in every part", async ({ page }) => {
  test.skip(!process.env.ONE_DEMO_PASSWORD, "demo password not set");
  test.setTimeout(300_000);
  await signIn(page, "demo-owner@example.com", process.env.ONE_DEMO_PASSWORD!);
  const seed = await page.request.post(`/api/w/demo/erp/ops/demo.seed`, { data: {} });
  expect(seed.status(), await seed.text()).toBe(200);
  const h = await health(page, "demo");
  const by = new Map(h.byRecordType.map((x) => [x.recordType, x]));
  for (const t of ["erp.invoice", "erp.expense", "erp.timeoff", "erp.timesheet"]) expect(by.has(t), t).toBe(true);
  expect(by.get("erp.invoice")!.output).toBeGreaterThan(0);
  expect(by.get("erp.invoice")!.coordination).toBeGreaterThan(0);
  expect(by.get("erp.invoice")!.lost).toBeGreaterThan(0);
  expect(by.get("erp.invoice")!.stalled).toBeGreaterThan(0);
  expect(by.get("erp.expense")!.coordination + by.get("erp.expense")!.lost).toBeGreaterThan(0);
  expect(by.get("erp.expense")!.stalled).toBeGreaterThan(0);
  expect(by.get("erp.timeoff")!.coordination).toBeGreaterThan(0); // handed to another approver and back
  expect(by.get("erp.timeoff")!.lost).toBeGreaterThan(0);
  expect(by.get("erp.timesheet")!.coordination).toBeGreaterThan(0); // sent back and redone
  // Home for the demo owner shows ERP items (approvals waiting / overdue invoice)
  await expect(async () => {
    await page.goto(`/w/demo`);
    await expect(page.getByTestId("home-attention").getByText(/Invoice INV-|asked for|Approve/).first()).toBeVisible({ timeout: 5_000 });
  }).toPass({ timeout: 120_000 });
});

test("flows: demo member is offered only approvals for his own reports; HR cast matches the members", async ({ page }) => {
  test.skip(!process.env.ONE_DEMO_PASSWORD, "demo password not set");
  test.setTimeout(180_000);
  await signIn(page, "demo-member@example.com", process.env.ONE_DEMO_PASSWORD!);
  await expect(async () => {
    await page.goto(`/w/demo`);
    const box = page.getByTestId("home-attention");
    await expect(box).toBeVisible({ timeout: 5_000 });
    // Theo Ramos reports to Sam Okafor (the member); Priya Nair reports to Dana (the owner)
    await expect(box.getByText(/Theo Ramos asked for/)).toBeVisible({ timeout: 5_000 });
    await expect(box.getByText(/Priya Nair asked for|Sam Ortiz|Maya Chen|Leo Park/)).toHaveCount(0);
  }).toPass({ timeout: 120_000 });
  await page.goto(`/w/demo/erp/people`);
  await expect(page.getByText("Sam Okafor").first()).toBeVisible(T);
  await expect(page.getByText(/Maya Chen|Leo Park|Sam Ortiz/)).toHaveCount(0);
});
