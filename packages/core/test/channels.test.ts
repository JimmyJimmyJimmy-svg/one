import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { verifySvix, safeEqual, telegramStartToken } from "../src/webhook-sig.ts";

const secretBytes = Buffer.from("test-secret-key-0123456789");
const secret = `whsec_${secretBytes.toString("base64")}`;
const sign = (id: string, ts: string, body: string) => `v1,${createHmac("sha256", secretBytes).update(`${id}.${ts}.${body}`).digest("base64")}`;
const h = (o: Record<string, string>) => new Headers(o);

test("svix signature: valid, tampered, stale, multi-signature header", () => {
  const now = 1_800_000_000, ts = String(now), body = '{"type":"email.delivered"}';
  const good = sign("msg_1", ts, body);
  assert.ok(verifySvix(secret, h({ "svix-id": "msg_1", "svix-timestamp": ts, "svix-signature": good }), body, now));
  assert.ok(verifySvix(secret, h({ "svix-id": "msg_1", "svix-timestamp": ts, "svix-signature": `v1,AAAA ${good}` }), body, now));
  assert.ok(!verifySvix(secret, h({ "svix-id": "msg_1", "svix-timestamp": ts, "svix-signature": good }), body + " ", now));
  assert.ok(!verifySvix(secret, h({ "svix-id": "msg_2", "svix-timestamp": ts, "svix-signature": good }), body, now));
  assert.ok(!verifySvix(secret, h({ "svix-id": "msg_1", "svix-timestamp": ts, "svix-signature": good }), body, now + 301));
  assert.ok(!verifySvix("", h({ "svix-id": "msg_1", "svix-timestamp": ts, "svix-signature": good }), body, now));
  assert.ok(!verifySvix(secret, h({ "svix-id": "msg_1", "svix-timestamp": "1e9", "svix-signature": good }), body, now));
});

test("safeEqual", () => {
  assert.ok(safeEqual("Bearer abc", "Bearer abc"));
  assert.ok(!safeEqual("Bearer abc", "Bearer abd"));
  assert.ok(!safeEqual("Bearer abc", "Bearer abcd"));
});

test("telegram /start payload", () => {
  assert.equal(telegramStartToken("/start abc_123"), "abc_123");
  assert.equal(telegramStartToken("/start@MyBot tok"), "tok");
  assert.equal(telegramStartToken("/start"), null);
  assert.equal(telegramStartToken("hello /start x"), null);
});
