#!/usr/bin/env node
// Seed the demo workspace on a running One server (local or staging):
//   ONE_SEED_URL=https://... node scripts/seed.mjs
// Needs CRON_SECRET (same as the server) and ONE_DEMO_PASSWORD (>=12 chars). Prints no secrets.
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnv } from "./env.mjs";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
loadEnv(join(root, "apps", "web")); // apps/web/.env.local
const url = (process.env.ONE_SEED_URL || "http://localhost:3177").replace(/\/$/, "");
const headers = { authorization: `Bearer ${process.env.CRON_SECRET}`, "content-type": "application/json" };
if (process.env.VERCEL_BYPASS) headers["x-vercel-protection-bypass"] = process.env.VERCEL_BYPASS;
const res = await fetch(`${url}/api/core/dev/seed`, { method: "POST", headers, body: JSON.stringify({ password: process.env.ONE_DEMO_PASSWORD }) });
console.log(res.status, await res.text());
process.exit(res.ok ? 0 : 1);
