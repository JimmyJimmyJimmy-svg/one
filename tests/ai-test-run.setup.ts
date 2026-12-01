/**
 * Playwright global setup: every suite run against a server with dev tools
 * opens a test run. A regular run makes no live AI calls (the server answers as if it had no AI key); a live run
 * (ONE_AI_LIVE) may, within the tests' share of the daily allowance (half), so the rest stays for people. Ends the run on teardown; an aborted run expires by itself (90 min, ONE_AI_TEST_RUN_MINUTES).
 * Live AI runs (ONE_AI_LIVE) refuse to start without one. Checkers outside Playwright: scripts/ai-test-run.mjs.
 */
export default async function globalSetup() {
  const base = process.env.ONE_E2E_URL || "http://localhost:3177";
  const secret = process.env.CRON_SECRET;
  const live = !!process.env.ONE_AI_LIVE;
  const headers: Record<string, string> = { "content-type": "application/json", ...(secret ? { authorization: `Bearer ${secret}` } : {}),
    ...(process.env.VERCEL_BYPASS ? { "x-one-access": process.env.VERCEL_BYPASS } : {}) };
  const fail = (why: string) => {
    if (live) throw new Error(`ONE_AI_LIVE run without a test run (${why}): it would spend the people's share of the AI allowance.`);
    console.warn(`[ai-test-run] not opened (${why}); fine for servers without a live AI key.`);
  };
  if (!secret) { fail("no CRON_SECRET"); return; }
  const label = `${live ? "live " : ""}playwright ${process.argv.slice(2).join(" ").slice(0, 80)}`.trim();
  let id: string | undefined;
  try {
    const r = await fetch(`${base}/api/core/dev/test-run`, { method: "POST", headers, body: JSON.stringify({ action: "start", label, live, minutes: Number(process.env.ONE_AI_TEST_RUN_MINUTES || 90) }) });
    if (!r.ok) { fail(`HTTP ${r.status}`); return; }
    id = ((await r.json()) as { id: string }).id;
  } catch (e) { fail((e as Error).message); return; }
  console.log(`[ai-test-run] open ${id} (${label})`);
  return async () => {
    await fetch(`${base}/api/core/dev/test-run`, { method: "POST", headers, body: JSON.stringify({ action: "end", id }) }).catch(() => {});
  };
}
