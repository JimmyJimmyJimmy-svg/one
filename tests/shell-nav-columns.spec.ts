/**
 * Owner P0 (2026-11-28): the collapsed rail and the expanded sidebar showed at the same time (two nav columns).
 * Rule: the shell shows exactly ONE nav column on desktop (lg+) in every state and NONE below lg (menu button instead),
 * and the server HTML already holds the right one (no flash of the other during hydration).
 * Counts only the shell's own columns (direct children of the shell root), not columns a module draws inside its page.
 * Run against staging: ONE_E2E_URL + VERCEL_BYPASS + ONE_DEMO_PASSWORD. Shots: ONE_SHOTS_DIR (default test-results/nav-columns).
 */
import { expect, test, type Page } from "@playwright/test";
import { signIn } from "./helpers";

const DIR = process.env.ONE_SHOTS_DIR ?? "test-results/nav-columns";
const WIDTHS = [1440, 1280, 1024, 900, 768, 390];
// ONE_NAV_PAGES (comma list, "" = Home) narrows the pages for a local server with only some modules on.
const PAGES = process.env.ONE_NAV_PAGES !== undefined ? process.env.ONE_NAV_PAGES.split(",") : ["", "crm", "messaging", "settings"];
const LG = 1024;

test.skip(!process.env.ONE_DEMO_PASSWORD, "needs ONE_DEMO_PASSWORD (demo workspace)");
test.describe.configure({ timeout: 600_000 });

/** Visible nav/aside columns that are direct children of the shell root (the element holding the main column). */
async function shellColumns(page: Page) {
  return page.evaluate(() => {
    const root = document.getElementById("one-main")?.parentElement?.parentElement;
    if (!root) return ["no shell root"];
    return [...root.children]
      .filter((e) => /^(NAV|ASIDE)$/.test(e.tagName))
      .filter((e) => {
        const r = e.getBoundingClientRect();
        const s = getComputedStyle(e);
        return r.width > 0 && r.height > 0 && s.display !== "none" && s.visibility !== "hidden";
      })
      .map((e) => `${e.tagName.toLowerCase()}[${e.getAttribute("data-testid") ?? e.getAttribute("aria-label")}] w=${Math.round(e.getBoundingClientRect().width)}`);
  });
}

/** Shell columns present in the server-rendered HTML (before any script runs). */
async function serverColumns(page: Page, path: string) {
  const html = await (await page.request.get(path)).text();
  return { rail: html.split('data-testid="shell-rail"').length - 1, sidebar: html.split('data-testid="shell-sidebar"').length - 1 };
}

async function check(page: Page, label: string, width: number, problems: string[]) {
  const cols = await shellColumns(page);
  const want = width >= LG ? 1 : 0;
  if (cols.length !== want) problems.push(`${label}@${width}: ${cols.length} nav columns (want ${want}): ${cols.join(", ")}`);
  if (width < LG && !(await page.getByRole("button", { name: /open menu/i }).isVisible())) problems.push(`${label}@${width}: no menu button`);
  return cols;
}

test("exactly one desktop nav column at every width, page and sidebar state", async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  await signIn(page, "demo-owner@example.com", process.env.ONE_DEMO_PASSWORD!);
  const problems: string[] = [];

  for (const state of ["expanded", "collapsed"] as const) {
    if (state === "collapsed") {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto("/w/demo");
      await page.getByRole("button", { name: "Hide sidebar" }).click();
      await page.waitForTimeout(200);
      const after = await check(page, "after-toggle", 1440, problems);
      if (!after.some((c) => c.includes("shell-rail"))) problems.push(`after-toggle: rail not shown (${after.join(", ")})`);
    }
    for (const w of WIDTHS) {
      await page.setViewportSize({ width: w, height: 900 });
      for (const p of PAGES) {
        const path = `/w/demo${p ? `/${p}` : ""}`;
        await page.goto(path);
        // Not networkidle: Chat keeps a long poll open, so the network never goes idle there.
        await page.locator("#one-main").waitFor();
        await page.waitForTimeout(300);
        const label = `${state}/${p || "home"}`;
        await check(page, label, w, problems);
        if (w === 1440 || w === 1024 || w === 390) await page.screenshot({ path: `${DIR}/${state}_${w}_${p || "home"}.png` });
      }
    }
    // Server HTML holds exactly the saved column, so a reload never flashes the other one.
    const srv = await serverColumns(page, "/w/demo/settings"); // core page: exists with any set of apps on
    const ok = state === "expanded" ? srv.sidebar === 1 && srv.rail === 0 : srv.rail === 1 && srv.sidebar === 0;
    if (!ok) problems.push(`server HTML (${state}): rail=${srv.rail} sidebar=${srv.sidebar}`);
  }

  // Back to expanded for the next run (state is per browser, but keep the demo user's session tidy).
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/w/demo");
  await page.getByRole("button", { name: "Show sidebar" }).first().click();
  await page.waitForTimeout(200);
  if (!(await page.getByTestId("shell-sidebar").isVisible())) problems.push("after Show sidebar: expanded sidebar not shown");
  await ctx.close();
  expect(problems, problems.join("\n")).toEqual([]);
});
