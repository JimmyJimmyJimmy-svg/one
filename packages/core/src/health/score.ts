/**
 * Business health scores. Pure. This week (last 7 days) against the workspace's own usual week
 * (mean of the 4 weeks before). Reader language only: Output / Coordination / Leaks.
 *
 * Pressure per component, 0..1 (v1 thresholds: < 0.15 good, < 0.35 watch, else problem):
 *   output        1 - this week's forward moves / usual week's      (falling output)
 *   coordination  circulating moves / (forward + circulating)       (share of movement going in circles)
 *   leaks         (lost + stalled) / (lost + stalled + forward)     (share of work slipping away)
 * Biggest bottleneck = highest pressure, if it is at least 0.15.
 */
import type { FlowDefinition, FlowOpenRecord, FlowTransition } from "@one/contract";
import { decompose, LOST, NEW, type Decomposition } from "./decompose.ts";

export type HealthKey = "output" | "coordination" | "leaks";
export type HealthStatus = "good" | "watch" | "problem" | "quiet";
export interface RecordRefLite { recordType: string; recordId: string }

export interface HealthCard {
  key: HealthKey;
  label: string;
  /** Headline number + unit, e.g. "38 steps forward". */
  value: number;
  valueText: string;
  /** Usual week (mean of the 4 weeks before), null without history. */
  usual: number | null;
  /** Change vs usual, -1..+inf, null without history. */
  trend: number | null;
  /** Last 5 weeks oldest -> newest (this week last), for a small trend line. */
  weeks: number[];
  pressure: number;
  status: HealthStatus;
  /** One sentence for the hover help. */
  explain: string;
}

export interface Bottleneck {
  key: HealthKey;
  sentence: string;
  /** What the drill-down list shows. */
  records: RecordRefLite[];
  /** States involved (drill-down also lists open records sitting there). */
  states: { recordType: string; state: string }[];
}

export interface HealthResult {
  computedAt: string;
  period: { from: string; to: string };
  cards: HealthCard[];
  bottleneck: Bottleneck | null;
  byType: { recordType: string; label: string; output: number; coordination: number; lost: number; stalled: number }[];
  /** Fewer than 5 moves in the last 5 weeks: not enough activity to judge. */
  enoughData: boolean;
}

