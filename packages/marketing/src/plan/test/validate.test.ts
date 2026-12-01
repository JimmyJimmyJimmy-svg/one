import { test } from "node:test";
import assert from "node:assert/strict";
import {
  addDaysYmd, formatMetric, isYmd, localTime, parseAsset, parseCalendarItem, parseCampaign, parseDays, parseGoal, parseHypothesis,
  parseVariants, sampleSizeFor, zonedToUtc,
} from "../validate.ts";

const G = "6f1c2b9e-3d4a-4f5b-8c6d-7e8f9a0b1c2d";
const H = "0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d";

const err = (r: { ok: boolean; field?: string; error?: string }) => (r.ok ? null : { field: r.field, error: r.error });

test("isYmd / addDaysYmd / parseDays", () => {
  assert.ok(isYmd("2026-02-28"));
  assert.ok(!isYmd("2026-02-30"));
  assert.ok(!isYmd("2026-2-3"));
  assert.ok(!isYmd(20260101));
  assert.equal(addDaysYmd("2026-12-31", 1), "2027-01-01");
  assert.equal(addDaysYmd("2026-03-01", -1), "2026-02-28");
  assert.equal(parseDays("7", 30, 365), 7);
  assert.equal(parseDays("0", 30, 365), 30);
  assert.equal(parseDays("1.5", 30, 365), 30);
  assert.equal(parseDays(999, 30, 365), 30);
});

test("parseGoal: required name, trimmed, dates in order, partial updates", () => {
  const r = parseGoal({ title: "  More quote requests ", goal: "", periodStart: "2026-01-01", periodEnd: "2026-03-31" });
  assert.ok(r.ok);
  assert.deepEqual(r.ok && r.value, { title: "More quote requests", goal: "", periodStart: "2026-01-01", periodEnd: "2026-03-31", status: "active" });
  assert.deepEqual(err(parseGoal({ title: "  " })), { field: "title", error: "Add a name." });
  assert.equal(err(parseGoal({ title: "x".repeat(121) }))?.field, "title");
  assert.equal(err(parseGoal({ title: 5 }))?.error, "Name must be text.");
  assert.deepEqual(err(parseGoal({ title: "A", periodStart: "2026-04-01", periodEnd: "2026-03-01" })), { field: "periodEnd", error: "The end date is before the start date." });
  assert.equal(err(parseGoal({ title: "A", periodStart: "01/02/2026" }))?.field, "periodStart");
  assert.equal(err(parseGoal({ title: "A", status: "deleted" }))?.field, "status");
  // partial: only keys present are validated and returned
  const p = parseGoal({ status: "archived" }, true);
  assert.deepEqual(p.ok && p.value, { status: "archived" });
});

test("parseHypothesis: goal, statement, metric, scope, rate bounds", () => {
  const base = { strategyId: G, statement: "Quote page converts 5%", metricKey: "form_conversion_rate", target: "5%" };
  const r = parseHypothesis(base);
  assert.ok(r.ok);
  if (r.ok) {
    assert.equal(r.value.target, 5);
    assert.equal(r.value.baseline, null);
    assert.equal(r.value.scopeType, "campaign");
    assert.deepEqual(r.value.scopeIds, []);
  }
  assert.equal(err(parseHypothesis({ ...base, strategyId: undefined }))?.field, "strategyId");
  assert.equal(err(parseHypothesis({ ...base, strategyId: "nope" }))?.field, "strategyId");
  assert.equal(err(parseHypothesis({ ...base, statement: "ab" }))?.field, "statement");
  assert.equal(err(parseHypothesis({ ...base, metricKey: "vibes" }))?.field, "metricKey");
  assert.equal(err(parseHypothesis({ ...base, scopeType: "galaxy" }))?.field, "scopeType");
  assert.deepEqual(err(parseHypothesis({ ...base, target: "" })), { field: "target", error: "Add a target." });
  assert.equal(err(parseHypothesis({ ...base, target: "lots" }))?.error, "Target must be a number.");
  assert.deepEqual(err(parseHypothesis({ ...base, target: 120 })), { field: "target", error: "Percentages go from 0 to 100." });
  assert.equal(err(parseHypothesis({ ...base, baseline: -1 }))?.field, "baseline");
  // counts are not bounded to 100
  assert.ok(parseHypothesis({ ...base, metricKey: "visits", target: 5000 }).ok);
  // scope ids: deduped + lowercased, bad ids rejected, max 50
  const s = parseHypothesis({ ...base, scopeIds: [H, H.toUpperCase()] });
  assert.deepEqual(s.ok && s.value.scopeIds, [H]);
  assert.equal(err(parseHypothesis({ ...base, scopeIds: ["x"] }))?.field, "scopeIds");
  assert.equal(err(parseHypothesis({ ...base, scopeIds: "x" }))?.field, "scopeIds");
  assert.equal(err(parseHypothesis({ ...base, scopeIds: Array.from({ length: 51 }, () => H) }))?.field, "scopeIds");
  // partial edit without strategyId is fine
  assert.ok(parseHypothesis({ statement: "Changed wording" }, true).ok);
});

