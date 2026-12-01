/**
 * W5 credential vault end to end (the real path, not a direct-call shortcut): own workspace, core's
 * dev self-test route runs every vault rule against a public echo server with dummy secrets. Needs CRON_SECRET and
 * dev tools (a server with ONE_DEV_TOOLS=true).
 */
import { expect, test } from "@playwright/test";
import { signUpWithWorkspace } from "./helpers";

test.skip(!process.env.CRON_SECRET, "needs CRON_SECRET (staging run)");

test("vault: encrypted, header-only secrets, host/module scoped, OAuth state single-use, remove destroys", async ({ page }) => {
  test.setTimeout(120_000);
  const { slug } = await signUpWithWorkspace(page, { apps: ["crm"] });
  const r = await page.request.post("/api/core/dev/vault-selftest", { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` }, data: { slug } });
  expect(r.status()).toBe(200);
  const j = await r.json();
  console.log("VAULT " + JSON.stringify(j.checks));
  expect(j.ok, JSON.stringify(j.checks, null, 1)).toBe(true);
});
