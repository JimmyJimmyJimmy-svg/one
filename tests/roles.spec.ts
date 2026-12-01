/**
 * Member visibility per role: guests see members' names
 * (to mention and assign) but not their email addresses; members and admins see both. Checked on the Members page
 * and through a module API that lists members (Chat), as a guest would reach them.
 */
import { expect, test, type Browser, type Page } from "@playwright/test";
import { signUpWithWorkspace, uid } from "./helpers";

const run = uid();
let owner: Page;
let slug = "";
let ownerEmail = "";

async function join(browser: Browser, role: "guest" | "member", who: string) {
  const o = await (await browser.newContext({ storageState: await owner.context().storageState() })).newPage();
  await o.goto(`/w/${slug}/settings/members`);
  await o.getByLabel("Email").fill(`${who}-${run}@example.com`);
  await o.getByLabel("Role", { exact: true }).selectOption(role);
  await o.getByRole("button", { name: "Send invite" }).click();
  const link = (await o.getByRole("status").filter({ hasText: "Invite sent" }).textContent())!.match(/https?:\/\/\S+\/invite\/\S+/)![0];
  const g = await (await browser.newContext()).newPage();
  await g.goto(new URL(link).pathname);
  await g.getByRole("link", { name: "Create an account to join" }).click();
  await g.getByLabel("Your name").fill(role === "guest" ? "Gus Guest" : "Meg Member");
  await g.getByLabel("Password").fill(`pw-${run}-${who}`);
  await g.getByRole("button", { name: "Create account" }).click();
  await g.getByRole("button", { name: "Accept and join" }).click();
  await g.waitForURL(`**/w/${slug}`, { timeout: 120_000 });
  await o.close();
  return g;
}

test.describe.configure({ mode: "serial", timeout: 600_000 });

test.beforeAll(async ({ browser }) => {
  owner = await browser.newPage();
  const s = await signUpWithWorkspace(owner, { apps: ["messaging"] });
  slug = s.slug;
  ownerEmail = s.user.email;
});

test("guest sees member names but not email addresses", async ({ browser }) => {
  const guest = await join(browser, "guest", "gus");
  await guest.goto(`/w/${slug}/settings/members`);
  const list = guest.getByRole("main");
  await expect(list.getByText("Test Owner").first()).toBeVisible();
  await expect(list.getByText(ownerEmail)).toHaveCount(0);
  const res = await guest.request.get(`/api/w/${slug}/messaging/members`);
  expect(res.ok(), await res.text()).toBeTruthy();
  const body = await res.text();
  expect(body, "names are listed").toContain("Test Owner");
  expect(body, "no member email reaches a guest through a module API").not.toContain(ownerEmail);
  await guest.context().close();
});

test("member sees names and email addresses", async ({ browser }) => {
  const member = await join(browser, "member", "meg");
  await member.goto(`/w/${slug}/settings/members`);
  await expect(member.getByRole("main").getByText(ownerEmail)).toBeVisible();
  await member.context().close();
});
