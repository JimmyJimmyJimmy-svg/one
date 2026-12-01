/**
 * Each health component must move when records of its kind are added, the circulation
 * part must be non-degenerate (non-zero in float64) when real loops exist, and exactly zero on pure forward flow.
 * Item 3: attention ranking rule (contract ATTENTION_RANKING v1).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { FlowDefinition, FlowTransition, AttentionItem } from "@one/contract";
import { decompose } from "../src/health/decompose.ts";
import { rankAttention, attentionWhen } from "../src/health/attention.ts";

const deal: FlowDefinition = {
  recordType: "crm.deal", label: "Deal", pluralLabel: "Deals",
  states: [
    { key: "lead", label: "Lead", kind: "open", staleAfterDays: 14 },
    { key: "qualified", label: "Qualified", kind: "open" },
    { key: "proposal", label: "Proposal", kind: "open", staleAfterDays: 21 },
    { key: "negotiation", label: "Negotiation", kind: "open" },
    { key: "won", label: "Won", kind: "done" },
    { key: "lost", label: "Lost", kind: "lost" },
  ],
};
const invoice: FlowDefinition = {
  recordType: "erp.invoice", label: "Invoice", pluralLabel: "Invoices",
  states: [
    { key: "draft", label: "Draft", kind: "open" },
    { key: "sent", label: "Sent", kind: "open", staleAfterDays: 30 },
    { key: "paid", label: "Paid", kind: "done" },
    { key: "written_off", label: "Written off", kind: "lost" },
  ],
};
const T = "2026-11-25T10:00:00Z";
let seq = 0;
const mv = (from: string | null, to: string, id = `d${++seq}`, extra: Partial<FlowTransition> = {}): FlowTransition =>
  ({ recordType: "crm.deal", recordId: id, from, to, at: T, ...extra });
const path = (id: string, ...states: string[]) => states.map((s, i) => mv(i === 0 ? null : states[i - 1]!, s, id));

/** 10 deals in, a forward funnel: 8 qualified, 6 proposal, 4 negotiation, 3 won. No loops. */
function funnel(): FlowTransition[] {
  const out: FlowTransition[] = [];
  for (let i = 0; i < 10; i++) {
    const st = ["lead", "qualified", "proposal", "negotiation", "won"].slice(0, i < 3 ? 5 : i < 4 ? 4 : i < 6 ? 3 : i < 8 ? 2 : 1);
    out.push(...path(`f${i}`, ...st));
  }
  return out;
}

test("pure forward flow: no circulation at all (float64 zero), output > 0", () => {
  const d = decompose([deal], funnel());
  assert.equal(d.coordination, 0);
  for (const e of d.edges) assert.ok(Math.abs(e.cycle) < 1e-9, `${e.u}->${e.v} cycle ${e.cycle}`);
  assert.ok(d.output > 0);
  assert.equal(d.entered, 10);
  assert.equal(d.lost, 0);
  assert.ok(d.residual < 1e-9);
});

test("non-degeneracy: a 3-stage loop gives a non-zero cycle part on > 50% of the loop's edges", () => {
  const moves = funnel();
  // qualified -> proposal -> negotiation -> qualified, twice (records sent back to qualification)
  for (const id of ["L1", "L2"]) moves.push(mv("qualified", "proposal", id), mv("proposal", "negotiation", id), mv("negotiation", "qualified", id));
  const d = decompose([deal], moves);
  const loopEdges = d.edges.filter((e) => [e.u, e.v].every((x) => ["crm.deal:qualified", "crm.deal:proposal", "crm.deal:negotiation"].includes(x)));
  const nonzero = loopEdges.filter((e) => Math.abs(e.cycle) > 1e-6).length;
  assert.equal(loopEdges.length, 3);
  assert.ok(nonzero / loopEdges.length > 0.5, `non-zero cycle on ${nonzero}/${loopEdges.length}`);
  assert.ok(d.parts.loops > 1e-6);
});

test("add a loop -> coordination rises", () => {
  const base = decompose([deal], funnel());
  const withLoop = decompose([deal], [...funnel(), mv("proposal", "negotiation", "x1"), mv("negotiation", "proposal", "x1")]);
  assert.ok(withLoop.coordination > base.coordination, `${withLoop.coordination} > ${base.coordination}`);
  assert.equal(withLoop.parts.backAndForth, 2);
});

test("add a lost deal -> leaks rise, coordination unchanged", () => {
  const base = decompose([deal], funnel());
  const withLost = decompose([deal], [...funnel(), ...path("l1", "lead", "qualified"), mv("qualified", "lost", "l1")]);
  assert.equal(withLost.lost, base.lost + 1);
  assert.ok(withLost.leaks > base.leaks);
  assert.equal(withLost.coordination, base.coordination);
});

test("add a closed deal -> output rises", () => {
  const base = decompose([deal], funnel());
  const withWon = decompose([deal], [...funnel(), ...path("w1", "lead", "qualified", "proposal", "negotiation", "won")]);
  assert.ok(withWon.output > base.output, `${withWon.output} > ${base.output}`);
  assert.equal(withWon.coordination, 0);
});

