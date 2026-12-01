/**
 * One sync step: fetch a page from the provider, plan idempotent upserts, hand them to the owning module through
 * ctx.records, store links + conflicts, advance the stream. Storage and the records call are injected so the same
 * code runs in the job (DB store, ctx.records) and in tests (memory store, fake module).
 */
import type { RecordFieldValue, RecordRef, RecordUpsertInput, RecordUpsertResult, RecordUpsertRow } from "@one/contract";
import { ProviderError, type NeutralKind, type NeutralRecord, type ProviderClient } from "../providers/types.ts";
import { absorbResults, afterError, afterPage, planUpserts, resetToBackfill, sinceFor, startRun, emptyCounts, RETRY_LIMIT, RETRY_MAX_ROWS, MAX_PAGES_PER_RUN, type ConflictItem, type LinkUpdate, type RecordLink, type StreamState, type UpsertPlan } from "./engine.ts";
import { kindLabel, rowLabel } from "../names.ts";
import { ACTIVITY_REF, skipsAreFinal, toActivities } from "./activity.ts";

export interface SyncStore {
  links(kind: NeutralKind, externalIds: string[]): Promise<Map<string, RecordLink>>;
  saveLinks(kind: NeutralKind, recordRef: RecordRef, updates: LinkUpdate[], createdKeys: Set<string>): Promise<void>;
  saveConflicts(recordRef: RecordRef, items: ConflictItem[]): Promise<void>;
  /** Records this sync changed without rewriting them (invoices/bills a payment was allocated to): their links count
   * as written now, so disconnect-with-removal does not mistake our own change for a person's edit. */
  touchLinks?(recordIds: string[]): Promise<void>;
  /**
   * Before this sync writes over or touches these records: flag the ones a person changed in One since our last write
   * (their updatedAt is past the link time), so a later write of ours cannot hide that edit from disconnect (B1).
   */
  flagEditedBefore?(ref: RecordRef, recordIds: string[]): Promise<void>;
}

export interface StepInput {
  client: ProviderClient;
  provider: string;
  connectionId: string;
  kind: NeutralKind;
  recordRef: RecordRef | null;
  state: StreamState;
  mapping: Record<string, string | null>;
  destKeys: Set<string>;
  conflictPolicy: "keep_one" | "take_incoming";
  /** Fields the module merges itself (merge: "module"): never stored as review items. */
  moduleFields?: ReadonlySet<string>;
  /** Batch-level option values for the destination type (contract 1.3.1 importOptions), from the stream settings. */
  options?: Record<string, RecordFieldValue>;
  store: SyncStore;
  upsert: (ref: RecordRef, input: RecordUpsertInput) => Promise<RecordUpsertResult>;
  pageSize?: number;
  now?: () => Date;
  /**
   * Runs the module write and the link/conflict writes in ONE transaction, so a failure after the module committed
   * cannot leave records without links (which would duplicate them on retry). Production: the acting context's
   * ctx.db.tx (ctx.records.upsert and the store's tx join it). Default: no wrapper (tests).
   */
  atomic?: <T>(fn: () => Promise<T>) => Promise<T>;
}

export interface StepResult {
  state: StreamState;
  /** true = run finished (idle), needs a later schedule; false = enqueue the next page now. */
  done: boolean;
  rowErrors: { externalId: string; message: string }[];
  fetched: number;
}

const isResync = (e: unknown) => !!e && typeof e === "object" && (e as { resync?: unknown }).resync === true;

