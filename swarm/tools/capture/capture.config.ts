// Playwright config for the design inventory only (kept apart from the app's suites so a normal test run never
// captures). Base URL: INV_BASE_URL, else ONE_E2E_URL, else http://localhost:3000. Run from the repo root:
//   npx playwright test -c swarm/tools/capture/capture.config.ts
import { defineConfig } from "@playwright/test";
import os from "node:os";
import path from "node:path";

export default defineConfig({
  testDir: __dirname,
  testMatch: ["auth-setup.spec.ts", "capture.spec.ts"],
  outputDir: path.join(os.tmpdir(), "one-capture-pw"),
  workers: 1,
  retries: 0,
  reporter: [["line"]],
  use: { baseURL: process.env.INV_BASE_URL || process.env.ONE_E2E_URL || "http://localhost:3000", navigationTimeout: 60_000, actionTimeout: 30_000 },
});
