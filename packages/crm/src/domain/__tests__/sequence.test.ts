import { test } from "node:test";
import assert from "node:assert/strict";
import {
  advance, decideStep, endOnEvent, idempotencyKey, nextSendTime, pause, resume, startEnrollment, validateSteps,
  validateWindow, windowTz, type ContactReach, type Enrollment, type SendWindow, type SequenceConfig,
} from "../sequence.ts";
import { localDayKey, zonedToInstant } from "../time.ts";

const TOR = "America/Toronto";
const W: SendWindow = { days: [1, 2, 3, 4, 5], start: "09:00", end: "17:00", tz: "contact" };
const iso = (d: Date) => d.toISOString();
const Z = (s: string) => new Date(s);

test("zoned conversion across DST gap and overlap", () => {
  assert.equal(iso(zonedToInstant(2026, 3, 9, 9, 0, TOR)), "2026-03-09T13:00:00.000Z"); // EDT
  assert.equal(iso(zonedToInstant(2026, 3, 6, 9, 0, TOR)), "2026-03-06T14:00:00.000Z"); // EST
  assert.equal(iso(zonedToInstant(2026, 3, 8, 2, 30, TOR)), "2026-03-08T07:30:00.000Z"); // gap → 03:30 EDT
  assert.equal(iso(zonedToInstant(2026, 11, 1, 1, 30, TOR)), "2026-11-01T05:30:00.000Z"); // overlap → earlier (EDT)
  assert.equal(iso(zonedToInstant(2026, 11, 20, 9, 0, "Asia/Kolkata")), "2026-11-20T03:30:00.000Z");
  assert.equal(localDayKey(Z("2026-11-21T03:00:00Z"), TOR), "2026-11-20");
});

test("send window: inside, before start, after end, weekends, DST edges", () => {
  assert.equal(iso(nextSendTime(Z("2026-11-18T15:00:00Z"), W, TOR)), "2026-11-18T15:00:00.000Z"); // Wed 10:00 inside
  assert.equal(iso(nextSendTime(Z("2026-11-18T12:00:00Z"), W, TOR)), "2026-11-18T14:00:00.000Z"); // Wed 07:00 → 09:00
  assert.equal(iso(nextSendTime(Z("2026-11-18T22:00:00Z"), W, TOR)), "2026-11-19T14:00:00.000Z"); // Wed 17:00 (end exclusive) → Thu
  assert.equal(iso(nextSendTime(Z("2026-11-20T23:00:00Z"), W, TOR)), "2026-11-23T14:00:00.000Z"); // Fri 18:00 → Mon
  assert.equal(iso(nextSendTime(Z("2026-11-21T15:00:00Z"), W, TOR)), "2026-11-23T14:00:00.000Z"); // Sat → Mon
  assert.equal(iso(nextSendTime(Z("2026-03-06T23:00:00Z"), W, TOR)), "2026-03-09T13:00:00.000Z"); // Fri EST → Mon EDT
  assert.equal(iso(nextSendTime(Z("2026-10-30T22:00:00Z"), W, TOR)), "2026-11-02T14:00:00.000Z"); // Fri EDT → Mon EST
  const weekendOnly: SendWindow = { days: [6, 7], start: "10:00", end: "12:00", tz: "Europe/London" };
  assert.equal(iso(nextSendTime(Z("2026-11-18T12:00:00Z"), weekendOnly, "Europe/London")), "2026-11-21T10:00:00.000Z");
});

test("window validation and tz resolution", () => {
  assert.deepEqual(validateWindow(W), []);
  assert.ok(validateWindow({ ...W, end: "08:00" }).includes("end must be after start"));
  assert.ok(validateWindow({ ...W, days: [] }).length > 0);
  assert.ok(validateWindow({ ...W, tz: "Mars/Olympus" }).includes("unknown time zone"));
  assert.equal(windowTz(W, "Europe/Paris", TOR), "Europe/Paris");
  assert.equal(windowTz(W, "not/a_zone", TOR), TOR);
  assert.equal(windowTz(W, null, TOR), TOR);
  assert.equal(windowTz({ ...W, tz: "Asia/Tokyo" }, "Europe/Paris", TOR), "Asia/Tokyo");
});

const seq: SequenceConfig = {
  id: "s1", status: "active", sendWindow: W, dailyCap: 100, stopOnReply: true, fallbackTz: TOR,
  steps: [
    { position: 0, channel: "email", delayMinutes: 0 },
    { position: 1, channel: "task", delayMinutes: 2 * 24 * 60 },
    { position: 2, channel: "sms", delayMinutes: 60 },
  ],
};
const contact: ContactReach = { timezone: TOR, email: "Ana@Example.com", phone: "+1 (416) 555-0100" };
const en0: Enrollment = { id: "en1", status: "active", currentPosition: 0, nextRunAt: Z("2026-11-18T12:00:00Z") };
const base = { sequence: seq, enrollment: en0, contact, sentTodayForSequence: 0 };

