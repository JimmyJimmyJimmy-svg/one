import { test } from "node:test";
import assert from "node:assert/strict";
import {
  evaluate, evaluateAll, evaluateCondition, getPath, MAX_DEPTH, resolveDueAt, triggerMatches, validateAutomation,
  type Automation, type EvaluateDeps, type TriggerEvent,
} from "../automation.ts";

const rule: Automation = {
  id: "a1", name: "Proposal follow-up", enabled: true,
  trigger: { event: "crm.deal.stage_changed", filter: { toStageId: "prop" } },
  conditions: [{ field: "deal.amount_minor", op: "gte", value: 1_000_000 }],
  actions: [
    { type: "create_task", subject: "Follow up on proposal", dueInDays: 2, assignTo: "deal_owner" },
    { type: "enroll_sequence", sequenceId: "seq1", contact: "primary" },
  ],
  runAs: "agent1",
};
const ev: TriggerEvent = { id: "e1", type: "crm.deal.stage_changed", payload: { dealId: "d1", toStageId: "prop" } };
const deps = (over: Partial<EvaluateDeps> = {}): EvaluateDeps => ({
  context: { deal: { amount_minor: 1_500_000, title: "Acme Rollout", tags: ["vip", "q4"], owner_id: null } },
  alreadyRan: () => false, can: () => true, aiOpen: () => false, ...over,
});

test("condition operators", () => {
  const ctx = { deal: { amount_minor: 100, title: "Acme Rollout", tags: ["vip"], close: "2026-12-01", empty: "", n: null } };
  const c = (field: string, op: Parameters<typeof evaluateCondition>[0]["op"], value?: unknown) => evaluateCondition({ field, op, value }, ctx);
  assert.ok(c("deal.amount_minor", "eq", 100));
  assert.ok(c("deal.amount_minor", "eq", "100"));
  assert.ok(c("deal.title", "eq", "acme rollout"));
  assert.ok(c("deal.amount_minor", "neq", 5));
  assert.ok(c("deal.amount_minor", "gt", 99) && !c("deal.amount_minor", "gt", 100));
  assert.ok(c("deal.amount_minor", "gte", 100) && c("deal.amount_minor", "lte", 100) && c("deal.amount_minor", "lt", 101));
  assert.ok(c("deal.close", "lt", "2027-01-01") && !c("deal.close", "gt", "2027-01-01"));
  assert.ok(c("deal.title", "contains", "ROLL"));
  assert.ok(c("deal.tags", "contains", "VIP"));
  assert.ok(c("deal.amount_minor", "in", [1, 100]) && !c("deal.amount_minor", "in", [1]));
  assert.ok(c("deal.empty", "is_empty") && c("deal.n", "is_empty") && c("deal.missing", "is_empty"));
  assert.ok(c("deal.title", "is_not_empty"));
  assert.ok(!c("deal.n", "gt", 0)); // empty never satisfies ordering
  assert.ok(!c("deal.title", "gt", 3)); // non-comparable
  assert.equal(getPath({ a: {} }, "a.constructor"), undefined); // own properties only
});

test("trigger matching with filters and schedule", () => {
  assert.ok(triggerMatches(rule.trigger, ev));
  assert.ok(!triggerMatches(rule.trigger, { ...ev, payload: { toStageId: "qual" } }));
  assert.ok(triggerMatches({ event: "crm.deal.stage_changed", filter: { toStageId: ["qual", "prop"] } }, ev));
  assert.ok(!triggerMatches(rule.trigger, { ...ev, type: "crm.deal.won" }));
  assert.ok(triggerMatches({ schedule: "daily" }, { id: "s", type: "schedule.daily", payload: {} }));
});

test("a contact brought back from an archived import is not a new contact (owner ruling M3)", () => {
  const created = { id: "e", type: "crm.contact.created", payload: { contactId: "c1" } };
  assert.ok(triggerMatches({ event: "crm.contact.created" }, created));
  assert.ok(!triggerMatches({ event: "crm.contact.created" }, { ...created, payload: { contactId: "c1", restored: true } }));
  assert.ok(!triggerMatches({ event: "crm.contact.created", includeImported: true }, { ...created, payload: { contactId: "c1", restored: true } }));
});