export async function runStep(i: StepInput): Promise<StepResult> {
  const now = i.now ?? (() => new Date());
  const startedFresh = i.state.status !== "running" && i.state.status !== "backoff";
  let state = startRun(i.state, now());
  if (state.status !== "running") return { state, done: true, rowErrors: [], fetched: 0 };
  const atomic = i.atomic ?? (<T,>(fn: () => Promise<T>) => fn());
  /** Send rows, absorb results, store links + conflicts, all inside one transaction. Returns refused rows. */
  const write = async (plan: UpsertPlan, ref: RecordRef) => atomic(async () => {
    const held = new Set<string>();
    const rows = await resolveLineRefs(plan.rows, i.store, held);
    const allocDocs = (target: string) => [...new Set(rows.flatMap((r) => (r.allocations ?? []).filter((a) => a.target === target).map((a) => a.document)).filter((d): d is string => typeof d === "string" && !!d))];
    if (i.store.flagEditedBefore) {
      const existing = rows.map((r) => r.id).filter((x): x is string => typeof x === "string" && !!x);
      if (existing.length) await i.store.flagEditedBefore(ref, existing);
      for (const t of ["erp.invoice", "erp.bill"] as const) { const d = allocDocs(t); if (d.length) await i.store.flagEditedBefore(t, d); }
    }
    // A payment sent without some of its allocations (document not linked yet) must not look "unchanged" next time
    // (checker M3): its link hash is marked partial, so a later run resends it once the invoice or bill exists.
    const partial = new Set(rows.filter((r, n) => (plan.rows[n]?.allocations?.length ?? 0) > (r.allocations?.length ?? 0)).map((r) => r.key));
    const send = held.size ? rows.filter((r) => !held.has(r.key)) : rows;
    const sent = send.length ? await i.upsert(ref, { source: { provider: i.provider, connectionId: i.connectionId, kind: "sync" }, rows: send, mode: "create_or_update", conflictPolicy: i.conflictPolicy, ...(i.options && Object.keys(i.options).length ? { options: i.options } : {}) }) : { results: [] };
    const result: RecordUpsertResult = { ...sent, results: [...sent.results, ...[...held].map((key) => ({ key, status: "skipped" as const, message: "Waits for its account to arrive from the other app first; it is sent again on the next run." }))] };
    const abs = absorbResults(plan, result, i.moduleFields);
    if (partial.size) abs.links = abs.links.map((l) => partial.has(l.externalId) ? { ...l, valuesHash: `${l.valuesHash}:partial` } : l);
    const created = new Set(result.results.filter((r) => r.status === "created").map((r) => r.key));
    await i.store.saveLinks(i.kind, ref, abs.links, created);
    const wrote = new Set(result.results.filter((r) => r.status === "created" || r.status === "updated").map((r) => r.key));
    const touched = [...new Set(rows.filter((r) => wrote.has(r.key)).flatMap((r) => (r.allocations ?? []).map((a) => a.document)).filter((d): d is string => typeof d === "string" && !!d))];
    if (touched.length) await i.store.touchLinks?.(touched);
    if (abs.conflicts.length) await i.store.saveConflicts(ref, abs.conflicts);
    const answered = new Set(result.results.map((r) => r.key));
    const final = skipsAreFinal(ref);
    const refused = result.results.filter((r) => r.status === "error" || (r.status === "skipped" && !final)).map((r) => r.key);
    // Rows the module did not answer at all count as refused too (partial batch result).
    for (const r of plan.rows) if (!answered.has(r.key)) refused.push(r.key);
    return { abs, refused: new Set(refused), status: new Map(result.results.map((r) => [r.key, r.status] as const)) };
  });
  try {
    let counts: StreamState["counts"] = { ...emptyCounts() };
    let rowErrors: StepResult["rowErrors"] = [];
    let retry = state.retry ?? [];
    const failed = [...(state.failed ?? [])];
    let notes = state.notes ?? [];
    // Rows refused again by this run's retry pass (step 1), kept on the state for the rest of the run. The overlap
    // window of an incremental fetch (sinceFor) often returns one of them again on a later page; it is still the same
    // row, so it adds at most one problem to the run and keeps its try count (check B5 n24).
    const errored1 = new Set<string>(startedFresh ? [] : state.runRetried?.errored ?? []);
    const gaveUp1 = new Set<string>(startedFresh ? [] : state.runRetried?.gaveUp ?? []);
    // 1. At the start of a run, re-send rows refused earlier (before fresh pages, so a newer version wins after).
    if (startedFresh && retry.length && i.recordRef) {
      const plan: UpsertPlan = { rows: retry.map((x) => x.row), unchanged: [] };
      const { abs, refused, status } = await write(plan, i.recordRef);
      for (const [k, st] of status) if (st === "error") errored1.add(k);
      counts = addCounts(counts, abs.counts);
      notes = [...notes, ...abs.notes].slice(-20);
      const msg = new Map(abs.errors.map((e) => [e.externalId, e.message]));
      const next: typeof retry = [];
      for (const x of retry) {
        if (!refused.has(x.row.key)) continue;
        const m = msg.get(x.row.key) ?? x.message;
        if (x.attempts + 1 >= RETRY_LIMIT) gaveUp1.add(x.row.key);
        if (x.attempts + 1 >= RETRY_LIMIT) failed.push({ key: x.row.key, message: m, record: rowLabel(kindLabel(i.kind), x.row.fields) }); else next.push({ row: x.row, attempts: x.attempts + 1, message: m });
      }
      retry = next;
    }
    // 2. The next page.
    const pages = (startedFresh ? 0 : state.runPages ?? 0) + 1;
    if (pages > MAX_PAGES_PER_RUN) throw new ProviderError("unknown", "The other app kept sending more pages than expected, so this run stopped. We will try again later.");
    const page = await i.client.fetchPage({ kind: i.kind, cursor: state.cursor, since: sinceFor(state.watermark), pageSize: i.pageSize ?? 100 });
    if (page.nextCursor && page.nextCursor === state.cursor) throw new ProviderError("unknown", "The other app returned the same page twice, so this run stopped. We will try again later.");
    if (i.recordRef && page.records.length > 0) {
      const links = await i.store.links(i.kind, page.records.map((r) => r.externalId));
      const records = i.recordRef === ACTIVITY_REF ? toActivities(page.records) : page.records;
      const plan = planUpserts(await resolveFieldRefs(records, i.store, i.destKeys), links, i.mapping, i.destKeys);
      if (plan.rows.length > 0) {
        const { abs, refused, status } = await write(plan, i.recordRef);
        // A row the retry pass already counted as a problem: refused again -> not counted twice; saved now -> the
        // earlier problem is withdrawn (its last answer in the run wins). counts.errors is per run (afterPage adds).
        let drop = 0;
        for (const [k, st] of status) {
          if (!errored1.has(k)) continue;
          if (st === "error") drop++;
          else if (st === "created" || st === "updated" || st === "unchanged" || st === "conflict" || st === "needs_review" || st === "archived") { drop++; errored1.delete(k); }
        }
        counts = addCounts(counts, { ...abs.counts, errors: abs.counts.errors - drop });
        // A row given up on in step 1 that a later page now saves is no longer a lasting problem.
        for (const [k, st] of status) if (gaveUp1.has(k) && st !== "error" && st !== "skipped") { gaveUp1.delete(k); const at = failed.findIndex((f) => f.key === k); if (at >= 0) failed.splice(at, 1); }
        notes = [...notes, ...abs.notes].slice(-20);
        rowErrors = abs.errors;
        const msg = new Map(abs.errors.map((e) => [e.externalId, e.message]));
        const before = new Map(retry.map((x) => [x.row.key, x.attempts]));
        const keep = retry.filter((x) => !plan.rows.some((r) => r.key === x.row.key)); // fresh version replaces an older retry
        // The fresh version keeps the row's try count (n24: the overlap row showed no "Tried N times"); a row given up
        // in step 1 and refused again here stays in the failed list instead of starting over as waiting.
        for (const r of plan.rows) if (refused.has(r.key) && !gaveUp1.has(r.key)) keep.push({ row: r, attempts: before.get(r.key) ?? 0, message: msg.get(r.key) ?? "Could not be saved." });
        retry = keep.slice(-RETRY_MAX_ROWS);
      } else counts.unchanged += plan.unchanged.length;
    }
    state = afterPage({ ...state, retry, failed: failed.slice(-200), runPages: pages, runRetried: { errored: [...errored1], gaveUp: [...gaveUp1] }, ...(notes.length ? { notes } : {}) }, page, counts, now());
    if (state.status === "idle") { const { runRetried: _done, ...rest } = state; state = { ...rest, runPages: 0 }; }
    return { state, done: state.status === "idle", rowErrors, fetched: page.records.length };
  } catch (e) {
    // Provider says the sync token expired: restart as backfill once; if we were already backfilling, back off instead.
    if (isResync(e) && state.watermark !== null) return { state: resetToBackfill(state), done: false, rowErrors: [], fetched: 0 };
    const err = e instanceof ProviderError ? e : new ProviderError("unknown", "Something went wrong while syncing. We will retry automatically.");
    // Permission denials from ctx.records (module code) stop the stream like provider auth errors.
    const denied = !(e instanceof ProviderError) && (e as { code?: string })?.code === "PERMISSION_DENIED";
    state = afterError(state, { code: denied ? "permission" : err.code, message: denied ? "The person this sync runs as can no longer change these records. Reconnect as someone who can." : err.message, retryAfterSeconds: err.retryAfterSeconds }, now());
    return { state, done: true, rowErrors: [], fetched: 0 };
  }
}

