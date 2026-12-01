/**
 * Sync engine, pure part: stream state machine (backfill / incremental / cursor / watermark), retry policy,
 * idempotent upsert planning against record links, and the reference three-way merge rule that module
 * record adapters implement. No I/O: the job runner (src/server/run.ts, after contract freeze) loads state,
 * calls the provider client and ctx.records, and stores what these functions return.
 */
import { createHash } from "node:crypto";
import type { NeutralRecord, ProviderError, ProviderErrorCode } from "../providers/types.ts";
import type { RecordFieldValue, RecordRef, RecordUpsertRow, RecordUpsertResult } from "@one/contract";

export type StreamStatus = "idle" | "running" | "backoff" | "needs_attention" | "paused";

export interface StreamState {
  status: StreamStatus;
  /** Page position inside the current run; null = start of run. */
  cursor: string | null;
  /** Committed incremental position (ISO time or provider sync token); null = never completed = backfill. */
  watermark: string | null;
  runStartedAt: string | null;
  /** Max updatedAt seen in the current run (becomes the watermark at the end unless the provider gives one). */
  runMaxUpdatedAt: string | null;
  /** Provider-issued watermark seen in the current run (e.g. Google nextSyncToken on the last page). */
  runProviderWatermark: string | null;
  attempts: number;
  nextRunAt: string | null;
  lastError: { code: ProviderErrorCode; message: string; at: string } | null;
  lastSuccessAt: string | null;
  counts: { created: number; updated: number; unchanged: number; archived: number; conflicts: number; errors: number };
  /**
   * Rows the module refused (error / skipped) in earlier pages: re-sent at the start of the next runs, so moving the
   * watermark past them never loses them. Dropped after RETRY_LIMIT attempts (then listed as a lasting error).
   */
  retry?: { row: RecordUpsertRow; attempts: number; message: string }[];
  /** What the app said about rows it updated (erp: "One's starting account ... is now ..."), kept across runs, last 20. */
  notes?: string[];
  /** Rows given up on (shown on the health page). */
  failed?: { key: string; message: string; record?: string }[];
  /** Stream added to a connection that already existed (a connector gained a stream); see service waitingFor. */
  addedLater?: boolean;
  /** Pages fetched in the current run (guards a provider that never stops paging). */
  runPages?: number;
  /**
   * Check B5 n24: keys the current run's retry pass sent and the app refused with an error (`errored`) or gave up on
   * (`gaveUp`). Kept for the whole run (a later page may hold the same row again through the fetch overlap, sinceFor),
   * so each row adds at most one problem per run. Bounded by RETRY_MAX_ROWS; cleared when the run ends.
   */
  runRetried?: { errored: string[]; gaveUp: string[] };
}
export const RETRY_LIMIT = 5;
export const RETRY_MAX_ROWS = 500;
export const MAX_PAGES_PER_RUN = 20_000;

export const emptyCounts = () => ({ created: 0, updated: 0, unchanged: 0, archived: 0, conflicts: 0, errors: 0 });

export function newStream(): StreamState {
  return { status: "idle", cursor: null, watermark: null, runStartedAt: null, runMaxUpdatedAt: null, runProviderWatermark: null, attempts: 0, nextRunAt: null, lastError: null, lastSuccessAt: null, counts: emptyCounts() };
}

/** Re-read this much before the time watermark: clocks differ and providers commit late; upserts are idempotent. */
export const OVERLAP_SECONDS = 300;
export const MAX_ATTEMPTS = 5;
const BACKOFF = [30, 120, 480, 1800, 7200];

const isIsoTime = (s: string) => /^\d{4}-\d{2}-\d{2}T/.test(s);

/** `since` for the provider: time watermarks minus the overlap; provider tokens pass through unchanged. */
export function sinceFor(watermark: string | null): string | null {
  if (!watermark) return null;
  if (!isIsoTime(watermark)) return watermark;
  return new Date(Date.parse(watermark) - OVERLAP_SECONDS * 1000).toISOString();
}

export function startRun(s: StreamState, now: Date): StreamState {
  if (s.status === "paused" || s.status === "needs_attention") return s;
  return { ...s, status: "running", cursor: s.status === "running" || s.status === "backoff" ? s.cursor : null, runStartedAt: s.runStartedAt && (s.status === "running" || s.status === "backoff") ? s.runStartedAt : now.toISOString(), counts: s.status === "running" || s.status === "backoff" ? s.counts : emptyCounts() };
}

/**
 * After a page was fetched AND its upserts were stored. When nextCursor is null the run completes and the
 * watermark advances (never past runStartedAt for time watermarks, so records changed during the run are re-read).
 */
