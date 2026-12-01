/**
 * Core speed gate (budgets measured through a staging proxy, median of N=5).
 * Shell pages + every app's landing page: server answer (doc), first paint to useful content, client navigation
 * from the sidebar, notifications panel open, action feedback. Chat-specific budgets live in packages/messaging/e2e/perf.spec.ts.
 * Prints one line "PERF_CORE {...}". Budgets asserted on https (staging) by default; ONE_PERF_BUDGETS=1/0 forces.
 * Compare STAGING_TARGET=box (the server's own port, no proxy) with the proxy to separate server time from round trips.
 */
import { expect, test, type Page } from "@playwright/test";
import { signIn } from "./helpers";
// Inlined (not imported from packages/messaging/e2e/budgets.ts): a static import of a module's e2e helper makes
// Playwright refuse to load the WHOLE run ("Unexpected token 'export'"), and core must not import module code.
const budgetsOn = () => (process.env.ONE_PERF_BUDGETS ? process.env.ONE_PERF_BUDGETS === "1" : /^https:/.test(process.env.ONE_E2E_URL ?? ""));
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]!; };

test.skip(!process.env.ONE_DEMO_PASSWORD, "needs ONE_DEMO_PASSWORD (demo workspace)");
test.setTimeout(600_000);
const N = Number(process.env.ONE_PERF_N ?? 5);
const WS = "/w/demo";
const PAGES = ["", "/notifications", "/settings", "/crm", "/erp", "/marketing", "/messaging"];
const LINK: Record<string, string> = { "/notifications": "Notifications", "/settings": "Settings", "/crm": "CRM", "/erp": "Operations", "/marketing": "Marketing", "/messaging": "Chat" };

async function useful(p: Page) {
  await expect(p.getByRole("main").getByRole("heading").first()).toBeVisible({ timeout: 30_000 });
}

test("core page timings", async ({ page }) => {
  await signIn(page, "demo-owner@example.com", process.env.ONE_DEMO_PASSWORD!);
  for (const pg of PAGES) { await page.goto(WS + pg); await useful(page); } // warm caches once
  const r: Record<string, number[]> = {};
  const push = (k: string, v: number) => (r[k] ??= []).push(v);
  const sidebar = page.getByTestId("shell-sidebar");

  for (let i = 0; i < N; i++) {
    for (const pg of PAGES) {
      const name = pg || "/home";
      let t = Date.now(); await page.request.get(WS + pg); push(`doc${name}`, Date.now() - t);
      t = Date.now(); await page.goto(WS + pg, { waitUntil: "commit" }); await useful(page); push(`paint${name}`, Date.now() - t);
    }
    // Client navigation: sidebar link -> next page's heading (Home -> each app, the commonest move).
    for (const pg of ["/crm", "/erp", "/marketing", "/messaging", "/settings"]) {
      await page.goto(WS); await useful(page); await page.waitForLoadState("networkidle").catch(() => undefined);
      const t = Date.now();
      await sidebar.getByRole("link", { name: LINK[pg], exact: true }).first().click();
      await expect(page).toHaveURL(new RegExp(`${WS + pg}$`)); await useful(page);
      push(`nav${pg}`, Date.now() - t);
    }
    // Notifications panel from the bell (cold on first open after load, then reopen).
    await page.goto(WS + "/settings"); await useful(page); await page.waitForLoadState("networkidle").catch(() => undefined);
    const bell = sidebar.getByRole("button", { name: /Notifications/ });
    const pane = page.getByTestId("shell-pane");
    let t = Date.now(); await bell.click(); await expect(pane.locator("li").first()).toBeVisible({ timeout: 30_000 }); push("pane_open", Date.now() - t);
    // Action feedback: panel closes on Esc (local), reopen from cache.
    // Measured inside the page (Esc keydown -> panel removed, both performance.now()): spec-side Date.now() adds
    // Playwright round trips (median 105 ms for a close the page did in a few ms, suite 18:06Z).
    await page.evaluate(() => {
      const w = window as unknown as { __escT: number | null; __escD: number | null };
      w.__escT = null; w.__escD = null;
      document.addEventListener("keydown", (e) => { if (e.key === "Escape") w.__escT = performance.now(); }, { capture: true, once: true });
      const mo = new MutationObserver(() => { if (w.__escT !== null && !document.querySelector('[data-testid="shell-pane"]')) { w.__escD = performance.now(); mo.disconnect(); } });
      mo.observe(document.body, { subtree: true, childList: true });
    });
    await page.keyboard.press("Escape"); await expect(pane).toHaveCount(0);
    push("action_close", await page.evaluate(() => { const w = window as unknown as { __escT: number | null; __escD: number | null }; return w.__escT !== null && w.__escD !== null ? Math.round(w.__escD - w.__escT) : 9999; }));
    t = Date.now(); await bell.click(); await expect(pane.locator("li").first()).toBeVisible({ timeout: 30_000 }); push("pane_reopen", Date.now() - t);
    await page.keyboard.press("Escape");
  }
  const out = Object.fromEntries(Object.entries(r).map(([k, v]) => [k, { median: median(v), all: v }]));
  console.log("PERF_CORE " + JSON.stringify({ url: process.env.ONE_E2E_URL, n: N, ...out }));
  if (budgetsOn()) {
    for (const [k, v] of Object.entries(r)) {
      if (k.startsWith("paint")) expect.soft(median(v), `${k}: first paint to useful content <= 1000 ms`).toBeLessThanOrEqual(1000);
      if (k.startsWith("nav")) expect.soft(median(v), `${k}: navigation to useful content <= 1000 ms`).toBeLessThanOrEqual(1000);
    }
    expect.soft(median(r.pane_open!), "notifications panel open <= 1500 ms cold").toBeLessThanOrEqual(1500);
    expect.soft(median(r.pane_reopen!), "notifications panel reopen <= 500 ms").toBeLessThanOrEqual(500);
    expect.soft(median(r.action_close!), "action feedback <= 100 ms").toBeLessThanOrEqual(100);
  }
});
