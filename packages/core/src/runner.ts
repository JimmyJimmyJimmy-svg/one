import "server-only";
import type { OneEvent, EventType, EmailMessage } from "@one/contract";
import { sql, outsideTx, poolSize } from "./db";
import { getModule, installedModules } from "./registry";
import { EMAIL_JOB, EVENT_JOB, HELD_EVENT_DAYS, activeModuleIds, sweepStaleAIReservations } from "./services";
import { buildContext } from "./context";
import { systemActor, syncDefaultGrants } from "./workspaces";
import { sendEmailRaw } from "./integrations/email";
import { lastSlot } from "./cron";
import { config, jobOrigin } from "./env";
import { AI_INVOICE_JOB, enqueueDueInvoices, invoiceMonth } from "./billing";

export { cronMatches, lastSlot } from "./cron";

/** dedupe_key of recurring cron ticks (see tickCron). */
export const CRON_DEDUPE = "__cron";

type JobRow = { id: string; workspace_id: string; module_id: string; name: string; payload: Record<string, unknown>; attempts: number; max_attempts: number; actor_id: string | null };


/**
 * Claim and run due jobs (event deliveries, emails, module jobs). Safe to call concurrently (SKIP LOCKED).
 *
 * Jobs are claimed one at a time, just before each runs, so a job never sits "running" while it waits behind others
 * (that made slow batches look crashed after 10 minutes and run twice). Work a person is waiting for (event
 * deliveries, emails, one-off jobs) is claimed before recurring cron ticks: staging 2026-11-27 23:07Z, 720 hourly
 * Marketing rollups (~4 s each) became due at once and every chat card, CRM-to-Marketing sync and form lead queued
 * behind them for 30+ minutes.
 *
 * opts.anyOrigin (dev drain scoped to one workspace only): also claim that workspace's jobs enqueued by another
 *   server sharing the DB. An explicit test request owns the workspace; background cron never sets it.
 * opts.cron (default true): false = never claim recurring cron ticks (the after-request kicker: a person's request
 *   must not pay for maintenance work).
 * opts.lanes (default 1): jobs run concurrently in this many lanes; "pool" = a quarter of the DB pool (as createWorkspace).
 * opts.deadlineMs: stop claiming new jobs after this long (jobs already started run to the end).
 */
/**
 * Names of recurring (cron) jobs. Their ticks normally carry dedupe_key CRON_DEDUPE; a server on pre-coalescing code
 * sharing the DB (old Vercel staging, 11-20 build) still enqueues them key-less with origin null and an empty payload.
 * Those are ticks too: staging 2026-11-28 05:15Z, 1,724 such legacy ticks were claimed AHEAD of event deliveries and
 * agent replies (they looked like one-off work), so a live agent reply waited 5+ min.
 */
function cronJobNames(): string[] {
  return installedModules().flatMap((m) => (m.jobs ?? []).filter((j) => j.cron).map((j) => j.name));
}

export type RunOpts = { anyOrigin?: boolean; cron?: boolean; lanes?: number | "pool"; deadlineMs?: number };

export function runDueJobs(limit = 20, workspaceId?: string, opts?: RunOpts): Promise<{ ran: number; failed: number }> {
  return outsideTx(() => runDueJobsInner(limit, workspaceId ?? null, {
    anyOrigin: !!(opts?.anyOrigin && workspaceId), cron: opts?.cron ?? true,
    lanes: Math.max(1, Math.floor(opts?.lanes === "pool" ? poolSize() / 4 : opts?.lanes ?? 1)), deadline: opts?.deadlineMs ? Date.now() + opts.deadlineMs : Infinity,
  }));
}

