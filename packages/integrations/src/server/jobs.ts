/**
 * Sync jobs. integrations.sync.schedule (cron, every 15 min) enqueues one integrations.sync.page job per due stream
 * (dedupe key = stream id, so a stream never runs twice at once); each page job runs ONE runner step and re-enqueues
 * itself while the run has more pages (fits serverless time limits).
 * Acting principal (contract 1.3.1): ctx.connections.actingContext = the member who made the connection, permissions
 * re-checked per call; if they left or lost access the stream needs attention, naming them.
 */
import { randomUUID } from "node:crypto";
import { job, type ModuleContext, type RecordFieldValue, type RecordRef } from "@one/contract";
import { CONNECTORS } from "../connectors.ts";
import { runStep } from "../sync/runner.ts";
import { missingImportOptions, moduleMergedFields, newStream, type StreamState } from "../sync/engine.ts";
import { dbStore, saveStreamState } from "./store.ts";
import { clientFor, kickConnection } from "./service.ts";
import type { NeutralKind } from "../providers/types.ts";

declare module "@one/contract" {
  interface OneJobs {
    "integrations.sync.schedule": Record<string, never>;
    "integrations.sync.page": { streamId: string; lease?: string };
  }
  interface OneEvents {
    "integrations.sync.completed": { connectionId: string; provider: string; kind: string; created: number; updated: number; conflicts: number; errors: number };
    "integrations.connection.needs_attention": { connectionId: string; provider: string; message: string };
  }
}

interface StreamRow { id: string; connection_id: string; provider: string; kind: string; record_ref: string | null; enabled: boolean; interval_minutes: number; conflict_policy: "keep_one" | "take_incoming"; options: Record<string, RecordFieldValue> | null; state: Partial<StreamState> }

const loadStream = (ctx: ModuleContext, id: string) =>
  ctx.db.tx((sql) => sql<StreamRow>`select id, connection_id, provider, kind, record_ref, enabled, interval_minutes, conflict_policy, options, state
    from one_integrations.streams where workspace_id = one.current_workspace_id() and id = ${id}`).then((r) => r[0] ?? null);

const asState = (s: Partial<StreamState>): StreamState => ({ ...newStream(), ...s });

/**
 * Engine state for this step (checker B1). The status COLUMN is what people and the scheduler change (Sync now,
 * reconnect, resume, saving a missing choice reset it); a stale "needs_attention" left inside the saved state must not
 * stop the run. The lease rides along in the state so the continuation job can prove it owns the run.
 */
function runState(row: { state: Partial<StreamState> }, lease: string): StreamState & { lease: string } {
  const st = asState(row.state);
  const base = st.status === "needs_attention" || st.status === "paused" ? { ...st, status: "idle" as const, attempts: 0, lastError: null } : st;
  return { ...base, lease };
}

export const scheduleJob = job("integrations.sync.schedule", async (_p, ctx) => {
  const rows = await ctx.db.tx((sql) => sql<{ id: string; connection_id: string; status: string; stale: boolean }>`select id, connection_id, status,
      (status = 'running' and updated_at < now() - interval '30 minutes') as stale
    from one_integrations.streams where workspace_id = one.current_workspace_id() and enabled
      and (status in ('idle', 'backoff') or (status = 'running' and updated_at < now() - interval '30 minutes')) limit 500`);
  // A run whose page job died (deploy, crash) resumes from its saved cursor; nothing is skipped.
  for (const r of rows) if (r.stale) await ctx.jobs.enqueue("integrations.sync.page", { streamId: r.id }, { key: r.id });
  // Due streams per connection, in dependency order (a stream waits for the ones it depends on to finish a run).
  for (const connId of new Set(rows.filter((r) => !r.stale).map((r) => r.connection_id))) await kickConnection(ctx, connId);
}, "*/15 * * * *");

/** One row per finished run, for the connection's history. */
async function recordRun(ctx: ModuleContext, streamId: string, before: StreamState, after: StreamState): Promise<void> {
  // check B3 n11: rows still waiting at the end of the run (tried again on the next sync) are part of what it did,
  // so its log line does not read "No changes" while the list shows rows waiting.
  const waiting = (after.retry ?? []).length;
  const outcome = after.status === "idle" ? (after.counts.errors > 0 || waiting > 0 ? "partial" : "ok") : "failed";
  await ctx.db.tx((sql) => sql`insert into one_integrations.runs (workspace_id, stream_id, mode, started_at, finished_at, outcome, counts, error_message)
    values (one.current_workspace_id(), ${streamId}, ${before.watermark ? "incremental" : "backfill"}, ${after.runStartedAt ?? before.runStartedAt ?? new Date().toISOString()}, now(),
            ${outcome}, ${sql.json({ ...after.counts, ...(waiting ? { waiting } : {}) })}, ${after.status === "idle" ? null : (after.lastError?.message ?? null)?.slice(0, 500) ?? null})`);
}

/** Atomically take the stream for this job; returns the lease or null. */
async function claimStream(ctx: ModuleContext, streamId: string, lease: string | undefined): Promise<string | null> {
  if (lease) {
    const r = await ctx.db.tx((sql) => sql<{ id: string }>`update one_integrations.streams set updated_at = now()
      where workspace_id = one.current_workspace_id() and id = ${streamId} and enabled and status = 'running' and state->>'lease' = ${lease} returning id`);
    return r[0] ? lease : null;
  }
  const next = randomUUID();
  const r = await ctx.db.tx((sql) => sql<{ id: string }>`update one_integrations.streams set status = 'running', updated_at = now(),
      state = jsonb_set(state, '{lease}', to_jsonb(${next}::text))
    where workspace_id = one.current_workspace_id() and id = ${streamId} and enabled
      and (status in ('idle', 'backoff') or (status = 'running' and updated_at < now() - interval '30 minutes')) returning id`);
  return r[0] ? next : null;
}

