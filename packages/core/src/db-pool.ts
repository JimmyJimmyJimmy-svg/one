/**
 * Connection pools + the per-request transaction store behind ctx.db.tx (no "server-only" import, so the database
 * test in packages/core/test/db-pool.test.ts can load it; app code imports ./db, which binds it to the server env).
 *
 * Two pools (fix for a demo-seed deadlock):
 *   main   - transactions and every statement outside a transaction (ONE_DB_POOL, default 8).
 *   nested - a privileged statement issued while a ctx.db.tx is open in the same async context (ctx.members(),
 *            the AI gate, settings reads...). Default max(2, ONE_DB_POOL/4); ONE_DB_NESTED_POOL=0 turns it off.
 * Why: such a statement used to wait for a main-pool connection while its transaction held row locks. When every
 * other main-pool connection was waiting on those locks (8 event deliveries posting into one channel: each inserts the
 * same channel member, then reads the member list from the pool), nothing could ever free one: the process hung
 * until it was killed. A nested statement now never waits on a connection that may be waiting on its transaction.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import postgres from "postgres";
import type { Sql as ContractSql } from "@one/contract";

export type PgSql = postgres.Sql<Record<string, unknown>>;
/** Either the pool or an open transaction; both support tagged templates and .json(). */
export type Q = PgSql | postgres.TransactionSql<Record<string, unknown>>;
type Store = { ws: string; tx: Q; open: boolean };
/** Where the pools and the store live (globalThis in the app: one instance across bundles and hot reloads). */
export type DbHolder = { __oneSql?: PgSql; __oneSqlNested?: PgSql; __oneTx?: AsyncLocalStorage<Store> };

export type DbOptions = {
  url: () => string;
  env?: Record<string, string | undefined>;
  holder?: DbHolder;
};

export function createDb(opts: DbOptions) {
  const env = opts.env ?? process.env;
  const g: DbHolder = opts.holder ?? {};
  /** Pool size of the privileged connection (ONE_DB_POOL, default 8). */
  const poolSize = () => Number(env.ONE_DB_POOL || 8);
  /** Nested-statement pool size; 0 = off (nested statements share the main pool, the old behaviour). */
  const nestedPoolSize = () => {
    const v = env.ONE_DB_NESTED_POOL;
    if (v !== undefined && v !== "") return Math.max(0, Math.floor(Number(v) || 0));
    return Math.max(2, Math.floor(poolSize() / 4));
  };
  const connect = (max: number): PgSql =>
    postgres(opts.url(), {
      // Transaction-mode pooler needs prepare:false. ONE_DB_PREPARE=1 for a session pooler or a direct/local server.
      prepare: env.ONE_DB_PREPARE === "1",
      max,
      idle_timeout: 20,
      connect_timeout: 10,
      // ONE_DB_SSL=disable only for a database on the same host (127.0.0.1); remote stays TLS-required.
      ssl: env.ONE_DB_SSL === "disable" ? false : "require",
      onnotice: () => {},
    });
  const main = (): PgSql => (g.__oneSql ??= connect(poolSize()));
  const nested = (): PgSql => {
    if (nestedPoolSize() === 0) return main();
    return (g.__oneSqlNested ??= connect(nestedPoolSize()));
  };

  const als = () => (g.__oneTx ??= new AsyncLocalStorage<Store>());
  /** The current transaction store, ignoring one that already committed/rolled back (leaked into a continuation). */
  const live = () => { const s = als().getStore(); return s?.open ? s : undefined; };

  /**
   * Privileged connection (database owner, bypasses RLS). Core-internal only; never handed to modules.
   * Inside an open ctx.db.tx it is the nested pool (see the file comment); otherwise the main pool.
   */
  function sql(): PgSql {
    return live() ? nested() : main();
  }

  /**
   * The connection core side effects for workspace `ws` should use: the module's open ctx.db.tx (so the effect
   * commits/rolls back with it, under one_app + RLS) or the privileged pool.
   */
  function q(ws: string): Q {
    const s = live();
    return s && s.ws === ws ? s.tx : sql();
  }
  const inTx = (ws: string) => live()?.ws === ws;

  /** Run fn with no transaction store (after() callbacks and job execution must never inherit a request's tx). */
  function outsideTx<T>(fn: () => T): T {
    return als().exit(fn);
  }

  /** Throw when a non-transactional service is used inside ctx.db.tx (would hold a second pool connection). */
  function assertNotInTx(ws: string, what: string) {
    if (inTx(ws)) throw new Error(`${what} cannot be used inside ctx.db.tx; call it before or after the transaction`);
  }

  /**
   * Tenant-scoped transaction: switches to the restricted one_app role and binds workspace + principal so
   * row-level security limits every row to the workspace. This is what modules receive as ctx.db.tx.
   */
  async function tenantTx<T>(workspaceId: string, principalId: string | null, fn: (s: ContractSql) => Promise<T>): Promise<T> {
    const outer = live();
    if (outer && outer.ws === workspaceId) {
      // Nested ctx.db.tx (e.g. modules.call inside a tx) joins the outer transaction.
      const tx = outer.tx as postgres.TransactionSql<Record<string, unknown>>;
      return fn(wrap(tx));
    }
    // Always the main pool: the nested pool is for short statements, never for holding a transaction open.
    const out = await main().begin(async (tx) => {
      // One statement: set_config('role', ..., true) is SET LOCAL ROLE (the PostgREST pattern).
      await tx`select set_config('app.workspace_id', ${workspaceId}, true), set_config('app.principal_id', ${principalId ?? ""}, true), set_config('role', 'one_app', true)`;
      const store: Store = { ws: workspaceId, tx, open: true };
      try {
        return await als().run(store, () => fn(wrap(tx)));
      } finally {
        store.open = false;
      }
    });
    return out as T;
  }

  /**
   * Privileged transaction (database owner, no role switch) for core bookkeeping (AI reservations, billing claims,
   * account deletion). Marks the async context like tenantTx, so privileged reads made while it is open (the AI gate
   * inside reserveAI) take the nested pool instead of waiting on the main pool this transaction may be blocking.
   * Inside an open tenant transaction the outer store stays (q(ws) keeps joining it; sql() is already nested).
   */
  async function privilegedTx<T>(fn: (tx: postgres.TransactionSql<Record<string, unknown>>) => Promise<T>): Promise<T> {
    const out = await main().begin(async (tx) => {
      if (live()) return fn(tx);
      const store: Store = { ws: "", tx, open: true };
      try {
        return await als().run(store, () => fn(tx));
      } finally {
        store.open = false;
      }
    });
    return out as T;
  }

  /** Close both pools (tests, scripts). */
  async function end() {
    await Promise.all([g.__oneSql?.end({ timeout: 5 }), g.__oneSqlNested?.end({ timeout: 5 })]);
    g.__oneSql = undefined; g.__oneSqlNested = undefined;
  }

  return { sql, q, inTx, outsideTx, assertNotInTx, tenantTx, privilegedTx, poolSize, nestedPoolSize, end };
}

function wrap(tx: postgres.TransactionSql<Record<string, unknown>>): ContractSql {
  return Object.assign(
    (first: unknown, ...rest: unknown[]) => (tx as unknown as (...a: unknown[]) => unknown)(first, ...rest),
    { json: (v: unknown) => tx.json(v as never) },
  ) as unknown as ContractSql;
}