/**
 * Contract 1.3.1: lines name accounts and items by One id or match-key value, never by provider id. Provider
 * ids are resolved through our record links (kinds "account" and "product"). An item or tax rate we have not linked yet
 * is passed as is (it may be the SKU; otherwise the module answers "skipped" and the retry list sends it again after
 * the item stream has run). An ACCOUNT we have not linked yet is not sent at all: One finds
 * accounts by id, then code, then name, and keeps its own codes on import, so a raw provider value ("200", QuickBooks
 * id "79") could land on a different One account that happens to carry that code. Such rows are returned in `held`;
 * the caller files them on the retry list. Only the copy sent to the module changes: plan rows (and so link hashes and
 * the retry list) keep the provider values, so re-runs stay idempotent.
 */
export async function resolveLineRefs(rows: RecordUpsertRow[], store: Pick<SyncStore, "links">, held?: Set<string>): Promise<RecordUpsertRow[]> {
  rows = await resolveAllocations(rows, store);
  const acc = new Set<string>(), itm = new Set<string>(), tax = new Set<string>();
  for (const r of rows) for (const l of r.lines ?? []) {
    if (l.accountExternalId) acc.add(l.accountExternalId);
    if (l.itemExternalId) itm.add(l.itemExternalId);
    const t = (l as { taxRateExternalId?: string | null }).taxRateExternalId;
    if (t) tax.add(t);
  }
  if (!acc.size && !itm.size && !tax.size) return rows;
  const none = new Map<string, RecordLink>();
  const [accL, itmL, taxL] = await Promise.all([
    acc.size ? store.links("account", [...acc]) : none, itm.size ? store.links("product", [...itm]) : none, tax.size ? store.links("tax_rate", [...tax]) : none,
  ]);
  if (held) for (const r of rows) if ((r.lines ?? []).some((l) => l.accountExternalId && !accL.has(l.accountExternalId))) held.add(r.key);
  return rows.map((r) => !r.lines ? r : {
    ...r,
    lines: r.lines.map(({ accountExternalId, itemExternalId, ...rest }) => {
      // taxRate: a rate we have not linked yet goes as is; the module answers "skipped" and the retry list resends
      // it after the tax stream has run.
      const { taxRateExternalId, ...l } = rest as typeof rest & { taxRateExternalId?: string | null };
      return {
        ...l,
        ...(accountExternalId ? { account: accL.get(accountExternalId)?.recordId ?? accountExternalId } : {}),
        ...(itemExternalId ? { item: itmL.get(itemExternalId)?.recordId ?? itemExternalId } : {}),
        ...(taxRateExternalId ? { taxRate: taxL.get(taxRateExternalId)?.recordId ?? taxRateExternalId } : {}),
      };
    }),
  });
}