export const pageJob = job("integrations.sync.page", async (p, ctx) => {
  const { streamId } = p;
  const row = await loadStream(ctx, streamId);
  if (!row || !row.enabled) return;
  // Claim the stream (checker B2): one page job per stream at a time. A fresh job claims an idle / backoff stream or a
  // stale run (30 min); a continuation must hold the run's lease. Duplicates (Sync now during a run, a webhook, a
  // scheduler tick) find nothing to claim and stop.
  const lease = await claimStream(ctx, row.id, (p as { lease?: string }).lease);
  if (!lease) return;
  const release = (status: "idle" | "paused") => ctx.db.tx((sql) => sql`update one_integrations.streams set status = ${status}, updated_at = now()
    where workspace_id = one.current_workspace_id() and id = ${row.id} and state->>'lease' = ${lease}`);
  const def = CONNECTORS[row.provider];
  const conn = await ctx.connections.get(row.connection_id);
  if (!def || !conn || conn.status === "disconnected" || conn.status === "paused") { await release(conn?.status === "paused" ? "paused" : "idle"); return; }
  const client = clientFor(ctx, def, conn);
  let actor: ModuleContext;
  try { actor = await ctx.connections.actingContext(conn.id); }
  catch (e) {
    if ((e as { code?: string })?.code !== "PERMISSION_DENIED") throw e;
    const who = (await ctx.members()).find((m) => m.principal.id === conn.createdBy)?.principal.name ?? "The person who connected it";
    const message = `${who} can no longer bring in these records, so syncing stopped. Reconnect ${def.provider === "quickbooks" ? "QuickBooks" : conn.label} as someone who can.`;
    await ctx.connections.setStatus(conn.id, "needs_attention", message);
    await ctx.events.publish("integrations.connection.needs_attention", { connectionId: conn.id, provider: row.provider, message });
    await release("idle");
    return;
  }
  let destKeys = new Set<string>();
  let moduleFields = new Set<string>();
  let mapping: Record<string, string | null> = {};
  if (row.record_ref) {
    const types = await actor.records.types();
    const type = types.find((t) => t.ref === row.record_ref);
    destKeys = new Set(type?.fields.filter((f) => !f.readOnly).map((f) => f.key) ?? []);
    moduleFields = moduleMergedFields(type?.fields ?? []);
    // A required batch option (e.g. the audience's consent choice) with no value blocks the sync instead of guessing.
    const missing = type ? missingImportOptions(type, row.options ?? undefined) : [];
    if (type && missing.length) {
      const message = `Before syncing into ${type.pluralLabel}, choose: ${missing.join(", ")}. Open the connection's settings to set it.`;
      await saveStreamState((fn) => ctx.db.tx(fn), row.id, { ...asState(row.state), status: "needs_attention", lastError: { code: "invalid", message, at: new Date().toISOString() } });
      await ctx.connections.setStatus(conn.id, "needs_attention", message);
      await ctx.events.publish("integrations.connection.needs_attention", { connectionId: conn.id, provider: row.provider, message });
      return;
    }
    const [m] = await ctx.db.tx((sql) => sql<{ mapping: Record<string, string | null> }>`select mapping from one_integrations.mappings
      where workspace_id = one.current_workspace_id() and connection_id = ${row.connection_id} and kind = ${row.kind}`);
    mapping = m?.mapping ?? {};
  }
  const r = await runStep({
    client, provider: row.provider, connectionId: row.connection_id, kind: row.kind as NeutralKind, recordRef: row.record_ref as RecordRef | null,
    state: runState(row, lease), mapping, destKeys, moduleFields, options: row.options ?? undefined, conflictPolicy: row.conflict_policy,
    // One transaction for module write + links (nested ctx.db.tx and ctx.records.upsert join it): no duplicate creates.
    store: dbStore((fn) => actor.db.tx(fn), row.connection_id,
      async (ref, ids) => (await actor.records.list(ref, { cursor: null, limit: ids.length, ids })).rows.map((r) => ({ id: r.id, updatedAt: r.updatedAt }))),
    upsert: (ref, input) => actor.records.upsert(ref, input),
    atomic: (fn) => actor.db.tx(() => fn()),
  });
  await saveStreamState((fn) => ctx.db.tx(fn), row.id, r.state);
  if (!r.done) { await ctx.jobs.enqueue("integrations.sync.page", { streamId: row.id, lease }, { key: row.id }); return; }
  await recordRun(ctx, row.id, asState(row.state), r.state);
  if (r.state.status === "idle") {
    // Streams that were waiting for this one (invoices after customers) start now instead of at the next tick.
    await kickConnection(ctx, row.connection_id);
    const c = r.state.counts;
    await ctx.events.publish("integrations.sync.completed", { connectionId: row.connection_id, provider: row.provider, kind: row.kind, created: c.created, updated: c.updated, conflicts: c.conflicts, errors: c.errors });
  } else if (r.state.status === "needs_attention" && r.state.lastError) {
    await ctx.connections.setStatus(conn.id, "needs_attention", r.state.lastError.message);
    await ctx.events.publish("integrations.connection.needs_attention", { connectionId: conn.id, provider: row.provider, message: r.state.lastError.message });
  }
});
