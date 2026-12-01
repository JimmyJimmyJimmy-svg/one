import { test } from "node:test";
import assert from "node:assert/strict";
import type { FlowTransition } from "@one/contract";
import {
  attentionItems, joinLink, meetingItems, MEETINGS_MAX, dealMoveText, DEAL, DEMO_CONTACT_STEPS, DEMO_TASK_STEPS, demoAgo, endOfToday, FLOW_DEFINITIONS, planDemoDeals, stageKey, TASK, CONTACT, toTransitions,
} from "../flows.ts";
// Core's own scorer (pure): the demo must make every part move in the view core actually computes.
import { scoreHealth } from "../../../../core/src/health/score.ts";
import { decompose } from "../../../../core/src/health/decompose.ts";

const STAGES = [
  { id: "s0", name: "Lead in", kind: "open", position: 0 }, { id: "s1", name: "Qualified", kind: "open", position: 1 },
  { id: "s2", name: "Proposal", kind: "open", position: 2 }, { id: "s3", name: "Negotiation", kind: "open", position: 3 },
  { id: "s4", name: "Won", kind: "won", position: 4 }, { id: "s5", name: "Lost", kind: "lost", position: 5 },
];
const stageMap = new Map(STAGES.map((s) => [s.id, s]));

test("stage keys: default names fixed, won/lost by kind, custom open stage keeps its name", () => {
  assert.equal(stageKey({ id: "a", name: "Lead in", kind: "open" }), "lead_in");
  assert.equal(stageKey({ id: "a", name: " negotiation ", kind: "open" }), "negotiation");
  assert.equal(stageKey({ id: "a", name: "Signed", kind: "won" }), "won");
  assert.equal(stageKey({ id: "a", name: "Passed", kind: "lost" }), "lost");
  assert.equal(stageKey({ id: "a", name: "Site visit", kind: "open" }), "Site visit");
  const deal = FLOW_DEFINITIONS.find((d) => d.recordType === DEAL)!;
  for (const k of ["lead_in", "qualified", "proposal", "negotiation", "won", "lost"]) assert.ok(deal.states.some((s) => s.key === k), k);
});

test("labels are plain words (no internal vocabulary)", () => {
  const words = JSON.stringify(FLOW_DEFINITIONS).toLowerCase();
  for (const bad of ["gradient", "cycle", "leak", "flux"]) assert.ok(!words.includes(bad), bad);
});

test("log rows -> moves: deal stage ids become keys, repeats and owners kept, unknown stage does not vanish", () => {
  const t = toTransitions([
    { record_type: DEAL, record_id: "d1", from_state: null, to_state: "s0", owner_from: null, owner_to: "u1", amount_cents: "5000", at: "2026-11-01T00:00:00Z" },
    { record_type: DEAL, record_id: "d1", from_state: "s3", to_state: "s2", owner_from: "u1", owner_to: "u1", amount_cents: null, at: "2026-11-02T00:00:00Z" },
    { record_type: DEAL, record_id: "d1", from_state: "s2", to_state: "s2", owner_from: "u1", owner_to: "u2", amount_cents: null, at: "2026-11-03T00:00:00Z" },
    { record_type: DEAL, record_id: "d1", from_state: "gone", to_state: "s5", owner_from: "u2", owner_to: "u2", amount_cents: null, at: "2026-11-04T00:00:00Z" },
    { record_type: TASK, record_id: "t1", from_state: "done", to_state: "open", owner_from: "u1", owner_to: "u1", amount_cents: null, at: new Date("2026-11-05T00:00:00Z") },
  ], stageMap);
  assert.deepEqual(t.map((x) => [x.from, x.to]), [[null, "lead_in"], ["negotiation", "proposal"], ["proposal", "proposal"], ["An earlier stage", "lost"], ["done", "open"]]);
  assert.equal(t[0]!.amountCents, 5000);
  assert.equal(t[2]!.ownerFrom, "u1"); assert.equal(t[2]!.ownerTo, "u2");
  assert.equal(t[4]!.at, "2026-11-05T00:00:00.000Z");
});