export function afterPage(s: StreamState, page: { records: NeutralRecord[]; nextCursor: string | null; watermark?: string | null }, counts: Partial<StreamState["counts"]>, now: Date): StreamState {
  let max = s.runMaxUpdatedAt;
  for (const r of page.records) if (r.updatedAt && (!max || r.updatedAt > max)) max = r.updatedAt;
  const c = { ...s.counts };
  for (const k of Object.keys(c) as (keyof typeof c)[]) c[k] += counts[k] ?? 0;
  const providerWm = page.watermark ?? s.runProviderWatermark;
  if (page.nextCursor) return { ...s, cursor: page.nextCursor, runMaxUpdatedAt: max, runProviderWatermark: providerWm, counts: c, attempts: 0, lastError: null };
  let wm: string | null = providerWm ?? null;
  if (!wm) {
    const start = s.runStartedAt ?? now.toISOString();
    const candidate = max && max < start ? max : start;
    wm = s.watermark && isIsoTime(s.watermark) && s.watermark > candidate ? s.watermark : candidate;
  }
  return { ...s, status: "idle", cursor: null, watermark: wm, runStartedAt: null, runMaxUpdatedAt: null, runProviderWatermark: null, attempts: 0, lastError: null, lastSuccessAt: now.toISOString(), counts: c, nextRunAt: null };
}

/** Provider says the incremental token is no longer valid (Google 410): restart as backfill. */
export function resetToBackfill(s: StreamState): StreamState {
  return { ...s, status: "idle", cursor: null, watermark: null, runStartedAt: null, runMaxUpdatedAt: null, runProviderWatermark: null };
}

/** Backoff with +/-20% jitter; Retry-After wins when longer. */
export function backoffSeconds(attempt: number, retryAfter: number | null, rand = Math.random): number {
  const base = BACKOFF[Math.min(Math.max(attempt - 1, 0), BACKOFF.length - 1)] as number;
  const jittered = Math.round(base * (0.8 + 0.4 * rand()));
  return Math.max(jittered, retryAfter ?? 0);
}

/**
 * Error during a page. auth/permission stop at once (no retry storm on revoked access). Retryable errors back off
 * and keep the cursor; after MAX_ATTEMPTS the stream needs attention. invalid/unknown also back off (a bug on our
 * side should not hammer the provider) but count toward the cap.
 */
export function afterError(s: StreamState, err: Pick<ProviderError, "code" | "message" | "retryAfterSeconds">, now: Date, rand = Math.random): StreamState {
  const lastError = { code: err.code, message: err.message, at: now.toISOString() };
  if (err.code === "auth" || err.code === "permission") return { ...s, status: "needs_attention", lastError, nextRunAt: null };
  const attempts = s.attempts + 1;
  if (attempts >= MAX_ATTEMPTS && err.code !== "rate_limited") return { ...s, status: "needs_attention", attempts, lastError, nextRunAt: null };
  const wait = backoffSeconds(attempts, err.retryAfterSeconds, rand);
  return { ...s, status: "backoff", attempts, lastError, nextRunAt: new Date(now.getTime() + wait * 1000).toISOString() };
}

/** Is this stream due to run now? intervalMinutes = connection schedule (default 60). */
export function isDue(s: StreamState, now: Date, intervalMinutes = 60): boolean {
  if (s.status === "paused" || s.status === "needs_attention" || s.status === "running") return false;
  if (s.status === "backoff") return !!s.nextRunAt && Date.parse(s.nextRunAt) <= now.getTime();
  if (s.nextRunAt) return Date.parse(s.nextRunAt) <= now.getTime();
  if (!s.lastSuccessAt) return true;
  return now.getTime() - Date.parse(s.lastSuccessAt) >= intervalMinutes * 60_000;
}

/* ───────────── idempotent upsert planning ───────────── */

export interface RecordLink { recordId: string; lastValues: Record<string, RecordFieldValue>; valuesHash: string }

/** Stable hash of mapped values (+ lines + deleted flag): same input -> same hash regardless of key order. */
export function valuesHash(fields: Record<string, RecordFieldValue>, extra?: unknown): string {
  const sorted = Object.keys(fields).sort().map((k) => [k, fields[k]]);
  return createHash("sha256").update(JSON.stringify([sorted, extra ?? null])).digest("hex").slice(0, 32);
}

/** Neutral -> destination field names. mapping[neutralKey] = destKey | null (don't import). Unmapped keys with a same-named destination pass through. */
export function applyFieldMapping(rec: NeutralRecord, mapping: Record<string, string | null>, destKeys: Set<string>): Record<string, RecordFieldValue> {
  const out: Record<string, RecordFieldValue> = {};
  for (const [k, v] of Object.entries(rec.fields)) {
    const dest = k in mapping ? mapping[k] : destKeys.has(k) ? k : null;
    if (dest && v !== undefined) out[dest] = v;
  }
  return out;
}

