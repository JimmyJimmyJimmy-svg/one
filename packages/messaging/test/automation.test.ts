import { test } from "node:test";
import assert from "node:assert/strict";
import { activityStatus, automationLine, contextBlock, conversationLabel, deliveryBody, ECHO_WINDOW_MINUTES, loopReason, toolsUsed } from "../src/lib/automation.ts";
import { systemPrompt } from "../src/lib/agentloop.ts";

const base = { callerIsAgent: false, triggeredByAgent: false, recent: [], withinHourlyCap: true, agentName: "Sales assistant" };

test("loop guard: a plain automation call passes", () => {
  assert.equal(loopReason(base), null);
});

test("loop guard: agent callers and agent-caused triggers are refused", () => {
  assert.match(loopReason({ ...base, callerIsAgent: true })!, /stops loops/);
  assert.match(loopReason({ ...base, triggeredByAgent: true })!, /set off by an AI agent/);
});

test("loop guard: same record while a run is going, or just changed by one", () => {
  const going = { sameCard: true, status: "running", finishedMinutesAgo: null, steps: [] };
  assert.ok(loopReason({ ...base, recent: [going] }));
  const changed = { sameCard: true, status: "done", finishedMinutesAgo: 2, steps: [{ tool: "crm.update_deal", ok: true }] };
  assert.ok(loopReason({ ...base, recent: [changed] }));
  // Only looked something up: not an echo of its own change.
  assert.equal(loopReason({ ...base, recent: [{ ...changed, steps: [{ tool: "crm.get_deal", ok: true }] }] }), null);
  // A failed change didn't change anything.
  assert.equal(loopReason({ ...base, recent: [{ ...changed, steps: [{ tool: "crm.update_deal", ok: false }] }] }), null);
  // Outside the window.
  assert.equal(loopReason({ ...base, recent: [{ ...changed, finishedMinutesAgo: ECHO_WINDOW_MINUTES + 1 }] }), null);
});

test("loop guard: same person only counts runs that can have caused the call", () => {
  const p = { sameCard: false, finishedMinutesAgo: null, steps: [] as { tool: string; ok: boolean }[] };
  assert.equal(loopReason({ ...base, recent: [{ ...p, status: "queued" }] }), null);
  assert.equal(loopReason({ ...base, recent: [{ ...p, status: "awaiting_confirmation" }] }), null);
  assert.ok(loopReason({ ...base, recent: [{ ...p, status: "running" }] }));
  assert.ok(loopReason({ ...base, recent: [{ ...p, status: "done", finishedMinutesAgo: 3, steps: [{ tool: "crm.update_deal", ok: true }] }] }));
  assert.equal(loopReason({ ...base, recent: [{ ...p, status: "done", finishedMinutesAgo: 3, steps: [{ tool: "crm.get_deal", ok: true }] }] }), null);
});

test("loop guard: hourly cap", () => {
  assert.match(loopReason({ ...base, withinHourlyCap: false })!, /most allowed/);
});

test("context block: instructions then notes newest first, trimmed to budget, rest named", () => {
  assert.equal(contextBlock(null), "");
  assert.equal(contextBlock({ instructions: "  ", notes: [] }), "");
  const b = contextBlock({ instructions: "Never promise discounts.", notes: [{ title: "Prices", body: "Basic 20 USD." }, { title: "Hours", body: "9-5" }] });
  assert.ok(b.indexOf("Never promise discounts.") < b.indexOf("## Prices"));
  assert.ok(b.indexOf("## Prices") < b.indexOf("## Hours"));
  const big = contextBlock({ instructions: "x".repeat(100), notes: Array.from({ length: 20 }, (_, i) => ({ title: `N${i}`, body: "y".repeat(4000) })) }, 9000);
  assert.ok(big.length < 9000 + 400, `length ${big.length}`);
  assert.match(big, /more notes not shown/);
  assert.match(big, /…/);
});

test("system prompt carries the context and the automation line", () => {
  const p = systemPrompt({ name: "A" }, "Acme", "#sales", [], { context: "Standing instructions from your workspace (follow them):\nBe nice", automation: automationLine({ label: 'Automation "New deal"' }, null) });
  assert.match(p, /Be nice/);
  assert.match(p, /Nobody is set to approve/);
  assert.match(automationLine({ label: "x" }, "Ada"), /Ada set up this automation/);
  assert.equal(automationLine(null, "Ada"), "");
});

test("activity mapping", () => {
  assert.equal(activityStatus("awaiting_confirmation"), "waiting_confirmation");
  assert.equal(activityStatus("queued"), "running");
  assert.equal(activityStatus("confirmed"), "running");
  assert.deepEqual(toolsUsed([{ tool: "a" }, { tool: "b" }, { tool: "a" }]), ["a", "b"]);
  assert.equal(conversationLabel({ kind: "private", name: "automations", automation: true }, []), "Automations");
  assert.equal(conversationLabel({ kind: "public", name: "sales", automation: false }, []), "#sales");
  assert.equal(conversationLabel({ kind: "dm", name: null, automation: false }, ["Ada"]), "DM with Ada");
});

test("delivery body: label bold, link only for http(s)", () => {
  assert.equal(deliveryBody({ label: 'Automation "New deal"' }, " Check it "), '**Automation "New deal"**\n\nCheck it');
  assert.match(deliveryBody({ label: "A", url: "https://x.test/a" }, "t"), /^\*\*\[A\]\(https:\/\/x\.test\/a\)\*\*/);
  assert.equal(deliveryBody({ label: "A*b", url: "/w/x/crm" }, "t"), "**Ab**\n\nt");
});
