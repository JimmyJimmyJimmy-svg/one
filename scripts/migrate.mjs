#!/usr/bin/env node
// One migrations runner + table hardening gate.
//   node scripts/migrate.mjs              apply pending migrations, then run the hardening self-test
//   node scripts/migrate.mjs --check-only only run the lint + self-test
//   node scripts/migrate.mjs --only core   apply only core's pending files (others untouched)
//   node scripts/migrate.mjs --only crm --upto 0008_x.sql   apply crm's pending files up to that one
// Order: packages/core/migrations first, then every other packages/<module>/migrations in name order.
// Applied files are immutable (sha256 recorded); edit = new file.
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { loadEnv, migrationUrl } from "./env.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
loadEnv(root);
const checkOnly = process.argv.includes("--check-only");
// --only <pkg>[,<pkg>]: apply only these packages' pending files (a full run in a shared tree would also apply other
// modules' in-progress migrations, freezing them by checksum). Lint + self-test still cover all.
const onlyArg = process.argv.indexOf("--only");
const only = onlyArg >= 0 ? new Set((process.argv[onlyArg + 1] ?? "").split(",").filter(Boolean)) : null;
if (only && !only.size) { console.error("--only needs a package list, e.g. --only core"); process.exit(2); }
// --upto <file>: with --only, apply files up to and including this name (a module declared exactly that one ready).
const uptoArg = process.argv.indexOf("--upto");
const upto = uptoArg >= 0 ? process.argv[uptoArg + 1] ?? "" : null;
if (upto !== null && !only) { console.error("--upto needs --only <pkg>"); process.exit(2); }
// Protected DB gate: databases named in ONE_PROTECTED_DBS (comma list; default none) change only through your deploy
// script, which sets ONE_DEPLOY_MIGRATE=1.
try {
  const db = new URL(migrationUrl()).pathname.replace(/^\//, "");
  const protectedDbs = (process.env.ONE_PROTECTED_DBS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (protectedDbs.includes(db) && process.env.ONE_DEPLOY_MIGRATE !== "1") {
    console.error(`Refused: ${db} is a protected database (ONE_PROTECTED_DBS). It changes only through your deploy script. Point ONE_MIGRATION_URL at the dev database.`);
    process.exit(4);
  }
} catch (e) { if (e?.code === "ERR_INVALID_URL") throw e; }

function modulesWithMigrations() {
  const pk = join(root, "packages");
  const names = readdirSync(pk).filter((d) => existsSync(join(pk, d, "migrations")));
  names.sort((a, b) => (a === "core" ? -1 : b === "core" ? 1 : a.localeCompare(b)));
  return names.map((m) => ({
    module: m,
    files: readdirSync(join(pk, m, "migrations")).filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f)).sort()
      .map((f) => ({ name: f, sql: readFileSync(join(pk, m, "migrations", f), "utf8") })),
  }));
}

// Lint gate: each CREATE TABLE must be hardened in the same file.
function lint(module, file) {
  const errs = [];
  const re = /create\s+table\s+(?:if\s+not\s+exists\s+)?([a-z0-9_]+)\.([a-z0-9_]+)/gi;
  for (const m of file.sql.matchAll(re)) {
    const [, schema, table] = m;
    const expectSchema = module === "core" ? "one" : `one_${module.replace(/-/g, "_")}`;
    if (schema !== expectSchema) errs.push(`${module}/${file.name}: table ${schema}.${table} outside schema ${expectSchema}`);
    const hardened =
      new RegExp(`one\\.harden\\(\\s*'${schema}'\\s*,\\s*'${table}'\\s*\\)`).test(file.sql) ||
      new RegExp(`'${table}'`).test(file.sql.split(/one\.harden\(\s*'one'\s*,\s*t\s*\)/)[1] ?? "") ||
      new RegExp(`alter\\s+table\\s+${schema}\\.${table}\\s+enable\\s+row\\s+level\\s+security`, "i").test(file.sql) ||
      new RegExp(`array\\[[^\\]]*'${table}'`, "i").test(file.sql);
    if (!hardened) errs.push(`${module}/${file.name}: ${schema}.${table} created without one.harden() / RLS`);
  }
  if (/grant\s+[^;]*\bto\s+(anon|authenticated|public)\b/i.test(file.sql)) errs.push(`${module}/${file.name}: grants to anon/authenticated/public are forbidden`);
  if (/security\s+definer/i.test(file.sql) && !/auth\.role\(\)\s*=\s*'anon'/i.test(file.sql))
    errs.push(`${module}/${file.name}: SECURITY DEFINER without anon guard`);
  return errs;
}