/**
 * Contract 1.3.1: documents name their customer / supplier and payments their bank account by One
 * id. Provider ids are resolved through our links (customer, vendor, account) into the destination's own field
 * (customer / supplier / account) when it has one and the provider record did not already carry a value there. An id
 * we have not linked yet is left out (the module falls back to counterparty_name); the resolved id is part of the
 * hash, so the record is sent again once the party has synced.
 */
const FIELD_REFS: { kinds: NeutralKind[]; from: string; linkKind: NeutralKind; to: string }[] = [
  { kinds: ["invoice"], from: "counterparty_external_id", linkKind: "customer", to: "customer" },
  { kinds: ["bill"], from: "counterparty_external_id", linkKind: "vendor", to: "supplier" },
  { kinds: ["payment"], from: "account_external_id", linkKind: "account", to: "account" },
];

export async function resolveFieldRefs(records: NeutralRecord[], store: Pick<SyncStore, "links">, destKeys: Set<string>): Promise<NeutralRecord[]> {
  const rules = FIELD_REFS.filter((x) => destKeys.has(x.to) && records.some((r) => x.kinds.includes(r.kind)));
  if (!rules.length) return records;
  const found = new Map<string, Map<string, { recordId: string }>>();
  for (const x of rules) {
    const ids = [...new Set(records.filter((r) => x.kinds.includes(r.kind)).map((r) => r.fields[x.from]).filter((v): v is string => typeof v === "string" && v !== ""))];
    if (ids.length) found.set(`${x.linkKind}>${x.to}`, await store.links(x.linkKind, ids));
  }
  return records.map((r) => {
    let fields = r.fields;
    for (const x of rules) {
      if (!x.kinds.includes(r.kind) || fields[x.to] !== undefined) continue;
      const ext = fields[x.from];
      const id = typeof ext === "string" ? found.get(`${x.linkKind}>${x.to}`)?.get(ext)?.recordId : undefined;
      if (id) fields = { ...fields, [x.to]: id };
    }
    return fields === r.fields ? r : { ...r, fields };
  });
}

