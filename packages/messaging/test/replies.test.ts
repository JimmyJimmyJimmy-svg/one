import { test } from "node:test";
import assert from "node:assert/strict";
import { attentionFromRows, FLOW_DEFINITIONS, inRange, LOST_DAYS, parseQuestionId, questionId, replayQuestions, type ChatRow, type WaitingRow } from "../src/lib/replies.ts";
import { decompose } from "../../core/src/health/decompose.ts";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const A = id(901), B = id(902), C = id(903), BOT = id(904), CH = id(800);
const T0 = Date.parse("2026-11-01T09:00:00Z");
const H = 3_600_000, D = 24 * H;
let n = 0;
const msg = (author: string, hoursAfter: number, mentions: string[] = [], threadRootId: string | null = null): ChatRow =>
  ({ id: id(++n), channelId: CH, threadRootId, authorId: author, mentions, at: new Date(T0 + hoursAfter * H) });
const person = (x: string) => x !== BOT;
const NOW = T0 + 40 * D;
const replay = (rows: ChatRow[], now = NOW) => replayQuestions(rows, person, now);
const pairs = (r: ReturnType<typeof replay>) => r.moves.map((m) => `${m.from}>${m.to}`);

test("asked then answered in the channel", () => {
  const r = replay([msg(A, 0, [B]), msg(B, 2)]);
  assert.deepEqual(pairs(r), ["null>waiting", "waiting>answered"]);
  assert.equal(r.open.length, 0);
  assert.equal(r.moves[0]!.ownerTo, B);
});

test("answered in the thread under the asking message", () => {
  const q = msg(A, 0, [B]);
  const r = replay([q, msg(C, 1, [], q.id), msg(B, 2, [], q.id)]);
  assert.deepEqual(pairs(r), ["null>waiting", "waiting>answered"]);
});

test("someone else replying does not answer it; the asker's follow-up burst is one ask", () => {
  const r = replay([msg(A, 0, [B]), msg(C, 0.2), msg(A, 0.3, [B])], T0 + 2 * H);
  assert.deepEqual(pairs(r), ["null>waiting"]);
  assert.equal(r.open.length, 1);
});

test("nudge after an hour is a repeat; unanswered after LOST_DAYS is lost; a late reply revives it", () => {
  const r = replay([msg(A, 0, [B]), msg(A, 3, [B]), msg(B, (LOST_DAYS + 4) * 24)]);
  assert.deepEqual(pairs(r), ["null>waiting", "waiting>waiting", "waiting>unanswered", "unanswered>answered"]);
  // lost counted from the last ask
  assert.equal(Date.parse(r.moves[2]!.at), T0 + 3 * H + LOST_DAYS * D);
});

test("agents and self-mentions are not questions", () => {
  assert.deepEqual(pairs(replay([msg(A, 0, [BOT, A])])), []);
});

test("a new ask after an answer is a new question (normal conversation is not circling)", () => {
  const r = replay([msg(A, 0, [B]), msg(B, 1), msg(A, 2, [B]), msg(B, 3)]);
  assert.deepEqual(pairs(r), ["null>waiting", "waiting>answered", "null>waiting", "waiting>answered"]);
  assert.notEqual(r.moves[0]!.recordId, r.moves[2]!.recordId);
  const d = decompose(FLOW_DEFINITIONS, r.moves, [], NOW);
  assert.equal(d.coordination, 0);
  assert.ok(d.output > 0);
});

test("health parts move: nudges -> circles, never answered -> slipping, waiting > 1 day -> stalled", () => {
  const rows = [msg(A, 0, [B]), msg(A, 2, [B]), msg(C, 5, [A]), msg(A, 6), msg(B, 10, [C])];
  const now = T0 + 7 * D;
  const r = replay(rows, now);
  const open = r.open.map((o) => ({ recordType: "messaging.question", recordId: o.recordId, state: "waiting", since: o.since, ownerId: o.ownerId, title: "x" }));
  const d = decompose(FLOW_DEFINITIONS, r.moves, open, now);
  assert.ok(d.parts.repeats >= 1, "nudge visible");
  assert.ok(d.lost >= 1, "lost visible");
  // fresh open question 2 days old -> stalled
  const r2 = replay([msg(A, 0, [C])], T0 + 2 * D);
  const o2 = r2.open.map((o) => ({ recordType: "messaging.question", recordId: o.recordId, state: "waiting", since: o.since, ownerId: o.ownerId, title: "x" }));
  assert.equal(decompose(FLOW_DEFINITIONS, r2.moves, o2, T0 + 2 * D).stalled, 1);
});

