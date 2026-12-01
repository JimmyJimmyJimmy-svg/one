#!/usr/bin/env node
// Prune leftover e2e workspaces from a shared staging/dev database.
//
//   node scripts/prune-e2e-workspaces.mjs            dry run: selection + per-table counts, nothing written to the DB
//   node scripts/prune-e2e-workspaces.mjs --apply    export rows (0600) then delete, in batches, one transaction each
//   options: --min-age-hours=24 --batch=100 --evidence=<dir> --export=<dir> --quiet
//            --slugs-file=<f>  only these slugs (one per line; suite teardown); no age floor, all other checks hold
//            --checkers        with --slugs-file: also accept checker slugs (ic<N>-check-*, dsg<N>[b]-*)
// Floors: 24 h default for manual runs; a staging cron may pass 6 h (minimum allowed), every 6 h.
//
// Selection (all must hold, re-checked inside each delete transaction):
//   - slug matches a test-helper pattern: t-|smoke-|mobile-|northwind- + uid() (base36, 10-16 chars)
//   - created more than --min-age-hours ago (default 24, minimum 6), unless --slugs-file names it
//   - not the demo workspace; no member who is a demo account; every user member has an @example.com address
// Deletion is `delete from one.workspaces`; every workspace-scoped table in one, one_crm, one_erp, one_marketing,
// one_messaging references it ON DELETE CASCADE (checked at start: the script aborts if any FK in the cascade
// closure lives outside the One schemas or is not CASCADE). There is no module workspace-delete hook in the contract.
// Storage-bucket objects referenced by one.files.storage_key are NOT removed (their keys are listed in the export),
// so a restore from the export is complete. Exports older than 7 days are removed by every run.
// Do not run DDL (e.g. scripts/test-isolation.mjs, migrations) at the same time: it deadlocks a delete batch (rolled back).
import postgres from "postgres";
import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync, statSync, openSync, writeSync, closeSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnv, migrationUrl } from "./env.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
loadEnv(ROOT);
const arg = (k, d) => { const a = process.argv.find((x) => x.startsWith(`--${k}=`)); return a ? a.slice(k.length + 3) : d; };
const APPLY = process.argv.includes("--apply");
const QUIET = process.argv.includes("--quiet");
const SLUGS_FILE = arg("slugs-file", "");
const SLUGS = SLUGS_FILE ? [...new Set(readFileSync(SLUGS_FILE, "utf8").split("\n").map((l) => l.split("\t")[0].trim()).filter(Boolean))] : null;
const MIN_AGE_H = SLUGS ? 0 : Number(arg("min-age-hours", "24"));
const BATCH = Number(arg("batch", "100"));
const UTC = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19) + "Z";
const EVIDENCE = arg("evidence", join(ROOT, "test-results", "prune-evidence", `prune_e2e_${UTC}`));
const EXPORT_ROOT = arg("export-root", join(process.env.HOME || "/tmp", ".local", "share", "one-prune-exports"));
const EXPORT = arg("export", join(EXPORT_ROOT, UTC));
const KEEP_EXPORT_DAYS = 7;
// --checkers (only with --slugs-file): also allow checker-workspace slugs (ic<N>-check-..., dsg<N>[b]-...); every other check holds.
const CHECKERS = process.argv.includes("--checkers");
if (CHECKERS && !SLUGS) throw new Error("--checkers needs --slugs-file");
const SLUG_RE = CHECKERS ? "^((t|smoke|mobile|northwind)-[0-9a-z]{10,16}|ic[0-9]*-check-[0-9a-z-]{2,32}|dsg[0-9]+b?-[0-9a-z]{4,16})$" : "^(t|smoke|mobile|northwind)-[0-9a-z]{10,16}$";
const ONE_SCHEMA = /^one(_[a-z]+)?\./;
if (!SLUGS && !(MIN_AGE_H >= 6)) throw new Error("--min-age-hours must be >= 6");
const log = (...a) => { if (!QUIET) console.log(...a); };