test("end of today follows the workspace time zone", () => {
  const now = new Date("2026-11-28T03:00:00Z"); // 22:00 on the 27th in Toronto
  assert.equal(endOfToday(now, "America/Toronto").toISOString(), "2026-11-28T05:00:00.000Z");
  assert.equal(endOfToday(now, "UTC").toISOString(), "2026-11-29T00:00:00.000Z");
});

test("attention: <= 10 items, one action each, two slots kept for deals, plain detail", () => {
  const tasks = Array.from({ length: 10 }, (_, i) => ({ id: `t${i}`, subject: i === 0 ? "  " : `Call person ${i}`, due_at: "2026-11-27T10:00:00Z", deal_title: i === 1 ? "Acme renewal" : null, contact_name: i === 2 ? "Dana Lee" : null, company: i === 1 ? "Acme Inc" : null }));
  const deals = [{ id: "d1", title: "Big order", amount_cents: "480000", currency: "USD", company: "Acme Inc", stage: "Proposal" }, { id: "d2", title: "Small", amount_cents: null, currency: "USD", company: null, stage: "Lead in" }, { id: "d3", title: "x", amount_cents: 1, currency: "USD", company: null, stage: "Lead in" }];
  const items = attentionItems(tasks, deals, { deal: (id) => `/crm/deals/${id}`, task: (id) => `/crm/tasks?task=${id}#task-${id}` });
  assert.equal(items.length, 10);
  assert.equal(items.filter((x) => x.kind === "deal").length, 2);
  assert.equal(new Set(items.map((x) => x.id)).size, 10);
  for (const x of items) { assert.ok(x.action.label.length > 0); assert.ok(x.href); }
  assert.equal(items[0]!.title, "Follow up");
  // W4-2 m1: one row, one destination.
  for (const x of items.filter((y) => y.kind === "task")) assert.equal(x.action.href, x.href);
  assert.equal(items[0]!.href, "/crm/tasks?task=t0#task-t0");
  assert.equal(items[1]!.detail, "Acme renewal · Acme Inc");
  const big = items.find((x) => x.id === "deal:d1")!;
  assert.equal(big.amountCents, 480000); assert.equal(big.action.label, "Add next step"); assert.equal(big.dueAt, undefined);
  assert.equal(attentionItems([], deals, { deal: (id) => id, task: (id) => id }).length, 3);
});

