import { test } from "node:test";
import assert from "node:assert/strict";
import { dailySalt, isLikelyBot, metricValue, parseUtm, rollup, sumStats, visitorHash, withUtm, type AnalyticsEvent } from "../analytics.ts";
import { campaignUtm, canMoveCampaign, decideHypothesis, progress, suggestOutcome, targetMet, type Hypothesis } from "../plan.ts";
import { groupByDay, localDate, monthGrid, moveToDay, weekGrid, type CalendarItem } from "../calendar.ts";

const SECRET = "x".repeat(40); // visitor-hash secret

test("visitor hash, utm, bots", () => {
  const salt = dailySalt(SECRET, new Date("2026-11-20T23:59:00Z"));
  assert.equal(salt, dailySalt(SECRET, new Date("2026-11-20T00:00:00Z")));
  assert.notEqual(salt, dailySalt(SECRET, new Date("2026-11-21T00:00:00Z")));
  const h = visitorHash(salt, "192.0.2.4", "Mozilla", "site1");
  assert.equal(h.length, 32);
  assert.ok(!h.includes("192.0.2.4"));
  assert.notEqual(h, visitorHash(salt, "192.0.2.4", "Mozilla", "site2"));
  assert.deepEqual(parseUtm("https://x.test/?utm_source=Google&utm_medium=cpc&foo=1"), { utm_source: "google", utm_medium: "cpc" });
  assert.deepEqual(parseUtm("utm_campaign=spring"), { utm_campaign: "spring" });
  assert.deepEqual(parseUtm("/p?ref=https://a.com&utm_source=google"), { utm_source: "google" }, "checker #8");
  assert.deepEqual(parseUtm(42 as never), {});
  assert.deepEqual(parseUtm("utm_source=x#frag"), { utm_source: "x" });
  assert.equal(withUtm("https://x.test/a?utm_source=keep", { utm_source: "email", utm_campaign: "s" }), "https://x.test/a?utm_source=keep&utm_campaign=s");
  assert.ok(isLikelyBot("Googlebot/2.1") && isLikelyBot(null) && !isLikelyBot("Mozilla/5.0 (iPhone)"));
});

test("rollup and metrics", () => {
  const ev = (kind: AnalyticsEvent["kind"], v: string | null, at = "2026-11-20T10:00:00Z"): AnalyticsEvent =>
    ({ kind, occurredAt: at, visitorHash: v, siteId: "s1", pageId: "p1", campaignId: "c1" });
  const stats = rollup(
    [ev("pageview", "v1"), ev("pageview", "v1"), ev("pageview", "v2"), ev("form_submit", "v1"), ev("pageview", "v3", "2026-11-21T01:00:00Z"),
      { kind: "email_open", occurredAt: "2026-11-20T11:00:00Z", sendId: "e1", campaignId: "c1" }],
    [{ day: "2026-11-20", sendId: "e1", campaignId: "c1", count: 10 }],
  );
  const page20 = stats.find((s) => s.day === "2026-11-20" && s.scopeType === "page")!;
  assert.equal(page20.visits, 3);
  assert.equal(page20.uniqueVisitors, 2);
  assert.equal(page20.submissions, 1);
  const camp = sumStats(stats, { scopeType: "campaign", scopeIds: ["c1"] });
  assert.equal(camp.visits, 4);
  assert.equal(camp.uniqueVisitors, 3);
  assert.equal(metricValue("form_conversion_rate", camp), 33.33);
  assert.equal(metricValue("email_open_rate", camp), 10);
  // Checker #4/#7: repeat opens of one message count once; bad timestamps are skipped, not thrown.
  const re = rollup([
    { kind: "email_open", occurredAt: "2026-11-20T01:00:00Z", sendId: "e1", messageId: "m1" },
    { kind: "email_open", occurredAt: "2026-11-20T02:00:00Z", sendId: "e1", messageId: "m1" },
    { kind: "email_open", occurredAt: "2026-11-20T03:00:00Z", sendId: "e1", messageId: "m1" },
    { kind: "pageview", occurredAt: "bad", pageId: "p1" },
  ], [{ day: "2026-11-20", sendId: "e1", count: 1 }]);
  assert.equal(metricValue("email_open_rate", sumStats(re, { scopeType: "send" })), 100);
  assert.equal(re.filter((s) => s.scopeType === "page").length, 0);
  assert.equal(metricValue("email_click_rate", sumStats(stats, { scopeType: "page" })), null, "no deliveries = no rate");
  assert.equal(sumStats(stats, { scopeType: "page", from: "2026-11-21" }).visits, 1);
});

