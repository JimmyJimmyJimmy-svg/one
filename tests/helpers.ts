/**
 * Shared Playwright helpers for every module's e2e specs (packages/<id>/e2e/*.spec.ts).
 * Env: ONE_E2E_URL (default http://localhost:3177), CRON_SECRET (for drain/outbox), VERCEL_BYPASS on staging.
 */
import { expect, test, type Page, type APIRequestContext } from "@playwright/test";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

/**
 * Records a workspace this run created so tests/workspace-cleanup-reporter.ts deletes it at the end of the run
 * (only if the recording test passed: failed tests keep theirs for diagnosis; the 6 h staging prune is the backstop).
 * File: $ONE_PW_OUT/created-workspaces.tsv (set per run in playwright.config.ts, inherited by workers).
 */
export function recordWorkspace(slug: string) {
  const dir = process.env.ONE_PW_OUT;
  if (!dir) return;
  let testId = "";
  try { testId = test.info().testId; } catch { /* outside a test */ }
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, "created-workspaces.tsv"), `${slug}\t${testId}\n`);
}

export const uid = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/** New user + new workspace with the given apps on (default all). Leaves the page signed in at /w/<slug>. */
export async function signUpWithWorkspace(page: Page, opts: { apps?: string[]; name?: string } = {}) {
  const id = uid();
  const user = { name: opts.name ?? "Test Owner", email: `owner-${id}@example.com`, password: `pw-${id}-ok` };
  const slug = `t-${id}`;
  await page.goto("/signup");
  await page.getByLabel("Your name").fill(user.name);
  await page.getByLabel("Work email").fill(user.email);
  await page.getByLabel("Password").fill(user.password);
  await page.getByRole("button", { name: "Create account" }).click();
  await page.waitForURL("**/onboarding");
  await page.getByLabel("Business name").fill(`Test ${id}`);
  await page.getByLabel("Address").fill(slug);
  if (opts.apps) {
    for (const box of await page.locator('input[name^="module_"]').all()) {
      const name = (await box.getAttribute("name"))!.slice(7);
      if (opts.apps.includes(name)) await box.check(); else await box.uncheck();
    }
  }
  const t0 = Date.now();
  recordWorkspace(slug);
  await page.getByRole("button", { name: "Create workspace" }).click();
  await page.waitForURL(`**/w/${slug}`, { waitUntil: "commit" });
  const createMs = Date.now() - t0; // click -> workspace address (server: create + apps on); page render not included
  await page.waitForURL(`**/w/${slug}`);
  return { user, slug, createMs };
}

export async function signIn(page: Page, email: string, password: string) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login/);
}

const auth = () => ({ authorization: `Bearer ${process.env.CRON_SECRET ?? ""}` });

/**
 * Run due jobs now (event deliveries, sequences, cron). Requires ONE_DEV_TOOLS on the server.
 * Pass the workspace slug to run only that workspace's jobs (fast, independent of other suites' backlog).
 */
export async function drainJobs(request: APIRequestContext, workspace?: string) {
  const q = workspace ? `?workspace=${encodeURIComponent(workspace)}` : "";
  const r = await request.post(`/api/core/dev/drain${q}`, { headers: auth(), timeout: 120_000 }); // a drain runs up to 20 jobs (~2 s each on staging)
  expect(r.ok(), await r.text()).toBeTruthy();
  return (await r.json()) as { enqueued: number; ran: number; failed: number };
}

/** Messages recorded for an @example.com test recipient (email/sms/telegram outbox). */
export async function outboxFor(request: APIRequestContext, to: string) {
  const r = await request.get(`/api/core/dev/outbox?to=${encodeURIComponent(to)}`, { headers: auth() });
  expect(r.ok(), await r.text()).toBeTruthy();
  return ((await r.json()) as { messages: { channel: string; recipient: string; subject: string | null; body: string; status: string }[] }).messages;
}

/**
 * Pre-compile routes on a cold dev server (call in test.beforeAll): each path is fetched once, so the first real
 * navigation and its server actions do not hit the compile delay. Paths are app-relative; redirects are fine.
 */
export async function warmUp(request: APIRequestContext, paths: string[]) {
  for (const p of paths) await request.get(p, { timeout: 120_000, maxRedirects: 0 }).catch(() => undefined);
}

/**
 * Simulate provider callbacks on a dev/staging server (ONE_DEV_TOOLS + CRON_SECRET):
 *  simulate(request, { kind: "inbound", workspace: slug, channel: "email", from, to: replyAddress, text })
 *  simulate(request, { kind: "inbound", workspace: slug, channel: "telegram", from: "@user", token, text: "/start <token>", chatId })
 *  simulate(request, { kind: "delivery", messageId, status: "bounced" })
 *  simulate(request, { kind: "payment", providerRef, status: "refunded" })
 * Follow with drainJobs(request) so subscribers run.
 */
export async function simulate(request: APIRequestContext, body: Record<string, string>) {
  const r = await request.post("/api/core/dev/simulate", { headers: auth(), data: body });
  expect(r.ok(), await r.text()).toBeTruthy();
  return (await r.json()) as Record<string, unknown>;
}