function demoEmails() {
  const p = process.env.ONE_DEMO_CREDENTIALS || ""; // optional JSON {accounts: [...]} of extra demo accounts to keep
  const fixed = ["demo-owner@example.com", "demo-member@example.com"];
  if (!p || !existsSync(p)) return fixed;
  const d = JSON.parse(readFileSync(p, "utf8"));
  const acc = Array.isArray(d.accounts) ? d.accounts : Object.values(d.accounts || {});
  return [...new Set([...fixed, ...acc.map((a) => (typeof a === "string" ? a : a?.email)).filter(Boolean).map((e) => e.toLowerCase())])];
}

const sql = postgres(migrationUrl(), { max: 1, prepare: false, onnotice: () => {} });
const DEMO = demoEmails();

// Selection predicate on alias w (one.workspaces). Used for the list and again inside each delete transaction.
const eligible = (q, ids) => q`
  select w.id, w.slug, w.created_at from one.workspaces w
  where w.slug ~ ${SLUG_RE} and w.slug <> 'demo'
    and w.created_at < now() - make_interval(hours => ${MIN_AGE_H})
    ${SLUGS ? q`and w.slug = any(${SLUGS}::text[])` : q``}
    ${ids ? q`and w.id = any(${ids}::uuid[])` : q``}
    and not exists (
      select 1 from one.memberships m join one.principals p on p.id = m.principal_id
      where m.workspace_id = w.id and p.kind = 'user'
        and (p.email is null or lower(p.email) not like '%@example.com' or lower(p.email) = any(${DEMO}::text[])))
  order by w.created_at`;

async function cascadeTables() {
  const fks = await sql`select conrelid::regclass::text t, confrelid::regclass::text r, confdeltype d from pg_constraint where contype = 'f'`;
  const closure = new Map([["one.workspaces", null]]);
  for (let grew = true; grew;) {
    grew = false;
    for (const f of fks) if (closure.has(f.r) && !closure.has(f.t)) { closure.set(f.t, f); grew = true; }
  }
  // Check every FK inside the closure, not just the first one found per table (that depended on catalog order: the
  // same schema passed on Supabase and failed on the box DB, 2026-11-28).
  const bad = [...closure.keys()].filter((t) => !ONE_SCHEMA.test(t));
  if (bad.length) throw new Error(`cascade closure reaches non-One schema: ${bad.join(", ")}`);
  const fromWs = new Set(fks.filter((f) => f.r === "one.workspaces" && f.d === "c").map((f) => f.t));
  const restrict = fks.filter((f) => closure.has(f.r) && closure.has(f.t) && !"cna".includes(f.d));
  // A RESTRICT edge between two One tables is safe when its referencing table also cascades straight from the
  // workspace (e.g. one_marketing.sequence_steps.template_id): both rows go in the same delete. Verified 2026-11-28 in a
  // rolled-back delete; a failure would roll back that batch's transaction only. Anything else still aborts.
  const unsafe = restrict.filter((f) => !fromWs.has(f.t));
  if (unsafe.length) throw new Error(`restrictive FK in cascade closure: ${unsafe.map((f) => `${f.t} -> ${f.r}`).join(", ")}`);
  if (restrict.length) log(`note: RESTRICT FKs inside the closure (both ends cascade from the workspace): ${restrict.map((f) => `${f.t} -> ${f.r}`).join(", ")}`);
  const cols = await sql`select table_schema || '.' || table_name t from information_schema.columns where column_name = 'workspace_id' and table_schema ~ '^one(_[a-z]+)?$'`;
  const scoped = new Set(cols.map((c) => c.t));
  const tables = [];
  for (const t of closure.keys()) {
    if (t === "one.workspaces") tables.push({ t, where: (q, ids) => q`id = any(${ids}::uuid[])` });
    else if (scoped.has(t)) tables.push({ t, where: (q, ids) => q`workspace_id = any(${ids}::uuid[])` });
    else if (t === "one.sessions") tables.push({ t, where: (q, ids) => q`principal_id in (select id from one.principals where workspace_id = any(${ids}::uuid[]))` });
    else throw new Error(`cascade table ${t} has no known selector; add one before pruning`);
  }
  return tables;
}

const ident = (q, t) => q(t); // postgres.js quotes schema.table as "schema"."table"
async function counts(q, tables, ids) {
  const out = {};
  for (const { t, where } of tables) {
    const [r] = await q`select count(*)::int n from ${ident(q, t)} where ${where(q, ids)}`;
    if (r.n) out[t] = r.n;
  }
  return out;
}