export interface UpsertPlan { rows: RecordUpsertRow[]; unchanged: string[] }

/** Build the rows to send to the module; records whose mapped values did not change since last time are skipped. */
export function planUpserts(records: NeutralRecord[], links: Map<string, RecordLink>, mapping: Record<string, string | null>, destKeys: Set<string>): UpsertPlan {
  const rows: RecordUpsertRow[] = [], unchanged: string[] = [];
  const seen = new Set<string>();
  for (const r of records) {
    if (seen.has(r.externalId)) continue; // providers occasionally repeat a record across pages
    seen.add(r.externalId);
    const link = links.get(r.externalId);
    const fields = applyFieldMapping(r, mapping, destKeys);
    const hash = valuesHash(fields, { lines: r.lines ?? null, deleted: !!r.deleted, ...(r.allocations ? { allocations: r.allocations } : {}) });
    if (link && link.valuesHash === hash) { unchanged.push(r.externalId); continue; }
    if (!link && r.deleted) { unchanged.push(r.externalId); continue; } // never seen and already deleted: nothing to do
    // Voided at the source before One saw it: Operations never adds void documents (it answers "skipped"), so sending
    // it would only fill the retry list and end as a failed row after RETRY_LIMIT runs (staging s35). Linked ones still
    // go, so a document voided after import is voided in One.
    if (!link && fields.status === "void") { unchanged.push(r.externalId); continue; }
    // Allocations carry provider ids here (document = external id); the runner swaps in One ids before sending.
    const allocations = r.allocations?.map((a) => ({ target: (a.targetKind === "bill" ? "erp.bill" : "erp.invoice") as RecordRef, document: a.externalId, amountMinor: a.amountCents }));
    rows.push({ key: r.externalId, id: link?.recordId ?? null, fields, ...(r.lines ? { lines: r.lines } : {}), ...(allocations ? { allocations } : {}), ...(link ? { previous: link.lastValues } : {}), ...(r.deleted ? { deleted: true } : {}) });
  }
  return { rows, unchanged };
}

/** wrote=false: the app kept every value (unchanged / all fields conflicted), so the link's "last written" time stays. */
export interface LinkUpdate { externalId: string; recordId: string; lastValues: Record<string, RecordFieldValue>; valuesHash: string; wrote?: boolean }
export interface ConflictItem { externalId: string; recordId: string; field: string; one: RecordFieldValue; incoming: RecordFieldValue }

/** Turn module results into link updates, review-queue items, row errors and counts. */
export function absorbResults(plan: UpsertPlan, result: RecordUpsertResult, moduleFields: ReadonlySet<string> = new Set()): { links: LinkUpdate[]; conflicts: ConflictItem[]; errors: { externalId: string; message: string }[]; counts: StreamState["counts"]; notes: string[] } {
  const byKey = new Map(plan.rows.map((r) => [r.key, r]));
  const links: LinkUpdate[] = [], conflicts: ConflictItem[] = [], errors: { externalId: string; message: string }[] = [];
  const counts = { ...emptyCounts(), unchanged: plan.unchanged.length };
  const notes: string[] = [];
  for (const res of result.results) {
    const row = byKey.get(res.key);
    if (!row) continue;
    if (res.status === "error" || res.status === "skipped") { counts.errors += res.status === "error" ? 1 : 0; errors.push({ externalId: res.key, message: res.message ?? (res.status === "skipped" ? "Skipped." : "Could not be saved.") }); continue; }
    if (res.status === "created") counts.created++;
    else if (res.status === "needs_review") { counts.updated++; errors.push({ externalId: res.key, message: res.message ?? "A money change waits for review in One." }); }
    else if (res.status === "updated" || res.status === "conflict") { counts.updated++; if (res.status === "updated" && res.message) notes.push(res.message); } // "conflict" = other fields updated, conflicting ones held
    else if (res.status === "archived") counts.archived++;
    else if (res.status === "unchanged") counts.unchanged++;
    // Fields the module merges itself (merge: "module", e.g. consent) never enter the review queue (contract 1.3.1):
    // a reviewer pressing "take incoming" there could resubscribe someone who opted out.
    for (const c of res.conflicts ?? []) { if (moduleFields.has(c.field)) continue; conflicts.push({ externalId: res.key, recordId: res.id ?? row.id ?? "", field: c.field, one: c.one, incoming: c.incoming }); counts.conflicts++; }
    if (res.id) {
      // lastValues = what we sent, so the next run compares against our own last write (three-way merge base).
      links.push({ externalId: res.key, recordId: res.id, wrote: res.status !== "unchanged" && res.status !== "conflict", lastValues: row.fields, valuesHash: valuesHash(row.fields, { lines: row.lines ?? null, deleted: !!row.deleted, ...(row.allocations ? { allocations: row.allocations.map((a) => ({ targetKind: a.target === "erp.bill" ? "bill" : "invoice", externalId: a.document, amountCents: a.amountMinor })) } : {}) }) });
    }
  }
  return { links, conflicts, errors, counts, notes };
}

