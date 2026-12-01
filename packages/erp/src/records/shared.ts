/**
 * Shared core for ERP record types (contract 1.3.1 ModuleManifest.records): the row loop, three-way merge, reference
 * resolution and the import markers (migration 0004). Written before the per-type files; they only call this.
 *
 * Rules every type follows:
 *  - each row runs in its own savepoint: one bad row never undoes the batch;
 *  - posted documents never field-merge their money: other fields update, the money change is "needs_review";
 *  - records are never hard-deleted unless an import created them and nobody changed them since;
 *  - imported invoices never send emails or reminders (record_imports marks them).
 */
import type { ModuleContext, PermissionKey, RecordFieldValue, RecordUpsertInput, RecordUpsertResult, RecordUpsertRow, Sql } from "@one/contract";
import { setupOnce } from "../server/books.ts";
import { isUuid, n, NotFoundError, UserError } from "../server/util.ts";

export type Fields = Record<string, RecordFieldValue>;
export type RowResult = RecordUpsertResult["results"][number];
export type ErpRecordType = "erp.account" | "erp.tax_rate" | "erp.customer" | "erp.supplier" | "erp.item" | "erp.invoice" | "erp.bill" | "erp.payment";

/** Thrown inside a row handler to answer "skipped" (an unresolved reference: integrations retries it later). */
export class SkipRow extends Error {}

/* ───────── values ───────── */

export const isEmpty = (v: RecordFieldValue | undefined): boolean => v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0);

export function same(a: RecordFieldValue | undefined, b: RecordFieldValue | undefined): boolean {
  if (isEmpty(a) && isEmpty(b)) return true;
  if (Array.isArray(a) || Array.isArray(b)) return JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
  if (typeof a === "string" && typeof b === "string") return a.trim() === b.trim();
  return a === b;
}

export function text(f: Fields, k: string, max = 2000): string | null {
  const v = f[k];
  if (v === undefined || v === null) return null;
  const s = (Array.isArray(v) ? v.join(", ") : String(v)).trim();
  return s ? s.slice(0, max) : null;
}

/** Whole minor units, or null. Rejects fractions: the contract sends integers (ISO 4217 exponent). */
export function minor(f: Fields, k: string, label: string): number | null {
  const v = f[k];
  if (v === undefined || v === null || v === "") return null;
  const x = typeof v === "number" ? v : Number(String(v).trim());
  if (!Number.isSafeInteger(x)) throw new UserError(`${label} must be a whole number of the smallest currency unit (cents)`);
  return x;
}

export function num(f: Fields, k: string, label: string): number | null {
  const v = f[k];
  if (v === undefined || v === null || v === "") return null;
  const x = typeof v === "number" ? v : Number(String(v).replace(/,/g, "").trim());
  if (!Number.isFinite(x)) throw new UserError(`${label} must be a number`);
  return x;
}

export function flag(f: Fields, k: string): boolean | null {
  const v = f[k];
  if (v === undefined || v === null || v === "") return null;
  if (typeof v === "boolean") return v;
  const s = String(v).trim().toLowerCase();
  if (["true", "yes", "y", "1", "active"].includes(s)) return true;
  if (["false", "no", "n", "0", "inactive", "archived"].includes(s)) return false;
  throw new UserError(`${k} must be yes or no`);
}

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
export function dayValue(f: Fields, k: string, label: string): string | null {
  const s = text(f, k, 40);
  if (!s) return null;
  const d = s.slice(0, 10);
  const m = DAY.exec(d);
  if (!m || Number.isNaN(Date.parse(`${d}T00:00:00Z`)) || new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) !== d)
    throw new UserError(`${label} must be a date like 2026-03-31`);
  return d;
}

export function currencyValue(f: Fields, k = "currency"): string | null {
  const s = text(f, k, 10);
  if (!s) return null;
  const c = s.toUpperCase();
  if (!/^[A-Z]{3}$/.test(c)) throw new UserError(`Currency "${s}" is not a 3-letter code like USD`);
  return c;
}

/* ───────── three-way merge (same rules as integrations' engine, so both sides agree) ───────── */