const DAY = 86_400_000;
const status = (p: number, quiet: boolean): HealthStatus => (quiet ? "quiet" : p < 0.15 ? "good" : p < 0.35 ? "watch" : "problem");
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function scoreHealth(
  defs: FlowDefinition[],
  moves: FlowTransition[],
  open: FlowOpenRecord[],
  now: number,
  names: { principal?: (id: string) => string } = {},
): HealthResult {
  const windows = [4, 3, 2, 1, 0].map((k) => ({ from: now - (k + 1) * 7 * DAY, to: now - k * 7 * DAY }));
  const inWin = (w: { from: number; to: number }) => moves.filter((m) => { const t = Date.parse(m.at); return t >= w.from && t < w.to; });
  const ds: Decomposition[] = windows.map((w, i) => decompose(defs, inWin(w), i === 4 ? open : [], now));
  const cur = ds[4]!, prev = ds.slice(0, 4);
  const hist = prev.some((d) => d.output + d.coordination + d.lost > 0);
  const total = ds.reduce((a, d) => a + d.output + d.coordination + d.lost + d.entered, 0);
  const quiet = cur.output + cur.coordination + cur.leaks === 0 && !hist;

  const usualOut = hist ? mean(prev.map((d) => d.output)) : null;
  const pO = usualOut && usualOut > 0 ? Math.min(1, Math.max(0, 1 - cur.output / usualOut)) : 0;
  const circ = (d: Decomposition) => (d.output + d.coordination > 0 ? d.coordination / (d.output + d.coordination) : 0);
  const pC = circ(cur);
  const slip = cur.lost + cur.stalled;
  const pL = slip + cur.output > 0 ? slip / (slip + cur.output) : 0;
  const trend = (x: number, u: number | null) => (u !== null && u > 0 ? x / u - 1 : null);
  const usualC = hist ? mean(prev.map((d) => d.coordination)) : null;
  const usualL = hist ? mean(prev.map((d) => d.lost)) : null;

  const cards: HealthCard[] = [
    { key: "output", label: "Output", value: round1(cur.output), valueText: `${Math.round(cur.output)} ${Math.round(cur.output) === 1 ? "step" : "steps"} forward`, usual: usualOut, trend: trend(cur.output, usualOut),
      weeks: ds.map((d) => round1(d.output)), pressure: pO, status: status(pO, quiet),
      explain: "Work getting done: records moving forward through their stages this week, compared with your usual week." },
    { key: "coordination", label: "Coordination", value: round1(cur.coordination), valueText: "", usual: usualC, trend: trend(cur.coordination, usualC),
      weeks: ds.map((d) => round1(d.coordination)), pressure: pC, status: status(pC, quiet),
      explain: "Work going in circles: records sent back a stage, passed back and forth between people, or the same step done again." },
    { key: "leaks", label: "Leaks", value: slip, valueText: `${cur.lost} lost · ${cur.stalled} stalled`, usual: usualL, trend: trend(cur.lost, usualL),
      weeks: ds.map((d, i) => d.lost + (i === 4 ? cur.stalled : 0)), pressure: pL, status: status(pL, quiet),
      explain: "Customers, revenue or follow-ups slipping away: records lost this week plus open records stuck past their usual time." },
  ];

  const label = (rt: string, plural = true) => { const d = defs.find((x) => x.recordType === rt); return d ? (plural ? d.pluralLabel : d.label) : rt; };
  const stateLabel = (node: string) => {
    const [rt, st] = node.split(":") as [string, string];
    return defs.find((d) => d.recordType === rt)?.states.find((s) => s.key === st)?.label ?? st;
  };
  const refs = (set: Iterable<string>) => [...set].map((r) => { const i = r.indexOf("/"); return { recordType: r.slice(0, i), recordId: r.slice(i + 1) }; });

  let bottleneck: Bottleneck | null = null;
  const top = [{ key: "output" as const, p: pO }, { key: "coordination" as const, p: pC }, { key: "leaks" as const, p: pL }].sort((a, b) => b.p - a.p)[0]!;
  if (!quiet && top.p >= 0.15) {
    if (top.key === "coordination") bottleneck = coordinationCause(cur, label, stateLabel, refs, names, defs);
    else if (top.key === "leaks") bottleneck = leakCause(cur, defs, open, now, label, stateLabel, refs);
    else bottleneck = outputCause(cur, usualOut ?? 0, defs, open, label, refs);
  }

  const byTypeAll = defs.map((d) => {
    const sub = decompose([d], inWin(windows[4]!).filter((m) => m.recordType === d.recordType), open.filter((o) => o.recordType === d.recordType), now);
    // Whole moves for people (the projection gives fractions); the cards keep one decimal internally.
    return { recordType: d.recordType, label: d.pluralLabel, output: Math.round(sub.output), coordination: Math.round(sub.coordination), lost: sub.lost, stalled: sub.stalled };
  });
  // Most trouble first; all-zero rows hidden (design W4-2 m4, m8).
  const byType = byTypeAll.filter((t) => t.output + t.coordination + t.lost + t.stalled > 0)
    .sort((a, b) => b.coordination + b.lost + b.stalled - (a.coordination + a.lost + a.stalled) || b.output - a.output);
  // Card numbers = the table's whole numbers summed, so the two always agree (record types share no graph edges, so
  // the per-type parts add up to the whole before rounding; W4-2 m3).
  const sumO = byTypeAll.reduce((a, t) => a + t.output, 0), sumC = byTypeAll.reduce((a, t) => a + t.coordination, 0);
  cards[0]!.valueText = quiet || cur.output + cur.coordination === 0 ? "No moves this week" : `${sumO} ${sumO === 1 ? "step" : "steps"} forward`;
  cards[1]!.valueText = quiet || sumO + sumC === 0 ? "No moves this week" : `${sumC} of ${sumO + sumC} moves went in circles`;
  if (quiet) cards[2]!.valueText = "Nothing lost or stalled";

  return {
    computedAt: new Date(now).toISOString(),
    period: { from: new Date(windows[4]!.from).toISOString(), to: new Date(now).toISOString() },
    cards, bottleneck, byType, enoughData: total >= 5,
  };
}

