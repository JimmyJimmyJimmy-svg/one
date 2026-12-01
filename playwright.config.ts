import { defineConfig, devices } from "@playwright/test";
import os from "node:os";
import path from "node:path";

// Per-run output dir: a shared test-results/ is wiped by any other suite starting in one/ (ENOENT on traces).
// Set once in the runner process; workers inherit it, so all of a run's artifacts land in one place.
process.env.ONE_PW_OUT ??= path.join(os.tmpdir(), "one-pw", `${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}`);

export default defineConfig({
  testDir: ".",
  outputDir: process.env.ONE_PW_OUT,
  testMatch: ["tests/**/*.spec.ts", "packages/*/e2e/**/*.spec.ts"],
  // AI calls during a suite use the tests' share of the daily allowance.
  globalSetup: "./tests/ai-test-run.setup.ts",
  // A cold dev server compiles a route or server action on first hit (20-40 s on a small box).
  // Generous ceilings locally; warmUp() in tests/helpers.ts pre-compiles routes before timing-sensitive steps.
  timeout: 120_000,
  expect: { timeout: 15_000 },
  retries: 0,
  reporter: [["list"], ["./tests/workspace-cleanup-reporter.ts"]],
  use: {
    baseURL: process.env.ONE_E2E_URL || "http://localhost:3177",
    navigationTimeout: 60_000,
    actionTimeout: 30_000,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    extraHTTPHeaders: process.env.VERCEL_BYPASS ? { "x-vercel-protection-bypass": process.env.VERCEL_BYPASS, "x-vercel-set-bypass-cookie": "true" } : {},
  },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } }, grepInvert: /@mobile/ },
    { name: "mobile", use: { ...devices["Pixel 7"] }, grep: /@mobile/ },
  ],
});