test("the demo plan makes every part of the health view move (forward, circles, slipping away)", () => {
  const now = Date.parse("2026-11-28T20:00:00Z");
  const deals = Array.from({ length: 20 }, (_, i) => ({ id: `d${i}`, stageId: STAGES[i % 4]!.id, ownerId: "me", amountCents: 100_000 + i }));
  const plan = planDemoDeals(deals, STAGES, "me", ["me", "mate"], now);
  assert.ok(plan.counts.backSteps >= 3, `back-steps ${plan.counts.backSteps}`);
  assert.equal(plan.counts.handoffs, 4);
  assert.equal(plan.counts.lost, 2); // one stays lost, one is reopened
  assert.equal(plan.counts.reopenedLost, 1);
  assert.ok(plan.counts.won >= 1);
  assert.equal(plan.counts.stalledLeft, 2);
  for (const m of plan.moves) assert.ok(m.at.getTime() < now && m.at.getTime() > now - 35 * 86_400_000);

  const moves: FlowTransition[] = toTransitions(plan.moves.map((m) => ({ record_type: m.recordType, record_id: m.recordId, from_state: m.from, to_state: m.to, owner_from: m.ownerFrom, owner_to: m.ownerTo, amount_cents: m.amountCents, at: m.at })), stageMap);
  for (const [i, tp] of DEMO_TASK_STEPS.entries()) {
    let prev = "open";
    for (const [j, s] of tp.steps.entries()) { moves.push({ recordType: TASK, recordId: `t${i}`, from: prev, to: s.to, at: demoAgo(now, s.day, i + j).toISOString(), ownerFrom: "me", ownerTo: "me" }); prev = s.to; }
  }
  for (const [i, cp] of DEMO_CONTACT_STEPS.entries()) for (const [j, s] of cp.steps.entries()) moves.push({ recordType: CONTACT, recordId: `c${i}`, from: s.from, to: s.to, at: demoAgo(now, s.day, i + j).toISOString(), ownerFrom: "me", ownerTo: "me" });
  moves.sort((a, b) => a.at.localeCompare(b.at));

  // Open records after the plan: untouched deals keep an old "since" (stalled).
  const finals = new Map(plan.finals.map((f) => [f.id, f]));
  const open = deals.flatMap((d, i) => {
    const f = finals.get(d.id);
    if (f && f.status !== "open") return [];
    const st = stageMap.get(f?.stageId ?? d.stageId)!;
    return [{ recordType: DEAL, recordId: d.id, state: stageKey(st), since: (f?.at ?? new Date(now - (40 + i) * 86_400_000)).toISOString(), ownerId: "me", title: `Deal ${i}` }];
  });

  const week = moves.filter((m) => Date.parse(m.at) >= now - 7 * 86_400_000);
  const d = decompose(FLOW_DEFINITIONS, week, open, now);
  const asJson = JSON.stringify(d, (_k, v) => (v instanceof Map ? [...v.entries()] : v instanceof Set ? [...v] : v));
  assert.ok(asJson.length > 0);
  const r = scoreHealth(FLOW_DEFINITIONS, moves, open, now, { principal: (id) => (id === "me" ? "Ava" : "Liam") });
  assert.equal(r.enoughData, true);
  const card = (k: string) => r.cards.find((c) => c.key === k)!;
  const w = (k: string) => card(k).weeks.at(-1)!;
  assert.ok(w("output") > 0, "work moving forward this week");
  assert.ok(w("coordination") > 1e-6, "going in circles this week (non-degenerate)");
  assert.ok(w("leaks") > 0, "slipping away this week");
  assert.ok(card("output").weeks.slice(0, 4).some((x) => x > 0), "a usual week exists");
  const deal = r.byType.find((x) => x.recordType === DEAL)!;
  assert.ok(deal.coordination > 0 && deal.lost > 0 && deal.stalled > 0);
  assert.ok(r.byType.find((x) => x.recordType === TASK)!.coordination > 0, "reopened tasks circulate");
});

test("control: a pure forward funnel has no circulation", () => {
  const now = Date.parse("2026-11-28T20:00:00Z");
  const moves: FlowTransition[] = [];
  for (let i = 0; i < 6; i++) for (const [a, b] of [["lead_in", "qualified"], ["qualified", "proposal"]]) moves.push({ recordType: DEAL, recordId: `d${i}`, from: a!, to: b!, at: new Date(now - (i + 1) * 3_600_000).toISOString(), ownerFrom: "me", ownerTo: "me" });
  const r = scoreHealth(FLOW_DEFINITIONS, moves, [], now);
  assert.ok(Math.abs(r.cards.find((c) => c.key === "coordination")!.weeks.at(-1)!) < 1e-9);
});

test("checker H2: demo handoffs go to someone other than the deal's owner and back to that owner", () => {
  const now = Date.parse("2026-11-28T20:00:00Z");
  // Deals belong to A (the original seeder); B runs the seed; members listed A first.
  const deals = Array.from({ length: 20 }, (_, i) => ({ id: `d${i}`, stageId: "s1", ownerId: "A", amountCents: null }));
  const plan = planDemoDeals(deals, STAGES, "B", ["A", "B"], now);
  const hand = plan.moves.filter((m) => m.from === m.to);
  assert.equal(hand.length, 4);
  for (const m of hand) assert.notEqual(m.ownerFrom, m.ownerTo, "never a same-owner repeat");
  assert.deepEqual(hand.filter((m) => m.recordId === "d2").map((m) => [m.ownerFrom, m.ownerTo]), [["A", "B"], ["B", "A"]]);
  assert.equal(planDemoDeals(deals, STAGES, "A", ["A"], now).counts.handoffs, 0, "no teammate: no handoffs");
});