test("reassignment ping-pong -> coordination rises; a single handoff does not", () => {
  const one = decompose([deal], [...funnel(), mv("lead", "lead", "r1", { ownerFrom: "ann", ownerTo: "bob" })]);
  assert.equal(one.coordination, 0);
  const pingpong = decompose([deal], [...funnel(),
    mv("lead", "lead", "r1", { ownerFrom: "ann", ownerTo: "bob" }), mv("lead", "lead", "r1", { ownerFrom: "bob", ownerTo: "ann" })]);
  assert.equal(pingpong.coordination, 2);
  assert.equal(pingpong.edges.find((e) => e.kind === "owner")!.backAndForth, 2);
});

test("repeat of the same step (invoice re-sent) -> coordination rises by 1", () => {
  const inv = [{ ...mv(null, "draft", "i1"), recordType: "erp.invoice" }, { ...mv("draft", "sent", "i1"), recordType: "erp.invoice" }];
  const base = decompose([deal, invoice], [...funnel(), ...inv]);
  const resent = decompose([deal, invoice], [...funnel(), ...inv, { ...mv("sent", "sent", "i1"), recordType: "erp.invoice" }]);
  assert.equal(resent.coordination, base.coordination + 1);
  assert.equal(resent.parts.repeats, 1);
});

test("owner-only move from nobody (null -> assignee) is not a repeat", () => {
  const d = decompose([deal], [...funnel(), mv("lead", "lead", "a1", { ownerFrom: null, ownerTo: "ann" })]);
  assert.equal(d.parts.repeats, 0);
  assert.equal(d.coordination, 0);
});

test("stalled open record -> leaks rise; fresh one does not", () => {
  const now = Date.parse("2026-11-28T12:00:00Z");
  const fresh = decompose([deal], funnel(), [{ recordType: "crm.deal", recordId: "s1", state: "proposal", since: "2026-11-20T00:00:00Z", ownerId: null, title: "A" }], now);
  const old = decompose([deal], funnel(), [{ recordType: "crm.deal", recordId: "s1", state: "proposal", since: "2026-10-01T00:00:00Z", ownerId: null, title: "A" }], now);
  assert.equal(fresh.stalled, 0);
  assert.equal(old.stalled, 1);
  assert.equal(old.leaks, fresh.leaks + 1);
});

test("entries and losses at the same stage are not back-and-forth", () => {
  const moves = [...funnel(), mv("lead", "lost", "f9"), mv("lead", "lost", "f8")];
  const d = decompose([deal], moves);
  assert.equal(d.coordination, 0);
  assert.equal(d.lost, 2);
});

test("a lost deal revived is circulation", () => {
  const d = decompose([deal], [...funnel(), mv("proposal", "lost", "f0"), mv("lost", "proposal", "f0")]);
  assert.equal(d.parts.backAndForth, 2);
});

/* ───────── attention ranking ───────── */

const now = Date.parse("2026-11-28T15:00:00Z");
const it = (id: string, kind: string, extra: Partial<AttentionItem> = {}): AttentionItem => ({ id, kind, title: id, href: `/x/${id}`, action: { label: "Open" }, ...extra });

test("meeting within the hour beats overdue items; overdue sorted by how late", () => {
  const r = rankAttention([
    { module: "crm", items: [it("t-late1", "task", { dueAt: "2026-11-27T15:00:00Z" }), it("t-late3", "task", { dueAt: "2026-11-25T15:00:00Z" })] },
    { module: "cal", items: [it("m-soon", "meeting", { dueAt: "2026-11-28T15:30:00Z" })] },
  ], now, "UTC");
  assert.deepEqual(r.map((x) => x.id), ["m-soon", "t-late3", "t-late1"]);
});

test("at most 2 of one kind while another kind is available", () => {
  const tasks = [1, 2, 3, 4].map((d) => it(`t${d}`, "task", { dueAt: new Date(now - d * 86_400_000).toISOString() }));
  const r = rankAttention([{ module: "crm", items: tasks }, { module: "messaging", items: [it("dm", "message", { waitingSince: "2026-11-28T14:30:00Z" })] }], now, "UTC");
  assert.deepEqual(r.map((x) => x.id), ["t4", "t3", "dm"]);
  const only = rankAttention([{ module: "crm", items: tasks }], now, "UTC");
  assert.equal(only.length, 3);
});

test("waiting >= 4 h outranks due today; due today outranks no time pressure", () => {
  const r = rankAttention([{ module: "m", items: [
    it("deal", "deal", { amountCents: 900_000 }),
    it("today", "task", { dueAt: "2026-11-28", dueIsDate: true }),
    it("mention", "mention", { waitingSince: "2026-11-28T09:00:00Z" }),
  ] }], now, "UTC");
  assert.deepEqual(r.map((x) => x.id), ["mention", "today", "deal"]);
});