test("hypotheses and campaigns", () => {
  const h: Hypothesis = { status: "running", metricKey: "form_conversion_rate", baseline: 2, target: 5, current: 3.5, startedAt: "2026-10-01T00:00:00Z" };
  assert.equal(progress(h), 0.5);
  assert.equal(progress({ ...h, current: null }), null);
  assert.equal(progress({ ...h, current: 1 }), 0);
  assert.equal(progress({ metricKey: "unsubscribe_rate", baseline: null, target: 1, current: 3 }), 0.333, "checker #12");
  assert.equal(progress({ metricKey: "unsubscribe_rate", baseline: null, target: 1, current: 0.5 }), 1);
  assert.ok(!targetMet(h));
  assert.ok(targetMet({ metricKey: "unsubscribe_rate", target: 0.5, current: 0.3 }), "lower is better");
  const now = new Date("2026-11-20T00:00:00Z");
  assert.equal(suggestOutcome(h, { now, sampleSize: 50 }), "keep_running", "small sample");
  assert.equal(suggestOutcome(h, { now, sampleSize: 500 }), "invalidated", "50 days, target not met");
  assert.equal(suggestOutcome({ ...h, current: 6 }, { now, sampleSize: 500 }), "validated");
  assert.equal(suggestOutcome({ ...h, startedAt: "2026-11-10T00:00:00Z" }, { now, sampleSize: 500 }), "keep_running");
  assert.deepEqual(decideHypothesis(h, "validated", "Quote form beat baseline"), { ok: true, status: "validated" });
  assert.equal(decideHypothesis(h, "validated", "").ok, false);
  assert.equal(decideHypothesis({ status: "proposed" }, "validated", "note").ok, false);
  assert.ok(canMoveCampaign("draft", "active") && !canMoveCampaign("archived", "active"));
  assert.equal(campaignUtm("Spring Sale!", []), "spring-sale");
  assert.equal(campaignUtm("Spring Sale", ["spring-sale", "spring-sale-2"]), "spring-sale-3");
  assert.equal(campaignUtm("!!!", []), "campaign");
});

test("calendar grids and moves", () => {
  assert.equal(localDate("2026-11-20T03:00:00Z", "America/Toronto"), "2026-11-19");
  const grid = monthGrid(2026, 11); // Nov 2026 starts on a Sunday
  assert.equal(grid[0], "2026-10-26");
  assert.equal(grid.length % 7, 0);
  assert.ok(grid.includes("2026-11-30"));
  assert.deepEqual(weekGrid("2026-11-20").slice(0, 1), ["2026-11-16"]);
  const item: CalendarItem = { id: "i", title: "Post", channel: "social", scheduledAt: "2026-11-20T15:00:00Z", status: "planned" };
  assert.equal(moveToDay(item, "2026-11-23", "America/Toronto").scheduledAt, "2026-11-23T15:00:00.000Z");
  const done: CalendarItem = { ...item, status: "done" };
  assert.equal(moveToDay(done, "2026-11-23", "UTC"), done, "done items stay put");
  assert.equal(moveToDay(item, "nope", "UTC"), item, "checker #10");
  assert.equal(moveToDay(item, "2026-11-23", "Not/AZone"), item);
  assert.equal(localDate("bad", "UTC"), null);
  assert.deepEqual(monthGrid(2026, 13), []);
  const g = groupByDay([item, { ...item, id: "j", scheduledAt: "2026-11-20T09:00:00Z" }], "UTC");
  assert.deepEqual(g.get("2026-11-20")!.map((i) => i.id), ["j", "i"]);
});
