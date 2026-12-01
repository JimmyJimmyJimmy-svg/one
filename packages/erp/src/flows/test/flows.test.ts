/**
 * Contract 1.3.0 flows: the state keys the migration 0003 triggers write must be exactly the states ERP declares
 * (core drops moves into unknown states from the graph), and attention/flows each cost ONE statement (400 ms budget).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { ModuleContext } from "@one/contract";
import { FLOW_DEFINITIONS, attention, flowHref, readOpenRecords, readTransitions } from "../index.ts";

const MIG = readFileSync(new URL("../../../migrations/0003_record_moves.sql", import.meta.url), "utf8");
const INIT = readFileSync(new URL("../../../migrations/0001_init.sql", import.meta.url), "utf8");
const keys = (t: string) => new Set(FLOW_DEFINITIONS.find((d) => d.recordType === t)!.states.map((s) => s.key));
/** "then '<key>'" targets of a SQL case mapping function. */
const mapped = (fn: string) => {
  const body = MIG.slice(MIG.indexOf(`function one_erp.${fn}`), MIG.indexOf("$$;", MIG.indexOf(`function one_erp.${fn}`)));
  return new Set([...body.matchAll(/then '([a-z_]+)'/g)].map((m) => m[1]!));
};
/** Allowed values of a status check constraint in 0001 for a table. */
const statuses = (table: string) => {
  const t = INIT.slice(INIT.indexOf(`create table if not exists one_erp.${table} (`));
  const m = t.match(/status text not null default '[a-z_]+' check \(status in \(([^)]*)\)\)/)!;
  return new Set([...m[1]!.matchAll(/'([a-z_]+)'/g)].map((x) => x[1]!));
};

test("invoice + expense trigger mappings write only declared states, and every declared state is reachable", () => {
  assert.deepEqual(mapped("invoice_state"), keys("erp.invoice"));
  assert.deepEqual(mapped("expense_state"), keys("erp.expense"));
  // every raw status is mapped
  for (const s of statuses("invoices")) assert.match(MIG, new RegExp(`when '${s}' then`), `invoice status ${s} unmapped`);
  for (const s of statuses("expenses")) assert.match(MIG, new RegExp(`when '${s}' then`), `expense status ${s} unmapped`);
});

test("time off + timesheets write raw statuses: they must equal the declared states", () => {
  assert.deepEqual(statuses("timeoff_requests"), keys("erp.timeoff"));
  assert.deepEqual(statuses("timesheets"), keys("erp.timesheet"));
});

test("each flow has at least one done state; open states that can stall say after how long", () => {
  for (const d of FLOW_DEFINITIONS) {
    assert.ok(d.states.some((s) => s.kind === "done"), d.recordType);
    for (const s of d.states) if (s.kind === "open") assert.ok((s.staleAfterDays ?? 0) > 0, `${d.recordType}:${s.key}`);
    for (const s of d.states) assert.doesNotMatch(s.label, /_|erp\./, "plain labels");
  }
});

function mockCtx() {
  let statements = 0;
  const sql = Object.assign((strings: TemplateStringsArray | unknown) => {
    const isTag = Array.isArray(strings);
    let p: Promise<unknown[]> | null = null;
    return { then: (a: (v: unknown[]) => unknown, b?: (e: unknown) => unknown) => (p ??= (async () => { if (isTag) statements++; return []; })()).then(a, b) };
  }, { json: (v: unknown) => v });
  const ctx = {
    workspace: { id: "w", slug: "t", name: "T" },
    principal: { id: "p", kind: "user" },
    can: () => true,
    business: async () => ({ timezone: "UTC" }),
    members: async () => [{ principal: { id: "p", kind: "user" } }],
    href: (...s: string[]) => `/w/t/erp/${s.join("/")}`.replace(/\/$/, ""),
    db: { tx: async <T>(fn: (s: unknown) => Promise<T>) => fn(sql) },
  } as unknown as ModuleContext;
  return { ctx, sql, statements: () => statements };
}

test("attention, transitions and open records are one statement each", async () => {
  for (const run of [
    (m: ReturnType<typeof mockCtx>) => attention(m.ctx),
    (m: ReturnType<typeof mockCtx>) => readTransitions(m.sql as never, "w", { from: "2026-01-01T00:00:00Z", to: "2026-02-01T00:00:00Z" }),
    (m: ReturnType<typeof mockCtx>) => readOpenRecords(m.sql as never, "w"),
  ]) {
    const m = mockCtx();
    await run(m);
    assert.equal(m.statements(), 1);
  }
});

test("stalled detection: a record\'s since ignores repeats and handoffs (from === to)", () => {
  const src = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
  assert.match(src, /record_moves m where[^`]*m\.from_state is distinct from m\.to_state/);
});

test("drill-down links are app-relative record pages", () => {
  const { ctx } = mockCtx();
  assert.equal(flowHref("erp.invoice", "x", ctx), "/w/t/erp/invoices/x");
  assert.equal(flowHref("erp.expense", "x", ctx), "/w/t/erp/expenses/x");
  assert.match(flowHref("erp.timeoff", "x", ctx), /^\/w\/t\/erp\/people\/time-off\?view=approve$/);
});