test("date-only due today is not overdue until the day ends in the workspace time zone", () => {
  // 15:00Z = 07:00 in Los Angeles on the 28th: a task due the 28th is due today there.
  const r = rankAttention([{ module: "m", items: [it("t", "task", { dueAt: "2026-11-28", dueIsDate: true })] }], now, "America/Los_Angeles");
  assert.equal(r[0]!.tier, 4);
  const late = rankAttention([{ module: "m", items: [it("t", "task", { dueAt: "2026-11-27", dueIsDate: true })] }], now, "America/Los_Angeles");
  assert.equal(late[0]!.tier, 2);
  assert.equal(attentionWhen(it("t", "task", { dueAt: "2026-11-27", dueIsDate: true }), now, "America/Los_Angeles"), "Due yesterday");
});

/* ───────── scores (this week vs usual week) ───────── */
import { scoreHealth } from "../src/health/score.ts";

const NOW = Date.parse("2026-11-28T12:00:00Z");
const at = (daysAgo: number) => new Date(NOW - daysAgo * 86_400_000).toISOString();
/** Same forward funnel every week for 5 weeks. */
function weeks(): FlowTransition[] {
  const out: FlowTransition[] = [];
  for (let w = 0; w < 5; w++) for (const m of funnel()) out.push({ ...m, recordId: `${m.recordId}-w${w}`, at: at(w * 7 + 2) });
  return out;
}

test("steady weeks: all good, no bottleneck", () => {
  const r = scoreHealth([deal], weeks(), [], NOW);
  assert.deepEqual(r.cards.map((c) => c.status), ["good", "good", "good"]);
  assert.equal(r.bottleneck, null);
  assert.ok(r.enoughData);
  assert.ok(Math.abs(r.cards[0]!.trend!) < 1e-9);
});

test("ping-pong this week -> Coordination is the bottleneck with a plain sentence and its records", () => {
  const m = weeks();
  for (let i = 0; i < 6; i++) m.push(mv("proposal", "negotiation", `pp${i % 3}`, { at: at(1) }), mv("negotiation", "proposal", `pp${i % 3}`, { at: at(1) }));
  const r = scoreHealth([deal], m, [], NOW);
  assert.equal(r.bottleneck?.key, "coordination");
  assert.match(r.bottleneck!.sentence, /^Deals are going back and forth between Proposal and Negotiation \(12 moves this week\)\.$/);
  assert.equal(r.bottleneck!.records.length, 3);
  assert.ok(!/hodge|gradient|cycle|curl|budget/i.test(JSON.stringify(r)), "no internals vocabulary");
});

test("bottleneck count is the real number of moves a reader can add up (part-B minor 2)", () => {
  const m = weeks();
  // 4 forward + 3 back between Proposal and Negotiation: ranking score is 2*3 + |cycle|, but the sentence must say 7.
  for (let i = 0; i < 4; i++) m.push(mv("proposal", "negotiation", `q${i % 2}`, { at: at(1) }));
  for (let i = 0; i < 3; i++) m.push(mv("negotiation", "proposal", `q${i % 2}`, { at: at(1) }));
  const r = scoreHealth([deal], m, [], NOW);
  assert.match(r.bottleneck!.sentence, /\(7 moves this week\)\.$/);
});

test("stalled invoices -> Leaks is the bottleneck", () => {
  const open = Array.from({ length: 12 }, (_, i) => ({ recordType: "erp.invoice", recordId: `i${i}`, state: "sent", since: at(45), ownerId: null, title: `INV-${i}` }));
  const r = scoreHealth([deal, invoice], weeks(), open, NOW);
  assert.equal(r.bottleneck?.key, "leaks");
  assert.equal(r.bottleneck!.sentence, "12 invoices have been sitting in Sent for more than 30 days.");
});

test("output halves -> Output is the bottleneck", () => {
  const m = weeks().filter((x) => !(Date.parse(x.at) > NOW - 7 * 86_400_000 && /^f[0-4]-/.test(x.recordId)));
  const open = [{ recordType: "crm.deal", recordId: "o1", state: "proposal", since: at(3), ownerId: null, title: "A" }];
  const r = scoreHealth([deal], m, open, NOW);
  assert.equal(r.bottleneck?.key, "output");
  assert.match(r.bottleneck!.sentence, /^Work moved forward \d+% less than in a usual week; 1 deal is waiting in Proposal\.$/);
});

test("a meeting tomorrow ranks ahead of a no-next-step deal in tier 5 (crm 12:41Z note)", () => {
  const now = Date.parse("2026-11-28T15:00:00Z");
  const r = rankAttention([
    { module: "crm", items: [it("deal-big", "deal", { amountCents: 5_000_000 }), it("m-tomorrow", "meeting", { dueAt: "2026-11-29T09:00:00Z" })] },
  ], now, "UTC", 3);
  assert.equal(r[0]!.id, "m-tomorrow");
  assert.equal(r[0]!.tier, 5);
});
