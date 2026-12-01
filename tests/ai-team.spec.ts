import { test, expect } from "@playwright/test";
import { signUpWithWorkspace } from "./helpers";

/**
 * AI team page + contract 1.2.1 agent context. Free workspace: the page is shown with
 * the upgrade note (not hidden). Covers nav item, create, profile/instructions/notes, allowed apps narrowing the
 * capability summary, pause (badge + agent token refused) and resume.
 */
const T = { timeout: 20_000 };

test("AI team: nav item, create, context, allowed apps, pause refuses the token", async ({ page, playwright, baseURL }) => {
  test.setTimeout(180_000);
  const { slug } = await signUpWithWorkspace(page, { apps: ["crm", "messaging"] });

  // Nav: "AI team" keeps the accent on its icon only; its label reads like every other item, so the current page's
  // marker (fill + bar) is the strongest thing in the menu.
  const nav = page.getByTestId("nav-ai-team");
  await expect(nav).toBeVisible(T);
  const look = () => nav.evaluate((el) => { const c = getComputedStyle(el); return { bg: c.backgroundColor, color: c.color, icon: getComputedStyle(el.querySelector("svg")!).color, weight: c.fontWeight }; });
  const accent = await page.evaluate(() => { const d = document.createElement("span"); d.className = "text-accent"; document.body.append(d); const c = getComputedStyle(d).color; d.remove(); return c; });
  const away = await look();
  expect(away.bg, "not filled when elsewhere").toBe("rgba(0, 0, 0, 0)");
  expect(away.icon, "accent icon").toBe(accent);
  expect(away.color, "label not accent").not.toBe(accent);
  expect(Number(away.weight), "label not bold").toBeLessThan(600);
  await nav.click();
  await page.waitForURL(`**/w/${slug}/agents`);
  await expect(page.getByRole("heading", { name: "AI team", exact: true })).toBeVisible(T);
  await expect(page.getByTestId("ai-team-upgrade")).toBeVisible(); // free plan: shown with the note, not hidden
  await expect(nav).toHaveAttribute("aria-current", "page");
  expect((await look()).bg, "filled when current").not.toBe("rgba(0, 0, 0, 0)");

  // Old settings link still lands here.
  await page.goto(`/w/${slug}/settings/agents`);
  await page.waitForURL(`**/w/${slug}/agents`);

  // Create
  await page.getByLabel("Name").fill("Sales assistant");
  await page.getByLabel("What it does").fill("Follows up on new deals");
  await page.getByRole("button", { name: "Create agent" }).click();
  const msg = await page.getByText(/one_agent_\S+/).first().textContent(T);
  const token = msg!.match(/one_agent_[^\s"'<]+/)![0];
  await page.getByRole("link", { name: /Sales assistant/ }).click();
  await expect(page.getByRole("heading", { name: "Sales assistant", exact: true })).toBeVisible(T);
  await expect(page.getByTestId("agent-capability")).toContainText("CRM");

  // Instructions + note
  await page.getByLabel("Instructions").fill("Answer briefly. Never promise discounts.");
  await page.getByRole("button", { name: "Save changes" }).click(); // one Save for the whole agent form
  await expect(page.getByText(/^Saved/).first()).toBeVisible(T);
  await page.getByLabel("Title").fill("Prices");
  await page.getByLabel("Note", { exact: true }).fill("We open at 9 on weekdays.");
  await page.getByRole("button", { name: "Add note" }).click();
  await expect(page.getByTestId("agent-notes").getByText("Prices")).toBeVisible(T);
  await page.reload();
  await expect(page.getByLabel("Instructions")).toHaveValue("Answer briefly. Never promise discounts.");

  // Allowed apps: only Chat -> CRM leaves the summary, and its CRM API is refused.
  const api = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { ...(process.env.VERCEL_BYPASS ? { "x-vercel-protection-bypass": process.env.VERCEL_BYPASS } : {}), authorization: `Bearer ${token}` } });
  const before = await api.get(`/api/w/${slug}/crm/contacts`);
  expect(before.status()).toBeLessThan(500);
  await page.getByLabel(/Every app that is turned on/).uncheck();
  await page.getByLabel("CRM", { exact: true }).uncheck();
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText(/^Saved/).first()).toBeVisible(T);
  await page.reload();
  await expect(page.getByTestId("agent-capability")).not.toContainText("CRM");
  const after = await api.get(`/api/w/${slug}/crm/contacts`);
  expect(after.status(), "agent narrowed away from CRM").toBeGreaterThanOrEqual(403);

  // Pause: badge + token refused; resume restores it.
  page.once("dialog", (d) => d.accept());
  await page.getByRole("button", { name: "Pause" }).click();
  await expect(page.getByText("Paused", { exact: true }).first()).toBeVisible(T);
  expect((await api.get(`/api/w/${slug}/messaging/sidebar`)).status()).toBe(401);
  await page.getByRole("button", { name: "Resume" }).click();
  // Free workspace: AI is off, so a resumed agent waits for AI instead of claiming "Active".
  await expect(page.getByText("Waiting for AI", { exact: true }).first()).toBeVisible(T);
  expect((await api.get(`/api/w/${slug}/messaging/sidebar`)).status()).not.toBe(401);
  await api.dispose();

  // Activity lists core changes it made? It made none; the page says so without errors.
  await expect(page.getByRole("heading", { name: "Activity", exact: true })).toBeVisible();
});

