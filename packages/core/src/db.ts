import "server-only";
import { config } from "./env";
import { createDb, type DbHolder } from "./db-pool";

export type { PgSql, Q } from "./db-pool";

// Pools + transaction store live on globalThis: one instance across Next bundles and hot reloads.
const db = createDb({ url: () => config.databaseUrl(), holder: globalThis as unknown as DbHolder });

/** Privileged connection (database owner, bypasses RLS). Core-internal only; never handed to modules. */
export const sql = db.sql;
/** Pool size of the privileged connection (ONE_DB_POOL, default 8). */
export const poolSize = db.poolSize;
/**
 * The connection core side effects for workspace `ws` should use: the module's open ctx.db.tx (so the effect
 * commits/rolls back with it, under one_app + RLS) or the privileged pool.
 */
export const q = db.q;
export const inTx = db.inTx;
/** Run fn with no transaction store (after() callbacks and job execution must never inherit a request's tx). */
export const outsideTx = db.outsideTx;
/** Throw when a non-transactional service is used inside ctx.db.tx (would hold a second pool connection). */
export const assertNotInTx = db.assertNotInTx;
/**
 * Tenant-scoped transaction: switches to the restricted one_app role and binds workspace + principal so
 * row-level security limits every row to the workspace. This is what modules receive as ctx.db.tx.
 */
export const tenantTx = db.tenantTx;
/** Privileged (owner) transaction for core bookkeeping; privileged reads inside it use the nested pool (db-pool.ts). */
export const privilegedTx = db.privilegedTx;
