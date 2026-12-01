/**
 * AI billing math + webhook signature (pure; no DB). Run: node --test --experimental-strip-types packages/core/src/billing.test.ts
 * Expected amounts are worked out by hand in the comments, from the provider list prices in billing-pure.ts.
 * Markup: the default is none (bill at the provider's cost). Where a test needs a markup it uses M = 12,500 basis
 * points (x1.25), an invented value chosen only because it makes the arithmetic easy to check.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  AI_PRICES, alertDue, billedNano, centsToNano, costNano, dollars, dollarsNano, invoiceLines, markupPercentText, nanoToCents,
  outputTokensThatFit, parseLimit, parseMarkup, periodBounds, previousPeriod, priceFor, realisticCallNano, signStripe, stripeForm,
  verifyStripeSignature, withinLimit, STRIPE_MIN_CHARGE_CENTS,
} from "./billing-pure.ts";

const gpt = AI_PRICES["gpt-5.4"]!;
const sonnet = AI_PRICES["claude-sonnet-5-5"]!;
const M = 12_500; // invented test markup (x1.25)

test("price table: gpt-5.4 and claude-sonnet-5-5 at list price (per token, nano-dollars), unknown model = null", () => {
  // gpt-5.4 in nano per token: 2,500 in / 250 cached / 15,000 out; long (>272K input): 5,000 / 500 / 22,500.
  assert.deepEqual([gpt.inNano, gpt.cachedNano, gpt.outNano], [2_500, 250, 15_000]);
  assert.deepEqual(gpt.long, { above: 272_000, inNano: 5_000, cachedNano: 500, outNano: 22_500 });
  // claude-sonnet-5-5 in nano per token: 2,000 in / 100 cache hit / 10,000 out.
  assert.deepEqual([sonnet.inNano, sonnet.cachedNano, sonnet.outNano], [2_000, 100, 10_000]);
  assert.equal(priceFor("gpt-9-unknown"), null);
  assert.equal(priceFor("constructor"), null); // no prototype keys
  for (const p of Object.values(AI_PRICES)) { assert.match(p.source, /^https:\/\//); assert.match(p.checked, /^\d{4}-\d{2}-\d{2}$/); }
});

test("cost and billed amount: exact integers", () => {
  // 1,200 input (200 cached) + 300 output on gpt-5.4:
  // 1000 x 2500 + 200 x 250 + 300 x 15000 = 2,500,000 + 50,000 + 4,500,000 = 7,050,000 nano ($0.00705)
  const cost = costNano(gpt, 1_200, 200, 300);
  assert.equal(cost, 7_050_000);
  // Default (no markup): billed = cost.
  assert.equal(billedNano(cost, parseMarkup(undefined)), 7_050_000);
  // x M (1.25) = 8,812,500 nano
  assert.equal(billedNano(cost, M), 8_812_500);
  // Sonnet 5.5: 1,000,000 in + 1,000,000 out = 2e9 + 10e9 = 12e9 nano -> x1.25 = 15e9 nano = 1,500 cents
  assert.equal(costNano(sonnet, 1_000_000, 0, 1_000_000), 12_000_000_000);
  assert.equal(nanoToCents(billedNano(12_000_000_000, M)), 1_500);
  // Half up at the nano: 2500 x 1.25 = 3125 exactly; 3 -> 3.75 -> 4; 2 -> 2.5 -> 3; 1 -> 1.25 -> 1; 15 -> 18.75 -> 19
  assert.equal(billedNano(2_500, M), 3_125);
  assert.equal(billedNano(3, M), 4);
  assert.equal(billedNano(2, M), 3);
  assert.equal(billedNano(1, M), 1);
  assert.equal(billedNano(15, M), 19);
  assert.equal(billedNano(0, M), 0);
});

test("long context: more than 272,000 input tokens pays the long rates for the whole call", () => {
  assert.equal(costNano(gpt, 272_000, 0, 0), 272_000 * 2_500);
  assert.equal(costNano(gpt, 272_001, 1, 10), 272_000 * 5_000 + 1 * 500 + 10 * 22_500);
});

test("cached tokens never exceed input; bad token counts are refused", () => {
  assert.equal(costNano(gpt, 10, 50, 0), 10 * 250);
  assert.throws(() => costNano(gpt, -1, 0, 0));
  assert.throws(() => costNano(gpt, 1.5, 0, 0));
});

test("markup: ONE_AI_MARKUP parsing and the plain sentence", () => {
  // Unset = no markup (bill at the provider's cost); invalid values fall back to that default.
  assert.equal(parseMarkup(undefined), 10_000);
  assert.equal(parseMarkup(""), 10_000);
  assert.equal(parseMarkup("1"), 10_000);
  assert.equal(parseMarkup("1.25"), M);
  assert.equal(parseMarkup("1.5"), 15_000);
  assert.equal(parseMarkup("1.125"), 11_250);
  assert.equal(parseMarkup("0.5"), 10_000); // below cost: refused, default kept
  assert.equal(parseMarkup("abc"), 10_000);
  assert.equal(parseMarkup("4"), 10_000);
  assert.equal(markupPercentText(M), "25%");
  assert.equal(markupPercentText(11_250), "12.5%");
  assert.equal(markupPercentText(10_000), "0%");
});

test("money display and the admin's limit input", () => {
  assert.equal(dollars(2_500), "$25.00");
  assert.equal(dollars(100_000), "$1,000.00");
  assert.equal(dollarsNano(8_812_500), "$0.01");
  assert.equal(dollarsNano(4_000_000), "less than $0.01");
  assert.equal(dollarsNano(0), "$0.00");
  assert.deepEqual(parseLimit("25"), { cents: 2_500 });
  assert.deepEqual(parseLimit("$1,000.00"), { cents: 100_000 });
  assert.deepEqual(parseLimit("5"), { cents: 500 });
  assert.ok("error" in parseLimit("4.99"));
  assert.ok("error" in parseLimit("1000.01"));
  assert.ok("error" in parseLimit("ten"));
  assert.ok("error" in parseLimit("-5"));
});

test("spend limit edge: exactly at the limit is allowed, one nano over is not", () => {
  const limit = 2_500; // $25 = 25,000,000,000 nano
  assert.equal(centsToNano(limit), 25_000_000_000);
  assert.ok(withinLimit(24_000_000_000, limit, 1_000_000_000));
  assert.ok(!withinLimit(24_000_000_001, limit, 1_000_000_000));
  // One realistic call on gpt-5.4 at M: (1500 x 2500 + 500 x 15000) x 1.25 = 11,250,000 x 1.25 = 14,062,500 nano
  assert.equal(realisticCallNano(gpt, M), 14_062_500);
  assert.equal(realisticCallNano(gpt, 10_000), 11_250_000); // no markup: the provider's cost
  const almost = centsToNano(limit) - 14_062_500;
  assert.ok(withinLimit(almost, limit, realisticCallNano(gpt, M)));
  assert.ok(!withinLimit(almost + 1, limit, realisticCallNano(gpt, M)));
});

test("output tokens that fit under the limit never overshoot it", () => {
  for (const remaining of [0, 1, 5_000_000, 14_062_500, 123_456_789, 250_000_000_000]) {
    for (const estIn of [16, 1_500, 300_000]) {
      for (const bp of [10_000, M]) {
        const n = outputTokensThatFit(gpt, bp, estIn, remaining);
        if (n > 0) assert.ok(billedNano(costNano(gpt, estIn, 0, n), bp) <= remaining, `remaining=${remaining} in=${estIn} n=${n} bp=${bp}`);
        assert.ok(n >= 0);
      }
    }
  }
  assert.equal(outputTokensThatFit(gpt, M, 1_500, 0), 0);
  assert.equal(outputTokensThatFit(gpt, M, 1_500, -5), 0);
});

test("spend alerts: 80% then 100%, each once", () => {
  const L = 2_500, limitNano = centsToNano(L);
  assert.equal(alertDue(limitNano * 0.79, L, 0), null);
  assert.equal(alertDue(limitNano * 0.8, L, 0), 80);
  assert.equal(alertDue(limitNano * 0.9, L, 80), null);
  assert.equal(alertDue(limitNano, L, 80), 100);
  assert.equal(alertDue(limitNano, L, 0), 100);
  assert.equal(alertDue(limitNano * 2, L, 100), null);
});

test("invoice lines: per app, add up to the month's total rounded to cents", () => {
  // crm 1.004 cents, erp 1.004 cents, marketing 0.996 cents -> total 3.004 c -> 3 c.
  const r = invoiceLines([
    { app: "crm", billedNano: 10_040_000 }, { app: "erp", billedNano: 10_040_000 }, { app: "marketing", billedNano: 9_960_000 }, { app: "core", billedNano: 0 },
  ]);
  assert.equal(r.totalNano, 30_040_000);
  assert.equal(r.totalCents, 3);
  assert.equal(r.lines.reduce((n, l) => n + l.cents, 0), 3);
  // floors: 1,1,0; one cent left -> marketing (largest remainder 9,960,000).
  assert.deepEqual(r.lines.map((l) => [l.app, l.cents]), [["crm", 1], ["erp", 1], ["marketing", 1]]);
  // Same input, same output (the job may run again): deterministic.
  assert.deepEqual(invoiceLines([{ app: "marketing", billedNano: 9_960_000 }, { app: "erp", billedNano: 10_040_000 }, { app: "crm", billedNano: 10_040_000 }]), r);
  // Realistic month: $12.34567 in CRM, $0.004 in ERP -> 1234.567 + 0.4 = 1234.967 c -> 1235 c.
  const m = invoiceLines([{ app: "crm", billedNano: 12_345_670_000 }, { app: "erp", billedNano: 4_000_000 }]);
  assert.equal(m.totalCents, 1_235);
  assert.deepEqual(m.lines, [{ app: "crm", cents: 1_235, billedNano: 12_345_670_000 }]);
  assert.ok(STRIPE_MIN_CHARGE_CENTS === 50);
  assert.equal(invoiceLines([]).totalCents, 0);
});

test("periods are UTC months", () => {
  assert.equal(previousPeriod(new Date(Date.UTC(2026, 11, 1, 0, 0))), "2026-11");
  assert.equal(previousPeriod(new Date(Date.UTC(2027, 0, 15))), "2026-12");
  const b = periodBounds("2026-11");
  assert.equal(b.start.toISOString(), "2026-11-01T00:00:00.000Z");
  assert.equal(b.end.toISOString(), "2026-12-01T00:00:00.000Z");
  assert.throws(() => periodBounds("2026-13x"));
});

test("Stripe webhook signature: valid accepted; wrong secret, tampered body, old or future timestamp, no v1 rejected", () => {
  const secret = "whsec_test_" + "x".repeat(24);
  const body = JSON.stringify({ id: "evt_1", type: "invoice.paid", data: { object: { id: "in_1" } } });
  const now = 1_790_000_000;
  const good = signStripe(secret, body, now);
  assert.deepEqual(verifyStripeSignature(secret, good, body, now), { ok: true, timestamp: now });
  // Same scheme as Stripe's docs: v1 = HMAC-SHA256(secret, `${t}.${body}`) in hex.
  assert.equal(good, `t=${now},v1=${createHmac("sha256", secret).update(`${now}.${body}`).digest("hex")}`);
  assert.deepEqual(verifyStripeSignature("whsec_other", good, body, now), { ok: false, reason: "mismatch" });
  assert.deepEqual(verifyStripeSignature(secret, good, body.replace("in_1", "in_2"), now), { ok: false, reason: "mismatch" });
  assert.deepEqual(verifyStripeSignature(secret, good, body, now + 301), { ok: false, reason: "expired" });
  assert.deepEqual(verifyStripeSignature(secret, signStripe(secret, body, now + 301), body, now), { ok: false, reason: "expired" });
  assert.equal(verifyStripeSignature(secret, good, body, now + 300).ok, true);
  assert.deepEqual(verifyStripeSignature(secret, `t=${now}`, body, now), { ok: false, reason: "no_signature" });
  assert.deepEqual(verifyStripeSignature(secret, null, body, now), { ok: false, reason: "malformed" });
  assert.deepEqual(verifyStripeSignature("", good, body, now), { ok: false, reason: "malformed" });
  // Rotation: any matching v1 passes.
  assert.equal(verifyStripeSignature(secret, `${good},v1=${"0".repeat(64)}`, body, now).ok, true);
});

test("Stripe form encoding with nested keys and arrays", () => {
  assert.equal(stripeForm({ mode: "setup", metadata: { workspace_id: "w 1" }, expand: ["payment_method"], skip: undefined }),
    "mode=setup&metadata%5Bworkspace_id%5D=w%201&expand%5B0%5D=payment_method");
});

test("limit: $10 for a new card, then twice what was paid, never above the admin's limit", async () => {
  const { effectiveLimitCents, NEW_CARD_LIMIT_CENTS } = await import("./billing-pure.ts");
  assert.equal(NEW_CARD_LIMIT_CENTS, 1_000);
  assert.equal(effectiveLimitCents(2_500, 0), 1_000);
  assert.equal(effectiveLimitCents(500, 0), 500);
  assert.equal(effectiveLimitCents(2_500, 50), 1_000); // a $0.50 bill does not lift the cap
  assert.equal(effectiveLimitCents(2_500, 786), 1_572);
  assert.equal(effectiveLimitCents(2_500, 2_000), 2_500);
  assert.equal(effectiveLimitCents(100_000, 10_000), 20_000);
  assert.equal(effectiveLimitCents(100_000, 60_000), 100_000);
});
