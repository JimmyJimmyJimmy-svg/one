/**
 * Public sign-up accounts: verification, abuse limits, consent, legal pages, export, deletion.
 * Uses a non-@example.com address (example.com test accounts skip verification on dev servers) and reads the
 * verification link from one.outbox directly (ONE_MIGRATION_URL), since the dev outbox route serves example.com only.
 * Server env: ONE_EMAIL_VERIFICATION=on (on by default only when the server sends email).
 * Run: ONE_E2E_URL=http://localhost:3181 ONE_MIGRATION_URL=... npx playwright test tests/accounts-h1.spec.ts --project desktop
 */
import { test, expect as baseExpect, type Page } from "@playwright/test";
import postgres from "postgres";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { uid } from "./helpers";

// The shared box is slow (load ~35): generous waits.
const expect = baseExpect.configure({ timeout: 120_000 });
test.setTimeout(900_000);
const EVIDENCE = process.env.H1_EVIDENCE_DIR || join(process.cwd(), "test-results", "accounts-h1");
mkdirSync(EVIDENCE, { recursive: true });
const sql = postgres(process.env.ONE_MIGRATION_URL ?? "", { ssl: false, max: 1 });
test.afterAll(async () => { await sql.end(); });

async function latestLink(to: string): Promise<string> {
  for (let i = 0; i < 20; i++) {
    const [r] = await sql<{ body: string }[]>`select body from one.outbox where recipient = ${to} and subject = 'Confirm your email for One' order by at desc limit 1`;
    const m = r?.body.match(/https?:\/\/\S+\/auth\/verify\?token=\S+/);
    if (m) return new URL(m[0]).pathname + new URL(m[0]).search;
    await new Promise((res) => setTimeout(res, 250));
  }
  throw new Error(`no verification email for ${to}`);
}

async function shot(page: Page, name: string) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({ path: join(EVIDENCE, `${name}-1440.png`), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: join(EVIDENCE, `${name}-390.png`), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 900 });
}

async function signUp(page: Page, user: { name: string; email: string; password: string }) {
  await page.goto("/signup");
  await page.getByLabel("Your name").fill(user.name);
  await page.getByLabel("Work email").fill(user.email);
  await page.getByLabel("Password").fill(user.password);
  await page.getByRole("button", { name: "Create account" }).click();
}

