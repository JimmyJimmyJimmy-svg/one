/**
 * Contract 1.3.0 (W4): marketing's Home "Needs your attention" items and Business health moves, end to end through
 * the real app (end-to-end rule): moves are made through the marketing API, read back through core's health API and Home.
 */
import { expect as baseExpect, test, type Page } from "@playwright/test";
import { signUpWithWorkspace, uid } from "../../../tests/helpers";

test.describe.configure({ mode: "serial", timeout: 300_000 });
const expect = baseExpect.configure({ timeout: 60_000 });
const run = uid();
let page: Page;
let slug = "";

async function api(method: string, p: string, data?: unknown) {
  const res = await page.request.fetch(`/api/w/${slug}/marketing/${p}`, { method, data, headers: { "content-type": "application/json" } });
  const body = await res.json().catch(() => ({}));
  expect(res.ok(), `${method} ${p}: ${res.status()} ${JSON.stringify(body)}`).toBeTruthy();
  return body as any;
}
const ymd = (offsetDays: number) => new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);

test.beforeAll(async ({ browser }) => {
  page = await browser.newPage();
  for (let i = 1; ; i++) {
    try { ({ slug } = await signUpWithWorkspace(page, { apps: ["marketing"] })); break; } catch (e) { if (i >= 3) throw e; }
  }
});

test("moves reach Business health; overdue content reaches Home", async () => {
  const late = await api("POST", "calendar", { title: `Late post ${run}`, channel: "social", date: ymd(-2), time: "10:00" });
  for (const status of ["ready", "planned", "ready"]) await api("PATCH", `calendar/${late.id}`, { status });
  const later = await api("POST", "calendar", { title: `Next month post ${run}`, channel: "web", date: ymd(30), time: "10:00" });
  // Tomorrow is not "due today" (workspace time zone is UTC for a fresh sign-up).
  await api("POST", "calendar", { title: `Tomorrow post ${run}`, channel: "web", date: ymd(1), time: "00:30" });
  const skipped = await api("POST", "calendar", { title: `Dropped post ${run}`, channel: "email", date: ymd(-1), time: "10:00" });
  await api("PATCH", `calendar/${skipped.id}`, { status: "skipped" });
  await api("POST", "email/contacts", { email: `h-${run}@example.com`, name: "Health Test", consent: "express" });

  const r = await page.request.get(`/api/core/health/${slug}?fresh=1`);
  expect(r.status()).toBe(200);
  const h = await r.json();
  // Marketing's flows were read without error: core drops a failing app whole, and marketing reads all three record
  // types in one statement per call, so a calendar_item row proves the read. byRecordType hides all-zero rows (core
  // W4-2 m4/m8): this run makes no sends and one fresh contact, so contact/send rows are absent by design.
  const byType = Object.fromEntries(h.byRecordType.map((t: { recordType: string }) => [t.recordType, t]));
  expect(Object.keys(byType)).toContain("marketing.calendar_item");
  console.log("byRecordType", JSON.stringify(h.byRecordType), "scores", JSON.stringify(h.scores));
  // The ready -> planned -> ready step-back is the one loop here: coordination must not be zero for calendar items.
  expect(byType["marketing.calendar_item"].coordination).toBeGreaterThan(0);
  expect(byType["marketing.calendar_item"].lost).toBeGreaterThan(0);
  // The new contact arrived (entered) and did not count as lost.
  expect(byType["marketing.contact"]?.lost ?? 0).toBe(0);

  await page.goto(`/w/${slug}`);
  const att = page.getByTestId("home-attention");
  await expect(att).toBeVisible();
  await expect(att).toContainText(`Publish "Late post ${run}"`);
  await expect(att).not.toContainText(`Next month post ${run}`);
  await expect(att).not.toContainText(`Tomorrow post ${run}`);
  await expect(att).not.toContainText(`Dropped post ${run}`);
  const text = await att.innerText();
  expect(text).not.toMatch(/gradient|curl|cycle|budget/i);
  const link = att.getByRole("link", { name: "Open calendar" });
  await expect(link).toHaveAttribute("href", new RegExp(`/w/${slug}/marketing/calendar\\?view=week&d=${ymd(-2)}$`));
  expect(later.id).toBeTruthy();
});