function coordinationCause(d: Decomposition, label: (rt: string, pl?: boolean) => string, stateLabel: (n: string) => string,
  refs: (s: Iterable<string>) => RecordRefLite[], names: { principal?: (id: string) => string }, defs: FlowDefinition[]): Bottleneck {
  const order = (node: string) => { const [rt, st] = node.split(":"); return defs.find((x) => x.recordType === rt)?.states.findIndex((s) => s.key === st) ?? 0; };
  type C = { score: number; make: () => Bottleneck };
  const cands: C[] = [];
  for (const e of d.edges) {
    const score = e.backAndForth + Math.abs(e.cycle);
    if (score <= 0) continue;
    cands.push({ score, make: () => {
      // Shown counts = moves on this edge by the listed records (a reader can add them up); score only ranks.
      const movesOf = (xs: Iterable<string>) => { let t = 0; for (const x of xs) t += e.movesBy.get(x) ?? 0; return t; };
      if (e.kind === "owner") {
        const who = (x: string) => names.principal?.(x.slice(x.indexOf("@") + 1)) ?? "a teammate";
        const both = [...e.fwdRecords].filter((x) => e.backRecords.has(x));
        const passed = both.length ? both : [...e.records];
        return { key: "coordination", sentence: `${label(e.recordType)} are being passed back and forth between ${who(e.u)} and ${who(e.v)} (${plural(movesOf(passed), "handoff", "handoffs")} this week).`, records: refs(passed), states: [] };
      }
      const st = [e.u, e.v].filter((x) => x !== NEW && x !== LOST).sort((x, y) => order(x) - order(y));
      const [a, b] = st.map(stateLabel);
      const states = st.map((x) => ({ recordType: x.split(":")[0]!, state: x.split(":")[1]! }));
      if (e.u === LOST || e.v === LOST) return { key: "coordination", sentence: `${label(e.recordType)} marked lost are being reopened at ${a} (${plural(e.u === LOST ? e.fwd : e.back, "time", "times")} this week).`, records: refs(e.records), states };
      // The records that bounced: moved both ways on this edge; else those that moved the less common way.
      const both = [...e.fwdRecords].filter((x) => e.backRecords.has(x));
      const bounced = both.length ? both : [...(e.fwd <= e.back ? e.fwdRecords : e.backRecords)];
      if (e.backAndForth >= Math.abs(e.cycle)) return { key: "coordination", sentence: `${label(e.recordType)} are going back and forth between ${a} and ${b} (${plural(movesOf(bounced), "move", "moves")} this week).`, records: refs(bounced), states };
      // Net circulation along e: report the backward direction (against the forward potential).
      const [from, to] = e.cycle > 0 ? [e.u, e.v] : [e.v, e.u];
      const back = from === e.u ? e.fwdRecords : e.backRecords;
      const shown = back.size ? [...back] : [...e.records];
      const nBack = movesOf(shown);
      const sentence = order(from) > order(to)
        ? `${label(e.recordType)} keep being sent back from ${stateLabel(from)} to ${stateLabel(to)} and through again (${plural(nBack, "move", "moves")} this week).`
        : `${label(e.recordType)} keep going round through ${stateLabel(from)} and ${stateLabel(to)} again (${plural(nBack, "move", "moves")} this week).`;
      return { key: "coordination", sentence, records: refs(shown), states };
    } });
  }
  for (const r of d.repeats.values()) cands.push({ score: r.count, make: () => ({ key: "coordination",
    sentence: `${label(r.recordType)} are going through ${stateLabel(`${r.recordType}:${r.state}`)} again (${plural(r.count, "time", "times")} this week).`,
    records: refs(r.records), states: [{ recordType: r.recordType, state: r.state }] }) });
  cands.sort((a, b) => b.score - a.score);
  return cands[0]?.make() ?? { key: "coordination", sentence: "Work is going in circles.", records: [], states: [] };
}

