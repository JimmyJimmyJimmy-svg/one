/**
 * W5 B3 N1 / A4 n21 + n16 + n19 (core fix request 2026-11-29T14:10Z): a meeting from a calendar on History shows
 * when it is, a Join link until it ends, where, and who is in it (names open the person); Export says where the file
 * went; a source's note lands on a contact One already had, once.
 * Needs: SERVER_CMD="env ONE_STUB_MODULES=erp,marketing,messaging ONE_INTEGRATIONS=1 npx pnpm dev:module crm".
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { signUpWithWorkspace, uid, warmUp } from "../../../tests/helpers";

test.describe.configure({ mode: "serial", timeout: 300_000 });
test.use({ actionTimeout: 120_000, navigationTimeout: 120_000 });

const SHOTS = "/tmp/crm-shots";
let page: Page;
let slug = "";
const id = uid();
const api = (p: string) => `/api/w/${slug}/crm/${p}`;
const integ = (p: string) => `/api/w/${slug}/integrations/${p}`;
async function call<T = any>(r: APIRequestContext, method: string, url: string, data?: unknown): Promise<T> {
  const res = await r.fetch(url, { method, data, headers: { "content-type": "application/json" } });
  const body = await res.json().catch(() => ({}));
  expect(res.ok(), `${method} ${url}: ${res.status()} ${JSON.stringify(body)}`).toBeTruthy();
  return body as T;
}
async function importFile(r: APIRequestContext, ref: string, name: string, csv: string) {
  const up = await r.post(integ("files/imports"), { multipart: { recordRef: ref, file: { name, mimeType: "text/csv", buffer: Buffer.from(csv) } } });
  expect(up.status(), await up.text()).toBe(201);
  const s = await up.json();
  const run = await r.post(integ(`files/imports/${s.id}/run`), { data: { dryRun: false } });
  const out = await run.json();
  expect(run.status(), JSON.stringify(out)).toBe(200);
  return out;
}

const ADA = `ada-${id}@example.com`, BOB = `bob-${id}@example.com`, OUT = `guest-${id}@nowhere.test`;
const MEET = `https://meet.google.com/abc-defg-hij`;
let ada = "", bob = "";
const soon = new Date(Date.now() + 2 * 3_600_000), soonEnd = new Date(soon.getTime() + 30 * 60_000);
const past = new Date(Date.now() - 3 * 86_400_000), pastEnd = new Date(past.getTime() + 3_600_000);

test.beforeAll(async ({ browser, request }) => {
  test.setTimeout(400_000);
  await warmUp(request, ["/signup", "/api/w/x/integrations/files/types", "/api/w/x/crm/contacts"]);
  page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  ({ slug } = await signUpWithWorkspace(page, { apps: ["crm", "integrations"] }));
  const r = page.request;
  ada = (await call(r, "POST", api("contacts"), { firstName: "Ada", lastName: `Lace${id}`, email: ADA })).id;
  bob = (await call(r, "POST", api("contacts"), { firstName: "Bob", lastName: `Stone${id}`, email: BOB })).id;
  const csv = [
    "Type,Subject,When,Ends,Location,Video link,Attendees",
    `meeting,Soon ${id},${soon.toISOString()},${soonEnd.toISOString()},Room 4,${MEET},"${ADA}; ${BOB}; ${OUT}"`,
    `meeting,Past ${id},${past.toISOString()},${pastEnd.toISOString()},,${MEET},${ADA}`,
  ].join("\n");
  const out = await importFile(r, "crm.activity", "meetings.csv", csv);
  expect(out.counts.created, JSON.stringify(out)).toBe(2);
});
test.afterAll(async () => page?.close());

test("upcoming meeting: date + time, Join, place, attendees with links; past meeting: time, no Join", async () => {
  await page.goto(`/w/${slug}/crm/contacts/${ada}`);
  const soonRow = page.locator("li", { hasText: `Meeting: Soon ${id}` });
  await expect(soonRow).toBeVisible();
  const day = soon.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
  await expect(soonRow).toContainText(day);
  await expect(soonRow).toContainText(" – ");
  const join = soonRow.getByRole("link", { name: "Join" });
  await expect(join).toHaveAttribute("href", MEET);
  await expect(join).toHaveAttribute("target", "_blank");
  await expect(soonRow).toContainText("Room 4");
  await expect(soonRow).toContainText(`With Bob Stone${id}, ${OUT}`);
  await expect(soonRow, "the page's own person is not listed").not.toContainText(`Ada Lace${id}`);
  await expect(soonRow.getByRole("link", { name: `Bob Stone${id}` })).toHaveAttribute("href", new RegExp(`/contacts/${bob}$`));
  const pastRow = page.locator("li", { hasText: `Meeting: Past ${id}` });
  await expect(pastRow).toContainText(past.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" }));
  await expect(pastRow.getByRole("link", { name: "Join" }), "no Join once it has ended").toHaveCount(0);
  await page.screenshot({ path: `${SHOTS}/meeting_rows_1440_${id}.png`, fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await expect(soonRow.getByRole("link", { name: "Join" })).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow, "no horizontal scroll at 390").toBeLessThanOrEqual(0);
  await page.screenshot({ path: `${SHOTS}/meeting_rows_390_${id}.png`, fullPage: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  // Bob's page lists Ada (link) and the guest.
  await page.goto(`/w/${slug}/crm/contacts/${bob}`);
  await expect(page.locator("li", { hasText: `Meeting: Soon ${id}` })).toContainText(`With Ada Lace${id}, ${OUT}`);
});

test("B4 n21: the calendar's own account reads 'you', never its email; Join never stretches a text line at 768", async () => {
  const r = page.request;
  const ACC = `acct-${id}@calendar.test`;
  const at = new Date(Date.now() + 5 * 3_600_000), end = new Date(at.getTime() + 45 * 60_000);
  const csv = ["Type,Subject,When,Ends,Video link,Attendees,Your address",
    `meeting,Mine ${id},${at.toISOString()},${end.toISOString()},${MEET},"${ADA}; ${ACC}",${ACC}`,
    `meeting,Trio ${id},${at.toISOString()},${end.toISOString()},${MEET},"${ACC}; ${ADA}; ${BOB}",${ACC}`].join("\n");
  const out = await importFile(r, "crm.activity", "mine.csv", csv);
  expect(out.counts.created, JSON.stringify(out)).toBe(2);
  await page.setViewportSize({ width: 768, height: 1024 });
  await page.goto(`/w/${slug}/crm/contacts/${ada}`);
  const mine = page.locator("li", { hasText: `Meeting: Mine ${id}` });
  await expect(mine).toContainText("With you");
  await expect(mine).not.toContainText(ACC);
  const trio = page.locator("li", { hasText: `Meeting: Trio ${id}` });
  await expect(trio).toContainText(`With you, Bob Stone${id}`);
  await expect(trio).not.toContainText(ACC);
  // Rhythm: every text line in the meeting block has the same height; the 44px Join sits below them.
  const lines = await mine.locator("div.flex-col > span").evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().height)));
  expect(lines.length, JSON.stringify(lines)).toBeGreaterThanOrEqual(2);
  expect(Math.max(...lines) - Math.min(...lines), JSON.stringify(lines)).toBeLessThanOrEqual(2);
  const joinBox = await mine.getByRole("link", { name: "Join" }).boundingBox();
  const lastLine = await mine.locator("div.flex-col > span").last().boundingBox();
  expect(joinBox!.y, "Join is below the text lines").toBeGreaterThanOrEqual(lastLine!.y + lastLine!.height - 1);
  await page.screenshot({ path: `${SHOTS}/meeting_rows_768_you_${id}.png`, fullPage: true });
  const tl = await call<any[]>(r, "GET", api(`contacts/${ada}/timeline`));
  const row = tl.find((x) => x.subject === `Mine ${id}`);
  expect(row.people.find((p: any) => p.email === ACC)).toMatchObject({ you: true });
  await page.setViewportSize({ width: 1440, height: 900 });
});

test("n19: a source's note lands on a contact One already had, once", async () => {
  const r = page.request;
  const csv = `Email,First name,Notes\n${ADA},Ada,Met at the trade show ${id}`;
  await importFile(r, "crm.contact", "people.csv", csv);
  await importFile(r, "crm.contact", "people.csv", csv);
  const tl = await call<any[]>(r, "GET", api(`contacts/${ada}/timeline`));
  const notes = tl.filter((x) => x.type === "note" && x.body === `Met at the trade show ${id}`);
  expect(notes.length, JSON.stringify(tl.map((x) => [x.type, x.body]))).toBe(1);
  expect(notes[0].meta).toMatchObject({ imported: true });
});

test("n16: Export says where the file went", async () => {
  await page.goto(`/w/${slug}/crm/contacts`);
  const [dl] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Export" }).click()]);
  await expect(page.getByText(`Downloaded ${dl.suggestedFilename()}. Look in your downloads folder.`)).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/meeting_rows_export_toast_${id}.png` });
});
