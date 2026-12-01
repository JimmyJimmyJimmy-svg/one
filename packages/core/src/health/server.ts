import "server-only";
import type { AttentionItem, FlowDefinition, FlowOpenRecord, FlowTransition, ModuleDefinition, Workspace } from "@one/contract";
import { buildContext, type Actor } from "../context";
import { installedModules } from "../registry";
import { businessProfile, membersOf } from "../services";
import { hasPermission } from "../perm";
import { rankAttention, attentionWhen, type RankedAttention } from "./attention.ts";
import { scoreHealth, type HealthResult } from "./score.ts";

const withTimeout = <T,>(p: Promise<T>, ms: number): Promise<T> =>
  Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), ms))]);

const active = (ws: Workspace) => installedModules().filter((m) => ws.activeModules.includes(m.id));

/* ───────── Home: needs your attention ───────── */

export interface AttentionView { items: (RankedAttention & { when: string | null; appName: string; appIcon: string })[]; supported: boolean }

/** Top 3 for this person across apps (contract ATTENTION_RANKING v1). Each app gets 400 ms; failures drop its items. */
export async function attentionFor(actor: Actor, n = 3): Promise<AttentionView> {
  const mods = active(actor.workspace).filter((m) => m.attention && (!actor.allowedModules || actor.allowedModules.includes(m.id)));
  if (!mods.length) return { items: [], supported: false };
  const tz = (await businessProfile(actor.workspace)).timezone || "UTC";
  const lists = await Promise.all(mods.map(async (m) => {
    try {
      const items = await withTimeout(m.attention!(buildContext(actor, m.id)), 400);
      return { module: m.id, items: (items ?? []).slice(0, 10).filter(validItem) };
    } catch (e) {
      console.warn(`[attention] ${m.id}: ${(e as Error).message}`);
      return { module: m.id, items: [] as AttentionItem[] };
    }
  }));
  const now = Date.now();
  const byId = new Map(mods.map((m) => [m.id, m]));
  return {
    supported: true,
    items: rankAttention(lists, now, tz, n).map((i) => ({ ...i, when: attentionWhen(i, now, tz), appName: byId.get(i.module)?.name ?? i.module, appIcon: byId.get(i.module)?.icon ?? "circle" })),
  };
}

function validItem(i: AttentionItem): boolean {
  return !!i && typeof i.id === "string" && typeof i.title === "string" && typeof i.href === "string" && i.href.startsWith("/") && !!i.action?.label;
}

/* ───────── Business health ───────── */

export interface DrillRow { recordType: string; typeLabel: string; recordId: string; title: string; href: string | null; state: string | null; owner: string | null; since: string | null; /** This week's moves, e.g. "Proposal → Negotiation → Proposal". */ path: string | null }
export interface HealthView extends HealthResult {
  drill: DrillRow[];
  /** Apps on in this workspace that report moves, and those that do not (yet). */
  sources: { id: string; name: string }[];
  missing: { id: string; name: string }[];
  /** Apps whose data could not be read this time. */
  failed: string[];
}

const cache = new Map<string, { at: number; v: HealthView }>();
const TTL = 5 * 60_000;

/** Some active app reports record moves (else the card stays off and the page explains). */
export function healthSupported(ws: Workspace): boolean {
  return active(ws).some((m) => m.flows);
}

export function canSeeHealth(actor: Actor): boolean {
  return hasPermission(actor.permissions, "core.health.view");
}

/** Cached per workspace for 5 minutes (Home budget <= 1 s); `fresh` recomputes (the page's Refresh). */
export async function workspaceHealth(ws: Workspace, opts: { fresh?: boolean } = {}): Promise<HealthView> {
  const hit = cache.get(ws.id);
  if (!opts.fresh && hit && Date.now() - hit.at < TTL) return hit.v;
  const v = await computeHealth(ws);
  cache.set(ws.id, { at: Date.now(), v });
  return v;
}

const inflight = new Map<string, Promise<HealthView>>();

/**
 * Home: never waits for a cold compute (Home budget <= 1 s; some proxies buffer whole pages). Returns
 * the cached result (even if stale) and refreshes it in the background; null on the very first view.
 */
export function workspaceHealthCached(ws: Workspace): HealthView | null {
  const hit = cache.get(ws.id);
  if ((!hit || Date.now() - hit.at >= TTL) && !inflight.has(ws.id)) {
    const p = computeHealth(ws).then((v) => { cache.set(ws.id, { at: Date.now(), v }); return v; })
      .catch((e) => { console.warn(`[health] ${(e as Error).message}`); return null as never; })
      .finally(() => inflight.delete(ws.id));
    inflight.set(ws.id, p);
  }
  return hit?.v ?? null;
}

