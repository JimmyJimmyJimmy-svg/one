import type { Page } from "@playwright/test";

/**
 * Send feedback measured inside the page (core 11:40Z): Enter keydown (capture phase) to the moment a node with the
 * message text is in the DOM, both on performance.now(). Spec-side Date.now() around press + toBeVisible adds
 * Playwright round trips and expect polling (83-162 ms for sends the page showed in ~27 ms).
 * Call armSend before pressing Enter, sendMs after the text is visible.
 */
export async function armSend(page: Page, text: string) {
  await page.evaluate((txt) => {
    const w = window as unknown as { __sendT: number | null; __sendD: number | null };
    w.__sendT = null; w.__sendD = null;
    document.addEventListener("keydown", (e) => { if (e.key === "Enter") w.__sendT = performance.now(); }, { capture: true, once: true });
    const seen = () => Array.from(document.querySelectorAll("p, li, div, span")).some((n) => n.childElementCount === 0 && n.textContent?.trim() === txt);
    const mo = new MutationObserver(() => { if (w.__sendT !== null && w.__sendD === null && seen()) { w.__sendD = performance.now(); mo.disconnect(); } });
    mo.observe(document.body, { subtree: true, childList: true, characterData: true });
  }, text);
}

export async function sendMs(page: Page): Promise<number> {
  const v = await page.evaluate(() => { const w = window as unknown as { __sendT: number | null; __sendD: number | null }; return w.__sendT !== null && w.__sendD !== null ? Math.round(w.__sendD - w.__sendT) : null; });
  if (v === null) throw new Error("send probe: keydown or message node not seen in the page");
  return v;
}
