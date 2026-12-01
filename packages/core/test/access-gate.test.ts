import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { isExempt } from "../../../apps/web/lib/gate/exempt.ts";

const APP = new URL("../../../apps/web/app/", import.meta.url).pathname;

// Every page and route handler in the app router, with params filled in. Route groups "(x)" drop out.
function routes(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) routes(p, out);
    else if (/^(page|route)\.(t|j)sx?$/.test(name)) {
      const segs = relative(APP, dir).split("/").filter((s) => s && !/^\(.*\)$/.test(s) && !s.startsWith("@"));
      out.push("/" + segs.map((s) => (s.startsWith("[[...") ? "x/y" : s.startsWith("[...") ? "x/y" : s.startsWith("[") ? "acme" : s)).join("/"));
    }
  }
  return out;
}

const ALLOWED = new Set(["/api/core/cron", "/api/health", "/access-code"]);
const ALLOWED_PREFIX = ["/api/core/webhooks/", "/api/core/inbound/"];

test("access gate: every page and route outside the named exemptions needs the code", () => {
  const all = routes(APP);
  assert.ok(all.length > 20, `found ${all.length} routes`);
  const leaked = all.filter((r) => isExempt(r) && !ALLOWED.has(r) && !ALLOWED_PREFIX.some((p) => r.startsWith(p)));
  assert.deepEqual(leaked, []);
  for (const p of all.filter((r) => !r.startsWith("/api/"))) assert.equal(isExempt(p), p === "/access-code", p);
});

test("access gate: module public routes are gated except integrations hooks and test hosts", () => {
  for (const p of [
    "/api/public/acme/integrations/hooks/tok_abc123",
    "/api/public/acme/integrations/mock",
    "/api/public/acme/integrations/mock/oauth/token",
    "/api/public/acme/integrations/mock/oauth/authorize",
  ]) assert.equal(isExempt(p), true, p);
  for (const p of [
    "/api/public/acme/integrations",
    "/api/public/acme/integrations/files/1",
    "/api/public/acme/integrations/hooks",
    "/api/public/acme/integrations/hooks/",
    "/api/public/acme/integrations/hooks/a/b",
    "/api/public/acme/integrations/mockery",
    "/api/public/acme/crm/forms/1",
    "/api/public/acme/marketing/mock/oauth/token",
    "/api/public/integrations/hooks/x",
    "/w/acme/integrations",
    "/p/acme/integrations/mock",
    "/api/oauth/callback",
    "/api/core/cronx",
  ]) assert.equal(isExempt(p), false, p);
});
