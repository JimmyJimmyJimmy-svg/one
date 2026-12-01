import { test, expect } from "@playwright/test";
import { signUpWithWorkspace } from "../../../tests/helpers";

// Perf probe: workspace with CRM only; the server logs "[timing] createWorkspace onActivate crm" when ONE_TIMING=1.
// Skipped unless CRM_PERF is set (run under devslot with the DB behind a latency proxy).
test.skip(!process.env.CRM_PERF, "perf probe");
test("crm activation (timing in server log)", async ({ browser }) => {
  for (let i = 0; i < 3; i++) {
    const p = await browser.newPage();
    const s = await signUpWithWorkspace(p, { apps: ["crm"] });
    console.log(`[probe] createMs=${s.createMs}`);
    expect(s.slug).toBeTruthy();
    await p.close();
  }
});
