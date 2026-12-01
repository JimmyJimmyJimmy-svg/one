import { test } from "node:test";
import assert from "node:assert/strict";
import { agentLoop, honestReply, scopeLine, stepsHeader, systemPrompt, type LoopTool } from "../src/lib/agentloop.ts";
import { ALLOWANCE_USED, aiOffRunText, isAiComingNote, runFailureText } from "../src/lib/failure.ts";

const crm: LoopTool[] = [
  { id: "crm.search_contacts", description: "find contacts", destructive: false, inputSchema: {} },
  { id: "crm.log_activity", description: "add a note", destructive: false, inputSchema: {} },
];

// Checker 7 J4: lookup succeeded, the note failed (permission). Reply and step line must tell the same story.
test("checker7 J4: lookup + failed change -> reply and step line both say no change was made", async () => {
  const r = await agentLoop("sys", [{ role: "user", content: "Dana: please add a note to Jo saying she prefers email. Also post on LinkedIn." }], {
    tools: crm,
    complete: async (_s, m) => {
      if (m.some((x) => x.content.startsWith("Tool crm.log_activity failed"))) return "I couldn't add the CRM note because I don't have permission to edit that contact. I also can't post to LinkedIn.";
      if (m.some((x) => x.content.startsWith("Tool crm.search_contacts"))) return '<tool name="crm.log_activity">{"contact":"c1"}</tool>';
      return '<tool name="crm.search_contacts">{"q":"Jo"}</tool>';
    },
    runTool: async (id) => { if (id === "crm.log_activity") { const e = new Error("no"); e.name = "PermissionDeniedError"; throw e; } return { contacts: [{ id: "c1", name: "Jo" }] }; },
  });
  assert.deepEqual(r.steps.map((s) => [s.tool, s.ok]), [["crm.search_contacts", true], ["crm.log_activity", false]]);
  assert.match(r.text, /^No change was made\./);
  const line = stepsHeader(r.steps);
  assert.equal(line, "No change made (1 failed, 1 lookup)");
  assert.doesNotMatch(line, /done/i);
});

test("checker7: step line counts changes the way the reply does, for every mix", async () => {
  const W = (ok: boolean) => ({ tool: "crm.log_activity", ok }), R = (ok: boolean) => ({ tool: "crm.search_contacts", ok });
  assert.equal(stepsHeader([W(true)]), "1 change made");
  assert.equal(stepsHeader([W(true), W(false)]), "1 change made (1 failed)");
  assert.equal(stepsHeader([R(true), R(true)]), "No change made (2 lookups)");
  assert.equal(stepsHeader([R(false)]), "No change made (1 lookup failed)");
  assert.equal(stepsHeader([W(true), W(true), R(true)]), "2 changes made (1 lookup)");
  // Whatever the mix, when the line says "No change made": a reply claiming a change is replaced, and a reply to an
  // action request says "No change was made". When the line says a change was made, the reply is not rewritten.
  const mixes = [[W(true)], [W(false)], [R(true)], [R(true), W(false)], [W(true), W(false)], [R(false), R(true)]];
  const { claimsAction } = await import("../src/lib/agentloop.ts");
  for (const steps of mixes) {
    const st = steps.map((s) => ({ ...s, summary: "" }));
    const madeNone = stepsHeader(steps).startsWith("No change made");
    for (const [text, req] of [["I added the note.", "please add a note to Jo"], ["Jo prefers email.", "please add a note to Jo"], ["I added the note.", "where is Jo?"], ["Jo is in Toronto.", "where is Jo?"]]) {
      const reply = honestReply(text!, st, req!, true);
      if (madeNone) {
        assert.equal(claimsAction(reply, true), false, `${JSON.stringify(steps)} ${text} -> ${reply}`);
        if (/add a note/.test(req!)) assert.match(reply, /No change was made/);
      } else assert.ok(reply.startsWith(text!), reply);
    }
  }
});

