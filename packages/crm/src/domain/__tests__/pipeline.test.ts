import { test } from "node:test";
import assert from "node:assert/strict";
import {
  averageCycleDays, changePipeline, defaultStage, isIdle, moveDeal, needsRebalance, positionBetween, rebalance,
  stageConversion, stageTotals, validatePipeline, winRate, type DealState, type Stage,
} from "../pipeline.ts";

const P = "p1";
const stages: Stage[] = [
  { id: "lead", pipelineId: P, name: "Lead in", position: 0, probability: 10, kind: "open", rotDays: 7 },
  { id: "qual", pipelineId: P, name: "Qualified", position: 1, probability: 30, kind: "open" },
  { id: "prop", pipelineId: P, name: "Proposal", position: 2, probability: 60, kind: "open" },
  { id: "won", pipelineId: P, name: "Won", position: 3, probability: 100, kind: "won" },
  { id: "lost", pipelineId: P, name: "Lost", position: 4, probability: 0, kind: "lost" },
];
const t0 = new Date("2026-11-01T12:00:00Z");
const deal: DealState = {
  id: "d1", pipelineId: P, stageId: "lead", status: "open", amountMinor: 1_000_000, currency: "CAD",
  ownerId: "u1", companyId: "c1", primaryContactId: "k1", title: "Acme rollout", lostReason: null, stageEnteredAt: t0, closedAt: null,
};

test("pipeline validation", () => {
  assert.ok(validatePipeline(stages).ok);
  assert.deepEqual(validatePipeline([]), { ok: false, error: "no_stages" });
  assert.deepEqual(validatePipeline(stages.filter((s) => s.kind !== "won")), { ok: false, error: "need_one_won" });
  assert.deepEqual(validatePipeline(stages.filter((s) => s.kind !== "open")), { ok: false, error: "need_open_stage" });
  assert.deepEqual(validatePipeline([...stages, { ...stages[0]!, id: "x" }]), { ok: false, error: "duplicate_position" });
  assert.equal(defaultStage(stages)?.id, "lead");
});

test("move through stages emits stage_changed, then won with payload", () => {
  const t1 = new Date("2026-11-02T12:00:00Z");
  const r1 = moveDeal({ deal, toStageId: "prop", stages, actorId: "u1", now: t1 });
  assert.ok(r1.ok);
  if (!r1.ok) return;
  assert.equal(r1.value.deal.stageId, "prop");
  assert.equal(r1.value.deal.status, "open");
  assert.equal(r1.value.deal.stageEnteredAt, t1);
  assert.deepEqual(r1.value.history, { dealId: "d1", fromStageId: "lead", toStageId: "prop", changedBy: "u1", changedAt: t1 });
  assert.deepEqual(r1.value.events.map((e) => e.type), ["crm.deal.stage_changed"]);

  const r2 = moveDeal({ deal: r1.value.deal, toStageId: "won", stages, actorId: "u1", now: t1 });
  assert.ok(r2.ok);
  if (!r2.ok) return;
  assert.equal(r2.value.deal.status, "won");
  assert.equal(r2.value.deal.closedAt, t1);
  assert.deepEqual(r2.value.events.map((e) => e.type), ["crm.deal.stage_changed", "crm.deal.won"]);
  const won = r2.value.events[1]!;
  assert.equal(won.type, "crm.deal.won");
  // ERP reads amountCents (declared crm.deal.won type); amountMinor here made won deals invoice at 0 (core W2 F1, 2026-11-20)
  assert.equal((won.payload as Record<string, unknown>).amountCents, 1_000_000);
  assert.equal("amountMinor" in won.payload, false);
  assert.equal((won.payload as Record<string, unknown>).companyId, "c1");
});

test("lost needs a reason; reopening clears close fields", () => {
  assert.deepEqual(moveDeal({ deal, toStageId: "lost", stages, actorId: null, now: t0 }), { ok: false, error: "lost_reason_required" });
  assert.deepEqual(moveDeal({ deal, toStageId: "lost", stages, actorId: null, now: t0, lostReason: "   " }), { ok: false, error: "lost_reason_required" });
  const lost = moveDeal({ deal, toStageId: "lost", stages, actorId: null, now: t0, lostReason: " Price " });
  assert.ok(lost.ok);
  if (!lost.ok) return;
  assert.equal(lost.value.deal.lostReason, "Price");
  assert.equal(lost.value.events[1]!.type, "crm.deal.lost");
  const reopened = moveDeal({ deal: lost.value.deal, toStageId: "qual", stages, actorId: null, now: t0 });
  assert.ok(reopened.ok);
  if (!reopened.ok) return;
  assert.equal(reopened.value.deal.status, "open");
  assert.equal(reopened.value.deal.closedAt, null);
  assert.equal(reopened.value.deal.lostReason, null);
});

