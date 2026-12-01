/**
 * Rule: "Sidebar nav items change positions when expanded and when collapsed -- this is disorienting.
 * Hide / show sidebar should remain at the top." Rule: every sidebar row (data-nav-slot) exists in both states, in the
 * same order, at the same vertical position (+-1 px); the hide/show control is the first row at the top in both.
 * Checked at 1440 and 1024 on Home, an app page with nested pages (CRM) and Settings. Own workspace (no demo login).
 */
import { expect, test, type Page } from "@playwright/test";
import { signUpWithWorkspace } from "./helpers";

type Slot = { slot: string; y: number; h: number };

async function slots(page: Page): Promise<Slot[]> {
  const col = page.locator('[data-testid="shell-sidebar"],[data-testid="shell-rail"]').first();
  await col.waitFor();
  return col.evaluate((el) =>
    [...el.querySelectorAll<HTMLElement>("[data-nav-slot]")].map((n) => {
      const r = n.getBoundingClientRect();
      return { slot: n.dataset.navSlot!, y: Math.round(r.top), h: Math.round(r.height) };
    }),
  );
}

async function setState(page: Page, state: "expanded" | "collapsed") {
  const isCollapsed = (await page.getByTestId("shell-rail").count()) > 0;
  if ((state === "collapsed") !== isCollapsed) {
    await page.getByRole("button", { name: state === "collapsed" ? "Hide sidebar" : "Show sidebar" }).click();
    await page.getByTestId(state === "collapsed" ? "shell-rail" : "shell-sidebar").waitFor();
  }
  await page.waitForTimeout(150);
}

test("sidebar rows keep order and position when the sidebar is hidden or shown", async ({ page }) => {
  test.setTimeout(180_000);
  const { slug } = await signUpWithWorkspace(page, { apps: ["crm"] });
  const problems: string[] = [];
  for (const width of [1440, 1024]) {
    await page.setViewportSize({ width, height: 900 });
    for (const p of ["", "/crm", "/settings"]) {
      const path = `/w/${slug}${p}`;
      const got: Record<string, Slot[]> = {};
      for (const state of ["expanded", "collapsed"] as const) {
        await page.goto(path);
        await setState(page, state);
        got[state] = await slots(page);
        if (process.env.ONE_SHOTS_DIR && width === 1440) await page.screenshot({ path: `${process.env.ONE_SHOTS_DIR}/nav_${state}${p.replace("/", "_") || "_home"}.png` });
      }
      const label = `${width}${p || "/home"}`;
      const e = got.expanded!, c = got.collapsed!;
      if (e.length < 5) problems.push(`${label}: only ${e.length} slots`);
      if (e[0]?.slot !== "toggle" || c[0]?.slot !== "toggle") problems.push(`${label}: toggle not first (${e[0]?.slot}/${c[0]?.slot})`);
      if (e[0] && e[0].y > 20) problems.push(`${label}: toggle not at the top (y=${e[0].y})`);
      const eo = e.map((s) => s.slot).join(","), co = c.map((s) => s.slot).join(",");
      if (eo !== co) problems.push(`${label}: order differs\n  expanded  ${eo}\n  collapsed ${co}`);
      for (const s of e) {
        const o = c.find((x) => x.slot === s.slot);
        if (o && (Math.abs(o.y - s.y) > 1 || Math.abs(o.h - s.h) > 1)) problems.push(`${label}: ${s.slot} y ${s.y}->${o.y} h ${s.h}->${o.h}`);
      }
      if (p === "/crm" && !e.some((s) => s.slot.startsWith("page:"))) problems.push(`${label}: CRM pages not nested in the sidebar`);
    }
  }
  await setState(page, "expanded");
  expect(problems, problems.join("\n")).toEqual([]);
});