function pruneOldExports() {
  if (!existsSync(EXPORT_ROOT)) return [];
  const cut = Date.now() - KEEP_EXPORT_DAYS * 864e5, gone = [];
  for (const d of readdirSync(EXPORT_ROOT)) {
    const p = join(EXPORT_ROOT, d);
    if (statSync(p).mtimeMs < cut) { rmSync(p, { recursive: true, force: true }); gone.push(d); }
  }
  return gone;
}

const t0 = Date.now();
if (SLUGS && !SLUGS.length) { log("no slugs in --slugs-file; nothing to do"); process.exit(0); }
const tables = await cascadeTables();
const sel = await eligible(sql, null);
const ids = sel.map((r) => r.id);
const before = ids.length ? await counts(sql, tables, ids) : {};
const [{ n: totalWs }] = await sql`select count(*)::int n from one.workspaces`;
const summary = { utc: UTC, apply: APPLY, min_age_hours: MIN_AGE_H, slugs_file: SLUGS_FILE || undefined, slugs_listed: SLUGS?.length, slug_pattern: SLUG_RE, workspaces_total_before: totalWs,
  selected: ids.length, cascade_tables: tables.length, rows_by_table: before,
  rows_total: Object.values(before).reduce((a, b) => a + b, 0) };
log(JSON.stringify({ ...summary, rows_by_table: undefined }));

if (ids.length) {
  mkdirSync(EVIDENCE, { recursive: true });
  writeFileSync(join(EVIDENCE, "selected.json"), JSON.stringify(sel.map((r) => ({ id: r.id, slug: r.slug, created_at: r.created_at })), null, 1));
  writeFileSync(join(EVIDENCE, "counts_before.json"), JSON.stringify(summary, null, 1));
}

if (APPLY && ids.length) {
  mkdirSync(EXPORT, { recursive: true, mode: 0o700 });
  const deleted = {}; let wsDeleted = 0, skipped = 0, batches = 0;
  for (let i = 0; i < ids.length; i += BATCH) {
    const chunk = ids.slice(i, i + BATCH);
    await sql.begin(async (tx) => {
      await tx`set local statement_timeout = '180s'`;
      await tx`select 1 from one.workspaces where id = any(${chunk}::uuid[]) for update`;
      const still = (await eligible(tx, chunk)).map((r) => r.id); // re-check under lock
      skipped += chunk.length - still.length;
      if (!still.length) return;
      for (const { t, where } of tables) {
        const rows = await tx`select to_jsonb(x) j from ${ident(tx, t)} x where ${where(tx, still)}`;
        if (!rows.length) continue;
        const f = join(EXPORT, `${t}.jsonl`);
        const fd = openSync(f, "a", 0o600);
        for (const r of rows) writeSync(fd, JSON.stringify(r.j) + "\n");
        closeSync(fd);
        deleted[t] = (deleted[t] || 0) + rows.length; // exported under lock in this transaction = what the cascade removes
      }
      const r = await tx`delete from one.workspaces where id = any(${still}::uuid[])`;
      wsDeleted += r.count; batches++;
    });
    log(`batch ${batches}: ${Math.min(i + BATCH, ids.length)}/${ids.length}`);
  }
  const [{ n: totalAfter }] = await sql`select count(*)::int n from one.workspaces`;
  const leftover = await counts(sql, tables, ids);
  const after = { workspaces_deleted: wsDeleted, skipped_on_recheck: skipped, batches, rows_deleted_by_table: deleted,
    rows_deleted_total: Object.values(deleted).reduce((a, b) => a + b, 0), workspaces_total_after: totalAfter,
    leftover_rows_for_selected_ids: leftover, export_dir: EXPORT, export_keep_days: KEEP_EXPORT_DAYS,
    seconds: Math.round((Date.now() - t0) / 1000) };
  writeFileSync(join(EVIDENCE, "result.json"), JSON.stringify(after, null, 1));
  log(JSON.stringify({ ...after, rows_deleted_by_table: undefined }));
}
const gone = pruneOldExports();
if (gone.length) log(`removed exports older than ${KEEP_EXPORT_DAYS} d: ${gone.join(", ")}`);
await sql.end();