/**
 * base = what the source wrote last (row.previous), one = current value in One, incoming = the new source value.
 * one == base -> take incoming; incoming == base -> keep One; one == incoming -> nothing; else conflict.
 * No base (first import): empty One values are filled, different non-empty values are conflicts.
 */
/**
 * A name that differs only by letter case is the same name: One's spelling stays, no conflict.
 * Returns the base to merge against, with a case-only previous name read as One's spelling, so a later
 * real rename at the source is taken rather than shown as a conflict.
 */
export function dropCaseOnlyName(incoming: Fields, one: Fields, base?: Fields): Fields | undefined {
  const caseOnly = (a: unknown, b: unknown) => typeof a === "string" && typeof b === "string" && a.trim().toLowerCase() === b.trim().toLowerCase();
  if (caseOnly(incoming.name, one.name)) delete incoming.name;
  return base && base.name !== one.name && caseOnly(base.name, one.name) ? { ...base, name: String(one.name) } : base;
}

export function mergeFields(base: Fields | undefined, one: Fields, incoming: Fields, policy: "keep_one" | "take_incoming" = "keep_one") {
  const patch: Fields = {};
  const conflicts: { field: string; one: RecordFieldValue; incoming: RecordFieldValue }[] = [];
  for (const [k, inc] of Object.entries(incoming)) {
    if (inc === undefined) continue;
    const cur = one[k];
    if (same(cur, inc)) continue;
    if (base === undefined) {
      if (isEmpty(cur) || policy === "take_incoming") patch[k] = inc;
      else conflicts.push({ field: k, one: cur ?? null, incoming: inc });
      continue;
    }
    const b = base[k];
    if (same(cur, b)) patch[k] = inc;
    else if (same(inc, b)) continue;
    else if (policy === "take_incoming") patch[k] = inc;
    else conflicts.push({ field: k, one: cur ?? null, incoming: inc });
  }
  return { patch, conflicts };
}

/* ───────── import markers (migration 0004) ───────── */

export async function markImported(sql: Sql, ctx: ModuleContext, type: ErpRecordType, recordId: string, input: RecordUpsertInput, row: RecordUpsertRow, created: boolean): Promise<void> {
  // clock time, not transaction time: "changed since the import" compares with updated_at (clock_timestamp triggers)
  await sql`insert into one_erp.record_imports (workspace_id, record_type, record_id, provider, connection_id, source_kind, source_key, created_by_import, last_imported_at)
    values (${ctx.workspace.id}, ${type}, ${recordId}, ${input.source.provider.slice(0, 100)}, ${input.source.connectionId ?? null}, ${input.source.kind}, ${row.key.slice(0, 500)}, ${created}, clock_timestamp())
    on conflict (workspace_id, record_type, record_id) do update set provider = excluded.provider, connection_id = excluded.connection_id,
      source_kind = excluded.source_kind, source_key = excluded.source_key, last_imported_at = clock_timestamp()`;
}

export async function importMarker(sql: Sql, ctx: ModuleContext, type: ErpRecordType, recordId: string): Promise<{ createdByImport: boolean } | null> {
  const [r] = await sql`select created_by_import from one_erp.record_imports where workspace_id = ${ctx.workspace.id} and record_type = ${type} and record_id = ${recordId}`;
  return r ? { createdByImport: Boolean(r.created_by_import) } : null;
}

/**
 * Rule: a sync never archives a record the user made in One (no marker, or
 * matched rather than created by an import). Inactive/removed at the source then only links it.
 */
export async function madeInOne(sql: Sql, ctx: ModuleContext, type: ErpRecordType, recordId: string): Promise<boolean> {
  return !(await importMarker(sql, ctx, type, recordId))?.createdByImport;
}

const PROVIDER_NAMES: Record<string, string> = { quickbooks: "QuickBooks", xero: "Xero", wave: "Wave", stripe: "Stripe", csv: "the file", excel: "the file" };
/** The source's name for messages people read ("QuickBooks", not "quickbooks"). */
export const providerName = (p: string) => PROVIDER_NAMES[p.toLowerCase()] ?? (p ? p[0]!.toUpperCase() + p.slice(1) : "the source");

