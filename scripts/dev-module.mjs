#!/usr/bin/env node
// Start the shell dev server for one module with its own build cache: `npx pnpm dev:module erp`.
// Ports follow packages/contract/CONTRACT.md §6. Stop it when you are not testing.
// `--only` stubs every other module (ONE_STUB_MODULES) so their work in progress can't break your server:
//   npx pnpm dev:module erp --only        (core: `dev:module core --only` = shell with no modules)
import { spawn } from "node:child_process";
import path from "node:path";
const PORTS = { core: 3177, crm: 3178, erp: 3179, marketing: 3180, messaging: 3181, integrations: 3182 };
const id = process.argv[2];
const only = process.argv.includes("--only");
const stub = ["crm", "erp", "marketing", "messaging", "integrations"].filter((m) => m !== id).join(",");
if (!(id in PORTS)) { console.error(`usage: dev-module <${Object.keys(PORTS).join("|")}>`); process.exit(2); }
const web = path.join(import.meta.dirname, "..", "apps", "web");
const child = spawn("npx", ["next", "dev", "-p", String(PORTS[id]), "-H", "127.0.0.1"], {
  cwd: web, stdio: "inherit", env: { ...process.env, ONE_DIST_DIR: `.next-${id}`, ...(only ? { ONE_STUB_MODULES: stub } : {}), ...(id === "integrations" ? { ONE_INTEGRATIONS: "1" } : {}) },
});
child.on("exit", (c) => process.exit(c ?? 0));
