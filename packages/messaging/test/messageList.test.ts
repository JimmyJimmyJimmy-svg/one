import { test } from "node:test";
import assert from "node:assert/strict";
import { listed, mergeById } from "../src/lib/messageList.ts";
import type { MessageView } from "../src/lib/views.ts";

const msg = (id: string, seq: number, extra: Partial<MessageView> = {}) => ({ id, seq, deletedAt: null, replyCount: 0, ...extra }) as MessageView;

test("a deleted message without replies leaves the list; with replies it stays as the deleted line", () => {
  assert.equal(listed(msg("a", 1)), true);
  assert.equal(listed(msg("a", 1, { deletedAt: "2026-11-28T00:00:00Z" })), false);
  assert.equal(listed(msg("a", 1, { deletedAt: "2026-11-28T00:00:00Z", replyCount: 2 })), true);
});

test("mergeById: newer copy wins, order by seq, a deletion removes the row", () => {
  const l = [msg("b", 2), msg("a", 1)];
  assert.deepEqual(mergeById(l, [msg("c", 3)]).map((m) => m.id), ["a", "b", "c"]);
  assert.deepEqual(mergeById(l, [msg("b", 2, { deletedAt: "2026-11-28T00:00:00Z" })]).map((m) => m.id), ["a"]);
  assert.deepEqual(mergeById(l, [msg("b", 2, { deletedAt: "2026-11-28T00:00:00Z", replyCount: 1 })]).map((m) => m.id), ["a", "b"]);
});