/** Inactive at the source, added archived (files say so in their own words). */
export const addedArchivedMessage = (input: { source: { kind: string; provider: string } }) =>
  input.source.kind === "import" ? "Marked inactive in the file, so it was added as archived." : `Inactive at ${providerName(input.source.provider)}, so it was added as archived.`;

export const keptActiveMessage = (provider: string, deleted = false) =>
  `${deleted ? "Removed" : "Inactive"} at ${providerName(provider)}; kept active because it was made in One`;

/**
 * Health history (migration 0003) dated by the document's own date, so a three-year backfill does not look like
 * this week's work. One clock row per transaction (migration 0004 move_clock); null clears it. Rolled back with the
 * row's savepoint.
 */
export async function datedMoves(sql: Sql, ctx: ModuleContext, at: string | null): Promise<void> {
  if (!at) {
    await sql`delete from one_erp.move_clock where workspace_id = ${ctx.workspace.id} and txid = txid_current()`;
    return;
  }
  const ts = /^\d{4}-\d{2}-\d{2}$/.test(at) ? `${at}T12:00:00Z` : at;
  await sql`insert into one_erp.move_clock (workspace_id, txid, at) values (${ctx.workspace.id}, txid_current(), ${ts})
    on conflict (workspace_id, txid) do update set at = excluded.at`;
}

/* ───────── references ───────── */

export interface RefMatch { id: string; how: string }

/** Resolve "<id or match-key value>" against a table; `keys` are tried in order after the id. */
export async function resolveRef(
  sql: Sql,
  ctx: ModuleContext,
  label: string,
  value: string,
  byId: (id: string) => Promise<string | null>,
  keys: { name: string; find: (v: string) => Promise<string | null> }[],
): Promise<RefMatch | null> {
  const v = value.trim();
  if (!v) return null;
  if (isUuid(v)) {
    const id = await byId(v);
    if (id) return { id, how: `${label} by id` };
  }
  for (const k of keys) {
    const id = await k.find(v);
    if (id) return { id, how: `${label} by ${k.name}` };
  }
  return null;
}

/* ───────── the row loop ───────── */

export interface RowHandlerResult {
  status: RowResult["status"];
  id?: string;
  message?: string;
  conflicts?: RowResult["conflicts"];
}

/**
 * Run `handle` per row inside the caller's transaction, each in a savepoint. dryRun rolls every row back (validate +
 * match only). Errors become per-row results in plain language; unexpected errors are logged and reported generically.
 */
export async function upsertRows(
  ctx: ModuleContext,
  input: RecordUpsertInput,
  permission: PermissionKey,
  handle: (sql: Sql, row: RecordUpsertRow, i: number) => Promise<RowHandlerResult>,
): Promise<RecordUpsertResult> {
  ctx.requirePermission(permission);
  await setupOnce(ctx);
  const results: RowResult[] = [];
  await ctx.db.tx(async (sql) => {
    for (const [i, row] of input.rows.entries()) {
      await sql`savepoint erp_record_row`;
      let res: RowResult;
      let keep = !input.dryRun;
      try {
        const r = await handle(sql, row, i);
        res = { key: row.key, ...r };
        if (r.status === "error" || r.status === "skipped") keep = false;
      } catch (e) {
        keep = false;
        if (e instanceof SkipRow) res = { key: row.key, status: "skipped", message: e.message };
        else if (e instanceof UserError || e instanceof NotFoundError) res = { key: row.key, status: "error", message: e.message };
        else {
          console.error("[erp records] row", row.key, e);
          res = { key: row.key, status: "error", message: "This row could not be saved because of an error in One. It will be retried." };
        }
      }
      await datedMoves(sql, ctx, null).catch(() => undefined);
      if (keep) await sql`release savepoint erp_record_row`;
      else await sql`rollback to savepoint erp_record_row`;
      results.push(res);
    }
  });
  return { results };
}

/** Throws UserError for rows a mode does not allow. */
export function modeAllows(mode: RecordUpsertInput["mode"], exists: boolean): string | null {
  if (mode === "create_only" && exists) return "Already in One (this import only adds new records)";
  if (mode === "update_only" && !exists) return "Not in One yet (this import only updates existing records)";
  return null;
}

export const plural = (k: number, one: string, many = `${one}s`) => `${k} ${k === 1 ? one : many}`;
export { n };
