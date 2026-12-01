/**
 * Operations design capture (input for a design review). Demo workspace (seeded), every main Operations screen plus one
 * detail and one form, at 1440 / 768 / 390, full-page. Asserts no sideways page scroll and that the primary action
 * of each list screen is visible in the first viewport. Opt-in: ONE_DESIGN_CAPTURE=1 + ONE_DEMO_PASSWORD.
 * Output: ONE_SHOTS_DIR (default test-results/erp-design).
 */
import { expect, test } from "@playwright/test";
import { signIn } from "../../../tests/helpers";

const DIR = process.env.ONE_SHOTS_DIR ?? "test-results/erp-design";
const VIEWS = [
  { name: "d", width: 1440, height: 900 },
  { name: "t", width: 768, height: 1024 },
  { name: "m", width: 390, height: 844 },
];
const PAGES: { path: string; label: string; cta?: RegExp }[] = [
  { path: "", label: "home" },
  { path: "erp", label: "overview", cta: /New invoice/ },
  { path: "erp/invoices", label: "invoices", cta: /New invoice/ },
  { path: "erp/invoices/new", label: "invoice-new" },
  { path: "erp/expenses", label: "expenses", cta: /New expense/ },
  { path: "erp/bank", label: "bank" },
  { path: "erp/reports", label: "reports" },
  { path: "erp/reports/profit-and-loss", label: "pnl" },
  { path: "erp/inventory", label: "inventory" },
  { path: "erp/people", label: "people" },
  { path: "erp/payroll", label: "payroll" },
  { path: "erp/settings/tax", label: "settings-tax" },
];

test.skip(!process.env.ONE_DESIGN_CAPTURE || !process.env.ONE_DEMO_PASSWORD, "opt-in: ONE_DESIGN_CAPTURE=1 + ONE_DEMO_PASSWORD");
test.describe.configure({ timeout: 900_000 });

for (const v of VIEWS) {
  test(`operations design capture @ ${v.width}`, async ({ browser }) => {
    const ctx = await browser.newContext({ viewport: { width: v.width, height: v.height }, hasTouch: v.name !== "d", isMobile: v.name === "m" });
    const page = await ctx.newPage();
    await signIn(page, "demo-owner@example.com", process.env.ONE_DEMO_PASSWORD!);
    const problems: string[] = [];
    const pages = [...PAGES];
    for (let k = 0; k < pages.length; k++) {
      const p = pages[k]!;
      const res = await page.goto(`/w/demo/${p.path}`);
      await page.waitForLoadState("networkidle").catch(() => undefined);
      if (!res || res.status() >= 400) problems.push(`${p.label}@${v.width}: HTTP ${res?.status()}`);
      if (await page.getByText(/Application error|server-side exception/).count()) problems.push(`${p.label}@${v.width}: application error`);
      // Sideways scroll anywhere: the document, the shell's <main> scroller, or any element poking past the viewport.
      const overflow = await page.evaluate(() => {
        const m = document.querySelector("main");
        const clipped = (e: HTMLElement) => { for (let a = e.parentElement; a && a !== m; a = a.parentElement) if (/(auto|scroll|hidden|clip)/.test(getComputedStyle(a).overflowX)) return true; return false; };
        const wide = [...document.querySelectorAll<HTMLElement>("main *")].filter((e) => !clipped(e)).reduce((w, e) => Math.max(w, e.getBoundingClientRect().right), 0);
        return Math.max(document.documentElement.scrollWidth - document.documentElement.clientWidth, m ? m.scrollWidth - m.clientWidth : 0, Math.ceil(wide - window.innerWidth));
      });
      if (overflow > 1) problems.push(`${p.label}@${v.width}: page scrolls sideways by ${overflow}px`);
      if (p.cta) {
        const cta = page.getByRole("link", { name: p.cta }).or(page.getByRole("button", { name: p.cta })).first();
        const box = await cta.boundingBox().catch(() => null);
        if (!box || box.y + box.height > v.height) problems.push(`${p.label}@${v.width}: primary action not in first viewport`);
      }
      // The shell scrolls inside <main>, so fullPage alone stops at the viewport: unclamp the scroller for the shot.
      // Vercel's preview toolbar (staging only, shadow DOM) is not product UI: hide it.
      await page.addStyleTag({ content: "vercel-live-feedback{display:none!important}" }).catch(() => undefined);
      await page.evaluate(() => {
        for (const el of [document.documentElement, document.body, ...document.querySelectorAll<HTMLElement>("body *")]) {
          const cs = getComputedStyle(el);
          if (/(auto|scroll)/.test(cs.overflowY) && el.scrollHeight > el.clientHeight + 2) {
            for (let a: HTMLElement | null = el; a; a = a.parentElement) { a.style.height = "auto"; a.style.maxHeight = "none"; a.style.overflow = "visible"; }
          }
        }
      });
      await page.screenshot({ path: `${DIR}/${v.name}_${p.label}.png`, fullPage: true });
      if (p.label === "invoices") {
        // add the first invoice detail to the tour
        const href = await page.locator('a[href*="/erp/invoices/"]').filter({ hasText: /INV-/ }).first().getAttribute("href").catch(() => null);
        if (href) pages.splice(k + 2, 0, { path: href.replace(/^\/w\/demo\//, ""), label: "invoice-detail" });
      }
    }
    await ctx.close();
    expect(problems, problems.join("\n")).toEqual([]);
  });
}
