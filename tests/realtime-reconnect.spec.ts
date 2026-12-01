import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { signUpWithWorkspace } from "./helpers";

/**
 * Realtime survives a server restart (VPS staging WebSocket bridge, apps/web/server-ws.mjs). The page stays open while
 * the server restarts and nothing happens for 20 s; then a message posted elsewhere must still arrive live (<= 3 s).
 * Before the 10:50Z fix a resumed socket waited for an 8 s long poll before "hello", the client gave up at 4 s, and
 * after 3 tries fell back to SSE, which the tunnel holds back.
 * Runs only where the test can restart the server: ONE_E2E_SERVER_PIDFILE=/tmp/one-staging/server.pid (the staging
 * server loop restarts it), with --workers=1 (parallel copies kill the same server). Never on shared dev servers.
 */
const PIDFILE = process.env.ONE_E2E_SERVER_PIDFILE;
test.skip(!PIDFILE, "needs ONE_E2E_SERVER_PIDFILE (a server this test may restart)");
test.setTimeout(180_000);

test("realtime: a message arrives live after the server restarts", async ({ page, browser }) => {
  const { slug } = await signUpWithWorkspace(page, { apps: ["messaging"] });
  await page.goto(`/w/${slug}/messaging`);
  const nav = page.getByRole("navigation", { name: "Conversations" });
  const general = (await nav.getByRole("link", { name: /general/ }).first().getAttribute("href"))!;
  const channelId = general.split("/c/")[1]!;
  await page.goto(general);
  const post = async (body: string) => {
    const other = await browser.newContext({ storageState: await page.context().storageState() });
    const r = await other.request.post(`/api/w/${slug}/messaging/channels/${channelId}/messages`, { data: { body }, headers: process.env.VERCEL_BYPASS ? { "x-vercel-protection-bypass": process.env.VERCEL_BYPASS } : {} });
    expect(r.ok()).toBeTruthy();
    await other.close();
  };
  // Live before the restart.
  await page.waitForTimeout(1500);
  await post("before restart");
  await expect(page.getByRole("log").getByText("before restart")).toBeVisible({ timeout: 3000 });
  const transport = () => page.evaluate(() => document.documentElement.dataset.oneRealtime ?? "");
  const before = await transport();

  const pid = Number(readFileSync(PIDFILE!, "utf8").trim());
  process.kill(pid, "SIGTERM");
  // Server back (the loop restarts it), then a quiet spell long enough for several reconnect attempts.
  await expect.poll(async () => (await page.request.get("/api/health").catch(() => null))?.status() ?? 0, { timeout: 60_000, intervals: [1000] }).toBe(200);
  await page.waitForTimeout(20_000);

  const s = Date.now();
  await post("after restart");
  await expect(page.getByRole("log").getByText("after restart")).toBeVisible({ timeout: 3000 });
  const after = await transport();
  console.log(`RECONNECT ${JSON.stringify({ live_after_restart_ms: Date.now() - s, transport_before: before, transport_after: after })}`);
  // Builds with the WebSocket transport must be back on it, not degraded to polling.
  if (before === "ws") expect(after, "back on the WebSocket after the restart").toBe("ws");
});
