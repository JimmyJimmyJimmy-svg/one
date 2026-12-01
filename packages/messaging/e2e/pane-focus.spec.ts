import { test, expect, type Page } from "@playwright/test";
import { signUpWithWorkspace } from "../../../tests/helpers";

/**
 * K16 (parent 2026-11-30 01:58Z): the chat panel puts focus in "Jump to…" on open (fine pointer), but shows the
 * focus ring only when the panel was opened from the keyboard. A mouse open: focused, no ring until a key press.
 */
test.setTimeout(180_000);
const panel = (p: Page) => p.getByRole("region", { name: "Chat panel" });
// Ring visible = an outline that is drawn: not "none", width > 0, colour not fully transparent (Tailwind 3
// outline-none is "2px solid transparent", so the style alone says nothing).
const ring = (p: Page) => panel(p).getByPlaceholder("Jump to…").evaluate((el) => {
  const cs = getComputedStyle(el);
  const alpha = cs.outlineColor === "transparent" ? 0 : Number(/rgba\([^)]*,\s*([\d.]+)\)/.exec(cs.outlineColor)?.[1] ?? 1);
  return { focused: document.activeElement === el, ring: cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) > 0 && alpha > 0 };
});

test("chat panel: Jump to… focused on open, ring only for keyboard opens", async ({ page }) => {
  const { slug } = await signUpWithWorkspace(page, { apps: ["messaging"] });
  await page.goto(`/w/${slug}/messaging/pane-preview`);
  const opener = page.getByRole("button", { name: "Open chat panel" });

  // Mouse open: focus in the field, no ring.
  await opener.click();
  const field = panel(page).getByPlaceholder("Jump to…");
  await expect(field).toBeFocused();
  expect(await ring(page)).toEqual({ focused: true, ring: false });
  // First key press brings the ring back (and typing still works).
  await page.keyboard.type("gen");
  await expect(field).toHaveValue("gen");
  expect(await ring(page)).toEqual({ focused: true, ring: true });

  // Keyboard open: ring shown at once.
  await page.reload();
  await opener.focus();
  await page.keyboard.press("Enter");
  await expect(panel(page).getByPlaceholder("Jump to…")).toBeFocused();
  expect(await ring(page)).toEqual({ focused: true, ring: true });
});