test("record id round-trips with and without a thread", () => {
  const top = { id: id(1), channelId: CH, threadRootId: null };
  assert.deepEqual(parseQuestionId(questionId(top, B)), { channelId: CH, threadRootId: null, messageId: id(1), principalId: B });
  const rep = { id: id(2), channelId: CH, threadRootId: id(1) };
  assert.equal(parseQuestionId(questionId(rep, B))!.threadRootId, id(1));
  assert.equal(parseQuestionId("nope"), null);
});

test("inRange keeps [from, to) and the newest when capped", () => {
  const r = replay([msg(A, 0, [B]), msg(B, 1), msg(A, 50, [B])]);
  const x = inRange(r.moves, new Date(T0 + 0.5 * H).toISOString(), new Date(T0 + 60 * H).toISOString());
  assert.deepEqual(x.map((m) => `${m.from}>${m.to}`), ["waiting>answered", "null>waiting"]);
  assert.equal(inRange(r.moves, new Date(T0).toISOString(), new Date(NOW).toISOString(), 1).length, 1);
});

const w = (over: Partial<WaitingRow>): WaitingRow => ({ id: id(++n), channelId: CH, threadRootId: null, authorId: A, body: "Can you check the Acme quote?", at: new Date(T0), channelKind: "public", channelName: "sales", mentioned: true, ...over });
const opts = { name: (x: string) => (x === A ? "Dana Lee" : "Sam"), isPerson: person, text: (b: string) => b, href: (r: WaitingRow) => `/c/${r.channelId}?m=${r.id}` };

test("attention: one item per DM conversation, earliest wait, plain words, one Reply action", () => {
  const dm = id(700);
  const items = attentionFromRows([
    w({ channelId: dm, channelKind: "dm", channelName: null, mentioned: false, at: new Date(T0 + H), body: "Second" }),
    w({ channelId: dm, channelKind: "dm", channelName: null, mentioned: false, at: new Date(T0), body: "First" }),
    w({ at: new Date(T0 + 2 * H) }),
    w({ authorId: BOT, at: new Date(T0 + 3 * H) }),
  ], opts);
  assert.equal(items.length, 2);
  assert.equal(items[0]!.title, "Reply to Dana Lee");
  assert.equal(items[0]!.kind, "message");
  assert.equal(items[0]!.waitingSince, new Date(T0).toISOString());
  assert.match(items[0]!.detail!, /^2 messages · “First”$/, "the quote is the earliest unanswered message, the one waitingSince counts from");
  assert.equal(items[1]!.title, "Dana Lee mentioned you in #sales");
  assert.equal(items[1]!.kind, "mention");
  for (const i of items) assert.equal(i.action.label, "Reply");
});

test("attention: thread mentions group per thread; at most 10", () => {
  const root = id(600);
  const items = attentionFromRows([w({ threadRootId: root }), w({ threadRootId: root, at: new Date(T0 + H) })], opts);
  assert.equal(items.length, 1);
  assert.equal(items[0]!.title, "Dana Lee mentioned you in a thread in #sales");
  const many = attentionFromRows(Array.from({ length: 15 }, (_, i) => w({ channelId: id(300 + i), at: new Date(T0 + i * H) })), opts);
  assert.equal(attentionFromRows(Array.from({ length: 3 }, (_, i) => w({ at: new Date(T0 + i * H) })), opts).length, 1, "top-level mentions in one channel = one item (same as the replay)");
  assert.equal(many.length, 10);
});

test("a top-level post asking someone else is not an answer; naming the asker is", () => {
  const r = replay([msg(A, 0, [B]), msg(B, 1, [C])], T0 + 2 * H);
  assert.deepEqual(pairs(r).slice(0, 2), ["null>waiting", "null>waiting"]);
  assert.equal(r.open.filter((o) => o.ownerId === B).length, 1);
  const r2 = replay([msg(A, 0, [B]), msg(B, 1, [A])], T0 + 2 * H);
  assert.deepEqual(pairs(replay([msg(A, 0, [B]), msg(B, 1, [A])], T0 + 2 * H)).slice(0, 2), ["null>waiting", "waiting>answered"]);
  assert.equal(r2.open.filter((o) => o.ownerId === B).length, 0);
});

test("a nudge in the thread under a top-level ask is a repeat of the same question", () => {
  const q = msg(A, 0, [B]);
  const r = replay([q, msg(A, 2, [B], q.id)], T0 + 3 * H);
  assert.deepEqual(pairs(r), ["null>waiting", "waiting>waiting"]);
  assert.equal(new Set(r.moves.map((m) => m.recordId)).size, 1);
});

test("a question asked inside a thread is not answered by the person's top-level posts", () => {
  const root = msg(C, 0);
  const r = replay([root, msg(A, 1, [B], root.id), msg(B, 2)], T0 + 3 * H);
  assert.deepEqual(pairs(r), ["null>waiting"]);
});

import { QUESTIONS } from "../src/lib/demoQuestions.ts";

