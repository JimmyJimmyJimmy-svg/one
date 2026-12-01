/**
 * Pool-starvation deadlock (the demo seed hung on a production build).
 * Shape of the real case (messaging deliverFeed -> postMessage): N transactions at once, as many as the pool holds,
 * each inserts the SAME row (the Automations agent's channel membership), then the one holding the row lock reads
 * through the privileged connection (ctx.members()). The other N-1 sit on main-pool connections waiting for that lock.
 * Before the nested pool the read waited for a main-pool connection forever.
 *
 * Needs a database with the core migrations (one_app role, one.harden): ONE_TEST_DATABASE_URL=postgres://...
 * Skipped without it (like the Stripe/Twilio mock tests). Shows the old behaviour with ONE_DB_NESTED_POOL=0 (fails).
 *   ONE_TEST_DATABASE_URL=... node --test --experimental-strip-types packages/core/test/db-pool.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { createDb } from "../src/db-pool.ts";
import { coalescing } from "../src/coalesce.ts";

const url = process.env.ONE_TEST_DATABASE_URL;
const ssl = process.env.ONE_DB_SSL === "disable" || /@(127\.0\.0\.1|localhost)[:/]/.test(url ?? "") ? "disable" : undefined;

test("a transaction holding a lock can always make a privileged read, even when the pool is full of waiters", { skip: !url && "ONE_TEST_DATABASE_URL not set" }, async () => {
  const admin = postgres(url!, { max: 1, ssl: ssl === "disable" ? false : "require", onnotice: () => {} });
  const POOL = 4;
  const db = createDb({
    url: () => url!,
    env: { ONE_DB_POOL: String(POOL), ONE_DB_SSL: ssl, ONE_DB_PREPARE: "1", ONE_DB_NESTED_POOL: process.env.ONE_DB_NESTED_POOL },
  });
  const ws = randomUUID();
  await admin.unsafe(`create schema if not exists one_pooltest; select one.harden_schema('one_pooltest');
    create table if not exists one_pooltest.members (workspace_id uuid not null, channel text not null, principal text not null, primary key (workspace_id, channel, principal));
    select one.harden('one_pooltest', 'members');`);
  let timer: NodeJS.Timeout | undefined;
  let deliveries: Promise<number>[] = [];
  try {
    deliveries = Array.from({ length: POOL }, () =>
      db.tenantTx(ws, null, async (tx) => {
        await tx`insert into one_pooltest.members (workspace_id, channel, principal) values (${ws}, 'sales', 'automations') on conflict do nothing`;
        await new Promise((r) => setTimeout(r, 100)); // let the other deliveries reach the insert and wait on this row
        const [r] = await db.sql()<{ n: number }[]>`select count(*)::int as n from one_pooltest.members where workspace_id = ${ws}`;
        return r!.n;
      }));
    const outcome = await Promise.race([
      Promise.all(deliveries).then((ns) => ({ done: true as const, ns })),
      new Promise<{ done: false }>((r) => { timer = setTimeout(() => r({ done: false }), 8000); }),
    ]);
    assert.ok(outcome.done, `deadlock: ${POOL} transactions on a ${POOL}-connection pool did not finish in 8 s`);
    assert.equal(outcome.ns.length, POOL);
    assert.equal(db.nestedPoolSize() >= 1, true);
  } finally {
    clearTimeout(timer);
    // On failure the transactions are stuck: end them from the server side so the test process can exit.
    await admin`select pg_terminate_backend(pid) from pg_stat_activity where pid <> pg_backend_pid() and query like '%one_pooltest.members%'`;
    await Promise.race([Promise.allSettled(deliveries), new Promise((r) => setTimeout(r, 3000))]);
    await db.end().catch(() => {});
    await admin.unsafe(`drop schema if exists one_pooltest cascade`);
    await admin.end();
  }
});

test("reserveAI shape: privileged transactions serialised on one lock can still read the AI gate", { skip: !url && "ONE_TEST_DATABASE_URL not set" }, async () => {
  // services.ts reserveAI: privilegedTx -> pg_advisory_xact_lock('ai:'+ws) -> aiCallerGate reads via sql().
  // Before privilegedTx marked the context, N concurrent AI calls in one workspace on an N-connection pool hung.
  const admin = postgres(url!, { max: 1, ssl: ssl === "disable" ? false : "require", onnotice: () => {} });
  const POOL = 4;
  const db = createDb({
    url: () => url!,
    env: { ONE_DB_POOL: String(POOL), ONE_DB_SSL: ssl, ONE_DB_PREPARE: "1", ONE_DB_NESTED_POOL: process.env.ONE_DB_NESTED_POOL },
  });
  const key = `ai:pooltest-${randomUUID()}`;
  let timer: NodeJS.Timeout | undefined;
  let calls: Promise<number>[] = [];
  try {
    calls = Array.from({ length: POOL }, () =>
      db.privilegedTx(async (tx) => {
        await tx`select pg_advisory_xact_lock(hashtext(${key}))`;
        await new Promise((r) => setTimeout(r, 100));
        const [r] = await db.sql()<{ n: number }[]>`select 1 as n /* pooltest-gate */`;
        return r!.n;
      }));
    const outcome = await Promise.race([
      Promise.all(calls).then(() => true),
      new Promise<false>((r) => { timer = setTimeout(() => r(false), 8000); }),
    ]);
    assert.ok(outcome, `deadlock: ${POOL} privileged transactions on one advisory lock did not finish in 8 s`);
  } finally {
    clearTimeout(timer);
    await admin`select pg_terminate_backend(pid) from pg_stat_activity where pid <> pg_backend_pid() and (query like '%pg_advisory_xact_lock%' or query like '%pooltest-gate%')`;
    await Promise.race([Promise.allSettled(calls), new Promise((r) => setTimeout(r, 3000))]);
    await db.end().catch(() => {});
    await admin.end();
  }
});

test("nested pool: default max(2, pool/4), ONE_DB_NESTED_POOL overrides, 0 = off", () => {
  const size = (env: Record<string, string | undefined>) => createDb({ url: () => "postgres://x@127.0.0.1/x", env }).nestedPoolSize();
  assert.equal(size({}), 2);
  assert.equal(size({ ONE_DB_POOL: "16" }), 4);
  assert.equal(size({ ONE_DB_POOL: "4" }), 2);
  assert.equal(size({ ONE_DB_NESTED_POOL: "3" }), 3);
  assert.equal(size({ ONE_DB_NESTED_POOL: "0" }), 0);
});

test("job kicker coalescing: one run at a time, calls during a run served by one follow-up sized to them", async () => {
  let active = 0, peak = 0;
  const runs: number[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const kick = coalescing(async (n) => {
    active++; peak = Math.max(peak, active); runs.push(n);
    if (runs.length === 1) await gate;
    active--;
  });
  const first = kick();
  const during = Array.from({ length: 30 }, () => kick()); // 30 events published while the first run works
  release();
  await Promise.all([first, ...during]);
  assert.equal(peak, 1);
  assert.deepEqual(runs, [1, 30]);
  await kick(); // after everything settled, a new call starts a new run
  assert.deepEqual(runs, [1, 30, 1]);
  // A failing run does not wedge the kicker.
  const bad = coalescing(async () => { throw new Error("boom"); });
  await bad(); await bad();
});