test("succeeds with ordered actions; child events get depth+1", () => {
  const p = evaluate(rule, ev, deps());
  assert.deepEqual(p.record, { status: "succeeded", depth: 0 });
  assert.deepEqual(p.actions.map((a) => a.type), ["create_task", "enroll_sequence"]);
  assert.equal(p.childDepth, 1);
});

test("conditions not met → skipped with reason", () => {
  const p = evaluate(rule, ev, deps({ context: { deal: { amount_minor: 10 } } }));
  assert.equal(p.record?.status, "skipped");
  assert.match(p.record!.reason!, /condition 1/);
  assert.equal(p.actions.length, 0);
});

test("idempotent per event id: second delivery records nothing", () => {
  const seen = new Set<string>();
  const d = deps({ alreadyRan: (a, e) => seen.has(`${a}:${e}`) });
  const first = evaluate(rule, ev, d);
  assert.equal(first.record?.status, "succeeded");
  seen.add(`${rule.id}:${ev.id}`);
  const second = evaluate(rule, ev, d);
  assert.equal(second.record, null);
  assert.equal(second.actions.length, 0);
});

test("loop guard at depth", () => {
  const p = evaluate(rule, { ...ev, depth: MAX_DEPTH }, deps());
  assert.equal(p.record?.status, "skipped");
  assert.match(p.record!.reason!, /loop_guard/);
  assert.equal(evaluate(rule, { ...ev, depth: MAX_DEPTH - 1 }, deps()).record?.status, "succeeded");
});

test("permission denial and AI gate fail the whole run before any action", () => {
  const denied = evaluate(rule, ev, deps({ can: (_p, perm) => perm !== "crm.sequences.enroll" }));
  assert.equal(denied.record?.status, "failed");
  assert.match(denied.record!.reason!, /crm\.sequences\.enroll/);
  assert.equal(denied.actions.length, 0);
  const noRunAs = evaluate({ ...rule, runAs: null }, ev, deps());
  assert.equal(noRunAs.record?.status, "failed");
  const ai: Automation = { ...rule, actions: [{ type: "ask_assistant", instruction: "Draft a follow-up" }] };
  assert.match(evaluate(ai, ev, deps()).record!.reason!, /ai_gate_closed/);
  assert.doesNotMatch(evaluate(ai, ev, deps()).record!.reason!, /daily_limit/); // plan-closed stays plan
  assert.match(evaluate(ai, ev, deps({ aiLimit: () => true })).record!.reason!, /^ai_gate_closed: .*\(daily_limit\)$/);
  assert.equal(evaluate(ai, ev, deps({ aiOpen: () => true })).record?.status, "succeeded");
});

test("disabled or non-matching automations are not recorded; evaluateAll is stable", () => {
  assert.equal(evaluate({ ...rule, enabled: false }, ev, deps()).record, null);
  const plans = evaluateAll([{ ...rule, id: "b" }, { ...rule, id: "a" }, { ...rule, id: "c", enabled: false }], ev, deps());
  assert.deepEqual(plans.map((p) => p.automationId), ["a", "b"]);
});

test("builder validation", () => {
  assert.deepEqual(validateAutomation(rule), []);
  const errs = validateAutomation({ trigger: {}, conditions: [{ field: "", op: "in", value: 3 }], actions: [{ type: "create_task" }] });
  assert.ok(errs.some((e) => e.startsWith("trigger")));
  assert.ok(errs.some((e) => e.includes("field missing")));
  assert.ok(errs.some((e) => e.includes("needs a list")));
  assert.ok(errs.some((e) => e.includes("subject missing")));
  assert.ok(validateAutomation({ ...rule, actions: [] }).includes("actions: add at least one action"));
});

test("relative due dates", () => {
  const now = new Date("2026-11-20T10:00:00Z");
  assert.equal(resolveDueAt({ type: "create_task", dueInDays: 2 }, now)?.toISOString(), "2026-11-22T10:00:00.000Z");
  assert.equal(resolveDueAt({ type: "create_task", dueInHours: 3 }, now)?.toISOString(), "2026-11-20T13:00:00.000Z");
  assert.equal(resolveDueAt({ type: "create_task" }, now), null);
});