test("checker7: refusal names the allowed apps, not 'no tools in this workspace'", () => {
  const line = scopeLine("Can use Chat. Allowed to: use chat.", ["messaging"]);
  assert.match(line, /Apps you are allowed to use: Chat\./);
  assert.match(line, /isn't one of your apps/);
  const p = systemPrompt({ name: "Helper" }, "Acme", "#random", [], { scope: line });
  assert.match(p, /Apps you are allowed to use: Chat/);
  assert.doesNotMatch(p, /in this workspace\. Answer/);
  assert.equal(scopeLine("", null), "");
  const none = honestReply("Done, contact created.", [], "please create contact Hal", false);
  assert.doesNotMatch(none, /in this workspace/);
  assert.match(none, /apps I'm allowed to use/);
});

test("checker7 AI limit: a used-up allowance says so and when it resets, even when instanceof would miss", () => {
  // A copy of the contract error from another bundle: same code/name/reason, different class identity.
  const foreign = Object.assign(new Error("This workspace has used today's AI allowance."), { name: "AIGateClosedError", code: "AI_GATE_CLOSED", reason: "daily_limit" });
  assert.equal(runFailureText(foreign, "paused", "C"), ALLOWANCE_USED);
  assert.match(ALLOWANCE_USED, /00:00 UTC/);
  assert.equal(runFailureText(Object.assign(new Error("x"), { code: "AI_GATE_CLOSED", reason: "plan" }), "p", "AI features are coming to paid plans."), "AI features are coming to paid plans.");
  assert.equal(runFailureText(Object.assign(new Error("Helper is paused."), { code: "AGENT_PAUSED" }), "Helper is paused. Resume it.", "C"), "Helper is paused. Resume it.");
  assert.equal(runFailureText(new Error("boom"), "p", "C"), "Something went wrong while replying.");
});

test("checker7 typing: replayed or old typing signals don't show, whatever the client clock says", async () => {
  const { typingSince, TYPING_MS } = await import("../src/lib/text.ts");
  for (const skew of [0, 8_000, -8_000, 45_000, -3_600_000]) { // client clock ahead/behind the server by `skew`
    const server = 1_000_000_000, now = server + skew + 80; // 80 ms delivery
    let [at, off] = typingSince(server, now, null);
    assert.notEqual(at, null, `first live signal shows (skew ${skew})`);
    [at, off] = typingSince(server + 2000, now + 2000, off);
    assert.notEqual(at, null, `next live signal shows (skew ${skew})`);
    // A replay after a reconnect: sent 20 s / 90 s ago (server time), delivered now.
    for (const old of [20_000, 90_000]) assert.equal(typingSince(server + 2000 - old, now + 2000, off)[0], null, `replay ${old} ms old hidden (skew ${skew})`);
    assert.equal(typingSince(server + 2000 - TYPING_MS - 1, now + 2000, off)[0], null);
  }
  assert.deepEqual(typingSince(undefined, 5, 3), [5, 3]);
});

test("checker7 AI limit: the gate's reason is read from core's error (limit vs off)", async () => {
  const { gateReason } = await import("../src/lib/failure.ts");
  assert.equal(gateReason(Object.assign(new Error("x"), { code: "AI_GATE_CLOSED", reason: "daily_limit" })), "limit");
  assert.equal(gateReason(Object.assign(new Error("x"), { name: "AIGateClosedError", reason: "daily_limit" })), "limit");
  assert.equal(gateReason(Object.assign(new Error("x"), { code: "AI_GATE_CLOSED", reason: "plan" })), "off");
  assert.equal(gateReason(new Error("network")), "off");
});

test("checker8 B2: catch up on a paying workspace with the allowance used up never shows the paid-plan upsell", async () => {
  const { aiRefusal } = await import("../src/lib/failure.ts");
  // Core's exact texts (contract AIGateClosedError).
  const limit = aiRefusal("This workspace has used today's AI allowance. AI features turn back on at 00:00 UTC.", "Summaries", { text: "AI features are coming to paid plans.", ask: "Ask to be notified" })!;
  assert.equal(limit.title, "Today's AI allowance is used up");
  assert.doesNotMatch(`${limit.title} ${limit.description}`, /paid plan/);
  assert.match(limit.description, /00:00 UTC/);
  const plan = aiRefusal("AI features are not enabled for this workspace (messaging.catch_up).", "Summaries", { text: "AI features are coming to paid plans.", ask: "Ask to be notified" })!;
  // Checker 9 MAJOR 5: the shared wording, no plan names.
  assert.equal(plan.title, "AI features are coming to paid plans.");
  assert.match(plan.description, /Ask to be notified in Settings > AI/);
  assert.equal(aiRefusal("Network error", "Summaries", { text: "AI features are coming to paid plans.", ask: "Ask to be notified" }), null);
});

test("design iter 2: app-update cards group, drop empty/zero fields and a status that repeats the event", async () => {
  const { groupsWith, shownCardFields, statusAddsInfo } = await import("../src/lib/text.ts");
  const at = (min: number) => new Date(Date.UTC(2026, 10, 28, 10, min)).toISOString();
  const card = (min: number, who = "auto") => ({ author: { id: who }, kind: "card", card: {}, createdAt: at(min) });
  const text = (min: number, who = "auto") => ({ author: { id: who }, kind: "user", createdAt: at(min) });
  assert.equal(groupsWith(card(0), card(1)), true);
  assert.equal(groupsWith(text(0), card(1)), false);
  assert.equal(groupsWith(card(0), card(9)), false);
  assert.equal(groupsWith(card(0, "a"), card(1, "b")), false);
  assert.equal(groupsWith(text(0), text(2)), true);
  assert.equal(groupsWith(undefined, text(0)), false);
  assert.deepEqual(shownCardFields([{ label: "Total", value: "$1,200.00" }, { label: "Amount due", value: "$0.00" }, { label: "Due", value: "Dec 28, 2026" }, { label: "Notes", value: "" }, { label: "Owner", value: "—" }]).map((f) => f.label), ["Total", "Due"]);
  assert.deepEqual(shownCardFields([{ label: "Qty", value: "10" }, { label: "Balance", value: "0 EUR" }, { label: "Open tasks", value: "0" }, { label: "Score", value: "0.0" }, { label: "Due", value: "CA$0.00" }]).map((f) => f.label), ["Qty", "Open tasks", "Score"]);
  assert.equal(statusAddsInfo("Invoice paid", "Paid"), false);
  assert.equal(statusAddsInfo("Deal won", "Won"), false);
  assert.equal(statusAddsInfo("New deal", "Open"), true);
  assert.equal(statusAddsInfo(undefined, "Paid"), true);
});

test("C11: AI-off mention leaves a lasting note naming the agent; it reads as a note, not a fault", () => {
  const coming = "AI features are coming to paid plans.";
  const note = aiOffRunText("Sales Helper", coming);
  assert.equal(note, "Sales Helper can't reply yet. AI features are coming to paid plans.");
  assert.ok(note.startsWith("Sales Helper "));
  assert.ok(isAiComingNote(note, coming));
  // The job path (gate closed after posting) gets the same calm note.
  assert.ok(isAiComingNote(runFailureText({ code: "AI_GATE_CLOSED" }, "p", coming), coming));
  assert.ok(!isAiComingNote(ALLOWANCE_USED, coming));
  assert.ok(!isAiComingNote("Something went wrong while replying.", coming));
  assert.ok(!isAiComingNote(null, coming));
});