async function computeHealth(ws: Workspace): Promise<HealthView> {
  const { systemActor } = await import("../workspaces");
  const sys = await systemActor(ws.id);
  const now = Date.now();
  const mods = active(ws);
  const withFlows = mods.filter((m) => m.flows);
  const defs: FlowDefinition[] = [];
  const moves: FlowTransition[] = [];
  const open: FlowOpenRecord[] = [];
  const failed: string[] = [];
  const owner = new Map<string, ModuleDefinition>();
  await Promise.all(withFlows.map(async (m) => {
    const ctx = buildContext(sys, m.id, null);
    try {
      const [t, o, ds] = await withTimeout(Promise.all([
        m.flows!.transitions({ from: new Date(now - 35 * 86_400_000).toISOString(), to: new Date(now).toISOString() }, ctx),
        m.flows!.openRecords(ctx),
        m.flows!.definitionsFor ? m.flows!.definitionsFor(ctx) : Promise.resolve(m.flows!.definitions),
      ]), 5000);
      const types = new Set(ds.map((d) => d.recordType));
      defs.push(...ds);
      for (const d of ds) owner.set(d.recordType, m);
      moves.push(...t.slice(-5000).filter((x) => types.has(x.recordType)));
      open.push(...o.slice(0, 2000).filter((x) => types.has(x.recordType)));
    } catch (e) {
      console.warn(`[health] ${m.id}: ${(e as Error).message}`);
      failed.push(m.name);
    }
  }));
  const members = await membersOf(ws.id, { emails: false });
  const name = new Map(members.map((x) => [x.principal.id, x.principal.name]));
  const r = scoreHealth(defs, moves, open, now, { principal: (id) => name.get(id) ?? "a former teammate" });

  // Drill-down rows: the bottleneck's records (titles from open records or the app's entity card), then open records
  // sitting in the states it names.
  const openBy = new Map(open.map((o) => [`${o.recordType}/${o.recordId}`, o]));
  const want = new Map<string, { recordType: string; recordId: string }>();
  for (const x of r.bottleneck?.records ?? []) want.set(`${x.recordType}/${x.recordId}`, x);
  // Coordination: only the records that went round (design W4-2 M4: long-stalled deals in the same stage are a leak,
  // not the cause). Leaks / output: the bottleneck's records plus the open records sitting in the states it names.
  if (r.bottleneck && r.bottleneck.key !== "coordination")
    for (const s of r.bottleneck.states) for (const o of open) if (o.recordType === s.recordType && o.state === s.state) want.set(`${o.recordType}/${o.recordId}`, o);
  const weekFrom = now - 7 * 86_400_000;
  const pathOf = (rt: string, id: string): string | null => {
    const d = defs.find((y) => y.recordType === rt);
    const lab = (k: string | null) => (k === null ? "New" : d?.states.find((s) => s.key === k)?.label ?? k);
    const ms = moves.filter((m) => m.recordType === rt && m.recordId === id && Date.parse(m.at) >= weekFrom && m.from !== m.to).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    if (!ms.length) return null;
    return [lab(ms[0]!.from), ...ms.map((m) => lab(m.to))].join(" → ");
  };
  const rows = await Promise.all([...want.values()].slice(0, 50).map(async (x): Promise<DrillRow> => {
    const m = owner.get(x.recordType);
    const d = defs.find((y) => y.recordType === x.recordType);
    const o = openBy.get(`${x.recordType}/${x.recordId}`);
    const ctx = m ? buildContext(sys, m.id, null) : null;
    let title = o?.title ?? null;
    if (!title && m && ctx) {
      try {
        const res = await withTimeout(ctx.modules.resolveEntity({ module: m.id, entity: x.recordType.slice(x.recordType.indexOf(".") + 1), id: x.recordId }), 800);
        if (res.found) title = res.card.title;
      } catch { /* keep generic */ }
    }
    let href: string | null = null;
    try { href = m && ctx ? m.flows!.href(x.recordType, x.recordId, ctx) : null; } catch { href = null; }
    return {
      recordType: x.recordType, typeLabel: d?.label ?? x.recordType, recordId: x.recordId,
      title: title ?? `${d?.label ?? "Record"} ${x.recordId.slice(0, 8)}`, href,
      state: o ? (d?.states.find((s) => s.key === o.state)?.label ?? o.state) : null,
      owner: o?.ownerId ? (name.get(o.ownerId) ?? null) : null, since: o?.since ?? null,
      path: pathOf(x.recordType, x.recordId),
    };
  }));
  return {
    ...r, drill: rows,
    sources: withFlows.filter((m) => !failed.includes(m.name)).map((m) => ({ id: m.id, name: m.name })),
    missing: mods.filter((m) => !m.flows).map((m) => ({ id: m.id, name: m.name })),
    failed,
  };
}

/** Plain-text summary for AI teammates and the API (same words as the page). */
export function healthSummaryText(h: HealthView): string {
  const lines = [
    h.bottleneck ? `Biggest bottleneck right now: ${h.bottleneck.sentence}` : "No bottleneck right now: work is moving normally.",
    ...h.cards.map((c) => `${c.label}: ${c.valueText}${c.trend !== null ? ` (${c.trend >= 0 ? "+" : ""}${Math.round(c.trend * 100)}% vs a usual week)` : ""}. ${c.explain}`),
  ];
  if (h.drill.length) lines.push("Causing it:", ...h.drill.slice(0, 10).map((d) => `- ${d.typeLabel}: ${d.title}${d.state ? ` (${d.state})` : ""}${d.owner ? `, ${d.owner}` : ""}`));
  if (!h.enoughData) lines.push("Note: there is not much activity yet, so these numbers will settle as more work moves through the apps.");
  return lines.join("\n");
}
