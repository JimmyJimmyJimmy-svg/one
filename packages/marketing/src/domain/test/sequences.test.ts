import { test } from "node:test";
import assert from "node:assert/strict";
import { applyAction, enroll, exitIfMatched, planTick, transitionSequence, triggerMatches, validateSequence, type Sequence } from "../sequences.ts";

const DAY = 24 * 60;
const seq: Sequence = {
  id: "s1", status: "active", trigger: { type: "form", formId: "f1" }, exitOn: ["deal_won"],
  steps: [
    { id: "A", position: 0, delayMinutes: 0, templateId: "t0" },
    { id: "B", position: 1, delayMinutes: 2 * DAY, templateId: "t1" },
    { id: "C", position: 2, delayMinutes: 5 * DAY, templateId: "t2" },
  ],
};
const t0 = new Date("2026-11-20T10:00:00Z");

test("sequence validation and lifecycle", () => {
  assert.deepEqual(validateSequence(seq), []);
  assert.ok(validateSequence({ ...seq, steps: [] }).length > 0);
  assert.ok(validateSequence({ ...seq, steps: [{ id: "x", position: 1, delayMinutes: 0, templateId: "t" }] }).length > 0, "gap");
  assert.ok(validateSequence({ ...seq, steps: [{ id: "x", position: 0, delayMinutes: -5, templateId: "t" }] }).length > 0);
  assert.ok(validateSequence({ ...seq, steps: [{ id: "x", position: 0, delayMinutes: 0, templateId: "t" }, { id: "x", position: 1, delayMinutes: 0, templateId: "t" }] }).length > 0, "dup ids");
  assert.ok(validateSequence({ trigger: { type: "form", formId: "" }, steps: seq.steps }).length > 0);
  assert.deepEqual(transitionSequence({ ...seq, status: "draft" }, "active"), { ok: true, status: "active" });
  assert.equal(transitionSequence({ ...seq, status: "draft", steps: [] }, "active").ok, false);
  assert.equal(transitionSequence({ ...seq, status: "draft" }, "paused").ok, false);
});

test("trigger matching", () => {
  assert.ok(triggerMatches(seq.trigger, { type: "form_submitted", formId: "f1" }));
  assert.ok(!triggerMatches(seq.trigger, { type: "form_submitted", formId: "f2" }));
  assert.ok(triggerMatches({ type: "crm_stage", stage: "Proposal" }, { type: "crm_stage_changed", stage: "proposal" }));
  assert.ok(!triggerMatches({ type: "manual" }, { type: "form_submitted", formId: "f1" }));
});

test("enroll once per contact, only when active", () => {
  const e = enroll(seq, "c1", null, t0, "e1")!;
  assert.equal(e.nextRunAt, t0.toISOString());
  assert.deepEqual(e.sentStepIds, []);
  assert.equal(enroll(seq, "c1", e, t0, "e2"), null, "no re-enrollment");
  assert.equal(enroll({ ...seq, status: "paused" }, "c2", null, t0, "e3"), null);
});

test("tick: due steps send, advance on schedule, complete at end, idempotent", () => {
  let e = enroll(seq, "c1", null, t0, "e1")!;
  const a1 = planTick([seq], [e], t0);
  assert.deepEqual(a1.map((a) => a.kind), ["send", "advance"]);
  assert.equal(a1[0]!.kind === "send" && a1[0]!.idempotencyKey, "seq:e1:A");
  assert.deepEqual(planTick([seq], [e], t0), a1, "same inputs, same actions");
  e = applyAction(e, a1[1]!);
  assert.equal(e.nextRunAt, "2026-11-22T10:00:00.000Z");
  assert.deepEqual(planTick([seq], [e], new Date("2026-11-21T10:00:00Z")), [], "not due yet");

  // Job runs 3 hours late: next step still anchored on the scheduled time.
  const late = new Date("2026-11-22T13:00:00Z");
  const a2 = planTick([seq], [e], late);
  assert.equal(a2[0]!.kind === "send" && a2[0]!.templateId, "t1");
  e = applyAction(e, a2[1]!);
  assert.equal(e.nextRunAt, "2026-11-27T10:00:00.000Z");

  const a3 = planTick([seq], [e], new Date("2026-11-27T10:00:00Z"));
  assert.deepEqual(a3.map((a) => a.kind), ["send", "complete"]);
  e = applyAction(e, a3[1]!);
  assert.equal(e.status, "completed");
  assert.deepEqual(e.sentStepIds, ["A", "B", "C"]);
  assert.deepEqual(planTick([seq], [e], new Date("2027-01-01T00:00:00Z")), []);
});

test("very late job re-anchors on now; paused sequences wait", () => {
  const e = enroll(seq, "c1", null, t0, "e1")!;
  const muchLater = new Date("2026-11-25T10:00:00Z"); // 5 days late for a 2-day gap
  const adv = planTick([seq], [e], muchLater)[1]!;
  assert.equal(adv.kind === "advance" && adv.nextRunAt, "2026-11-27T10:00:00.000Z");
  assert.deepEqual(planTick([{ ...seq, status: "paused" }], [e], muchLater), []);
});

test("exit conditions", () => {
  const e = enroll(seq, "c1", null, t0, "e1")!;
  assert.equal(exitIfMatched(seq, e, "deal_won").status, "exited");
  assert.equal(exitIfMatched(seq, e, "unsubscribed").exitReason, "unsubscribed", "unsubscribe always exits");
  assert.equal(exitIfMatched(seq, e, "replied").status, "active", "not configured");
  const done = { ...e, status: "completed" as const };
  assert.equal(exitIfMatched(seq, done, "manual"), done);
});

test("editing a live sequence never re-sends or skips a step (checker #6)", () => {
  let e = enroll(seq, "c1", null, t0, "e1")!;
  e = applyAction(e, planTick([seq], [e], t0)[1]!); // A sent, B next
  // Insert X at the front and delete C.
  const edited: Sequence = { ...seq, steps: [
    { id: "X", position: 0, delayMinutes: 0, templateId: "tx" },
    { id: "A", position: 1, delayMinutes: 0, templateId: "t0" },
    { id: "B", position: 2, delayMinutes: 2 * DAY, templateId: "t1" },
  ] };
  const due = new Date("2026-11-22T10:00:00Z");
  const a = planTick([edited], [e], due);
  assert.equal(a[0]!.kind === "send" && a[0]!.templateId, "tx", "first unsent step, not A again");
  e = applyAction(e, a[1]!);
  const b = planTick([edited], [e], new Date("2026-12-30T00:00:00Z"));
  assert.equal(b[0]!.kind === "send" && b[0]!.templateId, "t1");
  assert.equal(b[1]!.kind, "complete");
  e = applyAction(e, b[1]!);
  assert.deepEqual(e.sentStepIds, ["A", "X", "B"]);
});
