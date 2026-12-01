import type { Page } from "@playwright/test";

/**
 * Staging-like connection for the switch specs (W2_FIX_5): on the staging tunnel every page and API request took
 * ~100 ms+ each way and responses arrived whole (buffered), and that is when a late, abandoned channel switch replaced
 * the screen. Locally the server answers in a few ms and streams, so the race never showed. Every document/fetch
 * request here is held half the latency, fetched whole, then held the other half. ONE_E2E_LATENCY_MS (default 200
 * round trip) sets it; 0 turns it off. Register this BEFORE any per-test route; those must call route.fallback().
 */
export async function stagingLatency(page: Page) {
  const rt = Number(process.env.ONE_E2E_LATENCY_MS ?? 200);
  if (!rt) return;
  const half = rt / 2;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  await page.route(() => true, async (route) => {
    const type = route.request().resourceType();
    if (type !== "document" && type !== "fetch" && type !== "xhr") return route.fallback();
    await sleep(half);
    const res = await route.fetch({ maxRedirects: 0 }).catch(() => null);
    if (!res) return route.abort().catch(() => undefined);
    const body = await res.body().catch(() => null);
    await sleep(half);
    if (body === null) return route.abort().catch(() => undefined);
    await route.fulfill({ status: res.status(), headers: res.headers(), body }).catch(() => undefined);
  });
}