/**
 * Payment allocations: provider document ids -> One invoice / bill ids through our links. An allocation whose
 * document was never brought in is left out (it stays unapplied credit in One); invoices and bills sync before
 * payments (stream order + dependsOn), so this only happens for documents outside the synced range.
 */
export async function resolveAllocations(rows: RecordUpsertRow[], store: Pick<SyncStore, "links">): Promise<RecordUpsertRow[]> {
  const inv = new Set<string>(), bill = new Set<string>();
  for (const r of rows) for (const a of r.allocations ?? []) (a.target === "erp.bill" ? bill : inv).add(a.document);
  if (!inv.size && !bill.size) return rows;
  const [invL, billL] = await Promise.all([inv.size ? store.links("invoice", [...inv]) : new Map(), bill.size ? store.links("bill", [...bill]) : new Map()]);
  return rows.map((r) => !r.allocations ? r : {
    ...r,
    allocations: r.allocations.flatMap((a) => {
      const id = (a.target === "erp.bill" ? billL : invL).get(a.document)?.recordId;
      return id ? [{ ...a, document: id }] : [];
    }),
  });
}

function addCounts(a: StreamState["counts"], b: StreamState["counts"]): StreamState["counts"] {
  const c = { ...a };
  for (const k of Object.keys(c) as (keyof typeof c)[]) c[k] += b[k];
  return c;
}

/** Test/backfill helper: run steps until the run finishes or `maxSteps` (guards runaway paging). */
export async function runToIdle(i: StepInput, maxSteps = 1000): Promise<StepResult & { steps: number }> {
  let state = i.state, steps = 0, fetched = 0;
  const rowErrors: StepResult["rowErrors"] = [];
  for (;;) {
    const r = await runStep({ ...i, state });
    state = r.state; steps++; fetched += r.fetched; rowErrors.push(...r.rowErrors);
    if (r.done || steps >= maxSteps) return { state, done: r.done, rowErrors, fetched, steps };
  }
}

/** In-memory SyncStore (tests and dry runs). */
export function memoryStore(): SyncStore & { all: Map<string, RecordLink & { createdBySource: boolean }>; conflicts: ConflictItem[]; touched: string[] } {
  const all = new Map<string, RecordLink & { createdBySource: boolean }>();
  const conflicts: ConflictItem[] = [];
  const touched: string[] = [];
  return {
    all, conflicts, touched,
    async touchLinks(ids) { touched.push(...ids); },
    async links(kind, ids) { return new Map(ids.flatMap((id) => { const l = all.get(`${kind}:${id}`); return l ? [[id, l] as const] : []; })); },
    async saveLinks(kind, _ref, updates, created) {
      for (const u of updates) {
        const prev = all.get(`${kind}:${u.externalId}`);
        all.set(`${kind}:${u.externalId}`, { recordId: u.recordId, lastValues: u.lastValues, valuesHash: u.valuesHash, createdBySource: prev?.createdBySource ?? created.has(u.externalId) });
      }
    },
    async saveConflicts(_ref, items) { conflicts.push(...items); },
  };
}