test("parseCampaign: name, ids, date order, channels deduped", () => {
  const r = parseCampaign({ name: "Spring offer", strategyId: G, hypothesisId: "", startsAt: "2026-03-01", endsAt: "2026-03-31", channels: ["email", "web", "email"] });
  assert.ok(r.ok);
  if (r.ok) {
    assert.equal(r.value.hypothesisId, null);
    assert.equal(r.value.startsAt, "2026-03-01T00:00:00.000Z");
    assert.deepEqual(r.value.channels, ["email", "web"]);
    assert.equal(r.value.status, "draft");
  }
  assert.equal(err(parseCampaign({ name: "" }))?.field, "name");
  assert.equal(err(parseCampaign({ name: "A", channels: ["fax"] }))?.field, "channels");
  assert.equal(err(parseCampaign({ name: "A", channels: "email" }))?.field, "channels");
  assert.equal(err(parseCampaign({ name: "A", startsAt: "2026-04-01", endsAt: "2026-03-01" }))?.field, "endsAt");
  assert.equal(err(parseCampaign({ name: "A", startsAt: "soon" }))?.field, "startsAt");
  assert.equal(err(parseCampaign({ name: "A", strategyId: "1" }))?.error, "Pick an item from the list.");
  const p = parseCampaign({ status: "active" }, true);
  assert.deepEqual(p.ok && p.value, { status: "active" });
  assert.equal(err(parseCampaign({ status: "paused" }, true))?.field, "status");
});

test("parseAsset: kind, title, body limits", () => {
  const r = parseAsset({ kind: "copy", title: "Headline A", body: { headline: " Get a quote ", primary: "Text", cta: "Go" } });
  assert.ok(r.ok);
  if (r.ok) {
    assert.equal(r.value.body?.headline, "Get a quote");
    assert.equal(r.value.body?.notes, "");
    assert.equal(r.value.status, "draft");
  }
  assert.equal(err(parseAsset({ kind: "video", title: "x" }))?.field, "kind");
  assert.equal(err(parseAsset({ kind: "ad", title: "" }))?.field, "title");
  assert.equal(err(parseAsset({ kind: "ad", title: "x", body: { cta: "x".repeat(81) } }))?.field, "body.cta");
  assert.ok(parseAsset({ kind: "ad", title: "x", body: "not an object" }).ok);
  const p = parseAsset({ status: "approved" }, true);
  assert.deepEqual(p.ok && p.value, { status: "approved" });
});