async function runDueJobsInner(limit: number, ws: string | null, o: { anyOrigin: boolean; cron: boolean; lanes: number; deadline: number }): Promise<{ ran: number; failed: number }> {
  const { anyOrigin } = o;
  // Stale "running" jobs (crashed or timed out) are failed once out of attempts, else retried.
  await sql()`update one.jobs set status = 'failed', last_error = coalesce(last_error, 'timed out')
    where status = 'running' and locked_at < now() - interval '10 minutes' and attempts >= max_attempts
      and (${ws}::uuid is null or workspace_id = ${ws}::uuid) and (${anyOrigin} or origin is null or origin = ${jobOrigin()})`;
  const ticks = cronJobNames();
  const claimOne = async (): Promise<JobRow | undefined> => {
    const [j] = await sql()<JobRow[]>`
      update one.jobs j set status = 'running', locked_at = now(), attempts = attempts + 1
      where id = (
        select id from one.jobs
        where attempts < max_attempts and ((status = 'pending' and run_at <= now()) or (status = 'running' and locked_at < now() - interval '10 minutes'))
          and (${ws}::uuid is null or workspace_id = ${ws}::uuid)
          and (${anyOrigin} or origin is null or origin = ${jobOrigin()}) -- only the server that enqueued it (shared dev/staging DB)
          and name not like 'test.hold.%' -- e2e fixtures that must stay overdue (tests/catching-up.spec.ts); never real work
          and (${o.cron} or not (dedupe_key is not distinct from ${CRON_DEDUPE} or (dedupe_key is null and payload = '{}'::jsonb and name = any(${ticks}::text[]))))
        order by (dedupe_key is not distinct from ${CRON_DEDUPE} or (dedupe_key is null and payload = '{}'::jsonb and name = any(${ticks}::text[]))), run_at
        limit 1 for update skip locked)
      returning j.id, j.workspace_id, j.module_id, j.name, j.payload, j.attempts, j.max_attempts, j.actor_id`;
    return j;
  };
  let ran = 0, failed = 0, claimed = 0, empty = false;
  const lane = async () => {
    while (!empty && claimed < limit && Date.now() < o.deadline) {
      claimed++;
      const j = await claimOne();
      if (!j) { empty = true; claimed--; return; }
      ran++;
      try {
        // No in-process timeout (a promise can't be cancelled; a retry would run alongside it). A job killed with
        // its function stays "running" and is reclaimed after 10 minutes, counting as an attempt.
        const held = await runOne(j);
        await sql()`update one.jobs set status = ${held ? "held" : "done"}, last_error = null where id = ${j.id}`;
      } catch (e) {
        failed++;
        const msg = String((e as Error)?.stack ?? e).slice(0, 2000);
        const final = j.attempts >= j.max_attempts;
        await sql()`update one.jobs set status = ${final ? "failed" : "pending"}, last_error = ${msg},
          run_at = now() + (${Math.min(2 ** j.attempts * 30, 3600)} || ' seconds')::interval where id = ${j.id}`;
      }
    }
  };
  // allSettled: a lane that throws (pool/connect timeout) must not return the call while other lanes still run jobs.
  const settled = await Promise.allSettled(Array.from({ length: Math.min(o.lanes, limit) }, lane));
  const err = settled.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (err) throw err.reason;
  return { ran, failed };
}

/**
 * How long (seconds) the oldest due job a person is waiting for (event delivery, email, one-off job; not recurring
 * cron ticks) has waited in this workspace. 0 = nothing overdue. Shown as "catching up" in the shell (
 * background work ran 30 min behind with no signal). Only this server's jobs count (shared staging DB).
 */
export async function backgroundLagSeconds(workspaceId: string): Promise<number> {
  const [r] = await sql()<{ lag: number | null }[]>`
    select extract(epoch from now() - min(run_at))::float8 as lag from one.jobs
    where workspace_id = ${workspaceId} and status = 'pending' and run_at <= now() and attempts < max_attempts
      and dedupe_key is distinct from ${CRON_DEDUPE} and (origin is null or origin = ${jobOrigin()})
      and not (dedupe_key is null and payload = '{}'::jsonb and name = any(${cronJobNames()}::text[]))`;
  return Math.max(0, Math.floor(r?.lag ?? 0));
}

