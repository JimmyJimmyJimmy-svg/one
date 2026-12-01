/**
 * Business health: flow decomposition of a workspace's record moves. Pure: no I/O.
 *
 * Method (from the literature: HodgeRank, Jiang, Lim, Yao, Ye, "Statistical ranking
 * and combinatorial Hodge theory", Math. Programming 127 (2011) 203-244; graph case without filled triangles, so the
 * curl and harmonic parts form one cycle part). Design note: packages/core/src/health/DESIGN.md.
 *
 * Graph: nodes = "<recordType>:<state>" for open/done states, owner nodes "<recordType>@<principal>" for handoffs,
 * and the outside split in two: NEW (records enter from it) and LOST (every "lost" state is merged into it). One
 * outside node would let unrelated entries and losses at the same stage cancel in the net flow and show up as fake
 * back-and-forth; split, a record that is lost and revived still circulates (LOST -> stage). F(u->v) = moves.
 *   - Back-and-forth on one pair is the symmetric part 2*min(F(u->v), F(v->u)): circulation on a 2-cycle. It cancels
 *     in the net flow, so it is counted before the projection (a deal bouncing Proposal <-> Negotiation).
 *   - Repeats (from === to, same owner) are 1-cycles (re-sent invoice): circulation.
 *   - Net flow Y = F(u->v) - F(v->u) is split by least squares into grad(s) (consistent forward movement; s = the
 *     HodgeRank potential) and the cycle part Y - grad(s) (longer loops A -> B -> C -> A).
 * Components, in moves:
 *   output        = sum |grad| over edges not touching NEW/LOST                      (work getting done)
 *   coordination  = symmetric part + repeats + sum |cycle part|                       (work going in circles)
 *   leaks         = gross moves into LOST + open records past staleAfterDays         (slipping away)
 */
import type { FlowDefinition, FlowOpenRecord, FlowTransition } from "@one/contract";

export const NEW = "__new__";
export const LOST = "__lost__";
const outside = (x: string) => x === NEW || x === LOST;

export type EdgeKind = "state" | "owner";
export interface EdgeFlow {
  u: string;
  v: string;
  kind: EdgeKind;
  recordType: string;
  /** Gross moves u->v and v->u. */
  fwd: number;
  back: number;
  net: number;
  grad: number;
  cycle: number;
  /** 2*min(fwd, back). */
  backAndForth: number;
  /** Records that moved u->v / v->u. */
  records: Set<string>;
  fwdRecords: Set<string>;
  backRecords: Set<string>;
  /** Moves on this edge (both directions) per record, so shown counts can be added up by a reader. */
  movesBy: Map<string, number>;
}

export interface Decomposition {
  output: number;
  coordination: number;
  /** Lost moves (into a lost state). */
  lost: number;
  /** Open records past their state's staleAfterDays (only when openRecords were given). */
  stalled: number;
  leaks: number;
  entered: number;
  /** Parts of coordination. */
  parts: { backAndForth: number; repeats: number; loops: number };
  edges: EdgeFlow[];
  repeats: Map<string, { recordType: string; state: string; count: number; records: Set<string> }>;
  potential: Map<string, number>;
  /** Residual of the least-squares solve (sanity). */
  residual: number;
}

const stateNode = (rt: string, st: string) => `${rt}:${st}`;
const ownerNode = (rt: string, p: string) => `${rt}@${p}`;