function leakCause(d: Decomposition, defs: FlowDefinition[], open: FlowOpenRecord[], now: number, label: (rt: string, pl?: boolean) => string,
  stateLabel: (n: string) => string, refs: (s: Iterable<string>) => RecordRefLite[]): Bottleneck {
  const lostAt = d.edges.filter((e) => e.u === LOST || e.v === LOST).map((e) => {
    const from = e.u === LOST ? e.v : e.u;
    return { n: e.u === LOST ? e.back : e.fwd, from, e };
  }).filter((x) => x.n > 0 && x.from !== NEW).sort((a, b) => b.n - a.n)[0];
  const stalledBy = new Map<string, { n: number; days: number; recs: FlowOpenRecord[] }>();
  for (const def of defs) for (const s of def.states) {
    if (s.staleAfterDays === undefined) continue;
    const recs = open.filter((o) => o.recordType === def.recordType && o.state === s.key && now - Date.parse(o.since) > s.staleAfterDays! * DAY);
    if (recs.length) stalledBy.set(`${def.recordType}:${s.key}`, { n: recs.length, days: s.staleAfterDays, recs });
  }
  const st = [...stalledBy.entries()].sort((a, b) => b[1].n - a[1].n)[0];
  if (st && (!lostAt || st[1].n >= lostAt.n)) {
    const [node, x] = st;
    const rt = node.split(":")[0]!;
    return { key: "leaks", sentence: `${x.n} ${x.n === 1 ? label(rt, false).toLowerCase() : label(rt).toLowerCase()} ${x.n === 1 ? "has" : "have"} been sitting in ${stateLabel(node)} for more than ${x.days} days.`,
      records: x.recs.map((r) => ({ recordType: r.recordType, recordId: r.recordId })), states: [{ recordType: rt, state: node.split(":")[1]! }] };
  }
  if (lostAt) {
    const rt = lostAt.e.recordType;
    return { key: "leaks", sentence: `${lostAt.n} ${lostAt.n === 1 ? label(rt, false).toLowerCase() : label(rt).toLowerCase()} ${lostAt.n === 1 ? "was" : "were"} lost at ${stateLabel(lostAt.from)} this week.`,
      records: refs(lostAt.e.records), states: [{ recordType: rt, state: lostAt.from.split(":")[1]! }] };
  }
  return { key: "leaks", sentence: "Work is slipping away.", records: [], states: [] };
}

function outputCause(d: Decomposition, usual: number, defs: FlowDefinition[], open: FlowOpenRecord[], label: (rt: string, pl?: boolean) => string,
  refs: (s: Iterable<string>) => RecordRefLite[]): Bottleneck {
  const drop = usual > 0 ? Math.round((1 - d.output / usual) * 100) : 0;
  // Pile-up: the open state holding the most records.
  const counts = new Map<string, FlowOpenRecord[]>();
  for (const o of open) { const k = `${o.recordType}:${o.state}`; counts.set(k, [...(counts.get(k) ?? []), o]); }
  const pile = [...counts.entries()].sort((a, b) => b[1].length - a[1].length)[0];
  if (!pile) return { key: "output", sentence: `Work moved forward ${drop}% less than in a usual week.`, records: [], states: [] };
  const [node, recs] = pile;
  const rt = node.split(":")[0]!, st = node.split(":")[1]!;
  const stLabel = defs.find((x) => x.recordType === rt)?.states.find((s) => s.key === st)?.label ?? st;
  return { key: "output", sentence: `Work moved forward ${drop}% less than in a usual week; ${recs.length} ${recs.length === 1 ? label(rt, false).toLowerCase() : label(rt).toLowerCase()} ${recs.length === 1 ? "is" : "are"} waiting in ${stLabel}.`,
    records: refs(recs.map((r) => `${r.recordType}/${r.recordId}`)), states: [{ recordType: rt, state: st }] };
}

const round1 = (x: number) => Math.round(x * 10) / 10;
