// Contract 1.2.1 "Message an agent" automation action: validation, correlation ids, outcome mapping, text limit.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ACTION_AI_FEATURE, ACTION_PERMISSION, AGENT_MESSAGE_MAX, agentCallOutcome, AGENT_SKIP_AI_OFF, AGENT_SKIP_LIMIT, agentCorrelationId, evaluate, finalAgentText,
  validateAutomation, type Automation,
} from "../automation.ts";

const rule: Automation = {
  id: "a1", name: "Triage", enabled: true, runAs: "agent-1",
  trigger: { event: "crm.deal.created" }, conditions: [],
  actions: [{ type: "message_agent", agentId: "ag-1", message: "Look at {{deal.title}}" }],
};

test("validation: agent and message required, message capped", () => {
  assert.deepEqual(validateAutomation(rule), []);
  const missing = validateAutomation({ ...rule, actions: [{ type: "message_agent", agentId: "", message: " " }] });
  assert.ok(missing.some((e) => e.includes("agentId missing")) && missing.some((e) => e.includes("message missing")));
  const long = validateAutomation({ ...rule, actions: [{ type: "message_agent", agentId: "x", message: "a".repeat(AGENT_MESSAGE_MAX + 1) }] });
  assert.ok(long.some((e) => e.includes("longer than")));
});

test("not AI-gated at plan time: AI off is a run result, the other actions still run", () => {
  assert.equal(ACTION_AI_FEATURE.message_agent, undefined);
  assert.equal(ACTION_PERMISSION.message_agent, "crm.records.view");
  const plan = evaluate({ ...rule, actions: [{ type: "create_task", subject: "x" }, ...rule.actions] }, { id: "e1", type: "crm.deal.created", payload: {} }, {
    context: {}, alreadyRan: () => false, can: () => true, aiOpen: () => false,
  });
  assert.equal(plan.record?.status, "succeeded");
  assert.equal(plan.actions.length, 2);
});

test("correlation id: run id first, then run id:n", () => {
  assert.equal(agentCorrelationId("r1", 0), "r1");
  assert.equal(agentCorrelationId("r1", 2), "r1:2");
});

test("outcomes map to the run log lines the contract names", () => {
  assert.deepEqual(agentCallOutcome({ status: "sent", url: "/w/x/messaging/c/1" }, null, "Ada"), { status: "sent", message: "sent", url: "/w/x/messaging/c/1" });
  assert.equal(agentCallOutcome({ status: "ai_off" }, null, "Ada").message, AGENT_SKIP_AI_OFF);
  assert.equal(agentCallOutcome({ status: "paused", message: "x" }, null, "Ada").message, "skipped: Ada is paused");
  assert.equal(agentCallOutcome({ status: "loop_refused", message: "x" }, null, "Ada").status, "loop_refused");
  assert.equal(agentCallOutcome(null, { code: "MODULE_INACTIVE" }, "Ada").message, "skipped: Chat is off");
  assert.equal(agentCallOutcome(null, Object.assign(new Error("Ada is paused."), { code: "AGENT_PAUSED" }), "Ada").status, "paused");
  assert.equal(agentCallOutcome(null, new Error("boom"), "Ada").status, "failed");
  assert.equal(agentCallOutcome({ status: "weird" }, null, "Ada").status, "failed");
});

test("ai_off keeps messaging's reason; a thrown gate error with reason daily_limit reads as the used-up allowance", () => {
  const limitMsg = "Skipped: this workspace has used today's AI allowance (it turns back on at 00:00 UTC), so the agent wasn't messaged.";
  const r = agentCallOutcome({ status: "ai_off", message: limitMsg }, null, "Ada");
  assert.equal(r.status, "ai_off");
  assert.equal(r.message, AGENT_SKIP_LIMIT);
  assert.ok(!/AI is off/.test(r.message));
  assert.equal(agentCallOutcome({ status: "ai_off", message: "Skipped: AI is off for this workspace, so the agent wasn't messaged." }, null, "Ada").message, AGENT_SKIP_AI_OFF);
  assert.equal(agentCallOutcome({ status: "ai_off", message: "  " }, null, "Ada").message, AGENT_SKIP_AI_OFF);
  const limitErr = Object.assign(new Error("limit"), { code: "AI_GATE_CLOSED", reason: "daily_limit" });
  assert.equal(agentCallOutcome(null, limitErr, "Ada").message, AGENT_SKIP_LIMIT);
  assert.match(AGENT_SKIP_LIMIT, /00:00 UTC/);
  assert.equal(agentCallOutcome(null, { code: "AI_GATE_CLOSED", reason: "plan" }, "Ada").message, AGENT_SKIP_AI_OFF);
  assert.equal(agentCallOutcome(null, { code: "AI_GATE_CLOSED" }, "Ada").status, "ai_off");
});

test("final text: trimmed, empty -> null, capped at the contract limit", () => {
  assert.equal(finalAgentText("  hi  "), "hi");
  assert.equal(finalAgentText("   "), null);
  assert.equal(finalAgentText("a".repeat(5000))!.length, AGENT_MESSAGE_MAX);
});
