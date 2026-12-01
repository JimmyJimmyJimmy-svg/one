import { test } from "node:test";
import assert from "node:assert/strict";
import { answerStaysInPlace, approvalKey, canonical, entityRefs, fieldLabel, inputRows, needsApproval } from "../src/lib/approval.ts";
import { isReadTool } from "../src/lib/agentloop.ts";

const C = "11111111-2222-4333-8444-555555555555";

test("the card lists every value of the input that will run, in full", () => {
  const body = "x".repeat(3000);
  const rows = inputRows({ contactId: C, body, amount: 1200.5, notify: false, lines: [{ sku: "A", qty: 2 }], empty: "" }, { contactId: "Bob Stone" });
  assert.deepEqual(rows, [
    { label: "Contact", value: `Bob Stone (${C})` },
    { label: "Body", value: body },
    { label: "Amount", value: "1200.5" },
    { label: "Notify", value: "No" },
    { label: "Lines 1 · Sku", value: "A" },
    { label: "Lines 1 · Qty", value: "2" },
    { label: "Empty", value: "(empty)" },
  ]);
  assert.deepEqual(inputRows({}), [{ label: "Input", value: "(nothing)" }]);
  // Values that would read alike stay distinct: a literal marker is quoted, hidden characters are shown, dotted keys differ.
  assert.deepEqual(inputRows({ a: "(empty)", b: "" }).map((r) => r.value), ['"(empty)"', "(empty)"]);
  assert.equal(inputRows({ to: "bob@ex\u202Eample.com" })[0]!.value, "bob@ex[U+202E]ample.com");
  assert.notDeepEqual(inputRows({ "a.b": 1 }), inputRows({ a: { b: 1 } }));
  assert.equal(fieldLabel("due_at"), "Due at");
  assert.equal(fieldLabel("dealId"), "Deal");
});

test("approval key binds the exact tool + input (key order does not matter, any change does)", async () => {
  assert.equal(canonical({ b: 1, a: [1, { d: 2, c: 3 }] }), '{"a":[1,{"c":3,"d":2}],"b":1}');
  const k = await approvalKey("crm.send_message", { a: 1, b: "hi" });
  assert.equal(k, await approvalKey("crm.send_message", { b: "hi", a: 1 }));
  assert.notEqual(k, await approvalKey("crm.send_message", { a: 1, b: "hi!" }));
  assert.notEqual(k, await approvalKey("crm.move_deal", { a: 1, b: "hi" }));
});

test("record ids in the input are read as records of the tool's app", () => {
  assert.deepEqual(entityRefs("crm.move_deal", { dealId: C, stage: "Lost", contact_id: C, id: C, note: C }), [
    { path: "dealId", module: "crm", entity: "deal", id: C },
    { path: "contact_id", module: "crm", entity: "contact", id: C },
  ]);
});

test("automation runs stop before every change; with nobody answerable, before every tool", () => {
  const chat = { kind: "reply", requested_by: "u1" }, auto = { kind: "automation", requested_by: "u1" }, orphan = { kind: "automation", requested_by: null };
  const move = { id: "crm.move_deal", destructive: false }, pay = { id: "erp.invoice.recordPayment", destructive: false }, find = { id: "crm.search_contacts", destructive: false }, del = { id: "crm.delete_deal", destructive: true };
  assert.equal(needsApproval(move, chat, isReadTool), false);
  assert.equal(needsApproval(del, chat, isReadTool), true);
  assert.equal(needsApproval(move, auto, isReadTool), true);
  assert.equal(needsApproval(pay, auto, isReadTool), true);
  assert.equal(needsApproval(find, auto, isReadTool), false);
  assert.equal(needsApproval(find, orphan, isReadTool), true);
});

test("a tool-using answer stays in place only in the requester's own 1:1 with the agent", () => {
  const base = { usedTools: true, channelKind: "public", automationConversation: false, memberIds: ["u1", "u2", "a1"], requester: "u1", agentId: "a1" };
  assert.equal(answerStaysInPlace(base), false);
  assert.equal(answerStaysInPlace({ ...base, usedTools: false }), true);
  assert.equal(answerStaysInPlace({ ...base, channelKind: "dm", memberIds: ["u1", "a1"] }), true);
  assert.equal(answerStaysInPlace({ ...base, channelKind: "group_dm", memberIds: ["u1", "u2", "a1"] }), false);
  assert.equal(answerStaysInPlace({ ...base, channelKind: "private", automationConversation: true, memberIds: [] }), false);
  assert.equal(answerStaysInPlace({ ...base, channelKind: "private", memberIds: ["u1", "a1"] }), true);
  assert.equal(answerStaysInPlace({ ...base, channelKind: "public", memberIds: ["u1", "a1"] }), false);
});