/** Keys of fields the owning module merges itself (merge: "module"). */
export function moduleMergedFields(fields: readonly { key: string; merge?: "three_way" | "module" }[]): Set<string> {
  return new Set(fields.filter((f) => f.merge === "module").map((f) => f.key));
}

/**
 * Batch-level options a type declares (contract 1.3.1 importOptions). Read defensively: until RecordTypeInfo carries
 * them (1.3.2 request), types() may not return them and the list is empty.
 */
export function importOptionsOf(t: object): { key: string; label: string; required?: boolean; options?: { value: string; label: string }[] }[] {
  const o = (t as { importOptions?: unknown }).importOptions;
  return Array.isArray(o) ? o : [];
}

/** Labels of required batch options with no value yet (these block an import or a sync). */
export function missingImportOptions(t: object, values: Record<string, RecordFieldValue> | undefined): string[] {
  return importOptionsOf(t).filter((o) => o.required && (values?.[o.key] === undefined || values[o.key] === null || values[o.key] === "")).map((o) => o.label);
}

/* ───────────── reference merge rule (modules implement the same in their upsert) ───────────── */

const same = (a: RecordFieldValue | undefined, b: RecordFieldValue | undefined) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const isEmpty = (v: RecordFieldValue | undefined) => v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0);

/**
 * Three-way merge per field. base = previous (what the source wrote last), one = current value in One,
 * incoming = new source value.
 *   one == base (or One empty and base empty) -> take incoming (One not edited since)
 *   incoming == base                          -> keep one (source unchanged)
 *   one == incoming                           -> nothing to do
 *   otherwise                                 -> conflict: keep_one keeps One's value and reports it; take_incoming overwrites.
 * No base (first import): empty One values are filled; non-empty different values are conflicts.
 * List fields (string[]) merge as set changes, never conflict: add (incoming - base), remove (base - incoming); no
 * base = union. Lines/allocations are compared as ONE field "_lines" by the caller.
 * Fields a module merges itself (consent, opt-outs) are passed in `moduleFields` and skipped here.
 */
export function mergeFields(base: Record<string, RecordFieldValue> | undefined, one: Record<string, RecordFieldValue>, incoming: Record<string, RecordFieldValue>, policy: "keep_one" | "take_incoming" = "keep_one", moduleFields: ReadonlySet<string> = new Set()): { patch: Record<string, RecordFieldValue>; conflicts: { field: string; one: RecordFieldValue; incoming: RecordFieldValue }[] } {
  const patch: Record<string, RecordFieldValue> = {};
  const conflicts: { field: string; one: RecordFieldValue; incoming: RecordFieldValue }[] = [];
  for (const [k, inc] of Object.entries(incoming)) {
    if (moduleFields.has(k)) continue;
    const cur = one[k];
    if (same(cur, inc)) continue;
    if (Array.isArray(inc) && (cur === undefined || cur === null || Array.isArray(cur))) {
      const curL = (cur as string[] | null | undefined) ?? [];
      const b = base?.[k];
      const baseL = Array.isArray(b) ? b : [];
      const add = base === undefined ? inc : inc.filter((x) => !baseL.includes(x));
      const remove = base === undefined ? [] : baseL.filter((x) => !inc.includes(x));
      const next = [...curL.filter((x) => !remove.includes(x)), ...add.filter((x) => !curL.includes(x))];
      if (!same(next, curL)) patch[k] = next;
      continue;
    }
    if (base === undefined) {
      if (isEmpty(cur) || policy === "take_incoming") patch[k] = inc;
      else conflicts.push({ field: k, one: cur ?? null, incoming: inc });
      continue;
    }
    const b = base[k];
    if (same(cur, b) || (isEmpty(cur) && isEmpty(b))) patch[k] = inc;
    else if (same(inc, b)) continue;
    else if (policy === "take_incoming") patch[k] = inc;
    else conflicts.push({ field: k, one: cur ?? null, incoming: inc });
  }
  return { patch, conflicts };
}
