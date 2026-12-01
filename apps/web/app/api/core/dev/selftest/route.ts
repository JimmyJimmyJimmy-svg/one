import { AsyncLocalStorage } from "node:async_hooks";
import { config, workspaces, buildContext, privilegedSql, channels } from "@/lib/one";

export const dynamic = "force-dynamic";

/**
 * Staging/test only. Proves core side effects join ctx.db.tx: on rollback nothing is written, on commit
 * realtime + audit + search + job rows exist. Uses the demo workspace (seed it first) and the crm module id.
 */
export async function POST(req: Request) {
  if (!config.devTools()) return new Response("Not found", { status: 404 });
  const secret = config.cronSecret();
  if (!secret || !channels.safeEqual(req.headers.get("authorization") ?? "", `Bearer ${secret}`)) return new Response("Unauthorized", { status: 401 });
  const ws = await workspaces.getWorkspaceBySlug("demo");
  if (!ws) return Response.json({ error: "seed the demo workspace first" }, { status: 400 });
  const ctx = buildContext(await workspaces.systemActor(ws.id), "crm");
  const tag = `selftest-${Date.now().toString(36)}`;
  const effects = async () => {
    await ctx.realtime.publish(`crm:${tag}`, { ok: true });
    await ctx.audit.log({ action: "crm.selftest.ran", targetId: tag });
    await ctx.search.index({ type: "selftest", id: tag, title: `Selftest ${tag}`, url: "/", permission: "crm.deal.view" });
    await ctx.jobs.enqueue("crm.selftest" as never, {} as never, { key: tag, runAt: new Date(Date.now() + 3600_000) });
  };
  const count = async () => {
    const [r] = await privilegedSql()<{ rt: number; au: number; se: number; jo: number }[]>`select
      (select count(*)::int from one.realtime_log where workspace_id = ${ws.id} and channel = ${`crm:${tag}`}) rt,
      (select count(*)::int from one.audit_log where workspace_id = ${ws.id} and target_id = ${tag}) au,
      (select count(*)::int from one.search_documents where workspace_id = ${ws.id} and doc_id = ${tag}) se,
      (select count(*)::int from one.jobs where workspace_id = ${ws.id} and dedupe_key = ${tag}) jo`;
    return r!;
  };
  let rolledBack = false;
  try {
    await ctx.db.tx(async () => { await effects(); throw new Error("rollback"); });
  } catch (e) {
    rolledBack = (e as Error).message === "rollback";
  }
  const afterRollback = await count();
  await ctx.db.tx(async () => { await effects(); });
  const afterCommit = await count();
  // Nested tx joins the outer one: a row written by the inner call is visible to the outer, and rolls back with it.
  let nested = "failed";
  try {
    await ctx.db.tx(async () => {
      await ctx.db.tx(async () => { await ctx.audit.log({ action: "crm.selftest.nested", targetId: `${tag}-n` }); });
      throw new Error("rollback");
    });
  } catch (e) {
    const [r] = await privilegedSql()<{ n: number }[]>`select count(*)::int n from one.audit_log where target_id = ${`${tag}-n`}`;
    nested = (e as Error).message === "rollback" && r!.n === 0 ? "joined" : `unexpected (${(e as Error).message}, ${r!.n})`;
  }
  // after()-style continuation captured INSIDE a tx, run after commit, must see no transaction (reviewer finding A).
  let snapshot: (<R>(fn: () => R) => R) | null = null;
  await ctx.db.tx(async () => { snapshot = AsyncLocalStorage.snapshot(); });
  let afterCommit2 = "failed";
  try {
    await snapshot!(() => ctx.db.tx(async () => { await ctx.audit.log({ action: "crm.selftest.after", targetId: `${tag}-a` }); }));
    const [r] = await privilegedSql()<{ n: number }[]>`select count(*)::int n from one.audit_log where target_id = ${`${tag}-a`}`;
    afterCommit2 = r!.n === 1 ? "fresh-tx" : "no-row";
  } catch (e) { afterCommit2 = `error: ${(e as Error).message}`; }
  // Non-transactional services refuse to run inside a tx.
  let guard = "missing";
  try { await ctx.db.tx(async () => { await ctx.settings.set("selftest", 1); }); } catch (e) { guard = /cannot be used inside/.test((e as Error).message) ? "enforced" : (e as Error).message; }
  // cleanup
  await privilegedSql()`delete from one.jobs where workspace_id = ${ws.id} and dedupe_key = ${tag}`;
  await privilegedSql()`delete from one.search_documents where workspace_id = ${ws.id} and doc_id = ${tag}`;
  const ok = rolledBack && Object.values(afterRollback).every((n) => n === 0) && Object.values(afterCommit).every((n) => n === 1)
    && nested === "joined" && afterCommit2 === "fresh-tx" && guard === "enforced";
  return Response.json({ ok, rolledBack, afterRollback, afterCommit, nested, afterCommitContinuation: afterCommit2, nonTxGuard: guard }, { status: ok ? 200 : 500 });
}