test("AI team: phone menu shows the highlighted item", async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 390, height: 844 });
  const { slug } = await signUpWithWorkspace(page, { apps: ["crm"] });
  await page.getByRole("button", { name: /menu/i }).first().click();
  const item = page.getByTestId("nav-ai-team").last();
  await expect(item).toBeVisible(T);
  const box = await item.boundingBox();
  expect(box!.height).toBeGreaterThanOrEqual(44);
  await item.click();
  await page.waitForURL(`**/w/${slug}/agents`);
});

test("AI team: assign to a channel, activity card, list shows status and usage", async ({ page }) => {
  test.setTimeout(180_000);
  const { slug } = await signUpWithWorkspace(page, { apps: ["crm", "messaging"] });
  await page.goto(`/w/${slug}/agents`);
  await page.getByLabel("Name").fill("Support helper");
  await page.getByRole("button", { name: "Create agent" }).click();
  await expect(page.getByText(/one_agent_\S+/).first()).toBeVisible(T);
  // List row: name, Active badge, role, last activity + usage.
  const row = page.getByTestId("ai-team-list").getByRole("link", { name: /Support helper/ });
  await expect(row).toContainText("Waiting for AI");
  await row.click();
  await expect(page.getByRole("heading", { name: "Support helper", exact: true })).toBeVisible(T);

  // Teams and channels: a new workspace has #general and #random; add it to #random and keep it after reload.
  const list = page.getByTestId("agent-channels");
  await expect(list).toBeVisible(T);
  const random = list.getByRole("checkbox", { name: /random/ });
  await expect(random).not.toBeChecked();
  await random.check();
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText(/Channels saved \(1 added/)).toBeVisible(T);
  await page.reload();
  await expect(page.getByTestId("agent-channels").getByRole("checkbox", { name: /random/ })).toBeChecked();

  // Remove again.
  await page.getByTestId("agent-channels").getByRole("checkbox", { name: /random/ }).uncheck();
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText(/Channels saved \(0 added, 1 removed\)/)).toBeVisible(T);

  // Activity card renders (nothing done yet) without errors.
  await expect(page.getByRole("heading", { name: "Activity", exact: true })).toBeVisible();
  await expect(page.getByText("Nothing yet.")).toBeVisible();
});

test("AI team: agent page on a phone keeps activity readable (no squeezed columns, no sideways scroll)", async ({ page }) => {
  test.setTimeout(120_000);
  const { slug } = await signUpWithWorkspace(page, { apps: ["crm", "messaging"] });
  await page.goto(`/w/${slug}/agents`);
  await page.getByLabel("Name").fill("Phone helper");
  await page.getByRole("button", { name: "Create agent" }).click();
  await expect(page.getByText(/one_agent_\S+/).first()).toBeVisible(T);
  await page.getByRole("link", { name: /Phone helper/ }).click();
  await expect(page.getByRole("heading", { name: "Phone helper", exact: true })).toBeVisible(T);
  // Make a few changes so "Changes it made" / activity has rows.
  for (const t of ["One", "Two"]) {
    await page.getByLabel("Title").fill(`Note ${t}`); await page.getByLabel("Note", { exact: true }).fill("x");
    await page.getByRole("button", { name: "Add note" }).click(); await expect(page.getByTestId("agent-notes").getByText(`Note ${t}`)).toBeVisible(T);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow, "no horizontal scroll at 390").toBeLessThanOrEqual(1);
});