/** Returns true when the delivery was kept for later (its app is off). */
async function runOne(j: JobRow): Promise<boolean | void> {
  if (j.module_id === "core") {
    if (j.name === EMAIL_JOB) {
      const r = await sendEmailRaw(j.workspace_id, j.payload as unknown as EmailMessage);
      if (r.status === "failed") throw new Error(r.error ?? "email failed");
      return;
    }
    if (j.name === AI_INVOICE_JOB) {
      // Monthly AI invoice (billing.ts): idempotent per workspace + period, so a retry never bills twice.
      const r = await invoiceMonth(j.workspace_id, String((j.payload as { period?: unknown }).period ?? ""));
      console.info(`[billing] invoice ws=${j.workspace_id} period=${String(j.payload.period)} -> ${r.status} ${r.amountCents}c`);
      return;
    }
    throw new Error(`Unknown core job ${j.name}`);
  }
  const mod = getModule(j.module_id);
  if (!mod) throw new Error(`Module ${j.module_id} not installed`);
  if (!(await activeModuleIds(j.workspace_id)).includes(mod.id)) {
    // Switched off after this was queued: keep event deliveries for re-enable (releaseHeldEvents); drop other jobs.
    return j.name === EVENT_JOB;
  }
  // Handlers and jobs always act as the workspace's Automations agent; the cause is ctx.triggeredBy.
  const ctx = buildContext(await systemActor(j.workspace_id), mod.id, j.actor_id);
  if (j.name === EVENT_JOB) {
    const { eventId, subId, replayed } = j.payload as { eventId: string; subId: string; replayed?: boolean };
    const sub = mod.events?.consumes?.find((s) => s.id === subId);
    if (!sub) return; // subscription removed in a later version
    const [ev] = await sql()<{ id: string; type: string; workspace_id: string; actor_id: string | null; payload: unknown; occurred_at: Date; source: OneEvent["source"] | null }[]>`
      select id, type, workspace_id, actor_id, payload, occurred_at, source from one.events where id = ${eventId} and workspace_id = ${j.workspace_id}`;
    if (!ev) return;
    const event: OneEvent = { id: ev.id, type: ev.type as EventType, workspaceId: ev.workspace_id, actorId: ev.actor_id, payload: ev.payload as never, occurredAt: ev.occurred_at.toISOString(), ...(replayed ? { replayed: true } : {}), ...(ev.source ? { source: ev.source } : {}) };
    await sub.handler(event as never, ctx);
    return;
  }
  const def = mod.jobs?.find((d) => d.name === j.name);
  if (!def) throw new Error(`Job ${j.name} not defined by ${mod.id}`);
  await def.handler(j.payload as never, ctx);
}

/**
 * Enqueue recurring module jobs whose latest slot has not run yet (at most once per slot per workspace).
 * The first time a (workspace, job) pair is seen, the current slot is recorded without running, so a newly
 * activated module starts at the next slot instead of replaying a past one.
 */