test("demo #projects script: every health part is visible (no part stays flat)", () => {
  const O = id(951), M = id(952), now = Date.parse("2026-11-28T20:00:00Z");
  const keyed = new Map<string, string>();
  const rows: ChatRow[] = [...QUESTIONS].sort((a, b) => b.d - a.d).map((st, i) => {
    const target = st.by === "o" ? M : O;
    const r: ChatRow = { id: id(5000 + i), channelId: CH, threadRootId: st.in ? keyed.get(st.in)! : null, authorId: st.by === "o" ? O : M, mentions: st.text.includes("<@T>") ? [target] : [], at: new Date(now - st.d * D) };
    if (st.key) keyed.set(st.key, r.id);
    return r;
  });
  const r = replayQuestions(rows, () => true, now);
  const open = r.open.map((o) => ({ recordType: "messaging.question", recordId: o.recordId, state: "waiting", since: o.since, ownerId: o.ownerId, title: "x" }));
  const d = decompose(FLOW_DEFINITIONS, r.moves, open, now);
  const count = (p: string) => pairs(r).filter((x) => x === p).length;
  assert.equal(count("null>waiting"), 14);
  assert.equal(count("waiting>answered"), 10);
  assert.equal(count("waiting>waiting"), 4, "nudges: harbor, lumen, holiday x2");
  assert.equal(count("waiting>unanswered"), 2, "rate card (later revived) + December days");
  assert.equal(count("unanswered>answered"), 1, "rate card answered a week late");
  assert.equal(r.open.length, 2, "licenses (3 days) + travel budget (5 h)");
  assert.equal(d.stalled, 1);
  assert.ok(d.output > 0 && d.coordination > 0 && d.lost >= 2, JSON.stringify({ o: d.output, c: d.coordination, l: d.lost }));
});

test("a reaction to an asking message answers it (Home and health agree)", () => {
  const q = msg(A, 0, [B]);
  const nudge = msg(A, 2, [B]);
  const r = replayQuestions([q, nudge], person, T0 + 10 * D, [{ messageId: nudge.id, principalId: B, at: new Date(T0 + 3 * H) }]);
  assert.deepEqual(pairs(r), ["null>waiting", "waiting>waiting", "waiting>answered"]);
  // someone else's reaction does not
  const r2 = replayQuestions([msg(A, 0, [B])], person, T0 + H, [{ messageId: id(n), principalId: C, at: new Date(T0 + 0.5 * H) }]);
  assert.deepEqual(pairs(r2), ["null>waiting"]);
});

test("moves come out in time order (expiry moves included)", () => {
  const r = replay([msg(A, 0, [B]), msg(C, 1, [A]), msg(A, 24 * 6)]);
  const at = r.moves.map((m) => m.at);
  assert.deepEqual(at, [...at].sort());
  assert.ok(pairs(r).includes("waiting>unanswered"));
});

test("attention (W4-2 M3): quote and waitingSince name the same message; acknowledgements alone ask for nothing", () => {
  const dm = id(710);
  const d = (body: string, h: number) => w({ channelId: dm, channelKind: "dm", channelName: null, mentioned: false, at: new Date(T0 + h * H), body });
  // Ask 9 days ago, then "Okay" today: the item quotes the ask and waits since the ask; "Okay" is not counted.
  const [item] = attentionFromRows([d("Can you send me your December days?", 0), d("Okay", 9 * 24)], opts);
  assert.equal(item!.waitingSince, new Date(T0).toISOString());
  assert.equal(item!.detail, "“Can you send me your December days?”");
  // A conversation whose only unanswered messages are acknowledgements does not ask for a reply.
  for (const ack of ["Okay", "ok!", "Thanks", "thank you 🙏", "Got it.", "👍", "Sounds good", "kk"])
    assert.equal(attentionFromRows([d(ack, 0)], opts).length, 0, ack);
  // An ack first, then an ask: the wait starts at the ask.
  const [later] = attentionFromRows([d("Thanks", 0), d("Are we still on for 3pm?", 2)], opts);
  assert.equal(later!.waitingSince, new Date(T0 + 2 * H).toISOString());
  assert.equal(later!.detail, "“Are we still on for 3pm?”");
  // Questions and longer messages are never treated as acknowledgements.
  assert.equal(attentionFromRows([d("ok?", 0)], opts).length, 1);
  assert.equal(attentionFromRows([d("Okay, can you also add the Acme deck?", 0)], opts).length, 1);
  // Threads/mentions: the author and quote come from the earliest unanswered mention too.
  const root = id(610);
  const [t] = attentionFromRows([w({ threadRootId: root, authorId: A, body: "first ask" }), w({ threadRootId: root, authorId: C, body: "later", at: new Date(T0 + H) })], opts);
  assert.equal(t!.title, "Dana Lee mentioned you in a thread in #sales");
  assert.equal(t!.detail, "2 messages · “first ask”");
});