test("move errors", () => {
  assert.deepEqual(moveDeal({ deal, toStageId: "nope", stages, actorId: null, now: t0 }), { ok: false, error: "stage_not_found" });
  assert.deepEqual(moveDeal({ deal, toStageId: "lead", stages, actorId: null, now: t0 }), { ok: false, error: "same_stage" });
  const other = [{ ...stages[1]!, id: "x", pipelineId: "p2" }];
  assert.deepEqual(moveDeal({ deal, toStageId: "x", stages: [...stages, ...other], actorId: null, now: t0 }), { ok: false, error: "stage_in_other_pipeline" });
});

test("change pipeline lands in first open stage", () => {
  const p2: Stage[] = stages.map((s) => ({ ...s, id: `p2-${s.id}`, pipelineId: "p2" }));
  const r = changePipeline(deal, p2, "u1", t0);
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.equal(r.value.deal.pipelineId, "p2");
  assert.equal(r.value.deal.stageId, "p2-lead");
  assert.deepEqual(changePipeline(deal, p2, "u1", t0, "p2-lost"), { ok: false, error: "lost_reason_required" });
});

test("fractional board ordering", () => {
  assert.equal(positionBetween(null, null), 1024);
  assert.equal(positionBetween(1024, null), 2048);
  assert.equal(positionBetween(null, 1024), 0);
  assert.equal(positionBetween(1024, 2048), 1536);
  assert.throws(() => positionBetween(5, 1));
  let a = 0, b = 1;
  for (let i = 0; i < 60; i++) b = positionBetween(a, b);
  assert.ok(needsRebalance([a, b]));
  assert.deepEqual(rebalance([{ id: "y", boardPosition: 5 }, { id: "x", boardPosition: 1 }]), [{ id: "x", boardPosition: 1024 }, { id: "y", boardPosition: 2048 }]);
});

test("stage totals and weighted totals, currency separated", () => {
  const r = stageTotals(stages, [
    { id: "a", stageId: "prop", amountMinor: 10_000, currency: "CAD" },
    { id: "b", stageId: "prop", amountMinor: 333, currency: "CAD" },
    { id: "c", stageId: "prop", amountMinor: 5_000, currency: "USD" },
    { id: "d", stageId: "lead", amountMinor: null, currency: "CAD" },
  ], "CAD");
  const prop = r.stages.find((s) => s.stageId === "prop")!;
  assert.equal(prop.count, 3);
  assert.equal(prop.totalMinor, 10_333);
  assert.equal(prop.weightedMinor, 6000 + 200); // round(333*0.6)=200
  assert.deepEqual(r.skippedCurrency, ["c"]);
  assert.equal(r.stages.find((s) => s.stageId === "lead")!.count, 1);
});

test("idle detection uses latest of stage entry and activity", () => {
  const now = new Date("2026-11-10T12:00:01Z"); // 9 days after t0
  assert.ok(isIdle(deal, stages[0]!, null, now));
  assert.ok(!isIdle(deal, stages[0]!, new Date("2026-11-08T00:00:00Z"), now));
  assert.ok(!isIdle(deal, stages[1]!, null, now)); // no rot_days
  assert.ok(!isIdle({ ...deal, status: "won" }, stages[0]!, null, now));
});

test("win rate, cycle length, stage conversion", () => {
  const from = new Date("2026-11-01T00:00:00Z"), to = new Date("2026-11-30T00:00:00Z");
  const closed = [
    { status: "won" as const, closedAt: new Date("2026-11-05T00:00:00Z"), createdAt: new Date("2026-10-26T00:00:00Z") },
    { status: "won" as const, closedAt: new Date("2026-11-06T00:00:00Z"), createdAt: new Date("2026-11-01T00:00:00Z") },
    { status: "lost" as const, closedAt: new Date("2026-11-07T00:00:00Z"), createdAt: new Date("2026-11-01T00:00:00Z") },
    { status: "won" as const, closedAt: new Date("2026-10-01T00:00:00Z"), createdAt: new Date("2026-09-01T00:00:00Z") }, // outside
    { status: "open" as const, closedAt: null, createdAt: new Date("2026-11-01T00:00:00Z") },
  ];
  assert.equal(winRate(closed, from, to), 2 / 3);
  assert.equal(winRate([], from, to), null);
  assert.equal(averageCycleDays(closed, from, to), (10 + 5) / 2);

  const h = (dealId: string, toStageId: string) => ({ dealId, fromStageId: null, toStageId, changedBy: null, changedAt: t0 });
  const conv = stageConversion(stages, [h("d1", "qual"), h("d1", "prop"), h("d1", "won"), h("d2", "qual"), h("d3", "lost")],
    new Map([["d1", "lead"], ["d2", "lead"], ["d3", "lead"]]));
  assert.deepEqual(conv.map((c) => [c.stageId, c.reached, c.advanced]), [["lead", 3, 2], ["qual", 2, 1], ["prop", 1, 1], ["won", 1, 0]]);
  assert.equal(conv[0]!.rate, 2 / 3);
  assert.equal(conv[3]!.rate, null);
});
