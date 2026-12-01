/**
 * Speed budget: the Operations landing page makes <= 6 sequential DB round
 * trips of its own. Counted on a mock context with core's measured costs (core db.ts, postgres.js prepare:false):
 * BEGIN 1, the tenant set_config 2, COMMIT 1, a statement with parameters 2 (describe first), without 1.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ModuleContext } from "@one/contract";
import { setupOnce } from "../books.ts";
import { booksWithPostings, overviewFor } from "../../areas/books/data.ts";
import { invoicesPageData } from "../../areas/sales/queries.ts";
import { itemsPageData } from "../../areas/inventory/data.ts";
import { listBankAccounts } from "../../areas/purchases/server.ts";

const BOOKS = { workspace_id: "w", base_currency: "CAD", country: "CA", fiscal_year_start_month: 1, prices_include_tax: false, numbering: {}, reminder_offsets: [], payment_terms_days: 30, invoice_note: "", allow_negative_stock: false, lock_date: null };

function mockCtx(wsId: string) {
  let rt = 0;
  // Fragments are built with the same tag but never awaited; only awaited statements cost round trips.
  const sql = Object.assign((strings: TemplateStringsArray | unknown, ...values: unknown[]) => {
    const text = Array.isArray(strings) ? (strings as string[]).join("?") : "";
    let p: Promise<unknown[]> | null = null;
    const run = () => (p ??= (async () => {
      rt += values.length ? 2 : 1;
      if (/^\s*select \* from one_erp\.books/.test(text)) return [BOOKS];
      return [{ books: BOOKS, _books: BOOKS, accounts: [], lines: [] }];
    })());
    return { then: (a: (v: unknown[]) => unknown, b?: (e: unknown) => unknown) => run().then(a, b) };
  }, { json: (v: unknown) => v });
  const ctx = {
    workspace: { id: wsId, slug: "t", name: "T" },
    principal: { id: "p", kind: "user" },
    can: () => true,
    business: async () => ({ timezone: "UTC" }),
    members: async () => [],
    db: { tx: async <T>(fn: (s: unknown) => Promise<T>) => { rt += 3; try { return await fn(sql); } finally { rt += 1; } } },
  } as unknown as ModuleContext;
  return { ctx, rt: () => rt };
}

test("Operations landing page: <= 6 sequential DB round trips once the workspace is set up", async () => {
  const m = mockCtx("ws-roundtrips");
  await setupOnce(m.ctx); await overviewFor(m.ctx); // first visit (process start or new workspace)
  const before = m.rt();
  await setupOnce(m.ctx); await overviewFor(m.ctx); // every visit after that
  const warm = m.rt() - before;
  assert.ok(warm <= 6, `warm Overview costs ${warm} round trips (budget 6)`);
});

test("a failed setup is not remembered: the next request sets up again", async () => {
  const m = mockCtx("ws-fails");
  const real = m.ctx.db.tx;
  (m.ctx.db as { tx: unknown }).tx = async () => { throw new Error("db down"); };
  await assert.rejects(setupOnce(m.ctx));
  (m.ctx.db as { tx: unknown }).tx = real;
  await setupOnce(m.ctx);
  assert.ok(m.rt() > 0, "setup must run after an earlier failure");
});

// Statements per page: each list page reads in ONE statement inside its tx.
for (const [name, read] of [
  ["Invoices list (+ held deals)", (ctx: ModuleContext) => ctx.db.tx((sql) => invoicesPageData(sql as never, ctx, "2026-11-28", {}, true))],
  ["Inventory items (+ low stock, books)", (ctx: ModuleContext) => ctx.db.tx((sql) => itemsPageData(sql as never, ctx, {}))],
  ["Bank accounts (+ statement balances, 5-line previews)", (ctx: ModuleContext) => ctx.db.tx((sql) => listBankAccounts(sql as never, ctx, undefined, 5))],
  ["Settings (books + posted)", (ctx: ModuleContext) => ctx.db.tx((sql) => booksWithPostings(sql as never, ctx))],
] as const) {
  test(`${name}: <= 6 sequential DB round trips once set up`, async () => {
    const m = mockCtx(`ws-${name}`);
    await setupOnce(m.ctx);
    const before = m.rt();
    await read(m.ctx);
    const cost = m.rt() - before;
    assert.ok(cost <= 6, `${name} costs ${cost} round trips (budget 6)`);
  });
}