test("deal History move wording (W4-2 M4): forward, back-step, reopen, won/lost, handoff, created", () => {
  const n = (id: string) => ({ u1: "Dana Whitfield", u2: "Sam Ortiz" } as Record<string, string>)[id];
  const st = (name: string, kind: string, pos: number, side: "from" | "to") => ({ [`${side}_name`]: name, [`${side}_kind`]: kind, [`${side}_pos`]: pos });
  assert.deepEqual(dealMoveText({ ...st("Proposal", "open", 2, "from"), ...st("Negotiation", "open", 3, "to") }, n), { title: "Moved forward: Proposal → Negotiation", tone: "fwd" });
  assert.deepEqual(dealMoveText({ ...st("Negotiation", "open", 3, "from"), ...st("Proposal", "open", 2, "to") }, n), { title: "Moved back: Negotiation → Proposal", tone: "back" });
  assert.deepEqual(dealMoveText({ ...st("Lost", "lost", 6, "from"), ...st("Proposal", "open", 2, "to") }, n), { title: "Reopened: Lost → Proposal", tone: "back" });
  assert.equal(dealMoveText({ ...st("Negotiation", "open", 3, "from"), ...st("Lost", "lost", 6, "to") }, n).title, "Lost (from Negotiation)");
  assert.equal(dealMoveText({ ...st("Negotiation", "open", 3, "from"), ...st("Won", "won", 5, "to") }, n).title, "Won (from Negotiation)");
  assert.equal(dealMoveText({ ...st("Lead in", "open", 0, "to") }, n).title, "Created (stage: Lead in)");
  assert.equal(dealMoveText({ owner_from: "u1", owner_to: "u2" }, n).title, "Owner changed from Dana Whitfield to Sam Ortiz");
  assert.equal(dealMoveText({ owner_from: "u1", owner_to: "gone" }, n).title, "Owner changed from Dana Whitfield to a former member");
});

test("meetings soon: one item per meeting, copies and two members' copies collapse, people named, max 3 first", () => {
  const at = "2026-11-29T15:00:00.000Z";
  const P = ["ada@x.test", "bob@x.test", "cy@x.test", "me@x.test"];
  const twin = { group: "g9", subject: "Renewal call", occurred_at: at, contact_id: "c9", contact_name: "Zed", company: null, participants: ["zed@x.test", "me@x.test"] };
  assert.equal(meetingItems([twin, ...[{ group: "g1", subject: "Renewal call", occurred_at: at, contact_id: "c1", contact_name: "Ada Lee", company: null, participants: P }]], { contact: (id) => id }).length, 2);
  const copies = [
    { group: "g1", subject: "Renewal call", occurred_at: at, contact_id: "c1", contact_name: "Ada Lee", company: "Acme Inc", participants: P, location: "https://meet.google.com/abc-defg-hij" },
    { group: "g1", subject: "Renewal call", occurred_at: at, contact_id: "c2", contact_name: "Bob Ray", company: "Acme Inc", participants: P },
    // the same meeting brought in by a teammate's calendar (own group): collapses by subject + start
    { group: "g2", subject: " renewal CALL ", occurred_at: new Date(at), contact_id: "c1", contact_name: "Ada Lee", company: "Acme Inc", participants: [...P].reverse() },
    { group: "g2", subject: "Renewal call", occurred_at: at, contact_id: "c3", contact_name: "Cy Do", company: "Acme Inc", participants: P },
    // same subject + start, different people: a different meeting (sorts after g1, cut by MEETINGS_MAX below)
    { group: "g3", subject: null, occurred_at: "2026-11-29T14:00:00Z", contact_id: "c4", contact_name: "Dana Kim", company: null },
    { group: "g4", subject: "Intro", occurred_at: "2026-11-29T18:00:00Z", contact_id: "c5", contact_name: null, company: "X" },
    { group: "g5", subject: "Later", occurred_at: "2026-11-30T09:00:00Z", contact_id: "c6", contact_name: "Eve", company: null },
  ];
  const items = meetingItems(copies, { contact: (id) => `/crm/contacts/${id}` });
  assert.equal(items.length, MEETINGS_MAX);
  assert.deepEqual(items.map((x) => x.id), ["meeting:g3", "meeting:g1", "meeting:g4"]);
  for (const x of items) { assert.equal(x.kind, "meeting"); assert.ok(x.action.label); assert.ok(x.href.startsWith("/crm/contacts/")); }
  assert.equal(items[0]!.title, "Meeting with Dana Kim"); assert.equal(items[0]!.detail, "With Dana Kim"); assert.equal(items[0]!.dueAt, "2026-11-29T14:00:00.000Z");
  assert.equal(items[1]!.title, "Renewal call"); assert.equal(items[1]!.detail, "With Ada Lee, Bob Ray +1 · Acme Inc"); assert.equal(items[1]!.href, "/crm/contacts/c1");
  assert.deepEqual(items[1]!.action, { label: "Join", href: "https://meet.google.com/abc-defg-hij" });
  assert.deepEqual(items[0]!.action, { label: "Open contact" });
  assert.equal(joinLink("Room 4 / https://acme.zoom.us/j/123?pwd=x"), "https://acme.zoom.us/j/123?pwd=x");
  for (const bad of ["http://meet.google.com/x", "https://meet.google.com.evil.test/x", "https://evil.test/zoom.us", "Room 1", null]) assert.equal(joinLink(bad), null, String(bad));
  assert.equal(items[2]!.title, "Intro"); assert.equal(items[2]!.detail, "X");
  assert.deepEqual(meetingItems([], { contact: (id) => id }), []);
  // In the 10: meetings first, deals keep 2 slots, tasks fill the rest.
  const tasks = Array.from({ length: 10 }, (_, i) => ({ id: `t${i}`, subject: `T${i}`, due_at: at, deal_title: null, contact_name: null, company: null }));
  const deals = [{ id: "d1", title: "A", amount_cents: 1, currency: "USD", company: null, stage: "Lead in" }, { id: "d2", title: "B", amount_cents: 2, currency: "USD", company: null, stage: "Lead in" }];
  const all = attentionItems(tasks, deals, { deal: (id) => id, task: (id) => id }, items);
  assert.equal(all.length, 10);
  assert.deepEqual(all.map((x) => x.kind).join(","), "meeting,meeting,meeting,task,task,task,task,task,deal,deal");
  assert.equal(attentionItems(tasks, deals, { deal: (id) => id, task: (id) => id }).length, 10); // no meetings = unchanged
});