test("decide: outside window defers to next start; inside sends with idempotency key", () => {
  const early = decideStep({ ...base, now: Z("2026-11-18T12:30:00Z") });
  assert.deepEqual(early, { kind: "wait", until: Z("2026-11-18T14:00:00Z"), reason: "outside_window" });
  const ok = decideStep({ ...base, now: Z("2026-11-18T15:00:00Z") });
  assert.deepEqual(ok, { kind: "send", channel: "email", step: seq.steps[0], idempotencyKey: "enrollment:en1:step:0", to: "ana@example.com" });
  assert.equal(idempotencyKey("x", 3), "enrollment:x:step:3");
  const notDue = decideStep({ ...base, enrollment: { ...en0, nextRunAt: Z("2026-11-19T00:00:00Z") }, now: Z("2026-11-18T15:00:00Z") });
  assert.equal(notDue.kind, "wait");
});

test("decide: daily cap, opt-out, allow-list, unreachable, task step, terminal states", () => {
  const now = Z("2026-11-18T15:00:00Z");
  assert.deepEqual(decideStep({ ...base, now, sentTodayForSequence: 100 }), { kind: "wait", until: Z("2026-11-19T14:00:00Z"), reason: "daily_cap" });
  assert.equal(decideStep({ ...base, now, sentTodayForSequence: 1000, sequence: { ...seq, dailyCap: 0 } }).kind, "send"); // 0 = no cap
  assert.deepEqual(decideStep({ ...base, now, contact: { ...contact, emailOptOutAt: now } }), { kind: "end", status: "unsubscribed", reason: "opted out of email" });
  const blocked = decideStep({ ...base, now, allowList: new Set(["owner@example.org"]) });
  assert.equal(blocked.kind, "skip_step");
  assert.equal(blocked.kind === "skip_step" && blocked.reason, "blocked_allowlist");
  assert.equal(decideStep({ ...base, now, allowList: new Set(["ana@example.com"]) }).kind, "send");
  const noEmail = decideStep({ ...base, now, contact: { ...contact, email: null } });
  assert.equal(noEmail.kind === "skip_step" && noEmail.reason, "unreachable");
  const task = decideStep({ ...base, now, enrollment: { ...en0, currentPosition: 1 } });
  assert.equal(task.kind, "create_task");
  const sms = decideStep({ ...base, now, enrollment: { ...en0, currentPosition: 2 } });
  assert.equal(sms.kind === "send" && sms.to, "+14165550100");
  assert.equal(decideStep({ ...base, now, enrollment: { ...en0, currentPosition: 3 } }).kind, "end");
  assert.equal(decideStep({ ...base, now, enrollment: { ...en0, status: "replied" } }).kind, "noop");
  assert.equal(decideStep({ ...base, now, sequence: { ...seq, status: "paused" } }).kind, "noop");
  assert.deepEqual(decideStep({ ...base, now, contact: { ...contact, deletedAt: now } }), { kind: "end", status: "stopped", reason: "contact deleted" });
});

test("enrollment lifecycle: start, advance, complete, reply stop, pause/resume", () => {
  const now = Z("2026-11-18T15:00:00Z");
  assert.deepEqual(startEnrollment(seq, now), { status: "active", currentPosition: 0, nextRunAt: now });
  assert.equal(startEnrollment({ steps: [] }, now).status, "completed");
  const e1 = advance(seq, en0, now);
  assert.equal(e1.currentPosition, 1);
  assert.equal(iso(e1.nextRunAt!), "2026-11-20T15:00:00.000Z");
  const e3 = advance(seq, { ...en0, currentPosition: 2 }, now);
  assert.deepEqual([e3.status, e3.nextRunAt], ["completed", null]);
  assert.equal(endOnEvent(seq, en0, "replied").status, "replied");
  assert.equal(endOnEvent({ stopOnReply: false }, en0, "replied").status, "active");
  assert.equal(endOnEvent({ stopOnReply: false }, en0, "unsubscribed").status, "unsubscribed");
  assert.equal(endOnEvent(seq, { ...en0, status: "completed" }, "bounced").status, "completed");
  const p = pause(en0);
  assert.equal(p.status, "paused");
  const r = resume(p, now);
  assert.equal(r.status, "active");
  assert.equal(r.nextRunAt, now); // overdue during pause → now
});

test("step validation", () => {
  assert.deepEqual(validateSteps(seq.steps), []);
  assert.ok(validateSteps([{ position: 0, channel: "email", delayMinutes: 0 }, { position: 2, channel: "email", delayMinutes: 0 }]).length > 0);
  assert.ok(validateSteps([{ position: 0, channel: "email", delayMinutes: -1 }]).length > 0);
});
