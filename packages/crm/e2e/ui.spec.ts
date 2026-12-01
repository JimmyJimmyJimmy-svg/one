/**
 * CRM UI smoke: the main flows a person clicks through, against a real server + dev DB.
 * Complements api.spec.ts (agent/API surface). One workspace, serial.
 */
import { expect, test, type Page } from "@playwright/test";
import { signUpWithWorkspace, uid, warmUp } from "../../../tests/helpers";

test.describe.configure({ mode: "serial", timeout: 480_000 });
test.use({ navigationTimeout: 150_000, actionTimeout: 60_000 });

let page: Page;
let slug = "";
const id = uid();
const crm = (p = "") => `/w/${slug}/crm${p ? `/${p}` : ""}`;

/** Every CRM page renders its own content (no "Page not found", no Next error overlay). */
async function opens(path: string, heading: RegExp) {
  await page.goto(crm(path));
  await expect(page.getByRole("heading", { level: 1 }).filter({ hasText: heading }).first()).toBeVisible();
  await expect(page.getByText("Page not found")).toHaveCount(0);
  await expect(page.getByText(/Unhandled Runtime Error|Application error|Something went wrong/i)).toHaveCount(0);
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(900_000); // cold dev-server compiles on a shared box
  page = await browser.newPage();
  ({ slug } = await signUpWithWorkspace(page, { apps: ["crm"] }));
  await warmUp(page.request, [crm(), crm("contacts"), crm("contacts/new"), crm("deals/new"), crm("inbox"), crm("tasks"), crm("sequences"), crm("automations"), crm("reports")]);
});
test.afterAll(async () => page?.close());

let contactUrl = "";

test("empty pipeline -> add a company and a contact through the forms", async () => {
  await page.goto(crm());
  await expect(page.getByText("Lead in").first()).toBeVisible();

  await page.goto(crm("companies/new"));
  await page.getByLabel("Name", { exact: true }).fill(`Acme ${id}`);
  await page.getByRole("button", { name: "Add company" }).click();
  await page.waitForURL(/\/crm\/companies\/[0-9a-f-]{36}$/);

  await page.goto(crm("contacts/new"));
  await page.getByLabel("First name").fill("Ana");
  await page.getByLabel("Last name").fill(`Ruiz${id}`);
  await page.getByLabel("Email").fill(`ana-${id}@example.com`);
  await page.getByLabel("Company").selectOption({ label: `Acme ${id}` });
  await page.getByRole("button", { name: "Add contact" }).click();
  await page.waitForURL(/\/crm\/contacts\/[0-9a-f-]{36}$/);
  contactUrl = page.url();
  await expect(page.getByRole("heading", { level: 1 })).toContainText(`Ana Ruiz${id}`);
  // Email permission uses the words Marketing shows (W2 checker 3, M2).
  await expect(page.getByText("Email: No consent yet")).toBeVisible();
  await page.getByLabel("Permission to message").selectOption("implied");
  await page.getByRole("button", { name: "Save details" }).click();
  await expect(page.getByText("Email: Existing customer")).toBeVisible();
  await expect(page.getByText("Can be messaged")).toHaveCount(0);

  await page.goto(crm("contacts"));
  await expect(page.getByText(`ana-${id}@example.com`)).toBeVisible();
});

test("add a deal, move it through stages, win it", async () => {
  await page.goto(crm("deals/new"));
  await page.getByLabel("Title").fill(`Pilot ${id}`);
  await page.getByLabel("Amount").fill("12500");
  await page.getByLabel("Company").selectOption({ label: `Acme ${id}` });
  await page.getByLabel("Contact").selectOption({ label: `Ana Ruiz${id}` });
  await page.getByRole("button", { name: "Add deal" }).click();
  await page.waitForURL(/\/crm\/deals\/[0-9a-f-]{36}$/);
  await expect(page.getByRole("heading", { level: 1 })).toContainText(`Pilot ${id}`);

  const stageBar = page.getByRole("list", { name: "Stage" });
  await stageBar.getByRole("button", { name: "Proposal" }).click();
  await expect(stageBar.getByRole("button", { name: "Proposal" })).toHaveAttribute("aria-current", "step");
  await page.getByRole("button", { name: "Won", exact: true }).click();
  await expect(page.getByRole("button", { name: "Reopen" })).toBeVisible();

  await page.goto(crm());
  await expect(page.getByText("0 open deals")).toBeVisible(); // a won deal no longer counts as open
});

test("log a note on the contact", async () => {
  await page.goto(contactUrl);
  const note = `Prefers mornings ${id}`;
  await page.getByRole("tab", { name: "Note" }).or(page.getByRole("button", { name: "Note", exact: true })).first().click();
  await page.getByPlaceholder("Write a note…").fill(note);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText(note)).toBeVisible();
});

test("every section opens", async () => {
  await opens("inbox", /Inbox/);
  await opens("tasks", /Tasks/);
  await opens("sequences", /Outreach|Sequences/);
  await opens("templates", /Outreach/);
  await opens("agreements", /Outreach/);
  await opens("automations", /Automations/);
  await opens("reports", /Reports/);
  await opens("companies", /Companies|People/);
  await opens("import", /Import/);
  await opens("pipelines", /Pipelines/);
});

test("mobile: nav reachable and pipeline usable", async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, storageState: await page.context().storageState() });
  const m = await ctx.newPage();
  await m.goto(crm());
  const menu = m.getByRole("button", { name: /menu|navigation/i }).first();
  await expect(menu).toBeVisible();
  const box = await menu.boundingBox();
  expect(box!.width).toBeGreaterThanOrEqual(40);
  expect(await m.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBeTruthy();
  await menu.click();
  await expect(m.getByRole("link", { name: "People" }).first()).toBeVisible();
  await ctx.close();
});