test("sign-up -> verify -> workspace -> export -> delete", async ({ page }) => {
  const id = uid();
  const user = { name: "Hana Accounts", email: `h1-${id}@accounts.test`, password: `pw-${id}-ok` };

  // Sign-up page: consent notice with links.
  await page.goto("/signup");
  await expect(page.getByText("By creating an account you agree to the")).toBeVisible();
  await expect(page.getByRole("link", { name: "Terms" }).first()).toHaveAttribute("href", "/legal/terms");
  await shot(page, "01-signup");

  // Honeypot: a filled hidden field is rejected and no account is created.
  await page.getByLabel("Your name").fill("Bot");
  await page.getByLabel("Work email").fill(`bot-${id}@accounts.test`);
  await page.getByLabel("Password").fill("password123");
  await page.locator('input[name="website"]').evaluate((el: HTMLInputElement) => { el.value = "http://spam.example"; });
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.locator("p[role=alert]")).toHaveText(/couldn't create this account/);
  expect((await sql`select 1 from one.principals where email = ${`bot-${id}@accounts.test`}`).length).toBe(0);

  // Real sign-up: lands on "Check your email" instead of the workspace form; consent recorded.
  await signUp(page, user);
  await page.waitForURL("**/onboarding", { timeout: 180_000 });
  await expect(page.getByRole("heading", { name: "Check your email" })).toBeVisible();
  await expect(page.getByLabel("Business name")).toHaveCount(0);
  const [p] = await sql<{ terms_version: string | null; terms_accepted_at: Date | null; email_verified_at: Date | null }[]>`
    select terms_version, terms_accepted_at, email_verified_at from one.principals where email = ${user.email}`;
  expect(p!.terms_version).toBeTruthy();
  expect(p!.terms_accepted_at).toBeTruthy();
  expect(p!.email_verified_at).toBeNull();
  await shot(page, "02-check-email");

  // Resend: 3 per hour, the 4th is refused.
  for (let i = 0; i < 3; i++) {
    await page.getByRole("button", { name: "Send the link again" }).click();
    await expect(page.locator("p[role=status]")).toHaveText(/Sent/);
    await page.reload();
  }
  await page.getByRole("button", { name: "Send the link again" }).click();
  await expect(page.locator("p[role=alert]")).toHaveText(/sent a few links/);
  const sends = await sql`select 1 from one.outbox where recipient = ${user.email} and subject = 'Confirm your email for One'`;
  expect(sends.length).toBe(4);

  // Open the (latest) link while signed in -> confirm -> workspace form.
  await page.goto(await latestLink(user.email));
  await expect(page.getByRole("heading", { name: "Confirm your email" })).toBeVisible();
  await page.getByRole("button", { name: "Confirm email" }).click();
  await page.waitForURL("**/onboarding", { timeout: 180_000 });
  await expect(page.getByLabel("Business name")).toBeVisible();

  // Create a workspace -> lands in the app.
  const slug = `h1-${id}`;
  await page.getByLabel("Business name").fill(`H1 ${id}`);
  await page.getByLabel("Address").fill(slug);
  await page.getByRole("button", { name: "Create workspace" }).click();
  await page.waitForURL(`**/w/${slug}`, { timeout: 240_000 });

  // Account settings: export both files.
  await page.goto(`/w/${slug}/settings/account`);
  await expect(page.getByRole("heading", { name: "Delete account" })).toBeVisible();
  await shot(page, "03-account-settings");
  const [dl] = await Promise.all([page.waitForEvent("download"), page.getByRole("link", { name: "Download my data" }).click()]);
  await dl.saveAs(join(EVIDENCE, "export-me.json"));
  const mine = JSON.parse(readFileSync(join(EVIDENCE, "export-me.json"), "utf8"));
  expect(mine.profile.email).toBe(user.email);
  expect(mine.memberships[0].slug).toBe(slug);
  const [dl2] = await Promise.all([page.waitForEvent("download"), page.getByRole("link", { name: "Download workspace data" }).click()]);
  await dl2.saveAs(join(EVIDENCE, "export-workspace.json"));
  const wsx = JSON.parse(readFileSync(join(EVIDENCE, "export-workspace.json"), "utf8"));
  expect(wsx.workspace.slug).toBe(slug);
  expect(JSON.stringify(wsx)).not.toMatch(/password_hash|token_hash/);

  // Delete the account (sole person in the workspace: the workspace goes too).
  await expect(page.getByRole("button", { name: "Delete my account" })).toBeDisabled();
  await page.getByLabel(`Type ${user.email} to confirm`).fill(user.email);
  await page.getByRole("button", { name: "Delete my account" }).click();
  await page.waitForURL("**/login?deleted=1", { timeout: 180_000 });
  await expect(page.getByText("Your account was deleted.")).toBeVisible();
  expect((await sql`select 1 from one.workspaces where slug = ${slug}`).length).toBe(0);
  const [gone] = await sql<{ name: string; deleted: boolean }[]>`select name, deleted_at is not null as deleted from one.principals where email = ${`deleted-${(mine.profile.id as string)}@deleted.invalid`}`;
  expect(gone).toEqual({ name: "Deleted user", deleted: true });

  // Can't sign in any more.
  await page.getByLabel("Email").fill(user.email);
  await page.getByLabel("Password").fill(user.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.locator("p[role=alert]")).toHaveText(/incorrect/);
});

test("a verification link opened signed out needs the password", async ({ page }) => {
  const id = uid();
  const user = { name: "Ida Other", email: `h1b-${id}@accounts.test`, password: `pw-${id}-ok` };
  await signUp(page, user);
  await page.waitForURL("**/onboarding", { timeout: 180_000 });
  const link = await latestLink(user.email);
  await page.context().clearCookies();
  await page.goto(link);
  await expect(page.getByLabel("Password")).toBeVisible();
  await page.getByLabel("Password").fill("wrong-password");
  await page.getByRole("button", { name: "Confirm email" }).click();
  await expect(page.locator("p[role=alert]")).toHaveText(/incorrect/);
  await page.getByLabel("Password").fill(user.password);
  await page.getByRole("button", { name: "Confirm email" }).click();
  await page.waitForURL("**/onboarding", { timeout: 180_000 });
  await expect(page.getByLabel("Business name")).toBeVisible();
  // Single use: the same link is refused now.
  await page.goto(link);
  await expect(page.locator("p[role=alert]")).toHaveText(/invalid, already used, or expired/);
  await sql`delete from one.principals where email = ${user.email}`;
});

test("legal pages load signed out", async ({ page }) => {
  await page.context().clearCookies();
  for (const [path, heading] of [["/legal/terms", "Terms of Service"], ["/legal/privacy", "Privacy policy"]] as const) {
    const r = await page.goto(path);
    expect(r?.status()).toBe(200);
    await expect(page.getByRole("heading", { level: 1, name: heading })).toBeVisible();
    await shot(page, path.slice(1).replace("/", "-"));
  }
  // No operator text configured (ONE_TERMS_URL, ONE_PRIVACY_URL, ONE_LEGAL_DIR unset): the neutral placeholder.
  await expect(page.getByTestId("legal-placeholder")).toContainText("have not published");
  await page.goto("/login");
  await expect(page.getByRole("navigation", { name: "Legal" }).getByRole("link", { name: "Privacy" })).toBeVisible();
});