export async function tickCron(now = new Date(), workspaceId?: string): Promise<number> {
  const only = workspaceId ?? null;
  let enq = 0;
  const defs = installedModules().flatMap((m) => (m.jobs ?? []).filter((j) => j.cron).map((j) => ({ m: m.id, j })));
  for (const { m, j } of defs) {
    const slot = lastSlot(j.cron!, now);
    if (!slot) continue;
    const due = await sql()<{ workspace_id: string }[]>`
      with ws as (select workspace_id from one.workspace_modules where module_id = ${m} and active
        and (${only}::uuid is null or workspace_id = ${only}::uuid)),
      first_seen as (
        insert into one.cron_runs (workspace_id, job_name, last_slot)
        select workspace_id, ${j.name}, ${slot} from ws
        where not exists (select 1 from one.cron_runs c where c.workspace_id = ws.workspace_id and c.job_name = ${j.name})
        on conflict do nothing returning workspace_id),
      advanced as (
        update one.cron_runs c set last_slot = ${slot}
        where c.job_name = ${j.name} and c.last_slot < ${slot} and c.workspace_id in (select workspace_id from ws)
        returning c.workspace_id)
      select workspace_id from advanced`;
    if (due.length) {
      // Coalesce: at most one pending tick per (workspace, job). A tick processes whatever is due, so a backlog of
      // identical ticks adds load and nothing else (staging 2026-11-26: 448k pending ticks from ~180 test workspaces).
      const ins = await sql()`insert into one.jobs (workspace_id, module_id, name, payload, dedupe_key, origin)
        select x, ${m}, ${j.name}, '{}'::jsonb, ${CRON_DEDUPE}, ${jobOrigin()} from unnest(${due.map((d) => d.workspace_id)}::uuid[]) x
        on conflict (workspace_id, name, dedupe_key) where dedupe_key is not null and status = 'pending'
        -- A pending tick owned by another (possibly dead) server, or parked in retry backoff, is taken over and made
        -- due now; otherwise a stale tick would swallow every later slot.
        do update set origin = excluded.origin, run_at = least(one.jobs.run_at, now())
        where one.jobs.origin is distinct from excluded.origin or one.jobs.run_at > now()`;
      enq += ins.count;
    }
  }
  // Paid AI: from the 1st (UTC), one invoice job per workspace for last month (billing.ts enqueueDueInvoices).
  await sweepStaleAIReservations().catch((e) => console.error(`[ai] sweep reservations: ${(e as Error).message}`));
  if (config.paidAi()) enq += await enqueueDueInvoices(now, only ?? undefined).catch((e) => { console.error(`[billing] enqueue invoices: ${(e as Error).message}`); return 0; });
  await syncDefaultGrants(only ?? undefined);
  return enq;
}

/** Housekeeping: drop old realtime log rows, finished jobs, expired sessions/links, old rate-limit windows. */
export async function prune() {
  await sql()`delete from one.realtime_log where at < now() - interval '1 day'`;
  await sql()`delete from one.jobs where status in ('done','cancelled') and created_at < now() - interval '7 days'`;
  await sql()`delete from one.sessions where expires_at < now()`;
  await sql()`delete from one.magic_links where expires_at < now() - interval '1 day'`;
  await sql()`delete from one.rate_limits where window_start < now() - interval '2 days'`;
  await sql()`delete from one.request_errors where at < now() - interval '14 days'`;
  await sql()`delete from one.jobs where status = 'held' and created_at < now() - (${HELD_EVENT_DAYS} || ' days')::interval`;
  // Legacy: servers on pre-coalescing code (a stale deployment sharing the DB) still add one key-less tick per slot.
  // Keep the newest pending one per (workspace, job); a tick processes whatever is due, so the rest are no-ops.
  const cronNames = cronJobNames();
  if (cronNames.length) await sql()`delete from one.jobs where id in (
    select id from (select id, row_number() over (partition by workspace_id, module_id, name, origin order by run_at desc, id desc) rn
      from one.jobs where status = 'pending' and dedupe_key is null and payload = '{}'::jsonb and name = any(${cronNames})) d
    where d.rn > 1)`;
}

/**
 * Record a server render / action / route error (instrumentation onRequestError). Never throws: error logging
 * must not turn one failure into two. Workspace is taken from a /w/<slug> path when there is one.
 */
export async function recordRequestError(e: {
  digest?: string; path: string; method?: string; routePath?: string; routeType?: string; message: string; stack?: string;
}): Promise<void> {
  try {
    await outsideTx(async () => {
      const slug = /^\/w\/([^/?#]+)/.exec(e.path)?.[1] ?? null;
      await sql()`insert into one.request_errors (workspace_id, digest, path, method, route_path, route_type, message, stack, origin)
        values ((select id from one.workspaces where slug = ${slug}), ${e.digest ?? null}, ${e.path.slice(0, 500)}, ${e.method ?? null},
          ${e.routePath ?? null}, ${e.routeType ?? null}, ${e.message.slice(0, 2000)}, ${(e.stack ?? "").slice(0, 4000) || null}, ${jobOrigin()})`;
    });
  } catch {
    /* logging is best-effort */
  }
}
// apps/web/instrumentation.ts runs outside the server-only bundle; it finds the recorder here once core has loaded.
(globalThis as { __oneRecordRequestError?: typeof recordRequestError }).__oneRecordRequestError = recordRequestError;