export function decompose(defs: FlowDefinition[], moves: FlowTransition[], open: FlowOpenRecord[] = [], now = Date.now()): Decomposition {
  const kindOf = new Map<string, "open" | "done" | "lost">();
  const staleDays = new Map<string, number>();
  for (const d of defs) for (const s of d.states) {
    kindOf.set(stateNode(d.recordType, s.key), s.kind);
    if (s.staleAfterDays !== undefined) staleDays.set(stateNode(d.recordType, s.key), s.staleAfterDays);
  }
  const node = (rt: string, st: string | null) => {
    if (st === null) return NEW;
    const n = stateNode(rt, st);
    return kindOf.get(n) === "lost" ? LOST : n;
  };

  const gross = new Map<string, { kind: EdgeKind; recordType: string; n: number; records: Set<string>; by: Map<string, number> }>();
  const repeats: Decomposition["repeats"] = new Map();
  const add = (u: string, v: string, kind: EdgeKind, rt: string, rec: string) => {
    const k = `${u}\u0000${v}`;
    const g = gross.get(k) ?? { kind, recordType: rt, n: 0, records: new Set<string>(), by: new Map<string, number>() };
    g.n += 1;
    g.records.add(rec);
    g.by.set(rec, (g.by.get(rec) ?? 0) + 1);
    gross.set(k, g);
  };
  let entered = 0;
  for (const m of moves) {
    const rec = `${m.recordType}/${m.recordId}`;
    const ownerChanged = !!m.ownerFrom && !!m.ownerTo && m.ownerFrom !== m.ownerTo;
    if (m.from !== null && m.from === m.to) {
      // A repeat only when the owner is the same before and after (null -> assignee is an owner-only move; CRM seam note).
      if ((m.ownerFrom ?? null) === (m.ownerTo ?? null)) {
        const k = stateNode(m.recordType, m.to);
        const r = repeats.get(k) ?? { recordType: m.recordType, state: m.to, count: 0, records: new Set<string>() };
        r.count += 1;
        r.records.add(rec);
        repeats.set(k, r);
      }
    } else {
      const u = node(m.recordType, m.from), v = node(m.recordType, m.to);
      if (u === NEW) entered += 1;
      if (u !== v) add(u, v, "state", m.recordType, rec);
    }
    if (ownerChanged) add(ownerNode(m.recordType, m.ownerFrom!), ownerNode(m.recordType, m.ownerTo!), "owner", m.recordType, rec);
  }

  // Undirected edges with orientation u < v.
  const edges: EdgeFlow[] = [];
  const seen = new Set<string>();
  for (const [k, g] of gross) {
    const [a, b] = k.split("\u0000") as [string, string];
    const [u, v] = a < b ? [a, b] : [b, a];
    const key = `${u}\u0000${v}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const f = gross.get(key), r = gross.get(`${v}\u0000${u}`);
    const fwd = f?.n ?? 0, back = r?.n ?? 0;
    const fwdRecords = f?.records ?? new Set<string>(), backRecords = r?.records ?? new Set<string>();
    const records = new Set<string>([...fwdRecords, ...backRecords]);
    const movesBy = new Map<string, number>(f?.by ?? []);
    for (const [x, c] of r?.by ?? []) movesBy.set(x, (movesBy.get(x) ?? 0) + c);
    edges.push({ u, v, kind: g.kind, recordType: g.recordType, fwd, back, net: fwd - back, grad: 0, cycle: 0, backAndForth: 2 * Math.min(fwd, back), records, fwdRecords, backRecords, movesBy });
  }

  // Least squares: minimise sum_e (s_v - s_u - net_e)^2  <=>  L s = B^T net (graph Laplacian), solved by conjugate
  // gradients in float64 from s = 0 (consistent singular system; CG stays in range(L)).
  const ids = new Map<string, number>();
  for (const e of edges) for (const x of [e.u, e.v]) if (!ids.has(x)) ids.set(x, ids.size);
  const n = ids.size;
  const b = new Float64Array(n);
  for (const e of edges) { b[ids.get(e.v)!]! += e.net; b[ids.get(e.u)!]! -= e.net; }
  const Lmul = (x: Float64Array) => {
    const y = new Float64Array(n);
    for (const e of edges) {
      const i = ids.get(e.u)!, j = ids.get(e.v)!;
      const d = x[j]! - x[i]!;
      y[j]! += d; y[i]! -= d;
    }
    return y;
  };
  const s = new Float64Array(n);
  let r = b.slice(), p = r.slice(), rr = dot(r, r);
  for (let it = 0; it < 4 * n + 50 && rr > 1e-24; it++) {
    const Ap = Lmul(p);
    const alpha = rr / (dot(p, Ap) || 1e-300);
    for (let i = 0; i < n; i++) { s[i]! += alpha * p[i]!; r[i]! -= alpha * Ap[i]!; }
    const rr2 = dot(r, r);
    const beta = rr2 / rr;
    rr = rr2;
    for (let i = 0; i < n; i++) p[i] = r[i]! + beta * p[i]!;
  }
  const potential = new Map<string, number>();
  for (const [k, i] of ids) potential.set(k, s[i]!);

  let output = 0, loops = 0, lost = 0, backAndForth = 0;
  for (const e of edges) {
    e.grad = s[ids.get(e.v)!]! - s[ids.get(e.u)!]!;
    e.cycle = e.net - e.grad;
    if (Math.abs(e.cycle) < 1e-9) e.cycle = 0;
    loops += Math.abs(e.cycle);
    backAndForth += e.backAndForth;
    if (!outside(e.u) && !outside(e.v)) output += Math.abs(e.grad);
    if (e.u === LOST) lost += e.back; // moves v -> LOST
    else if (e.v === LOST) lost += e.fwd;
  }
  let rep = 0;
  for (const x of repeats.values()) rep += x.count;

  let stalled = 0;
  for (const o of open) {
    const days = staleDays.get(stateNode(o.recordType, o.state));
    if (days !== undefined && now - Date.parse(o.since) > days * 86_400_000) stalled += 1;
  }
  const residual = Math.sqrt(rr);
  const coordination = backAndForth + rep + loops;
  return {
    output: round(output), coordination: round(coordination), lost, stalled, leaks: lost + stalled, entered,
    parts: { backAndForth, repeats: rep, loops: round(loops) },
    edges, repeats, potential, residual,
  };
}

function dot(a: Float64Array, b: Float64Array): number {
  let x = 0;
  for (let i = 0; i < a.length; i++) x += a[i]! * b[i]!;
  return x;
}
const round = (x: number) => Math.round(x * 1000) / 1000;