test("meetings soon: declined in my calendar = left out (also a teammate's copy of it); video link beats a typed room", () => {
  const at = "2026-11-29T15:00:00.000Z";
  const P = ["ada@x.test", "me@x.test"];
  const mine = { group: "g1", subject: "Sync", occurred_at: at, contact_id: "c1", contact_name: "Ada", company: null, participants: P, declined_by_me: true };
  const teammates = { group: "g2", subject: "Sync", occurred_at: at, contact_id: "c1", contact_name: "Ada", company: null, participants: P };
  assert.deepEqual(meetingItems([teammates, mine], { contact: (id) => id }), []);
  assert.equal(meetingItems([teammates], { contact: (id) => id }).length, 1);
  const room = { group: "g3", subject: "Review", occurred_at: at, contact_id: "c2", contact_name: "Bo", company: null, participants: ["bo@x.test"], location: "Room 1", video_link: "https://meet.google.com/abc-defg-hij" };
  assert.deepEqual(meetingItems([room], { contact: (id) => id })[0]!.action, { label: "Join", href: "https://meet.google.com/abc-defg-hij" });
  assert.deepEqual(meetingItems([{ ...room, video_link: "https://evil.test/x" }], { contact: (id) => id })[0]!.action, { label: "Open contact" });
});

test("calendar answers: stored form", async () => {
  const { cleanResponse } = await import("../records.ts");
  assert.equal(cleanResponse("accepted"), "accepted"); assert.equal(cleanResponse("needsAction"), "needsAction"); assert.equal(cleanResponse("needs_action"), "needsAction");
  assert.equal(cleanResponse("Declined"), "declined"); assert.equal(cleanResponse("maybe"), "tentative"); assert.equal(cleanResponse("whatever"), null); assert.equal(cleanResponse(null as any), null);
});