async function selfTest(sql) {
  const rows = await sql`
    select n.nspname as schema, c.relname as table, c.relrowsecurity as rls,
      (select count(*)::int from pg_policy p where p.polrelid = c.oid) as policies,
      has_table_privilege('anon', c.oid, 'select,insert,update,delete') as anon_priv,
      has_table_privilege('authenticated', c.oid, 'select,insert,update,delete') as auth_priv
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where c.relkind in ('r','p') and (n.nspname = 'one' or n.nspname like 'one\\_%')`;
  const bad = rows.filter((r) => !r.rls || r.policies < 1 || r.anon_priv || r.auth_priv);
  // Behavioural probe: anon must not read any one* table.
  const probeFails = [];
  for (const r of rows) {
    try {
      await sql.begin(async (tx) => {
        await tx`set local role anon`;
        await tx.unsafe(`select 1 from "${r.schema}"."${r.table}" limit 1`);
        probeFails.push(`${r.schema}.${r.table}`);
        throw new Error("rollback");
      });
    } catch (e) {
      if (!/permission denied|rollback/.test(String(e.message))) probeFails.push(`${r.schema}.${r.table}: ${e.message}`);
    }
  }
  const exposed = await sql`select coalesce(current_setting('pgrst.db_schemas', true), '') as s`;
  return { tables: rows.length, bad, probeFails, pgrst: exposed[0].s };
}

const sql = postgres(migrationUrl(), { ssl: process.env.ONE_DB_SSL === "disable" ? false : "require", max: 1, onnotice: () => {} });
try {
  const mods = modulesWithMigrations();
  const lintErrs = mods.flatMap((m) => m.files.flatMap((f) => lint(m.module, f)));
  if (lintErrs.length) {
    console.error("LINT FAILED (table hardening):\n  " + lintErrs.join("\n  "));
    process.exit(2);
  }
  if (!checkOnly) {
    const hasTable = (await sql`select to_regclass('one.schema_migrations') as t`)[0].t;
    const applied = new Map();
    if (hasTable) for (const r of await sql`select module, name, sha256 from one.schema_migrations`) applied.set(`${r.module}/${r.name}`, r.sha256);
    for (const m of mods) {
      if (only && !only.has(m.module)) continue;
      for (const f of m.files) {
        if (upto !== null && f.name > upto) continue;
        const sha = createHash("sha256").update(f.sql).digest("hex");
        const prev = applied.get(`${m.module}/${f.name}`);
        if (prev) {
          if (prev !== sha) { console.error(`IMMUTABLE: ${m.module}/${f.name} changed after apply. Add a new migration.`); process.exit(3); }
          continue;
        }
        await sql.begin(async (tx) => {
          await tx.unsafe(f.sql);
          await tx`insert into one.schema_migrations (module, name, sha256) values (${m.module}, ${f.name}, ${sha})`;
        });
        console.log(`applied ${m.module}/${f.name}`);
      }
    }
  }
  const t = await selfTest(sql);
  if (t.bad.length || t.probeFails.length) {
    console.error("SELF-TEST FAILED (table hardening):", JSON.stringify({ bad: t.bad, probeFails: t.probeFails }, null, 2));
    process.exit(4);
  }
  if (/\bone/.test(t.pgrst)) { console.error(`SELF-TEST FAILED: one schema exposed to PostgREST (${t.pgrst})`); process.exit(5); }
  console.log(`hardening self-test OK: ${t.tables} tables, all RLS + policy, anon/authenticated denied`);
} finally {
  await sql.end();
}
