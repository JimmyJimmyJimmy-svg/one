/**
 * W6 U14 C1 + K5: the "you are here" marker follows NavEntry.also (contract 1.3.7), and not-found states use the
 * shared NotFoundState card (heading level unchanged: h3).
 */
import { expect, test, type Page } from "@playwright/test";
import { signUpWithWorkspace } from "../../../tests/helpers";

test.describe.configure({ mode: "serial", timeout: 480_000 });
test.use({ navigationTimeout: 150_000, actionTimeout: 60_000 });

let page: Page;
let slug = "";
const crm = (p = "") => `/w/${slug}/crm${p ? `/${p}` : ""}`;
const current = (name: string) => page.locator(`a[aria-current="page"]`).filter({ hasText: new RegExp(`^${name}$`) });

test.beforeAll(async ({ browser }) => {
  test.setTimeout(900_000);
  page = await browser.newPage();
  ({ slug } = await signUpWithWorkspace(page, { apps: ["crm"] }));
});
test.afterAll(async () => page?.close());

const cases: [string, string][] = [
  ["", "Pipeline"], ["deals/new", "Pipeline"], ["pipelines", "Pipeline"], ["offline", "Pipeline"],
  ["contacts", "People"], ["companies", "People"], ["companies/new", "People"], ["import", "People"],
  ["sequences", "Outreach"], ["templates", "Outreach"], ["agreements", "Outreach"], ["inbox", "Inbox"],
];

test("marker sits on the owning nav entry", async () => {
  for (const [path, owner] of cases) {
    await page.goto(crm(path));
    await expect.poll(() => current(owner).count(), { message: `${path} -> ${owner}` }).toBeGreaterThan(0);
    for (const other of ["Pipeline", "People", "Outreach", "Inbox"].filter((o) => o !== owner)) {
      await expect(current(other), `${path}: ${other} not current`).toHaveCount(0);
    }
  }
});

test("not-found states render the shared card", async () => {
  for (const [path, title] of [["nope", "Page not found"], ["contacts/00000000-0000-0000-0000-000000000000", "Contact not found"],
    ["inbox/00000000-0000-0000-0000-000000000000", "Message not found"]] as const) {
    await page.goto(crm(path));
    await expect(page.getByRole("heading", { level: 3, name: title })).toBeVisible();
  }
});
