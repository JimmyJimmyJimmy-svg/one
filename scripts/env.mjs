// Loads env for local scripts without printing secrets. Precedence: process env > <dir>/.env.local >
// <dir>/apps/web/.env.local (the app's own env file). Values already set in the process environment always win.
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

export function loadEnv(root) {
  for (const p of [join(root, ".env.local"), join(root, "apps", "web", ".env.local")]) {
    if (!existsSync(p)) continue;
    for (const line of readFileSync(p, "utf8").split("\n")) {
      const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (!m || process.env[m[1]] !== undefined) continue;
      process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, "");
    }
  }
}

// Optional hosted-Postgres fallback (Supabase pooler) when no database URL is set: needs SUPABASE_PROJECT_REF +
// SUPABASE_DB_PASS; SUPABASE_POOLER_HOST selects your project's region. Self-hosters set ONE_DATABASE_URL instead.
function base(port) {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const pass = process.env.SUPABASE_DB_PASS;
  if (!ref || !pass) throw new Error("No database configured: set ONE_MIGRATION_URL / ONE_DATABASE_URL (or SUPABASE_PROJECT_REF + SUPABASE_DB_PASS)");
  const host = process.env.SUPABASE_POOLER_HOST || "aws-0-us-east-1.pooler.supabase.com";
  return `postgres://postgres.${ref}:${encodeURIComponent(pass)}@${host}:${port}/postgres`;
}
/** Migrations and DDL: ONE_MIGRATION_URL, else the session-mode pooler. */
export const migrationUrl = () => process.env.ONE_MIGRATION_URL || base(5432);
/** App runtime: ONE_DATABASE_URL, else the transaction-mode pooler (prepare:false). */
export const appUrl = () => process.env.ONE_DATABASE_URL || base(6543);