test("zonedToUtc / localTime round-trip across zones and DST", () => {
  assert.equal(zonedToUtc("2026-07-01", "09:00", "UTC"), "2026-07-01T09:00:00.000Z");
  assert.equal(zonedToUtc("2026-07-01", "09:00", "America/Toronto"), "2026-07-01T13:00:00.000Z"); // EDT
  assert.equal(zonedToUtc("2026-01-15", "09:00", "America/Toronto"), "2026-01-15T14:00:00.000Z"); // EST
  assert.equal(zonedToUtc("2026-07-01", "23:30", "Asia/Kolkata"), "2026-07-01T18:00:00.000Z");
  assert.equal(localTime("2026-07-01T13:00:00.000Z", "America/Toronto"), "09:00");
  assert.equal(zonedToUtc("2026-07-01", "25:00", "UTC"), null);
  assert.equal(zonedToUtc("2026-07-32", "09:00", "UTC"), null);
  assert.equal(zonedToUtc("2026-07-01", "09:00", "Not/AZone"), null);
});

test("parseCalendarItem: date+time in business zone, scheduledAt, defaults, partial", () => {
  const r = parseCalendarItem({ title: "Spring email", channel: "email", date: "2026-07-01", time: "09:00" }, "America/Toronto");
  assert.ok(r.ok);
  if (r.ok) {
    assert.equal(r.value.scheduledAt, "2026-07-01T13:00:00.000Z");
    assert.equal(r.value.status, "planned");
    assert.equal(r.value.campaignId, null);
  }
  const d = parseCalendarItem({ title: "No time", date: "2026-07-01" }, "UTC");
  assert.ok(d.ok && d.value.scheduledAt === "2026-07-01T09:00:00.000Z" && d.value.channel === "other");
  const s = parseCalendarItem({ title: "ISO", scheduledAt: "2026-07-01T10:15:00+02:00" }, "UTC");
  assert.equal(s.ok && s.value.scheduledAt, "2026-07-01T08:15:00.000Z");
  assert.deepEqual(err(parseCalendarItem({ title: "x" }, "UTC")), { field: "date", error: "Pick a date." });
  assert.equal(err(parseCalendarItem({ title: "x", date: "2026-07-01", time: "9am" }, "UTC"))?.field, "time");
  assert.equal(err(parseCalendarItem({ title: "", date: "2026-07-01" }, "UTC"))?.field, "title");
  assert.equal(err(parseCalendarItem({ title: "x", date: "2026-07-01", channel: "tv" }, "UTC"))?.field, "channel");
  assert.equal(err(parseCalendarItem({ title: "x", scheduledAt: "" }, "UTC"))?.field, "scheduledAt");
  // partial status change does not need a date
  const p = parseCalendarItem({ status: "done" }, "UTC", true);
  assert.deepEqual(p.ok && p.value, { status: "done" });
});

test("formatMetric / sampleSizeFor", () => {
  assert.equal(formatMetric("form_conversion_rate", 4.567), "4.57%");
  assert.equal(formatMetric("visits", 1234), "1,234");
  assert.equal(formatMetric("leads", 2.5), "2.5");
  assert.equal(formatMetric("visits", null), "Not enough data");
  const t = { visits: 100, uniqueVisitors: 60, submissions: 5, delivered: 400 };
  assert.equal(sampleSizeFor("email_open_rate", t), 400);
  assert.equal(sampleSizeFor("form_conversion_rate", t), 60);
  assert.equal(sampleSizeFor("form_conversion_rate", { ...t, uniqueVisitors: 0 }), 100);
  assert.equal(sampleSizeFor("submissions", t), 60);
});

test("parseVariants: JSON array or blank-line blocks", () => {
  const json = parseVariants('Here you go:\n[{"headline":"A","primary":"one","cta":"Go"},{"headline":"B","body":"two"},{"x":1}]', 3);
  assert.deepEqual(json, [{ headline: "A", primary: "one", cta: "Go" }, { headline: "B", primary: "two", cta: "" }]);
  const blocks = parseVariants("1. First idea\nmore text\n\n2) Second idea\n\n- Third\n\nFourth", 3);
  assert.equal(blocks.length, 3);
  assert.deepEqual(blocks[0], { headline: "First idea", primary: "more text", cta: "" });
  assert.equal(blocks[1]!.headline, "Second idea");
  assert.equal(blocks[2]!.headline, "Third");
  assert.deepEqual(parseVariants("", 3), []);
});
