#!/usr/bin/env node
// Open/end a test run for AI calls made outside Playwright (reviewers, ad-hoc scripts):
//   node scripts/ai-test-run.mjs start [label] [minutes] [live]   -> prints the run id ("live" = real AI calls, test share)
//   node scripts/ai-test-run.mjs end <id>
// Env: ONE_E2E_URL, CRON_SECRET, VERCEL_BYPASS (access code). While open, AI calls use the tests' share of the day.
const [, , action, a, b] = process.argv; // start <label> <minutes> [live]
const base = process.env.ONE_E2E_URL || "http://localhost:3177";
const headers = { "content-type": "application/json", authorization: `Bearer ${process.env.CRON_SECRET ?? ""}`,
  ...(process.env.VERCEL_BYPASS ? { "x-one-access": process.env.VERCEL_BYPASS } : {}) };
const body = action === "start" ? { action, label: a || "checker", minutes: Number(b || 90), live: process.argv[5] === "live" } : action === "end" ? { action, id: a } : null;
if (!body) { console.error("usage: ai-test-run.mjs start [label] [minutes] | end <id>"); process.exit(2); }
const r = await fetch(`${base}/api/core/dev/test-run`, { method: "POST", headers, body: JSON.stringify(body) });
if (!r.ok) { console.error(`HTTP ${r.status}`); process.exit(1); }
const j = await r.json();
console.log(action === "start" ? j.id : JSON.stringify(j));
